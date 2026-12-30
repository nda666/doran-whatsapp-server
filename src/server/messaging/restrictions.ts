import { QueryIds, ReachoutTimelockEnforcementType, XWAPaths, type ReachoutTimelockState, type WASocket } from "@whiskeysockets/baileys";
import { executeWMexQuery } from "@whiskeysockets/baileys/lib/Socket/mex.js";
import { prisma } from "../../lib/prisma";
import { WA_RESTRICTION_CHECK_INTERVAL_MS } from "../../lib/waRestrictionStatus";
import { retiredSockets } from "../libs/phoneMaintenance";
import { SendGuardError } from "./safety";

const shared = globalThis as typeof globalThis & { doranWaRestrictionChecks?: {
  checks: WeakMap<WASocket, Promise<void>>;
  verified: WeakMap<WASocket, number>;
  writes: Map<string, Promise<void>>;
  versions: Map<string, number>;
} };
const { checks, verified, writes, versions } = shared.doranWaRestrictionChecks ??= {
  checks: new WeakMap(), verified: new WeakMap(), writes: new Map(), versions: new Map(),
};

async function fetchRestriction(socket: WASocket): Promise<ReachoutTimelockState> {
  // Baileys coerces a missing is_active to false and emits it as a connection update.
  const state = await executeWMexQuery<{
    is_active?: unknown; time_enforcement_ends?: string | number; enforcement_type?: ReachoutTimelockEnforcementType;
  } | null>({}, QueryIds.REACHOUT_TIMELOCK, XWAPaths.xwa2_fetch_account_reachout_timelock,
    node => socket.query(node, 8_000), () => socket.generateMessageTag());
  if (typeof state?.is_active !== "boolean") throw new Error("WA_RESTRICTION_STATE_UNKNOWN");
  const endsAtSeconds = Number(state.time_enforcement_ends);
  return {
    isActive: state.is_active,
    enforcementType: state.enforcement_type ?? ReachoutTimelockEnforcementType.DEFAULT,
    timeEnforcementEnds: endsAtSeconds > 0 ? new Date(endsAtSeconds * 1000) : undefined,
  };
}
export function recordRestriction(phoneId: string, state: ReachoutTimelockState) {
  // Missing isActive is unknown, never evidence that an existing lock was lifted.
  if (typeof state.isActive !== "boolean") return Promise.resolve();
  versions.set(phoneId, (versions.get(phoneId) || 0) + 1);
  const endsAt = state.isActive && state.timeEnforcementEnds && Number.isFinite(new Date(state.timeEnforcementEnds).getTime()) ? new Date(state.timeEnforcementEnds) : null;
  const data = { active: state.isActive, reason: state.enforcementType || null, endsAt, checkedAt: new Date() };
  const write = (writes.get(phoneId) || Promise.resolve()).catch(() => {}).then(async () => {
    await prisma.waRestriction.upsert({ where: { phoneId }, create: { phoneId, ...data }, update: data });
  });
  writes.set(phoneId, write);
  return write;
}
export function refreshReachoutRestriction(phoneId: string, socket: WASocket) {
  const pending = checks.get(socket);
  if (pending) return pending;
  const check = (async () => {
    const version = versions.get(phoneId) || 0;
    const state = await fetchRestriction(socket);
    if (!socket.ws.isOpen || retiredSockets.has(socket)) throw new Error("WA_RESTRICTION_STATE_UNKNOWN");
    if ((versions.get(phoneId) || 0) === version) await recordRestriction(phoneId, state);
    else await writes.get(phoneId);
    verified.set(socket, Date.now());
  })().catch(error => {
    verified.delete(socket);
    throw error;
  }).finally(() => checks.delete(socket));
  checks.set(socket, check);
  return check;
}
export async function refreshRestrictions(phoneId: string, socket: WASocket) {
  await refreshReachoutRestriction(phoneId, socket);
  // Capacity information is diagnostic; its absence must not invent a limit.
  try {
    const cap = await socket.fetchNewChatMessageCap();
    if (cap && typeof cap === "object") await prisma.waRestriction.update({ where: { phoneId }, data: { newChatCap: JSON.parse(JSON.stringify(cap)) } });
  } catch { console.error("WA_CHAT_CAP_QUERY_FAILED", phoneId); }
}
export function hasRecentRestrictionCheck(socket: WASocket) {
  const checkedAt = verified.get(socket);
  return checkedAt !== undefined && Date.now() - checkedAt <= WA_RESTRICTION_CHECK_INTERVAL_MS;
}
export async function requireUnrestricted(phoneId: string, socket: WASocket) {
  if (!hasRecentRestrictionCheck(socket)) {
    try { await refreshReachoutRestriction(phoneId, socket); }
    catch { throw new SendGuardError("WA_RESTRICTION_UNKNOWN", new Date(Date.now() + 60_000)); }
  }
  try { await writes.get(phoneId); }
  catch { throw new SendGuardError("WA_RESTRICTION_UNKNOWN", new Date(Date.now() + 60_000)); }
  const state = await prisma.waRestriction.findUnique({ where: { phoneId } });
  if (state?.active) throw new SendGuardError("WA_ACCOUNT_RESTRICTED", new Date(Math.max(Date.now() + 60_000, state.endsAt?.getTime() || 0)));
}
