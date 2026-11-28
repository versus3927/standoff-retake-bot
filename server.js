import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { google } from 'googleapis';
import { z } from 'zod';

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.COMMAND_SECRET || 'change-me';
const ACCOUNT_MODE = String(process.env.ACCOUNT_MODE || 'mock').toLowerCase();
const BOT_COUNT = Math.max(1, Math.min(16, Number(process.env.BOT_COUNT || 5)));
const FLEET_SIZE = Math.max(BOT_COUNT, Math.min(64, Number(process.env.FLEET_SIZE || BOT_COUNT)));
const STATE_FILE = path.join(process.cwd(), 'state.json');
const KEY = crypto.createHash('sha256').update(process.env.ACCOUNT_KEY || SECRET).digest();

const sessions = new Map();
const accountPool = [];
const pending = new Map();
const agents = new Map();
let adminDirectory = null;

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decrypt(blob) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  const data = Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]);
  return JSON.parse(data.toString('utf8'));
}

function saveState() {
  try {
    const payload = {
      sessions: {},
      accounts: accountPool.map((a) => encrypt(a)),
    };
    for (const [id, session] of sessions) payload.sessions[id] = encrypt(session);
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload), 'utf8');
  } catch (error) {
    console.error('[state] write failed', error.message);
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const payload = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const storedSessions = payload.sessions || payload;
    for (const [id, blob] of Object.entries(storedSessions)) {
      if (id === 'accounts') continue;
      try { sessions.set(id, decrypt(blob)); } catch (error) {
        console.error('[state] session decrypt failed', id, error.message);
      }
    }
    if (Array.isArray(payload.accounts)) {
      for (const blob of payload.accounts) {
        try { accountPool.push(decrypt(blob)); } catch (error) {
          console.error('[state] account decrypt failed', error.message);
        }
      }
    }
    console.log('[state] loaded sessions=' + sessions.size + ' accounts=' + accountPool.length);
  } catch (error) {
    console.error('[state] read failed', error.message);
  }
}

function randomToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url').replace(/[-_]/g, '').slice(0, 12);
}

function randomPassword() {
  return 'Rk!' + randomToken(16) + '9Q#';
}

function parseCommand(text) {
  const raw = String(text || '').trim().replace(/\s+/g, ' ');
  if (/^(РЕТЕЙК|RETAKE)\s+(СТАРТ|START)$/i.test(raw)) return 'RETAKE_START';
  return null;
}

async function initGoogle() {
  if (ACCOUNT_MODE !== 'google') return;
  const encoded = process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64;
  if (!encoded) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 is required');
  const credentials = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
    subject: process.env.GOOGLE_ADMIN_SUBJECT || '',
  });
  await auth.authorize();
  adminDirectory = google.admin({ version: 'directory_v1', auth });
  console.log('[google] admin directory ready');
}

async function createGoogleAccount(index) {
  const domain = process.env.GOOGLE_WORKSPACE_DOMAIN;
  if (!domain) throw new Error('GOOGLE_WORKSPACE_DOMAIN is required');
  const nick = 'rk' + randomToken(10).toLowerCase();
  const email = `${nick}@${domain}`;
  const response = await adminDirectory.users.insert({
    requestBody: {
      primaryEmail: email,
      name: { givenName: 'Retake', familyName: 'Bot' + String(index + 1).padStart(2, '0') },
      password: randomPassword(),
      isAdmin: false,
      isSuspended: false,
    },
  });
  return {
    index,
    email: response.data.primaryEmail || email,
    password: randomPassword(),
    nickname: response.data.name?.givenName + String(index + 1).padStart(2, '0'),
    source: 'google',
  };
}

async function provisionAccounts(count) {
  const want = Math.max(0, Math.min(64, Number(count) || BOT_COUNT));
  while (accountPool.length < want) {
    let account;
    if (ACCOUNT_MODE === 'google') {
      account = await createGoogleAccount(accountPool.length);
    } else {
      account = {
        index: accountPool.length,
        email: `rk${randomToken(10).toLowerCase()}@retake.local`,
        password: randomPassword(),
        nickname: `retakebot${String(accountPool.length + 1).padStart(2, '0')}_${randomToken(4)}`,
        source: 'mock',
      };
    }
    accountPool.push(account);
  }
  saveState();
  return accountPool.slice(0, want);
}

function sanitizeSession(session) {
  return {
    id: session.id,
    bot: session.bot,
    sender: session.sender,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    bots: session.instruction ? session.instruction.bots.map((b) => ({ gameId: b.gameId, email: b.email, nickname: b.nickname })) : [],
    detail: session.detail || null,
  };
}

function buildInstruction(bot, sender, bots) {
  return {
    type: 'RETAKE_START',
    id: 'rt_' + randomToken(12),
    bot,
    sender,
    createdAt: new Date().toISOString(),
    lobby: {
      name: 'РЕТЕЙК ' + randomToken(6),
      mode: 'retake',
      bots: bots.length,
      invites: [sender, ...bots.map((b) => b.gameId || b.email)],
    },
    bots,
  };
}

function deliver(bot, instruction) {
  const ws = agents.get(bot);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'instruction', instruction }));
    return 'websocket';
  }
  pending.set(bot, instruction);
  return 'pending';
}

async function handleCommand(bot, sender, text) {
  const kind = parseCommand(text);
  if (kind !== 'RETAKE_START') return { ok: false, ignored: true };
  const bots = await provisionAccounts(BOT_COUNT);
  const instruction = buildInstruction(bot, sender, bots);
  const session = {
    id: instruction.id,
    bot,
    sender,
    status: 'created',
    createdAt: instruction.createdAt,
    updatedAt: new Date().toISOString(),
    instruction,
    detail: null,
  };
  sessions.set(session.id, session);
  const delivery = deliver(bot, instruction);
  session.status = delivery === 'websocket' ? 'sent' : 'queued';
  saveState();
  console.log('[command] bot=' + bot + ' sender=' + sender + ' ' + kind + ' bots=' + bots.length + ' ' + delivery);
  return { ok: true, id: session.id, delivery, bots: bots.length };
}

function secretOk(req) {
  const value = req.headers['x-bot-secret'] || req.query.secret || req.body?.secret;
  return value === SECRET;
}

loadState();
initGoogle().catch((error) => {
  console.error('[google] init failed', error.message);
});

const app = express();
app.use(express.json({ limit: '256kb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'standoff-retake-bot',
    version: '1.1.0',
    accountMode: ACCOUNT_MODE,
    sessions: sessions.size,
    accounts: accountPool.length,
    agents: agents.size,
    uptime: process.uptime(),
  });
});

app.get('/api/agents', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  res.json({ ok: true, agents: [...agents.keys()] });
});

app.post('/api/fleet/provision', async (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  const schema = z.object({ count: z.number().int().min(1).max(64).optional() });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'invalid body' });
  const accounts = await provisionAccounts(parsed.data.count || FLEET_SIZE);
  res.json({ ok: true, accounts });
});

app.get('/api/fleet/accounts', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  res.json({ ok: true, accounts: accountPool });
});

app.post('/api/fleet/accounts/import', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  const accountSchema = z.object({
    email: z.string().min(1).max(128),
    nickname: z.string().min(1).max(64).optional(),
    password: z.string().max(256).optional(),
    gameId: z.string().min(1).max(64).optional(),
    source: z.string().max(32).optional(),
  });
  const body = req.body || {};
  const incoming = Array.isArray(body) ? body : body.accounts;
  const parsed = z.array(accountSchema).min(1).max(64).safeParse(incoming);
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'invalid body' });
  accountPool.length = 0;
  parsed.data.forEach((account, index) => {
    accountPool.push({
      index,
      email: account.email,
      nickname: account.nickname || account.email.split('@')[0],
      password: account.password || '',
      gameId: account.gameId || '',
      source: account.source || 'imported',
    });
  });
  saveState();
  console.log('[fleet] imported accounts=' + accountPool.length);
  res.json({ ok: true, accounts: accountPool });
});

app.post('/api/command', async (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  const schema = z.object({
    bot: z.string().min(1).max(64),
    sender: z.string().min(1).max(64).optional(),
    player: z.string().min(1).max(64).optional(),
    text: z.string().min(1).max(512),
    source: z.string().max(32).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'invalid body' });
  try {
    const sender = parsed.data.sender || parsed.data.player || parsed.data.bot;
    const result = await handleCommand(parsed.data.bot, sender, parsed.data.text);
    res.json(result);
  } catch (error) {
    console.error('[command] failed', error);
    res.status(500).json({ ok: false, error: String(error.message || error) });
  }
});

app.get('/api/agent/poll', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  const bot = String(req.query.bot || '');
  const instruction = pending.get(bot) || null;
  if (instruction) {
    pending.delete(bot);
    const session = sessions.get(instruction.id);
    if (session) {
      session.status = 'delivered';
      session.updatedAt = new Date().toISOString();
      saveState();
    }
  }
  res.json({ ok: true, instruction });
});

app.post('/api/agent/status', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  const schema = z.object({
    id: z.string().min(1),
    status: z.string().min(1).max(64),
    detail: z.string().max(1024).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'invalid body' });
  const session = sessions.get(parsed.data.id);
  if (!session) return res.status(404).json({ ok: false, error: 'session not found' });
  session.status = parsed.data.status;
  session.detail = parsed.data.detail || null;
  session.updatedAt = new Date().toISOString();
  saveState();
  res.json({ ok: true });
});

app.get('/api/sessions', (req, res) => {
  if (!secretOk(req)) return res.status(401).json({ ok: false, error: 'bad secret' });
  res.json({ ok: true, sessions: [...sessions.values()].map(sanitizeSession) });
});

app.use(express.static(path.join(process.cwd(), 'public')));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('[http] listening on', PORT);
});

const wss = new WebSocketServer({ server, path: '/ws/agent' });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const secret = url.searchParams.get('secret');
  const bot = url.searchParams.get('bot');
  if (secret !== SECRET || !bot) {
    ws.close(4401, 'unauthorized');
    return;
  }
  agents.set(bot, ws);
  console.log('[ws] bot agent connected', bot);
  const instruction = pending.get(bot);
  if (instruction) {
    ws.send(JSON.stringify({ type: 'instruction', instruction }));
    pending.delete(bot);
  }
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type !== 'status') return;
      const session = sessions.get(msg.id);
      if (!session) return;
      session.status = String(msg.status || 'unknown').slice(0, 64);
      session.detail = String(msg.detail || '').slice(0, 1024) || null;
      session.updatedAt = new Date().toISOString();
      saveState();
    } catch (error) {
      console.error('[ws] bad message', error.message);
    }
  });
  ws.on('close', () => {
    if (agents.get(bot) === ws) agents.delete(bot);
    console.log('[ws] bot agent disconnected', bot);
  });
});
