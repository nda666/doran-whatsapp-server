const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, mocks, extra = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  vm.runInNewContext(code, { exports, require: key => { assert.ok(key in mocks, key); return mocks[key]; }, process: { env: {} }, console: { info() {}, error() {} }, ...extra });
  return exports;
}
async function main() {
  const state = { attempts: new Map(), timers: new Map(), blocked: new Set(), disconnects: new Map(), sockets: new WeakMap() };
  const sessions = new Map(), maintenance = new Set(), retired = new WeakSet();
  const attempts = [], reads = [], saves = [], ended = [];
  let phones = [], queryFails = false, failDevice;
  const env = {};
  const socket = (id, { linked = true, closed = false, connected = false, age = 0 } = {}) => {
    const sock = { authState: { creds: linked ? { me: { id: 'linked' } } : {} }, ws: { isClosed: closed, isClosing: false }, end() { ended.push(id); } };
    state.sockets.set(sock, { createdAt: Date.now() - age, connected });
    sessions.set(id, sock); return sock;
  };
  const add = id => phones.push({ id, userId: 'owner' });
  const recovery = load('src/server/waRecovery.ts', {
    './messaging/recipientPolicy': { ownerCanSend: async userId => userId !== 'inactive' },
    './libs/waAuthState': { readDatabaseCreds: async () => ({ migrated: false }) },
    'node:path': require('node:path'),
    'node:fs/promises': { readFile: async name => { reads.push(name); if (name.includes('unlinked')) return '{}'; return '{"me":{"id":"linked"}}'; } },
    '../lib/prisma': { prisma: { phone: { findMany: async () => { if (queryFails) throw new Error('DB'); return phones; } } } },
    './libs/makeWASocket': { reconcileWaOffline: async () => {}, suspendWaPhone: async id => { ended.push(id); sessions.delete(id); state.timers.delete(id); }, session: sessions, waitForPendingSocket: async () => {}, waitForAuthSave: async s => saves.push(s), reconnectLinkedWASocket: async (_, id) => { attempts.push(id); if (id === failDevice) throw new Error('CREATE_FAILED'); socket(id); } },
    './libs/phoneMaintenance': { phoneMaintenance: maintenance, retiredSockets: retired },
    './libs/waRecoveryState': { waRecovery: state },
  }, { process: { env } });
  assert.equal(recovery.WA_RECOVERY_INTERVAL_MS, 30000);
  for (const id of ['healthy', 'connecting', 'stuck', 'closed', 'missing', 'unlinked', 'qr', 'blocked', 'timer', 'cleanup', 'fails', 'after-fail']) add(id);
  socket('healthy', { connected: true, age: 900000 });
  socket('connecting', { age: 90000 });
  const stuck = socket('stuck', { age: 121000 });
  socket('closed', { closed: true }); socket('qr', { linked: false, age: 900000 });
  state.blocked.add('blocked'); state.timers.set('timer', {}); maintenance.add('cleanup'); failDevice = 'fails';
  await Promise.all([recovery.recoverWaConnections(), recovery.recoverWaConnections()]);
  assert.deepEqual(attempts, ['stuck', 'closed', 'missing', 'fails', 'after-fail']);
  assert.deepEqual(ended, ['stuck', 'closed']); assert.equal(retired.has(stuck), true); assert.equal(saves.length, 2);
  phones = [{ id: 'inactive-device', userId: 'inactive' }];
  socket('inactive-device'); state.timers.set('inactive-device', {});
  const previousAttempts = attempts.length;
  await recovery.recoverWaConnections();
  assert.equal(attempts.length, previousAttempts); assert.equal(sessions.has('inactive-device'), false); assert.equal(state.timers.has('inactive-device'), false);
  attempts.length = 0;
  env.DORAN_SHUTTING_DOWN = 'true'; await recovery.recoverWaConnections(); assert.equal(attempts.length, 0);
  delete env.DORAN_SHUTTING_DOWN; env.WHATSAPP_ENABLED = 'false'; await recovery.recoverWaConnections(); assert.equal(attempts.length, 0);
  delete env.WHATSAPP_ENABLED; queryFails = true; await assert.rejects(recovery.recoverWaConnections(), /DB/);
  queryFails = false; phones = [{ id: 'after-db', userId: 'owner' }]; await recovery.recoverWaConnections(); assert.deepEqual(attempts, ['after-db']);

  // Retry transport even when persisting offline status temporarily fails.
  const timers = [], connected = { authState: { creds: { me: { id: 'linked' } } } };
  sessions.set('db-failure', connected);
  let dbDown = true;
  const logs = [];
  const connection = load('src/server/events/connectionUpdate.ts', {
    '../libs/waAuthState': { clearDatabaseAuth: async () => { throw Error('Unexpected logout'); } },
    '../../lib/access': { SUPER_ADMIN_ROOM: 'admin' }, fs: { rmSync() { throw new Error('Credential deletion'); } }, path: require('node:path'),
    '@whiskeysockets/baileys': { DisconnectReason: { loggedOut: 401, restartRequired: 515, connectionReplaced: 440, badSession: 500, forbidden: 403, multideviceMismatch: 411 } },
    '../../lib/prisma': { prisma: { $transaction(fn) { return fn({ deviceSendPolicy: { createMany: async () => ({ count: 1 }), updateMany: async () => ({ count: 1 }) }, phone: { ...this.phone, updateMany: async () => ({ count: 0 }) } }); }, phone: { update: async () => { if (dbDown) throw new Error('DB_DOWN'); } } } },
    '../constant': { WaSockQrTimeout: 60000 }, '../libs/makeWASocket': { getAllSession: () => sessions, deleteSession: id => sessions.delete(id), waitForAuthSave: async () => {},
      reconnectLinkedWASocket: async (_, id) => attempts.push(id) },
    '../libs/socket': { emitDeviceEvent: async () => {} }, '../libs/pairingState': { recordPairingProgress: () => undefined },
    '../deviceWebhook/events': {}, '../libs/phoneMaintenance': { phoneMaintenance: maintenance, retiredSockets: retired }, '../libs/waRecoveryState': { waRecovery: state },
    '../libs/pairingIdentity': { acceptsPairingIdentity: () => true, rejectedPairings: new Set() },
    '../messaging/trafficGuard': { recordTrafficReconnect: async () => {} },
  }, { console: { info: (...args) => logs.push(args), error() {} },
    setTimeout: (callback, delay) => { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {} });
  const close = (code, detail) => ({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code }, ...detail } } });
  await connection.default(connected, 'owner', 'db-failure', close(408));
  assert(timers[0].delay >= 2000 && timers[0].delay <= 2800); assert.equal(sessions.has('db-failure'), false);
  timers[0].callback(); await new Promise(resolve => setImmediate(resolve)); assert.equal(attempts.at(-1), 'db-failure');
  dbDown = false;
  const qr = { authState: { creds: {} } }; sessions.set('qr-expired', qr);
  await connection.default(qr, 'owner', 'qr-expired', close(408)); assert.equal(timers.length, 1);
  const terminal = { authState: { creds: { me: { id: 'linked' } } } }; sessions.set('terminal', terminal);
  await connection.default(terminal, 'owner', 'terminal', close(440)); assert.equal(state.blocked.has('terminal'), true); assert.equal(timers.length, 1);

  const failure = socket('store', { connected: true });
  Object.assign(state.sockets.get(failure), { connectedAt: Date.now() - 3_000_000, webVersion: '2.3000.12345' });
  await connection.default(failure, 'owner', 'store', close(500, {
    message: 'Stream Errored (ack)', stack: 'fixture-secret',
    data: { tag: 'ack', attrs: { class: 'status', code: '500', jid: 'fixture-secret' }, content: 'fixture-secret' },
  }));
  assert.equal(state.blocked.has('store'), false);
  assert(timers[1].delay >= 15000 && timers[1].delay <= 21000);
  const log = logs.find(([event]) => event === 'WA_SESSION_500')[1];
  assert(!log.includes('fixture-secret'));
  const detail = JSON.parse(log);
  assert.equal(detail.tag, 'ack');
  assert.equal(detail.protocolClass, 'status');
  assert.equal(detail.protocolCode, 500);
  assert.equal(detail.webVersion, '2.3000.12345');
  assert(detail.onlineMs >= 3_000_000);
  timers[1].callback(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.at(-1), 'store');
  await connection.default(socket('store'), 'owner', 'store', close(500));
  assert(timers[2].delay >= 30000 && timers[2].delay <= 42000);
  state.attempts.set('store', 10);
  await connection.default(socket('store'), 'owner', 'store', close(500));
  assert.equal(timers[3].delay, 300000);
  // A canceled timer must not race a newer socket or retry.
  const beforeCanceled = attempts.length;
  timers[2].callback(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.length, beforeCanceled);
  await connection.default(socket('store'), 'owner', 'store', { connection: 'open' });
  assert.equal(state.attempts.has('store'), false);
  assert(logs.some(([event]) => event === 'WA_SESSION_500_RECOVERED'));
  await connection.default(socket('unlinked-500', { linked: false }), 'owner', 'unlinked-500', close(500));
  await connection.default(socket('conflict-500'), 'owner', 'conflict-500', close(500, {
    message: 'Stream Errored (conflict)', data: { tag: 'conflict' },
  }));
  assert.equal(timers.length, 4);
  assert.equal(state.blocked.has('conflict-500'), true);
  assert.equal(state.disconnects.get('conflict-500').code, 440);

  // A manual retry must replace a closed cached socket and coalesce callers.
  let created = 0, authSaves = 0, authCloses = 0, savedCreds = { me: { id: 'linked' } };
  let versionLookups = 0;
  const webVersion = [2, 3000, 1234567890];
  const handlers = new Map();
  const newSocket = () => ({ ws: { isOpen: false, isClosed: false, isClosing: false },
    authState: { creds: { me: { id: 'linked' } } },
    sendMessage() {}, end() {}, ev: { on(name, callback) { handlers.set(name, callback); } } });
  const factoryMocks = new Proxy({
    '../messaging/recipientPolicy': { ownerCanSend: async () => true },
    './waWebVersion': { getWaWebVersion: async () => ++versionLookups === 1 ? webVersion : undefined },
    './waAuthState': { closeDatabaseAuth: async () => {}, createDatabaseAuthState: async () => ({ state: { creds: savedCreds }, saveCreds: async () => { authSaves++; }, close: async () => { authCloses++; }, assertOwned: async () => {} }) },
    './waMessageStore': { groupMetadataCache: () => ({ get: async () => undefined, invalidate() {} }) },
    '../chat/store': { captureChatMessage: async () => {}, recordChatReceipt: async () => {} },
    pino: { default: () => ({}) },
    '@whiskeysockets/baileys': { default: options => {
      assert.equal(options.version, created === 0 ? webVersion : undefined);
      created++;
      return newSocket();
    }, useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => { authSaves++; } }) },
    '../../services/phone': { getPhoneById: async () => ({ userId: 'owner', active: 1 }) },
    './phoneMaintenance': { phoneMaintenance: maintenance, retiredSockets: retired },
    './waRecoveryState': { waRecovery: state },
    './pairingIdentity': { bindPairingIdentity() {}, acceptsPairingIdentity: () => true, rejectedPairings: new Set() },
  }, { has: () => true, get: (obj, key) => obj[key] || {} });
  const factory = load('src/server/libs/makeWASocket.ts', factoryMocks, { globalThis: {}, setInterval: () => ({ unref() {} }), clearInterval() {} });
  const first = await factory.default('owner', 'factory');
  assert.equal(factory.session.get('factory'), first);
  assert.equal(await factory.default('owner', 'factory'), first); assert.equal(created, 1); assert.equal(versionLookups, 1);
  handlers.get('creds.update')({}); await factory.waitForAuthSave(first); assert.equal(authSaves, 1);
  first.ws.isClosed = true;
  const [second, coalesced] = await Promise.all([factory.default('owner', 'factory'), factory.default('owner', 'factory')]);
  assert.notEqual(second, first); assert.equal(second, coalesced); assert.equal(created, 2); assert.equal(versionLookups, 2); assert.equal(retired.has(first), true);
  savedCreds = {};
  await assert.rejects(factory.reconnectLinkedWASocket('owner', 'no-saved-auth'), /WA_RECONNECT_AUTH_NOT_LINKED/);
  assert.equal(created, 2);
  assert.equal(authCloses, 1);
  assert.equal(factory.session.has('no-saved-auth'), false);
  console.log('WA_RECOVERY_OK: 30s watchdog, closed/stuck sockets, backoff coordination, QR/terminal/cleanup/shutdown exclusions, single sweep, DB failure, per-device isolation');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
