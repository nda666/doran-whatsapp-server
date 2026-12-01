import { BufferJSON, jidNormalizedUser } from "@whiskeysockets/baileys";
import type { WAMessage, WAMessageKey, WASocket, GroupMetadata } from "@whiskeysockets/baileys";
import { prisma } from "../../lib/prisma";
import { storageHash, sealWa, openWa } from "./waStorage";

const RETENTION_MS = 7 * 86400000;
const CLEANUP_BATCH_SIZE = 500;
const CLEANUP_BATCH_INTERVAL_MS = 10_000;
const CLEANUP_IDLE_INTERVAL_MS = 60 * 60_000;
const CLEANUP_ERROR_INTERVAL_MS = 60_000;
const shared = globalThis as typeof globalThis & { doranProtocolCleanupAfter?: number };
// A retry receipt's participant is the requesting device, not the outgoing author.
const hashKey = (key: WAMessageKey) => storageHash(JSON.stringify([jidNormalizedUser(key.remoteJid || ""), key.id, !!key.fromMe, key.fromMe ? "" : jidNormalizedUser(key.participant || "")]));
export async function storeProtocolMessage(phoneId: string, message: WAMessage) {
  if (!message.key.id || !message.key.remoteJid || !message.message) return;
  const keyHash = hashKey(message.key);
  const data = { value: sealWa(JSON.stringify(message.message, BufferJSON.replacer), `${phoneId}:message:${keyHash}`), expiresAt: new Date(Date.now() + RETENTION_MS) };
  await prisma.waProtocolMessage.upsert({ where: { phoneId_keyHash: { phoneId, keyHash } }, create: { phoneId, keyHash, ...data }, update: data });
  if (Date.now() < (shared.doranProtocolCleanupAfter ?? 0)) return;
  shared.doranProtocolCleanupAfter = Infinity;
  // Bound each transaction and give other database work time between batches.
  try {
    const { count } = await prisma.waProtocolMessage.deleteMany({
      where: { expiresAt: { lte: new Date() } },
      limit: CLEANUP_BATCH_SIZE,
    });
    const delay = count === CLEANUP_BATCH_SIZE ? CLEANUP_BATCH_INTERVAL_MS : CLEANUP_IDLE_INTERVAL_MS;
    shared.doranProtocolCleanupAfter = Date.now() + delay;
  } catch (error) {
    shared.doranProtocolCleanupAfter = Date.now() + CLEANUP_ERROR_INTERVAL_MS;
    console.error("WA_PROTOCOL_CLEANUP_FAILED", error instanceof Error ? error.name : "Unknown error");
  }
}
export async function getProtocolMessage(phoneId: string, key: WAMessageKey) {
  const keyHash = hashKey(key);
  const row = await prisma.waProtocolMessage.findUnique({ where: { phoneId_keyHash: { phoneId, keyHash } } });
  if (!row || row.expiresAt <= new Date()) return undefined;
  return JSON.parse(openWa(row.value, `${phoneId}:message:${keyHash}`), BufferJSON.reviver);
}
export function groupMetadataCache(getSocket: () => WASocket) {
  const values = new Map<string, { metadata: GroupMetadata; expires: number }>();
  const pending = new Map<string, Promise<GroupMetadata>>();
  return {
    invalidate: (jid: string) => values.delete(jid),
    get: async (jid: string) => {
      const cached = values.get(jid);
      if (cached && cached.expires > Date.now()) return cached.metadata;
      const existing = pending.get(jid);
      if (existing) return existing;
      const query = getSocket().groupMetadata(jid).then(metadata => {
        if (values.size >= 500) values.delete(values.keys().next().value!);
        values.set(jid, { metadata, expires: Date.now() + 300_000 });
        return metadata;
      }).finally(() => pending.delete(jid));
      pending.set(jid, query);
      return query;
    },
  };
}
