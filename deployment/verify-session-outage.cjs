const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const source = ts.transpileModule(fs.readFileSync('src/components/AccountSessionGuard.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
let timers, listeners, logouts, updates, socketOpened, socketClosed, fetchSession, sessionState, failLogout;
const originalFetch = global.fetch, originalSet = global.setTimeout, originalClear = global.clearTimeout;
function reset(state) {
  timers = new Map(); listeners = {}; logouts = 0; updates = 0; socketOpened = 0; socketClosed = 0; failLogout = false;
  sessionState = state;
  let id = 0;
  global.setTimeout = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  global.fetch = (...args) => fetchSession(...args);
}
function load() {
  const module = { exports: {} };
  const refs = [], effects = [];
  let refIndex, effectIndex, pendingEffects;
  const stubs = {
    react: {
      useEffect(fn, dependencies) {
        const index = effectIndex++;
        const previous = effects[index];
        if (previous && dependencies.every((value, offset) => Object.is(value, previous.dependencies[offset]))) return;
        pendingEffects.push(() => {
          previous?.cleanup?.();
          effects[index] = { dependencies, cleanup: fn() };
        });
      },
      useRef: initial => refs[refIndex++] ??= { current: initial },
    },
    'next/router': { useRouter: () => ({ pathname: '/dashboard/phone' }) },
    '@/lib/localizedPath': { localizedPath: path => path },
    'next-auth/react': {
      useSession: () => ({ ...sessionState, update: async () => { updates++; } }),
      signOut: async () => { logouts++; if (failLogout) throw new Error('503'); },
    },
    'socket.io-client': { io: () => {
      socketOpened++;
      return { on: (event, fn) => { listeners[event] = fn; }, disconnect: () => { socketClosed++; } };
    } },
  };
  new Function('require', 'module', 'exports', source)(name => stubs[name], module, module.exports);
  return {
    checkAccountSession: module.exports.checkAccountSession,
    render() {
      refIndex = 0; effectIndex = 0; pendingEffects = [];
      module.exports.default();
      for (const runEffect of pendingEffects) runEffect();
    },
    unmount() { for (const effect of effects) effect.cleanup?.(); },
  };
}
const response = (body, ok = true) => ({ ok, json: async () => body });
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const retry = async () => {
  const entry = [...timers].find(([, timer]) => timer.ms === 5000);
  assert(entry, 'Expected a retry'); timers.delete(entry[0]); entry[1].fn(); await flush();
};
(async () => {
  reset({ data: null, status: 'unauthenticated' });
  const guard = load();
  const { checkAccountSession } = guard;
  const signal = new AbortController().signal;
  for (const [fixture, expected] of [
    [response(null, false), 'unavailable'],
    [response('<html>503</html>'), 'unavailable'],
    [response({ error: 'temporary' }), 'unavailable'],
    [response({ expires: 'date', user: { id: 'u', isActive: true } }), 'active'],
  ]) {
    fetchSession = async () => fixture;
    assert.equal(await checkAccountSession(signal), expected);
  }
  for (const body of [null, {}, { expires: 'date' }, { expires: 'date', user: { id: 'u', isActive: false } }]) {
    fetchSession = async () => response(body); assert.equal(await checkAccountSession(signal), 'inactive');
  }
  fetchSession = async () => { throw new Error('network down'); };
  assert.equal(await checkAccountSession(signal), 'unavailable');
  fetchSession = async () => response(null, false);
  guard.render(); await flush();
  assert.equal(logouts, 0); await retry(); assert.equal(logouts, 0);
  fetchSession = async () => response({ expires: 'date', user: { id: 'u', isActive: true } });
  await retry(); assert.equal(updates, 1); assert.equal(logouts, 0); guard.unmount();
  assert.equal(timers.size, 0);
  reset({ data: null, status: 'unauthenticated' });
  fetchSession = async () => response({ expires: 'date' });
  load().render(); await flush(); assert.equal(logouts, 1);
  reset({ data: null, status: 'unauthenticated' });
  let resolveFetch; fetchSession = () => new Promise(resolve => { resolveFetch = resolve; });
  const cancelled = load(); cancelled.render(); cancelled.unmount(); resolveFetch(response(null)); await flush(); assert.equal(logouts, 0);
  const active = { id: 'u', token: 'fixture', sessionVersion: 1, isActive: true };
  reset({ data: { user: active }, status: 'authenticated' });
  const connected = load(); connected.render();
  sessionState = { data: { user: { ...active }, expires: 'refreshed' }, status: 'authenticated' };
  connected.render();
  assert.equal(socketOpened, 1, 'Refreshing the same session must reuse the socket');
  assert.equal(socketClosed, 0);
  sessionState = { data: { user: { ...active, sessionVersion: 2 } }, status: 'authenticated' };
  connected.render();
  assert.equal(socketOpened, 2, 'Changing the session version must reauthenticate the socket');
  assert.equal(socketClosed, 1);
  listeners['account:disabled'](); listeners['account:disabled'](); await flush(); assert.equal(logouts, 1);
  connected.unmount(); assert.equal(socketClosed, 2);
  reset({ data: { user: { id: 'u', token: 'fixture', isActive: true } }, status: 'authenticated' });
  failLogout = true; fetchSession = async () => response(null, false);
  const failed = load(); failed.render(); listeners['account:disabled'](); await flush();
  await retry(); assert.equal(logouts, 1); failed.unmount();
  console.log('SESSION_OUTAGE_OK: session refresh preserves the socket; credential changes reconnect; outage recovery and account logout still work.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  global.fetch = originalFetch; global.setTimeout = originalSet; global.clearTimeout = originalClear;
});
