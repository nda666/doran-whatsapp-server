import * as fs from "fs";
import { join } from "path";

import {
  ConnectionState,
  DisconnectReason,
  WASocket,
} from "@whiskeysockets/baileys";

import { prisma } from "../../lib/prisma";
import { WaSockQrTimeout } from "../constant";
import makeWASocket, { deleteSession, getAllSession, reconnectLinkedWASocket, waitForAuthSave } from "../libs/makeWASocket";
import { emitDeviceEvent } from "../libs/socket";
import { recordPairingProgress } from "../libs/pairingState";
import { updateDevice } from "../deviceWebhook/events";
import { phoneMaintenance, retiredSockets } from "../libs/phoneMaintenance";
import { waRecovery } from "../libs/waRecoveryState";
import { acceptsPairingIdentity, rejectedPairings } from "../libs/pairingIdentity";
import { clearDatabaseAuth } from "../libs/waAuthState";
import { recordTrafficReconnect } from "../messaging/trafficGuard";

const reconnectAttempts = waRecovery.attempts;
const reconnectTimers = waRecovery.timers;

function describeSessionError(error: NonNullable<ConnectionState["lastDisconnect"]>["error"]) {
  const detail = error as (Error & {
    data?: { tag?: unknown; attrs?: { code?: unknown; reason?: unknown; class?: unknown }; code?: unknown; reason?: unknown };
  }) | undefined;
  const message = detail?.message;
  const source = message?.startsWith("Stream Errored (") ? "stream_error"
    : message === "Connection Failure" ? "connection_failure"
    : message?.startsWith("WebSocket Error (") ? "websocket_error" : "other";
  const tag = source === "stream_error" ? detail?.data?.tag : undefined;
  const attrs = source === "stream_error" ? detail?.data?.attrs
    : source === "connection_failure" ? detail?.data : undefined;
  const stanzaClass = source === "stream_error" ? detail?.data?.attrs?.class : undefined;
  const numericCode = (value: unknown) =>
    (typeof value === "string" || typeof value === "number") && /^\d{1,4}$/.test(String(value))
      ? Number(value) : undefined;
  // Baileys error messages, stacks and raw nodes can contain identifiers or auth data.
  return { source, tag: typeof tag === "string" && /^[a-z][a-z:-]{0,39}$/.test(tag) ? tag : undefined,
    protocolClass: typeof stanzaClass === "string" && ["status", "message", "receipt", "notification", "call"].includes(stanzaClass)
      ? stanzaClass : undefined,
    protocolCode: numericCode(attrs?.code), protocolReason: numericCode(attrs?.reason) };
}

export function stopReconnectTimers() {
  for (const timer of Array.from(reconnectTimers.values())) clearTimeout(timer);
  reconnectTimers.clear();
  reconnectAttempts.clear();
}

export default async function connectionUpdate(
  waSock: WASocket,
  userId: string,
  phoneId: string,
  update: Partial<ConnectionState>
) {
  if (phoneMaintenance.has(phoneId) || retiredSockets.has(waSock)) return;
  if (process.env.DORAN_SHUTTING_DOWN === "true") return;
  const current = getAllSession().get(phoneId);
  if (current && current !== waSock) return;
  if (waSock.user && !acceptsPairingIdentity(waSock)) {
    await rejectPairingIdentity(waSock, userId, phoneId);
    return;
  }
  // Baileys emits isNewLogin after successful QR pairing, before the required
  // socket restart. Ordinary reconnects and QR generation must not change it.
  if (update.isNewLogin) {
    const lastQrScanAt = new Date();
    try {
      await prisma.phone.update({ where: { id: phoneId }, data: { lastQrScanAt } });
      await emitDeviceEvent(phoneId, "qrScanned", { phoneId, lastQrScanAt: lastQrScanAt.toISOString() });
    } catch (error) {
      console.error("WA_QR_SCAN_PERSIST_FAILED", phoneId, error instanceof Error ? error.message : "Unknown error");
    }
  }
  const { connection, lastDisconnect } = update;
  const reportedStatus = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
  const phase = recordPairingProgress(phoneId, update);
  if (phase && phase !== "qr") await emitDeviceEvent(phoneId, "connectionState", {
    phoneId,
    connection: phase === "connected" ? "open" : phase === "error" ? "close" : "pairing",
    status: reportedStatus,
  });
  if (waSock.user) {
    await emitDeviceEvent(phoneId, "waUser", { phoneId, waUser: waSock.user });
  }

  if (update.qr) {
    await emitDeviceEvent(phoneId, "qr", {
      phoneId,
      qr: update.qr,
      timeout: WaSockQrTimeout,
    });
    // await prisma.phone.update({
    //   where: {
    //     id: phoneId,
    //   },
    //   data: {
    //     qrCode: update.qr,
    //   },
    // });
  }

  if (connection === "open" || connection === "close") {
    console.info("WA_CONNECTION_STATE", JSON.stringify({ phoneId, connection, status: reportedStatus }));
    // Device connectivity is independent of WhatsApp presence/showOnline.
    // Persist before notifying clients so their refetch sees the new state.
    const isOnline = connection === "open";
    let persisted = false;
    try {
      await prisma.$transaction(async tx => {
        if (isOnline) {
          const readyAt = new Date(Date.now() + 30_000);
          await tx.deviceSendPolicy.createMany({ data: [{ phoneId }], skipDuplicates: true });
          await tx.deviceSendPolicy.updateMany({ where: { phoneId, nextAllowedAt: { lt: readyAt } }, data: { nextAllowedAt: readyAt } });
        }
        // Only the transition from online starts a new offline period.
        // Failed reconnects must preserve the original time.
        if (!isOnline) await tx.phone.updateMany({
          where: { id: phoneId, isOnline: true },
          data: { isOnline: false, status: "CLOSE", lastOfflineAt: new Date() },
        });
        await tx.phone.update({ where: { id: phoneId }, data: { isOnline, status: isOnline ? "OPEN" : "CLOSE" } });
      });
      persisted = true;
    } catch (error) {
      // A database outage must not prevent transport recovery.
      console.error("WA_CONNECTION_PERSIST_FAILED", phoneId, error instanceof Error ? error.message : "Unknown error");
    }
    if (getAllSession().get(phoneId) && getAllSession().get(phoneId) !== waSock) return;
    if (persisted) await emitDeviceEvent(phoneId, "isOnline", { phoneId, isOnline });
  }
  if (connection === "open") {
    const previous = waRecovery.disconnects?.get(phoneId);
    if (previous && previous.code === DisconnectReason.badSession) {
      console.info("WA_SESSION_500_RECOVERED", JSON.stringify({ phoneId, offlineMs: Date.now() - previous.at }));
    }
    waRecovery.disconnects?.delete(phoneId);
    waRecovery.blocked.delete(phoneId);
    const health = waRecovery.sockets.get(waSock);
    if (health) {
      health.connected = true;
      health.connectedAt = Date.now();
    }
    reconnectAttempts.delete(phoneId);
    const pending = reconnectTimers.get(phoneId);
    if (pending) clearTimeout(pending);
    reconnectTimers.delete(phoneId);
    await recordTrafficReconnect(phoneId).catch(error => console.error("WA_TRAFFIC_RECONNECT_FAILED", phoneId, error instanceof Error ? error.message : "Unknown error"));
    const waUser = waSock.user;
    if (waUser) await prisma.$transaction(tx => updateDevice(tx, { id: phoneId, userId }, {
      number: waUser.id.split(":")[0].split("@")[0], account_name: waUser.name,
    }));
  }
  if (connection === "close") {
    const now = Date.now();
    const linked = !!waSock.authState?.creds.me?.id;
    const fault = reportedStatus === DisconnectReason.badSession ? describeSessionError(lastDisconnect?.error) : undefined;
    // An explicit conflict can arrive wrapped in a generic 500.
    const status = fault?.tag === "conflict" ? DisconnectReason.connectionReplaced : reportedStatus;
    const health = waRecovery.sockets.get(waSock);
    const closedAt = lastDisconnect?.date?.getTime() ?? now;
    const disabled = process.env.WHATSAPP_ENABLED === "false";
    const terminal = status === DisconnectReason.connectionReplaced ||
      status === DisconnectReason.forbidden || status === DisconnectReason.multideviceMismatch;
    waRecovery.disconnects?.set(phoneId, { code: status, at: now });
    if (fault) console.info("WA_SESSION_500", JSON.stringify({
      phoneId, status: reportedStatus, ...fault, linked, webVersion: health?.webVersion,
      socketAgeMs: health ? Math.max(0, closedAt - health.createdAt) : undefined,
      onlineMs: health?.connectedAt !== undefined ? Math.max(0, closedAt - health.connectedAt) : undefined,
      decision: disabled ? "disabled" : terminal ? "blocked" : linked ? "retry" : "unlinked",
    }));
    retiredSockets.add(waSock);
    deleteSession(phoneId);
    const pending = reconnectTimers.get(phoneId);
    if (pending) clearTimeout(pending);
    reconnectTimers.delete(phoneId);

    // reconnect if not logged out
    if (status === DisconnectReason.loggedOut) {
      waRecovery.blocked.add(phoneId);
      await waitForAuthSave(waSock).catch(() => {});
      await clearDatabaseAuth(phoneId);
      fs.rmSync(join(process.env.WHATSAPP_AUTH_FOLDER || "./storage/whatsapp-auth", `${userId}-${phoneId}`), {
        recursive: true,
        force: true,
      });
      reconnectAttempts.delete(phoneId);
      return;
    }
    if (disabled || terminal) {
      waRecovery.blocked.add(phoneId);
      return;
    }
    // Expired QR sessions need a user scan, not an endless background QR loop.
    if (!linked && status !== DisconnectReason.restartRequired) return;
    const attempts = (reconnectAttempts.get(phoneId) || 0) + 1;
    reconnectAttempts.set(phoneId, attempts);
    // Jitter keeps many numbers from reconnecting in lockstep after a shared outage.
    const delay = status === DisconnectReason.restartRequired ? 500
      : status === DisconnectReason.badSession
        ? Math.min(300_000, Math.round(15_000 * 2 ** Math.min(attempts - 1, 5) * (1 + Math.random() * 0.4)))
        : Math.round(Math.min(60_000, 2_000 * 2 ** Math.min(attempts - 1, 5)) * (1 + Math.random() * 0.4));
    if (fault) console.info("WA_SESSION_500_RETRY", JSON.stringify({ phoneId, attempts, delayMs: delay }));
    const timer = setTimeout(() => {
      waitForAuthSave(waSock).then(() => {
        if (reconnectTimers.get(phoneId) !== timer) return;
        reconnectTimers.delete(phoneId);
        if (process.env.WHATSAPP_ENABLED === "false") return;
        if (phoneMaintenance.has(phoneId) || waRecovery.blocked.has(phoneId) || process.env.DORAN_SHUTTING_DOWN === "true") return;
        return status === DisconnectReason.restartRequired
          ? makeWASocket(userId, phoneId)
          : reconnectLinkedWASocket(userId, phoneId);
      }).catch(error => {
        if (reconnectTimers.get(phoneId) === timer) reconnectTimers.delete(phoneId);
        console.error("WhatsApp reconnect failed:", phoneId, error.message);
      });
    }, delay);
    timer.unref();
    reconnectTimers.set(phoneId, timer);
  }
}

export async function rejectPairingIdentity(socket: WASocket, userId: string, phoneId: string) {
  if (retiredSockets.has(socket)) return;
  rejectedPairings.add(phoneId);
  retiredSockets.add(socket);
  waRecovery.blocked.add(phoneId);
  if (getAllSession().get(phoneId) === socket) deleteSession(phoneId);
  clearPhoneReconnect(phoneId);
  // Retire synchronously before any I/O; every outgoing send also checks identity.
  socket.end(new Error("SENDER_NUMBER_MISMATCH"));
  try {
    await prisma.$transaction(tx => updateDevice(tx, { id: phoneId, userId }, {
      active: 0, isOnline: false, status: "CLOSE", lastOfflineAt: new Date(),
    }, "device.active_changed"));
  } catch {
    console.error("WA_IDENTITY_REJECTION_PERSIST_FAILED", phoneId);
  }
  console.error("WA_PAIRING_NUMBER_MISMATCH", phoneId);
}

export function clearPhoneReconnect(phoneId: string) {
  const timer = reconnectTimers.get(phoneId);
  if (timer) clearTimeout(timer);
  reconnectTimers.delete(phoneId);
  reconnectAttempts.delete(phoneId);
}
