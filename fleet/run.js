import fs from 'node:fs';
import path from 'node:path';
import frida from 'frida';

const SERVER = String(process.env.SERVER || '').replace(/\/+$/, '');
const SECRET = String(process.env.SECRET || process.env.COMMAND_SECRET || '');
const PACKAGE = process.env.PACKAGE || 'com.axlebolt.standoff2';
const SCRIPT_PATH = process.env.SCRIPT || path.resolve('agent/standoff_agent.js');
const FLEET_SIZE = Math.max(1, Math.min(64, Number(process.env.FLEET_SIZE || 5)));
const MODE = String(process.env.MODE || 'spawn').toLowerCase();
const PROVISION = String(process.env.PROVISION || '1') !== '0';
const ACCOUNTS_JSON = process.env.ACCOUNTS_JSON || '';
const DEVICE_IDS = String(process.env.DEVICE_IDS || '')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean);
const RETRY_MS = Math.max(1000, Number(process.env.RETRY_MS || 5000));

const sessions = new Map();
const spawned = new Map();
let stopping = false;

function log(...parts) {
  console.log('[fleet]', ...parts);
}

function fail(...parts) {
  console.error('[fleet]', ...parts);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(urlPath, options = {}) {
  if (!SERVER) throw new Error('SERVER is required');
  if (!SECRET) throw new Error('SECRET is required');
  const response = await fetch(SERVER + urlPath, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-bot-secret': SECRET,
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = { raw: text }; }
  if (!response.ok) throw new Error(urlPath + ' failed ' + response.status + ' ' + text.slice(0, 300));
  return body;
}

async function loadAccounts() {
  if (ACCOUNTS_JSON) {
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_JSON, 'utf8'));
    const accounts = Array.isArray(raw) ? raw : raw.accounts;
    if (!Array.isArray(accounts) || !accounts.length) throw new Error('no accounts in ' + ACCOUNTS_JSON);
    return accounts.slice(0, FLEET_SIZE);
  }
  if (PROVISION) {
    await api('/api/fleet/provision', {
      method: 'POST',
      body: JSON.stringify({ count: FLEET_SIZE }),
    });
  }
  const response = await api('/api/fleet/accounts');
  const accounts = response && response.accounts;
  if (!Array.isArray(accounts) || !accounts.length) throw new Error('backend returned no accounts');
  return accounts.slice(0, FLEET_SIZE);
}

async function selectDevices() {
  const all = await frida.enumerateDevices();
  const devices = DEVICE_IDS.length
    ? all.filter((d) => DEVICE_IDS.includes(String(d.id)))
    : all.filter((d) => d.type === 'usb' || d.type === 'remote' || d.type === 'local');
  if (!devices.length) {
    fail('no frida devices found. start frida-server on each bot phone/emulator.');
    return [];
  }
  return devices;
}

function summarizeMessage(msg) {
  if (msg.type === 'send') return JSON.stringify(msg.payload);
  if (msg.type === 'error') return String(msg.error);
  return msg.type;
}

async function configure(script, account) {
  const bot = account.gameId || account.email || account.nickname;
  const sender = account.nickname || bot;
  if (script.exportsSync && typeof script.exportsSync.configure === 'function') {
    return script.exportsSync.configure(SERVER, SECRET, bot, sender);
  }
  return script.exports.configure(SERVER, SECRET, bot, sender);
}

async function attachOne(device, account, slot) {
  const bot = account.gameId || account.email || account.nickname;
  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  let pid = null;
  let session = null;
  let script = null;

  try {
    if (MODE === 'attach') {
      const processes = await device.enumerateProcesses();
      const target = processes.find((p) => p.name === PACKAGE || p.identifier === PACKAGE || p.parameters?.includes?.(PACKAGE));
      if (!target) throw new Error(PACKAGE + ' not running on ' + device.id);
      pid = target.pid;
    } else {
      pid = await device.spawn([PACKAGE]);
    }

    session = await device.attach(pid);
    script = await session.createScript(source);
    script.message.connect((msg) => log(bot, slot, summarizeMessage(msg)));
    session.detached.connect(() => {
      fail(bot, slot, 'session detached');
      sessions.delete(slot);
      if (!stopping) scheduleRetry(device, account, slot);
    });

    await script.load();
    const status = await configure(script, account);
    if (MODE === 'spawn') await device.resume(pid);
    spawned.set(slot, { device, pid });
    sessions.set(slot, { session, script });
    log(bot, slot, 'ready', JSON.stringify(status));
  } catch (error) {
    fail(bot, slot, 'attach failed', error.message || error);
    if (session) await session.detach().catch(() => {});
    if (pid && MODE === 'spawn') await device.kill(pid).catch(() => {});
    if (!stopping) scheduleRetry(device, account, slot);
  }
}

function scheduleRetry(device, account, slot) {
  setTimeout(() => {
    if (!stopping) attachOne(device, account, slot).catch((error) => fail(account.gameId || account.email, slot, error.message || error));
  }, RETRY_MS);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('shutdown', signal || 'signal');
  for (const { session } of sessions.values()) await session.detach().catch(() => {});
  for (const { device, pid } of spawned.values()) await device.kill(pid).catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function main() {
  if (!SERVER || !SECRET) throw new Error('set SERVER and SECRET before running the fleet');
  if (!fs.existsSync(SCRIPT_PATH)) throw new Error('script not found: ' + SCRIPT_PATH);
  const accounts = await loadAccounts();
  const devices = await selectDevices();
  if (!devices.length) return;

  log('mode=' + MODE, 'accounts=' + accounts.length, 'devices=' + devices.length);
  for (let i = 0; i < accounts.length; i++) {
    const device = devices[i % devices.length];
    if (i >= devices.length) fail(accounts[i].email, 'no dedicated device; reusing ' + device.id);
    await attachOne(device, accounts[i], i);
    await sleep(250);
  }
  log('fleet online; press Ctrl+C to stop');
}

main().catch((error) => {
  fail('fatal', error.stack || error.message || error);
  process.exitCode = 1;
});
