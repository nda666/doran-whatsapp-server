'use strict';
// Mock database and sockets only; no WhatsApp messages or real queue mutations.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const root = path.resolve(__dirname, '..');
const sourceId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const foreignId = '33333333-3333-4333-8333-333333333333';
const now = new Date(), day = 86400000;
const source = { id: sourceId, userId: 'owner', name: 'WA-1', number: '6281234567890', active: 1, status: 'CLOSED', senderGroupId: null };
const target = { ...source, id: targetId, name: 'WA-2', number: '6281234567891', status: 'OPEN' };
const foreign = { ...target, id: foreignId, userId: 'other' };
const phones = [source, target, foreign];
let restrictionReply = { is_active: false };
const socket = { ws: { isOpen: true }, user: { id: 'mock' }, generateMessageTag: () => 'restriction-test',
  query: async () => ({ tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {},
    content: Buffer.from(JSON.stringify({ data: { xwa2_fetch_account_reachout_timelock: restrictionReply } })) }] }) };
const sessions = new Map([[targetId, socket], [foreignId, socket]]);
let jobs = [], policy = null, sourcePolicy = null, sourceUsage = { attempts: 0, failures: 0 }, sourceWindow = null, usage = { attempts: 10, failures: 0 }, window = null, leaseAvailable = true;
const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
  if (key === 'AND') return value.every(v => matches(row, v));
  if (key === 'OR') return value.some(v => matches(row, v));
  if (key === 'NOT') return !matches(row, value);
  if (key === 'sendAttempts') return !(row.sendAttempts || []).some(attempt => matches(attempt, value.none));
  const actual = row[key];
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    if (['campaign'].includes(key)) return actual != null && matches(actual, value);
    return Object.entries(value).every(([op, expected]) => ({
      not: () => actual !== expected, in: () => expected.includes(actual), notIn: () => actual != null && !expected.includes(actual),
      gt: () => actual > expected, gte: () => actual >= expected, lt: () => actual < expected, lte: () => actual <= expected,
    })[op]());
  }
  return actual === value;
});
let senderLease = null;
const restrictionRows = new Map();
const db = {
  phone: { findFirst: async ({ where }) => phones.find(p => matches(p, where)), findMany: async ({ where }) => phones.filter(p => matches(p, where)), count: async () => phones.length },
  deviceSendPolicy: { createMany: async () => ({ count: 0 }), findUnique: async ({ where }) => where.phoneId === sourceId ? sourcePolicy : policy },
  deviceDailyUsage: { findUnique: async ({ where }) => where.phoneId_day.phoneId === sourceId ? sourceUsage : usage },
  deviceQuotaWindow: { findUnique: async ({ where }) => where.phoneId === sourceId ? sourceWindow : window },
  waRestriction: {
    findUnique: async ({ where }) => restrictionRows.get(where.phoneId) || null,
    upsert: async ({ where, create, update }) => restrictionRows.set(where.phoneId, { ...create, ...update }),
  },
  waSenderLease: { createMany: async () => ({ count: 1 }), updateMany: async ({ where, data }) => {
    if (senderLease && matches(senderLease, where)) Object.assign(senderLease, data);
    return { count: Number(leaseAvailable) };
  } },
  waDispatch: {
    findMany: async ({ where, orderBy, take }) => {
      let found = jobs.filter(j => matches(j, where));
      if (orderBy) found.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return take === undefined ? found : found.slice(0, take);
    },
    count: async ({ where }) => jobs.filter(j => matches(j, where)).length,
    updateMany: async ({ where, data }) => { const found = jobs.filter(j => matches(j, where)); found.forEach(j => Object.assign(j, data)); return { count: found.length }; },
    groupBy: async ({ by, where }) => {
      const groups = new Map();
      for (const row of jobs.filter(j => matches(j, where))) {
        const key = JSON.stringify(by.map(field => row[field]));
        if (!groups.has(key)) groups.set(key, { ...Object.fromEntries(by.map(field => [field, row[field]])), _count: { _all: 0 } });
        groups.get(key)._count._all++;
      }
      return [...groups.values()];
    },
  },
};
let beforeTransaction = () => {}, beforeUpdate = () => {};
db.$queryRaw = async ([sql], id) => sql.includes('wa_restrictions') && restrictionRows.has(id) ? [restrictionRows.get(id)] : [];
const updateMany = db.waDispatch.updateMany;
db.waDispatch.updateMany = async query => { beforeUpdate(); return updateMany(query); };
db.$transaction = async callback => { beforeTransaction(); return callback(db); };
const stubs = {
  'src/lib/prisma.ts': { prisma: db },
  'src/middleware/apiAuthMiddleware.ts': { default: handler => handler, __esModule: true },
  'src/middleware/apiSuperAdminMiddleware.ts': { default: handler => handler, __esModule: true },
  'src/server/libs/makeWASocket.ts': { session: sessions },
  'src/server/libs/phoneMaintenance.ts': { phoneMaintenance: new Set(), retiredSockets: new WeakSet() },
  'src/server/deviceWebhook/events.ts': {}, 'src/server/dispatchWebhook/events.ts': {},
  'src/server/phoneConnectionInfo.ts': { getPhoneConnectionInfo: async () => ({ state: 'online' }) },
  'src/server/messaging/phonePolicySort.ts': {},
  'src/server/dispatch/settings.ts': {
    getDispatchAgeCutoff: async () => new Date(now - 7 * day), getGlobalDeviceQuota: async () => 200,
    getWarmupDailyLimits: async () => [25, 50, 100], getQuotaReset: async () => ({ mode: 'midnight', hours: 24 }),
    getGlobalOperatingHours: async () => ({ enabled: false }),
    getDispatchDisplayWindow: async () => ({ days: 7, createdAt: { gt: new Date(now - 7 * day) } }),
  },
};
const cache = {};
function load(file) {
  if (stubs[file]) return stubs[file];
  if (cache[file]) return cache[file];
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: 1, target: 7, esModuleInterop: true } }).outputText;
  new Function('require', 'module', 'exports', code)(spec => {
    if (spec.startsWith('@/')) return load('src/' + spec.slice(2) + '.ts');
    if (spec.startsWith('.')) return load(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)) + '.ts');
    return require(spec);
  }, mod, mod.exports);
  return cache[file] = mod.exports;
}
const reassignment = load('src/server/dispatch/reassignment.ts');
const restrictions = load('src/server/messaging/restrictions.ts');
const routing = load('src/server/dispatch/senderRouting.ts');
const handler = load('src/pages/api/phones/[id]/reassign-sender.ts').default;
const list = load('src/pages/api/phones/index.ts').default;
const base = { id: 'today', userId: 'owner', phoneId: sourceId, senderPhoneId: null, senderGroupId: null, status: 'QUEUED',
  messageId: null, sentAt: null, deliveredAt: null, readAt: null, leaseToken: null, lastError: 'DEVICE_OFFLINE',
  createdAt: now, nextAttemptAt: now, campaignId: null, attempts: 0, source: 'API' };
async function request(method, body, id = sourceId, userId = 'owner', fn = handler, query = {}) {
  const response = { code: 200, setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; }, end() { return this; } };
  await fn({ method, body, query: { id, ...query }, user: { id: userId, role: 'USER', approvalStatus: 'APPROVED', accessiblePhoneIds: phones.filter(p => p.userId === userId).map(p => p.id) } }, response);
  return response;
}
(async () => {
  process.env.DISPATCH_QUEUE_ENABLED = 'true';
  process.env.WHATSAPP_ENABLED = 'true';
  jobs = [{ ...base }, { ...base, id: 'yesterday', createdAt: new Date(now - day) }];
  const exclusions = [
    { status: 'PROCESSING' }, { status: 'FAILED' }, { status: 'UNCERTAIN' }, { status: 'SENT' },
    { messageId: 'existing-id' }, { sentAt: now }, { deliveredAt: now }, { readAt: now }, { leaseToken: 'claimed' },
    { userId: 'other' }, { senderPhoneId: targetId }, { createdAt: new Date(now - 8 * day) },
    { lastError: 'OUTSIDE_OPERATING_HOURS' }, { lastError: 'SENDER_GROUP_UNAVAILABLE' }, { lastError: 'SENDER_REJECTED_RETRY' },
    { sendAttempts: [{ status: 'UNCERTAIN' }] },
    { campaignId: 'campaign', campaign: { status: 'PAUSED', scheduledAt: now }, expiresAt: new Date(now.getTime() + day) },
  ].map((change, i) => ({ ...base, id: `excluded-${i}`, ...change }));
  jobs.push(...exclusions);
  const before = JSON.stringify(exclusions);
  assert.deepEqual((await request('GET')).data.options, [], 'No choice before successful verification on the current socket');
  await restrictions.refreshReachoutRestriction(targetId, socket);
  let response = await request('GET');
  assert.equal(response.data.count, 2);
  assert.deepEqual(response.data.options.map(p => p.id), [targetId], 'Only eligible same-owner targets');
  assert.equal(response.data.options[0].remaining, 190);
  const unchanged = JSON.stringify(jobs);
  restrictionReply = { is_active: true, enforcement_type: 'DEFAULT' };
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Recheck detects a restriction that appeared after GET');
  assert.deepEqual((await request('GET')).data.options, [], 'Known active restriction hidden while socket stays connected');
  restrictionReply = {};
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Missing restriction flag cannot approve transfer');
  assert.equal(restrictionRows.get(targetId).active, true, 'Ambiguous reply preserves last active restriction');
  restrictionReply = { is_active: false };
  beforeTransaction = () => { restrictionRows.get(targetId).active = true; };
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Restriction recorded before transaction blocks changes');
  beforeTransaction = () => {};
  assert.equal(JSON.stringify(jobs), unchanged, 'Rejected transfers leave the original queue intact');
  await restrictions.refreshReachoutRestriction(targetId, socket);
  restrictionRows.get(targetId).checkedAt = new Date(Date.now() - 6 * 60_000);
  assert.deepEqual((await request('GET')).data.options, [], 'Stale persisted result is not an eligible choice');
  const { waRestrictionStatus } = load('src/lib/waRestrictionStatus.ts');
  assert.equal(waRestrictionStatus({ active: false, checkedAt: new Date() }, false), 'unknown', 'Fresh inactive result is not current when the phone is offline');
  assert.equal(waRestrictionStatus({ active: true, checkedAt: new Date() }, false), 'active', 'An offline phone retains a known active restriction');
  assert.equal((await request('POST', { targetPhoneId: foreignId })).code, 400);
  assert.equal((await request('GET', null, sourceId, 'other')).code, 404);
  assert.equal((await request('POST', { targetPhoneId: sourceId })).code, 400);
  assert.equal((await request('POST', { targetPhoneId: 'invalid' })).code, 400);
  usage = { attempts: 200, failures: 0 };
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Quota checked again at save');
  usage = { attempts: 10, failures: 0 };
  response = await request('POST', { targetPhoneId: targetId });
  assert.equal(response.data.count, 2);
  for (const job of jobs.slice(0, 2)) {
    assert.equal(job.phoneId, sourceId); assert.equal(job.senderPhoneId, targetId);
    assert.equal(job.senderGroupId, null); assert.equal(job.messageId, null); assert.equal(job.attempts, 0);
  }
  assert.equal(JSON.stringify(exclusions), before, 'Processing, confirmed, uncertain, expired and ineligible jobs untouched');
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 0, 'Repeated save is idempotent');
  let selected = await routing.selectDispatchSender(source, jobs[0], 'lease', 120000);
  assert.equal(selected.phone.id, targetId); assert.equal(selected.grouped, false); assert.equal(selected.leased, true);
  selected = await routing.selectDispatchSender({ ...source, senderGroupId: 'later-group' }, { ...jobs[0], messageId: 'retry' }, 'lease', 120000);
  assert.equal(selected.phone.id, targetId); assert.equal(selected.grouped, false, 'Manual ACK retry stays independent of groups');
  leaseAvailable = false;
  assert.equal((await routing.selectDispatchSender(source, jobs[0], 'lease', 120000)).phone, null, 'Concurrent sender lease respected');
  leaseAvailable = true;
  socket.ws.isOpen = false;
  assert.equal(await reassignment.replacementQuota(target), null);
  assert.equal((await routing.selectDispatchSender(source, jobs[0], 'lease', 120000)).phone, null, 'Offline target never falls back to origin');
  socket.ws.isOpen = true;
  for (const change of [{ paused: true }, { warmupStartedAt: now }, { useGlobalQuota: false, dailyLimit: 5 }]) {
    policy = { useGlobalQuota: true, dailyLimit: 200, ...change };
    usage = { attempts: 25, failures: 0 };
    assert.equal(await reassignment.replacementQuota(target), null, 'Pause, warmup and custom quota applied');
  }
  policy = null; usage = { attempts: 20, failures: 8 };
  assert.equal(await reassignment.replacementQuota(target), null, 'Unhealthy number excluded');
  usage = { attempts: 10, failures: 0 };
  source.status = 'OPEN';
  jobs = [
    { ...base },
    { ...base, id: 'restricted-unprocessed', lastError: null, createdAt: new Date(now - day) },
    { ...base, id: 'restricted-skipped', lastError: 'DEVICE_SAFETY_PAUSED', sendAttempts: [{ status: 'SKIPPED' }] },
    ...exclusions.map(job => ({ ...job })),
    { ...base, id: 'restriction-failed', status: 'FAILED', lastError: 'WA_ACK_463_ACCOUNT_RESTRICTED' },
    { ...base, id: 'restriction-attempted', sendAttempts: [{ status: 'FAILED', error: 'WA_ACK_463_ACCOUNT_RESTRICTED' }] },
    { ...base, id: 'restriction-pinned', lastError: 'DEVICE_SAFETY_PAUSED', messageId: 'pinned-id' },
  ];
  // Exclusions were assigned to another sender by neither preview nor save above.
  const restrictedBefore = JSON.stringify(jobs.slice(3));
  for (const value of [null, { paused: true, pauseReason: null }, { paused: false, pauseReason: 'WhatsApp 463' }]) {
    sourcePolicy = value;
    assert.equal((await request('GET')).data.count, 1, 'Connected source needs an active restriction to include its held queue');
  }
  sourcePolicy = { paused: true, pauseReason: 'WhatsApp menolak pengiriman dengan kode 463.' };
  source.active = 0;
  assert.equal((await request('GET')).data.count, 0, 'Inactive source stays excluded');
  source.active = 1;
  assert.equal((await request('GET')).data.count, 3, 'Restricted connected source includes unsent and skipped backlog');
  policy = { paused: true, pauseReason: 'WhatsApp 463' };
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Restricted destination stays excluded');
  policy = null;
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 3);
  for (const job of jobs.slice(0, 3)) {
    assert.equal(job.senderPhoneId, targetId);
    assert.equal(job.lastError, null);
  }
  assert.equal(JSON.stringify(jobs.slice(3)), restrictedBefore, 'Restriction does not revive failed or attempted messages or bypass other exclusions');
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 0);
  sourcePolicy = null;
  const quotaBackoff = new Date(Date.now() + day);
  jobs = [
    { ...base, id: 'quota-unsent', lastError: null, createdAt: new Date(now - day) },
    { ...base, id: 'quota-waiting', lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff, sendAttempts: [{ status: 'SKIPPED' }] },
    { ...base, id: 'quota-other-backoff', lastError: 'DEVICE_THROTTLED', nextAttemptAt: quotaBackoff },
    ...exclusions.map(job => ({ ...job })),
  ];
  const quotaExcludedBefore = JSON.stringify(jobs.slice(3));
  sourceUsage = { attempts: 199, failures: 0 };
  assert.equal((await request('GET')).data.count, 0, 'Connected source below its global quota stays excluded');
  sourceUsage.attempts = 200;
  assert.equal((await request('GET')).data.count, 3, 'Full global quota includes pending backlog before a worker records the limit');
  sourcePolicy = { useGlobalQuota: false, dailyLimit: 250 };
  assert.equal((await request('GET')).data.count, 0, 'Custom quota overrides global quota');
  sourcePolicy.dailyLimit = 200;
  assert.equal((await request('GET')).data.count, 3, 'Custom quota exhaustion allows reassignment');
  sourcePolicy = { useGlobalQuota: true, warmupStartedAt: new Date() };
  sourceUsage.attempts = 25;
  assert.equal((await request('GET')).data.count, 3, 'Warmup quota exhaustion allows reassignment');
  sourcePolicy = { useGlobalQuota: true, quotaReset: { mode: 'after-full', hours: 24 } };
  sourceUsage.attempts = 0;
  sourceWindow = { attempts: 200, startedAt: now, lastAttemptAt: now, reachedAt: now };
  assert.equal((await request('GET')).data.count, 3, 'After-full quota uses the current cycle instead of daily usage');
  sourceWindow = { ...sourceWindow, reachedAt: new Date(now - 2 * day) };
  assert.equal((await request('GET')).data.count, 0, 'Expired quota cycle no longer qualifies');
  sourceWindow = null; sourcePolicy = null; sourceUsage.attempts = 200;
  const savedAt = Date.now();
  senderLease = { phoneId: sourceId, nextSendAt: quotaBackoff, leaseUntil: null };
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 3);
  assert.equal(jobs[1].senderPhoneId, targetId);
  assert.ok(jobs[1].nextAttemptAt.getTime() >= savedAt && jobs[1].nextAttemptAt <= new Date(), 'Old sender quota sleep cleared');
  assert.equal(jobs[2].nextAttemptAt, quotaBackoff, 'Other backoffs remain unchanged');
  assert.ok(senderLease.nextSendAt <= new Date(), 'Idle origin wakes from its quota sleep after reassignment');
  assert.equal(JSON.stringify(jobs.slice(3)), quotaExcludedBefore, 'Full quota preserves all safety exclusions');
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 0);
  jobs = [{ ...base, lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff }];
  senderLease = { phoneId: sourceId, nextSendAt: quotaBackoff, leaseUntil: quotaBackoff };
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 1);
  assert.equal(senderLease.nextSendAt, quotaBackoff, 'Active origin lease is never overwritten');
  senderLease = null;
  source.status = 'CLOSED'; sourceUsage.attempts = 0;
  const today = load('src/server/messaging/safety.ts').usageDay();
  jobs = [
    { ...base, createdAt: new Date(`${today}T00:00:00+07:00`) },
    { ...base, senderPhoneId: targetId, createdAt: new Date(`${today}T23:59:59+07:00`) },
    { ...base, createdAt: new Date(new Date(`${today}T00:00:00+07:00`).getTime() - 1) },
    { ...base, createdAt: new Date(new Date(`${today}T00:00:00+07:00`).getTime() + day) },
    { ...base, status: 'SENT', createdAt: now }, { ...base, userId: 'other', phoneId: foreignId },
  ];
  response = await request('GET', null, undefined, 'owner', list, { page: '1' });
  assert.equal(response.data.data.find(p => p.id === sourceId).pendingToday, 1);
  assert.equal(response.data.data.find(p => p.id === targetId).pendingToday, 1, 'Counts follow assigned sender and WIB boundaries');
  assert.deepEqual(load('src/lib/dispatchDateFilter.ts').dispatchDateFilter('2026-10-22', '2026-10-22'),
    { gte: new Date('2026-10-21T17:00:00Z'), lt: new Date('2026-10-22T17:00:00Z') });
  const midnight = new Date(`${today}T00:00:00+07:00`);
  jobs = [
    { ...base, id: 'previous', createdAt: new Date(midnight.getTime() - 1) },
    { ...base, id: 'midnight', createdAt: midnight },
    { ...base, id: 'end-of-day', createdAt: new Date(midnight.getTime() + day - 1) },
    { ...base, id: 'attempted-today', createdAt: midnight, sendAttempts: [{ status: 'UNCERTAIN' }] },
  ];
  response = await request('GET');
  assert.equal(response.data.count, 3);
  assert.equal(response.data.todayCount, 2, 'Today starts at midnight WIB and excludes attempted messages');
  assert.equal(response.data.previousCount, 1, 'Previous days end immediately before midnight WIB');
  const originalJobs = JSON.stringify(jobs);
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'invalid' })).code, 400);
  assert.equal(JSON.stringify(jobs), originalJobs, 'Invalid scope does not mutate the queue');
  response = await request('POST', { targetPhoneId: targetId, scope: 'today' });
  assert.equal(response.data.count, 2);
  assert.equal(jobs[0].senderPhoneId, null, 'Today-only save leaves previous backlog on original sender');
  assert.equal(jobs[1].senderPhoneId, targetId);
  assert.equal(jobs[2].senderPhoneId, targetId);
  assert.equal(jobs[3].senderPhoneId, null, 'Today-only save preserves safety exclusions');
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'today' })).data.count, 0);
  response = await request('GET');
  assert.equal(response.data.todayCount, 0);
  assert.equal(response.data.previousCount, 1);
  assert.equal(response.data.count, 1);
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'all' })).data.count, 1);
  assert.equal(jobs[0].senderPhoneId, targetId, 'All explicitly includes previous-day backlog');
  jobs = [{ ...base, createdAt: new Date(midnight.getTime() + day) }];
  assert.equal((await request('GET')).data.todayCount, 0, 'Next midnight is not part of today');
  assert.equal((await request('GET')).data.previousCount, 0, 'Future dates are not previous days');
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'today' })).data.count, 0);
  source.status = 'OPEN'; sourceUsage.attempts = 200;
  jobs = [
    { ...base, id: 'old-quota', createdAt: new Date(midnight.getTime() - 1), lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff },
    { ...base, id: 'today-quota', createdAt: midnight, lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff },
  ];
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'today' })).data.count, 1);
  assert.equal(jobs[0].senderPhoneId, null);
  assert.equal(jobs[0].nextAttemptAt, quotaBackoff, 'Today-only does not clear quota sleep on previous days');
  assert.equal(jobs[1].senderPhoneId, targetId);
  assert.ok(jobs[1].nextAttemptAt <= new Date(), 'Selected quota backlog wakes normally');
  // A limited transfer must bound both update paths together and preserve the
  // original sender/backoff of every row outside the selected oldest-first set.
  jobs = [
    { ...base, id: 'newest', createdAt: new Date(midnight.getTime() + 2), lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff },
    { ...base, id: 'oldest', createdAt: new Date(midnight.getTime() - 1), lastError: null },
    { ...base, id: 'tie-b', createdAt: midnight, lastError: 'DEVICE_THROTTLED', nextAttemptAt: quotaBackoff },
    { ...base, id: 'tie-a', createdAt: midnight, lastError: 'DEVICE_DAILY_LIMIT', nextAttemptAt: quotaBackoff },
  ];
  usage = { attempts: 198, failures: 0 };
  const untouched = JSON.stringify([jobs[0], jobs[2]]);
  senderLease = { phoneId: sourceId, nextSendAt: quotaBackoff, leaseUntil: null };
  assert.equal((await request('GET')).data.options[0].remaining, 2);
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'all' })).data.count, 2);
  assert.equal(jobs[1].senderPhoneId, targetId, 'Oldest eligible job moves first');
  assert.equal(jobs[3].senderPhoneId, targetId, 'Equal timestamps use stable ID ordering');
  assert.ok(jobs[3].nextAttemptAt <= new Date(), 'Selected quota sleep is cleared');
  assert.equal(JSON.stringify([jobs[0], jobs[2]]), untouched, 'Excess jobs retain sender, errors and backoffs');
  assert.ok(senderLease.nextSendAt <= new Date());

  jobs = [
    { ...base, id: 'old', createdAt: new Date(midnight.getTime() - 1) },
    { ...base, id: 'today-a', createdAt: midnight },
    { ...base, id: 'today-b', createdAt: midnight },
  ];
  usage.attempts = 199;
  assert.equal((await request('POST', { targetPhoneId: targetId, scope: 'today' })).data.count, 1);
  assert.equal(jobs[0].senderPhoneId, null, 'Quota cap still respects today-only scope');
  assert.equal(jobs[1].senderPhoneId, targetId);
  assert.equal(jobs[2].senderPhoneId, null);

  for (const quotaPolicy of [
    { useGlobalQuota: false, dailyLimit: 11 },
    { useGlobalQuota: true, warmupStartedAt: now },
    { useGlobalQuota: true, quotaReset: { mode: 'after-full', hours: 24 } },
  ]) {
    jobs = Array.from({ length: 3 }, (_, i) => ({ ...base, id: `quota-${i}` }));
    policy = quotaPolicy;
    usage = { attempts: quotaPolicy.warmupStartedAt ? 24 : 10, failures: 0 };
    window = quotaPolicy.quotaReset ? { attempts: 199, startedAt: now, lastAttemptAt: now, reachedAt: null } : null;
    assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 1, 'Cap uses custom, warmup and current-cycle remaining quota');
    assert.equal(jobs.filter(job => job.senderPhoneId === null).length, 2);
  }
  policy = null; window = null;
  jobs = [{ ...base }];
  usage.attempts = 198;
  beforeTransaction = () => { usage.attempts = 200; };
  assert.equal((await request('POST', { targetPhoneId: targetId })).code, 409, 'Save rechecks quota inside the transaction');
  assert.equal(jobs[0].senderPhoneId, null);
  beforeTransaction = () => {};
  usage.attempts = 199;
  jobs = [{ ...base, id: 'claimed' }, { ...base, id: 'untouched' }];
  beforeUpdate = () => { jobs[0].status = 'PROCESSING'; };
  assert.equal((await request('POST', { targetPhoneId: targetId })).data.count, 0, 'Concurrent worker claim is not overwritten');
  assert.ok(jobs.every(job => job.senderPhoneId === null), 'No unselected job is used to refill a raced selection');
  beforeUpdate = () => {};
  console.log('MANUAL_REASSIGNMENT_OK: bounded remaining quota, oldest-first selection, excess untouched, current quota recheck, scope, safety exclusions, routing and worker races.');
})().catch(error => { console.error(error); process.exitCode = 1; });
