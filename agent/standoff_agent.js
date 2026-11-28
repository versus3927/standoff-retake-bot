'use strict';

// Frida agent for Standoff 2.
// Detects "РЕТЕЙК СТАРТ" in in-game DM/chat, asks the Railway bot for a lobby,
// then creates the lobby, invites the account pool and starts the match.

const CFG = {
  server: '',
  secret: '',
  bot: '',
  sender: '',
  player: '',
  pollMs: 1500,
  il2cpp: 'libil2cpp.so',
  assembly: 'Assembly-CSharp',
  maxClasses: 20000,
  maxMethodsPerClass: 512,
  playerClass: 'PlayerController',
  playerNs: 'Axlebolt.Standoff.Player',
  chatClassRe: /(chat|message|dialog|private|pm|mail)/i,
  chatMethodRe: /(receive|add|append|onmessage|setmessage|pushmessage|showmessage|settext)/i,
  lobbyClassRe: /(lobby|room|party|squad|matchmaking)/i,
  lobbyCreateRe: /(create|make|open).*(lobby|room|party)|lobby.*(create|open)/i,
  lobbyInviteRe: /(invite|add).*(player|member|friend)|invite/i,
  lobbyStartRe: /(start|begin).*(match|game|lobby|battle|round)/i,
  updateMethodRe: /^(update|fixedupdate|lateupdate)$/i,
};

const ZERO = ptr(0);
const PS = Process.pointerSize;
const s = (v) => Memory.allocUtf8String(v);

const cache = {
  classes: [],
  hooks: [],
  updateHook: null,
  ready: false,
  lastError: null,
  lastInstruction: null,
  pollStarted: false,
  lastCommandAt: 0,
};

const outbox = [];
let queued = null;
let api = null;
let domain = null;
let image = null;
let K = null;
let mFind = null;
let mGetName = null;

function cstr(p) {
  if (!p || p.isNull()) return '';
  try { return p.readCString() || ''; } catch (e) { return ''; }
}

function stringObj(p) {
  if (!p || p.isNull()) return '';
  try {
    const len = api.stringLength ? api.stringLength(p) : p.add(16).readInt();
    if (!len || len > 512) return '';
    const chars = api.stringChars ? api.stringChars(p) : p.add(20);
    let out = '';
    for (let i = 0; i < len; i++) out += String.fromCharCode(chars.add(i * 2).readU16());
    return out;
  } catch (e) {
    return '';
  }
}

function findModule() {
  if (typeof Process.findModuleByName === 'function') return Process.findModuleByName(CFG.il2cpp);
  if (typeof Process.getModuleByName === 'function') {
    try { return Process.getModuleByName(CFG.il2cpp); } catch (e) { return null; }
  }
  return null;
}

function required(module, name, ret, args) {
  let p = null;
  if (typeof module.findExportByName === 'function') p = module.findExportByName(name);
  else if (typeof module.getExportByName === 'function') {
    try { p = module.getExportByName(name); } catch (e) { p = null; }
  }
  if (!p) throw new Error('missing il2cpp export: ' + name);
  return new NativeFunction(p, ret, args);
}

function optional(module, name, ret, args) {
  let p = null;
  if (typeof module.findExportByName === 'function') p = module.findExportByName(name);
  else if (typeof module.getExportByName === 'function') {
    try { p = module.getExportByName(name); } catch (e) { p = null; }
  }
  return p ? new NativeFunction(p, ret, args) : null;
}

function buildApi(module) {
  api = {
    domainGet: required(module, 'il2cpp_domain_get', 'pointer', []),
    domainOpen: required(module, 'il2cpp_domain_assembly_open', 'pointer', ['pointer', 'pointer']),
    assemblyImage: required(module, 'il2cpp_assembly_get_image', 'pointer', ['pointer']),
    domainAssemblies: optional(module, 'il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']),
    imageClassCount: optional(module, 'il2cpp_image_get_class_count', 'int', ['pointer']),
    imageClass: optional(module, 'il2cpp_image_get_class', 'pointer', ['pointer', 'int']),
    classFromName: required(module, 'il2cpp_class_from_name', 'pointer', ['pointer', 'pointer', 'pointer']),
    classGetName: required(module, 'il2cpp_class_get_name', 'pointer', ['pointer']),
    classGetNs: required(module, 'il2cpp_class_get_namespace', 'pointer', ['pointer']),
    classGetType: required(module, 'il2cpp_class_get_type', 'pointer', ['pointer']),
    typeGetObject: required(module, 'il2cpp_type_get_object', 'pointer', ['pointer']),
    typeGetName: optional(module, 'il2cpp_type_get_name', 'pointer', ['pointer']),
    classGetMethod: required(module, 'il2cpp_class_get_method_from_name', 'pointer', ['pointer', 'pointer', 'int']),
    classGetMethods: optional(module, 'il2cpp_class_get_methods', 'pointer', ['pointer', 'pointer']),
    classGetField: required(module, 'il2cpp_class_get_field_from_name', 'pointer', ['pointer', 'pointer']),
    fieldGetValue: required(module, 'il2cpp_field_get_value', 'void', ['pointer', 'pointer', 'pointer']),
    methodGetName: required(module, 'il2cpp_method_get_name', 'pointer', ['pointer']),
    methodGetParamCount: required(module, 'il2cpp_method_get_param_count', 'uint', ['pointer']),
    methodGetParam: required(module, 'il2cpp_method_get_param', 'pointer', ['pointer', 'uint']),
    methodGetMethod: optional(module, 'il2cpp_method_get_method', 'pointer', ['pointer']),
    runtimeInvoke: required(module, 'il2cpp_runtime_invoke', 'pointer', ['pointer', 'pointer', 'pointer', 'pointer']),
    objectGetClass: optional(module, 'il2cpp_object_get_class', 'pointer', ['pointer']),
    objectUnbox: required(module, 'il2cpp_object_unbox', 'pointer', ['pointer']),
    stringChars: optional(module, 'il2cpp_string_chars', 'pointer', ['pointer']),
    stringLength: optional(module, 'il2cpp_string_length', 'uint', ['pointer']),
    arrayLength: required(module, 'il2cpp_array_length', 'int', ['pointer']),
    arrayGet: required(module, 'il2cpp_array_get', 'pointer', ['pointer', 'int']),
  };
}

function klass(name, ns) {
  return api.classFromName(image, s(ns || ''), s(name));
}

function className(k) {
  return k && !k.isNull() ? cstr(api.classGetName(k)) : '';
}

function classNs(k) {
  return k && !k.isNull() ? cstr(api.classGetNs(k)) : '';
}

function methodName(m) {
  return m && !m.isNull() ? cstr(api.methodGetName(m)) : '';
}

function paramCount(m) {
  return m && !m.isNull() ? api.methodGetParamCount(m) : 0;
}

function paramType(m, i) {
  if (!api.typeGetName) return '';
  return cstr(api.typeGetName(api.methodGetParam(m, i)));
}

function methodPointer(m) {
  if (!m || m.isNull()) return null;
  if (api.methodGetMethod) {
    const p = api.methodGetMethod(m);
    if (p && !p.isNull()) return p;
  }
  try {
    const p = m.add(8).readPointer();
    if (p && !p.isNull()) return p;
  } catch (e) {}
  return null;
}

function invoke(m, obj, args) {
  return api.runtimeInvoke(m, obj || ZERO, args && !args.isNull() ? args : ZERO, ZERO);
}

function typeArg(k) {
  const p = Memory.alloc(PS);
  p.writePointer(api.typeGetObject(api.classGetType(k)));
  return p;
}

function findObjects(k, cap) {
  const out = [];
  if (!k || k.isNull() || !mFind) return out;
  const arr = invoke(mFind, ZERO, typeArg(k));
  if (arr.isNull()) return out;
  const n = Math.min(api.arrayLength(arr), cap || 32);
  for (let i = 0; i < n; i++) {
    const o = api.arrayGet(arr, i);
    if (!o.isNull()) out.push(o);
  }
  return out;
}

function enumerateClasses() {
  cache.classes.length = 0;
  const images = [];
  if (api.domainAssemblies) {
    const size = Memory.alloc(4);
    const arr = api.domainAssemblies(domain, size);
    const n = Math.min(Math.max(0, size.readInt()), 256);
    for (let i = 0; i < n; i++) {
      const a = arr.add(i * PS).readPointer();
      if (!a.isNull()) images.push(api.assemblyImage(a));
    }
  }
  if (!images.length) {
    for (const name of ['mscorlib', 'UnityEngine.CoreModule', CFG.assembly]) {
      const a = api.domainOpen(domain, s(name));
      if (!a.isNull()) images.push(api.assemblyImage(a));
    }
  }
  for (const img of images) {
    if (img.isNull() || !api.imageClassCount || !api.imageClass) continue;
    const count = Math.min(api.imageClassCount(img), CFG.maxClasses - cache.classes.length);
    for (let i = 0; i < count; i++) {
      const k = api.imageClass(img, i);
      if (!k.isNull() && className(k)) cache.classes.push(k);
    }
  }
}

function forEachClass(re, cb) {
  for (const k of cache.classes) {
    const full = classNs(k) + '.' + className(k);
    if (re && !re.test(className(k)) && !re.test(full)) continue;
    if (cb(k) === false) return;
  }
}

function enumerateMethods(k, cb) {
  if (!api.classGetMethods) return;
  const iter = Memory.alloc(PS);
  iter.writePointer(ZERO);
  for (let guard = 0; guard < CFG.maxMethodsPerClass; guard++) {
    const m = api.classGetMethods(k, iter);
    if (m.isNull()) return;
    if (cb(m) === false) return;
  }
}

function findMethods(classRe, methodRe) {
  const hits = [];
  forEachClass(classRe, (k) => {
    enumerateMethods(k, (m) => {
      const n = methodName(m);
      if (!n || !methodRe.test(n)) return;
      hits.push({ klass: k, method: m, name: n });
      if (hits.length >= 64) return false;
    });
  });
  return hits;
}

function readStringField(o, names) {
  const k = api.objectGetClass && !o.isNull() ? api.objectGetClass(o) : ZERO;
  if (k.isNull()) return '';
  for (const n of names) {
    const f = api.classGetField(k, s(n));
    if (!f.isNull()) {
      const b = Memory.alloc(PS);
      api.fieldGetValue(f, o, b);
      return stringObj(b.readPointer());
    }
  }
  return '';
}

function currentPlayerName() {
  if (CFG.bot) return CFG.bot;
  if (CFG.player) return CFG.player;
  for (const p of findObjects(K.player, 8)) {
    const n = readStringField(p, ['nickname', 'nickName', 'playerName', 'Name', '_name', 'name']);
    if (n) return n;
  }
  return 'standoff-agent';
}

function allocArg(type, value) {
  const slot = Memory.alloc(PS);
  if (/string/i.test(type)) {
    slot.writePointer(Memory.allocUtf8String(value === undefined || value === null ? '' : String(value)));
    return slot;
  }
  if (/vector3/i.test(type)) {
    const p = value || { x: 0, y: 0, z: 0 };
    const v = Memory.alloc(12);
    v.writeFloat(Number(p.x) || 0);
    v.add(4).writeFloat(Number(p.y) || 0);
    v.add(8).writeFloat(Number(p.z) || 0);
    slot.writePointer(v);
    return slot;
  }
  if (/bool/i.test(type)) {
    const v = Memory.alloc(1);
    v.writeU8(value ? 1 : 0);
    slot.writePointer(v);
    return slot;
  }
  if (/(int32|int64|uint32|uint64|byte|int16|uint16|char)/i.test(type)) {
    const v = Memory.alloc(8);
    v.writeU64(BigInt(Number(value) || 0));
    slot.writePointer(v);
    return slot;
  }
  if (/(single|float|double)/i.test(type)) {
    const v = Memory.alloc(8);
    if (/double/i.test(type)) v.writeDouble(Number(value) || 0);
    else v.writeFloat(Number(value) || 0);
    slot.writePointer(v);
    return slot;
  }
  slot.writePointer(ZERO);
  return slot;
}

function invokeTyped(m, instance, values) {
  const n = Math.min(paramCount(m), 8);
  if (!n) return invoke(m, instance, ZERO);
  const a = Memory.alloc(n * PS);
  for (let i = 0; i < n; i++) a.add(i * PS).writePointer(allocArg(paramType(m, i), values[i]));
  return invoke(m, instance, a);
}

function lobbyValue(type, i, instruction, account) {
  if (/string/i.test(type)) {
    if (account) return account.gameId || account.email;
    if (i === 0) return instruction.lobby.name;
    return String(i - 1 < instruction.lobby.invites.length ? instruction.lobby.invites[i - 1] : '');
  }
  if (/bool/i.test(type)) return true;
  if (/(int32|int64|uint32|uint64|byte|int16|uint16|char)/i.test(type)) return i === 0 ? instruction.lobby.bots : i;
  if (/(single|float|double)/i.test(type)) return i;
  return ZERO;
}

function applyInstruction(instruction) {
  if (!instruction || !cache.ready) return false;
  try {
    const creates = findMethods(CFG.lobbyClassRe, CFG.lobbyCreateRe);
    if (!creates.length) throw new Error('lobby create method not found');
    const create = creates[0];
    const instance = findObjects(create.klass, 1)[0] || ZERO;
    const createArgs = [];
    for (let i = 0; i < Math.min(paramCount(create.method), 8); i++) createArgs.push(lobbyValue(paramType(create.method, i), i, instruction, null));
    invokeTyped(create.method, instance, createArgs);

    const invites = findMethods(CFG.lobbyClassRe, CFG.lobbyInviteRe);
    if (!invites.length) throw new Error('lobby invite method not found');
    const invite = invites[0];
    const inviteInstance = findObjects(invite.klass, 1)[0] || ZERO;
    const inviteTargets = instruction.lobby.invites.map((target) => ({ gameId: target, email: target }));
    for (const account of inviteTargets) {
      const values = [];
      for (let i = 0; i < Math.min(paramCount(invite.method), 8); i++) values.push(lobbyValue(paramType(invite.method, i), i, instruction, account));
      invokeTyped(invite.method, inviteInstance, values);
    }

    const starts = findMethods(CFG.lobbyClassRe, CFG.lobbyStartRe);
    if (!starts.length) throw new Error('lobby start method not found');
    const start = starts[0];
    const startInstance = findObjects(start.klass, 1)[0] || ZERO;
    const startArgs = [];
    for (let i = 0; i < Math.min(paramCount(start.method), 8); i++) startArgs.push(lobbyValue(paramType(start.method, i), i, instruction, null));
    invokeTyped(start.method, startInstance, startArgs);

    postStatus(instruction.id, 'started', 'lobby created, bots invited, match started');
    cache.lastInstruction = instruction;
    send({ type: 'instruction', ok: true, id: instruction.id, bots: instruction.bots.length });
    return true;
  } catch (error) {
    cache.lastError = String(error);
    postStatus(instruction.id, 'failed', cache.lastError);
    send({ type: 'instruction', ok: false, error: cache.lastError });
    return false;
  }
}

function readTextArg(v) {
  try {
    const cs = v.readCString();
    if (cs && cs.length <= 512) return cs;
  } catch (e) {}
  const text = stringObj(v);
  return text && text.length <= 512 ? text : '';
}

function isStartCommand(text) {
  return /^(РЕТЕЙК|RETAKE)\s+(СТАРТ|START)$/i.test(String(text || '').trim().replace(/\s+/g, ' '));
}

function queueCommand(text, sender) {
  const now = Date.now();
  if (now - cache.lastCommandAt < 4000) return;
  cache.lastCommandAt = now;
  const body = {
    bot: currentPlayerName(),
    sender: sender || CFG.sender || currentPlayerName(),
    text,
    source: 'standoff-dm',
  };
  outbox.push({ kind: 'command', body });
  send({ type: 'command', body });
}

function hookChat() {
  const hits = findMethods(CFG.chatClassRe, CFG.chatMethodRe);
  for (const hit of hits) {
    const p = methodPointer(hit.method);
    if (!p) continue;
    try {
      const h = Interceptor.attach(p, {
        onEnter(args) {
          const strings = [];
          for (let i = 0; i < Math.min(args.length, 8); i++) strings.push(readTextArg(args[i]));
          for (let i = 0; i < strings.length; i++) {
            if (!isStartCommand(strings[i])) continue;
            const sender = strings.find((v, j) => j !== i && v && v !== strings[i]) || CFG.sender || currentPlayerName();
            queueCommand(strings[i], sender);
            break;
          }
        },
      });
      cache.hooks.push(h);
      send({ type: 'chatHook', ok: true, method: hit.name, class: classNs(hit.klass) + '.' + className(hit.klass) });
      return true;
    } catch (e) {
      send({ type: 'chatHook', ok: false, error: String(e) });
    }
  }
  cache.lastError = 'chat hook not found; widen chatClassRe/chatMethodRe';
  send({ type: 'chatHook', ok: false, error: cache.lastError });
  return false;
}

function bindUpdate() {
  const hits = findMethods(CFG.playerClass, CFG.updateMethodRe);
  for (const hit of hits) {
    const p = methodPointer(hit.method);
    if (!p) continue;
    try {
      cache.updateHook = Interceptor.attach(p, {
        onEnter() {
          if (!queued) return;
          const instruction = queued;
          queued = null;
          applyInstruction(instruction);
        },
      });
      send({ type: 'updateHook', ok: true, method: hit.name });
      return true;
    } catch (e) {
      cache.lastError = String(e);
    }
  }
  return false;
}

function init() {
  if (cache.ready) return true;
  const module = findModule();
  if (!module) return false;
  buildApi(module);
  domain = api.domainGet();
  if (domain.isNull()) throw new Error('il2cpp domain is null');
  image = api.assemblyImage(api.domainOpen(domain, s(CFG.assembly)));
  if (image.isNull()) throw new Error('image null: ' + CFG.assembly);

  K = {
    object: klass('Object', 'UnityEngine'),
    component: klass('Component', 'UnityEngine'),
    player: klass(CFG.playerClass, CFG.playerNs),
  };
  if (K.player.isNull()) throw new Error('PlayerController not found');
  mFind = api.classGetMethod(K.object, s('FindObjectsOfType'), 1);
  mGetName = api.classGetMethod(K.object, s('get_name'), 0);
  if (mFind.isNull()) throw new Error('FindObjectsOfType not found');

  enumerateClasses();
  cache.ready = true;
  hookChat();
  bindUpdate();
  send({ type: 'status', ready: true, classes: cache.classes.length });
  return true;
}

function postStatus(id, status, detail) {
  outbox.push({ kind: 'status', body: { id, status, detail } });
}

function httpJson(method, urlPath, body) {
  return Java.perform(function () {
    const URL = Java.use('java.net.URL');
    const HttpURLConnection = Java.use('java.net.HttpURLConnection');
    const BufferedReader = Java.use('java.io.BufferedReader');
    const InputStreamReader = Java.use('java.io.InputStreamReader');
    const StringJava = Java.use('java.lang.String');

    const target = String(CFG.server || '').replace(/\/+$/, '') + urlPath;
    const url = URL.$new(target);
    const conn = Java.cast(url.openConnection(), HttpURLConnection);
    conn.setRequestMethod(method);
    conn.setConnectTimeout(5000);
    conn.setReadTimeout(5000);
    conn.setRequestProperty('Content-Type', 'application/json');
    conn.setRequestProperty('x-bot-secret', String(CFG.secret || ''));

    if (body) {
      conn.setDoOutput(true);
      const os = conn.getOutputStream();
      os.write(StringJava.$new(JSON.stringify(body)).getBytes('UTF-8'));
      os.flush();
      os.close();
    }

    const code = conn.getResponseCode();
    const stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    let text = '';
    if (stream) {
      const reader = BufferedReader.$new(InputStreamReader.$new(stream, 'UTF-8'));
      let line;
      while ((line = reader.readLine()) !== null) text += line;
      reader.close();
    }
    conn.disconnect();
    if (!text) return { ok: false, code };
    try { return JSON.parse(text); } catch (e) { return { ok: false, code, raw: text }; }
  });
}

function startPoller() {
  if (cache.pollStarted) return true;
  return Java.perform(function () {
    const Thread = Java.use('java.lang.Thread');
    const Runnable = Java.use('java.lang.Runnable');
    const impl = Java.extend(Runnable, {
      run: function () {
        while (true) {
          try {
            if (CFG.server && CFG.secret) {
              while (outbox.length) {
                const item = outbox.shift();
                if (item.kind === 'command') httpJson('POST', '/api/command', item.body);
                else if (item.kind === 'status') httpJson('POST', '/api/agent/status', item.body);
              }
              const url = '/api/agent/poll?bot=' + encodeURIComponent(currentPlayerName()) + '&secret=' + encodeURIComponent(CFG.secret);
              const response = httpJson('GET', url, null);
              if (response && response.instruction && response.instruction.id !== (cache.lastInstruction && cache.lastInstruction.id)) {
                queued = response.instruction;
              }
            }
          } catch (e) {
            cache.lastError = String(e);
          }
          try { Thread.sleep(CFG.pollMs); } catch (e) {}
        }
      },
    });
    const worker = Thread.$new(impl);
    worker.setDaemon(true);
    worker.start();
    cache.pollStarted = true;
    send({ type: 'poller', ok: true });
    return true;
  });
}

function configure(server, secret, bot, sender) {
  if (server) CFG.server = String(server).replace(/\/+$/, '');
  if (secret) CFG.secret = String(secret);
  if (bot) CFG.bot = String(bot);
  if (sender) CFG.sender = String(sender);
  if (CFG.bot && !CFG.sender) CFG.sender = CFG.bot;
  startPoller();
  return status();
}

function status() {
  return {
    ready: cache.ready,
    configured: !!(CFG.server && CFG.secret),
    bot: CFG.bot,
    sender: CFG.sender,
    player: CFG.player,
    hooks: cache.hooks.length,
    updateHook: !!cache.updateHook,
    error: cache.lastError,
    queued: !!queued,
    outbox: outbox.length,
  };
}

rpc.exports = {
  configure,
  status,
  init,
  scanClasses() {
    return cache.classes.map((k) => classNs(k) + '.' + className(k));
  },
  hooks() {
    return {
      chat: findMethods(CFG.chatClassRe, CFG.chatMethodRe).map((h) => classNs(h.klass) + '.' + className(h.klass) + '::' + h.name),
      lobbyCreate: findMethods(CFG.lobbyClassRe, CFG.lobbyCreateRe).map((h) => classNs(h.klass) + '.' + className(h.klass) + '::' + h.name),
      lobbyInvite: findMethods(CFG.lobbyClassRe, CFG.lobbyInviteRe).map((h) => classNs(h.klass) + '.' + className(h.klass) + '::' + h.name),
      lobbyStart: findMethods(CFG.lobbyClassRe, CFG.lobbyStartRe).map((h) => classNs(h.klass) + '.' + className(h.klass) + '::' + h.name),
    };
  },
};

function listenConfig() {
  recv('config', function (msg) {
    configure(msg.server, msg.secret, msg.bot || msg.player, msg.sender);
    listenConfig();
  });
}
listenConfig();

if (!init()) {
  send({ type: 'status', ready: false, waiting: CFG.il2cpp });
  if (typeof Process.attachModuleObserver === 'function') {
    Process.attachModuleObserver({
      onAdded(m) {
        if (m && m.name === CFG.il2cpp && !cache.ready) {
          try { init(); } catch (e) { cache.lastError = String(e); send({ type: 'error', msg: String(e) }); }
        }
      },
      onRemoved() {},
    });
  }
  const retry = setInterval(() => {
    if (cache.ready) {
      clearInterval(retry);
      return;
    }
    try { init(); } catch (e) { cache.lastError = String(e); }
  }, 500);
}
