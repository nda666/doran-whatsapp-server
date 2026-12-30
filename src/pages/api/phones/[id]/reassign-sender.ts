import type { NextApiResponse } from "next";
import { z } from "zod";
import apiAuthMiddleware from "@/middleware/apiSuperAdminMiddleware";
import type { AuthNextApiRequest } from "@/types/global";
import { ownerScope } from "@/lib/access";
import { prisma } from "@/lib/prisma";
import { reassignmentWhere, replacementQuota, verifyReplacementRestriction } from "@/server/dispatch/reassignment";
import { senderNumber } from "@/server/dispatch/senderNumberMembership";
import { isTelegramDevice } from "@/lib/messagingChannel";
import { dispatchDateFilter } from "@/lib/dispatchDateFilter";
import { usageDay } from "@/server/messaging/safety";

async function handler(req: AuthNextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).end();
  }
  const source = await prisma.phone.findFirst({ where: { id: String(req.query.id), ...ownerScope(req.user!) } });
  if (!source) return res.status(404).json({ message: "Perangkat tidak ditemukan." });
  if (process.env.DISPATCH_QUEUE_ENABLED !== "true") return res.status(409).json({ message: "Antrean pengiriman belum aktif." });
  const today = usageDay();
  const todayRange = dispatchDateFilter(today, today);
  if (req.method === "GET") {
    const phones = await prisma.phone.findMany({ where: { userId: source.userId, id: { not: source.id }, active: 1 }, orderBy: [{ name: "asc" }, { id: "asc" }] });
    const options = [];
    for (const phone of phones) {
      if (isTelegramDevice(source) !== isTelegramDevice(phone)) continue;
      if (senderNumber(phone.number) && senderNumber(phone.number) === senderNumber(source.number)) continue;
      const quota = await replacementQuota(phone);
      if (quota) options.push({ id: phone.id, name: phone.name, number: phone.number, ...quota });
    }
    const where = await reassignmentWhere(source);
    const [count, todayCount, previousCount] = await Promise.all([
      prisma.waDispatch.count({ where }),
      prisma.waDispatch.count({ where: { ...where, createdAt: todayRange } }),
      prisma.waDispatch.count({ where: { ...where, createdAt: { lt: todayRange.gte } } }),
    ]);
    return res.json({ count, todayCount, previousCount, options });
  }
  const input = z.object({ targetPhoneId: z.string().uuid(), scope: z.enum(["today", "all"]).default("all") }).strict().safeParse(req.body);
  if (!input.success) return res.status(400).json({ message: "Pilih nomor pengganti dan cakupan pengalihan yang valid." });
  const target = await prisma.phone.findFirst({ where: { id: input.data.targetPhoneId, userId: source.userId } });
  if (!target || isTelegramDevice(source) !== isTelegramDevice(target) || target.id === source.id || (senderNumber(target.number) && senderNumber(target.number) === senderNumber(source.number))) {
    return res.status(400).json({ message: "Nomor pengganti harus berbeda dan berasal dari pemilik yang sama." });
  }
  // Conditional updates race safely with worker claims: processing rows and
  // rows whose assignment changed are never overwritten. Only the old sender's
  // quota sleep is cleared; message age and other backoffs remain unchanged.
  const where = await reassignmentWhere(source);
  if (input.data.scope === "today") where.createdAt = todayRange;
  // Ask the linked device outside the transaction so network latency never holds database locks.
  if (!await verifyReplacementRestriction(target)) {
    return res.status(409).json({ message: "Status pembatasan WA nomor pengganti belum dapat diverifikasi. Muat ulang daftar nomor." });
  }
  const data = { senderPhoneId: target.id, senderGroupId: null, lastError: null };
  await prisma.deviceSendPolicy.createMany({ data: [{ phoneId: target.id }], skipDuplicates: true });
  const count = await prisma.$transaction(async tx => {
    // Share the transport quota mutex so sends cannot consume quota between
    // this check and the bounded reassignment. Moving jobs does not consume quota.
    await tx.$queryRaw`SELECT phoneId FROM device_send_policies WHERE phoneId = ${target.id} FOR UPDATE`;
    if (!isTelegramDevice(target)) {
      // Serialize the assignment with restriction notifications persisted during save.
      const restrictions = await tx.$queryRaw<{ active: boolean | number }[]>`SELECT active FROM wa_restrictions WHERE phoneId = ${target.id} FOR UPDATE`;
      if (restrictions[0]?.active) return "restricted";
    }
    const quota = await replacementQuota(target, tx);
    if (!quota) return null;
    const selected = await tx.waDispatch.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: quota.remaining, select: { id: true } });
    if (!selected.length) return 0;
    // Keep the eligibility predicates when writing: a worker may have claimed
    // a selected row since the read. Never refill from outside this bounded set.
    const selectedWhere = { ...where, id: { in: selected.map(job => job.id) } };
    const quotaWhere = { ...selectedWhere, lastError: "DEVICE_DAILY_LIMIT" };
    const origins = await tx.waDispatch.findMany({ where: quotaWhere, distinct: ["phoneId"], select: { phoneId: true } });
    const quotaWaiting = await tx.waDispatch.updateMany({ where: quotaWhere,
      data: { ...data, nextAttemptAt: new Date() } });
    const remaining = await tx.waDispatch.updateMany({ where: selectedWhere, data });
    if (quotaWaiting.count) {
      // Polling still runs by origin phoneId even when the actual sender changes.
      // Wake idle origins from their quota sleep; never release an active lease.
      const now = new Date();
      await tx.waSenderLease.updateMany({ where: { phoneId: { in: origins.map(origin => origin.phoneId) },
        nextSendAt: { gt: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        data: { nextSendAt: now } });
    }
    return quotaWaiting.count + remaining.count;
  });
  if (count === "restricted") return res.status(409).json({ message: "Nomor pengganti sedang terkena pembatasan WhatsApp. Pilih nomor lain." });
  if (count === null) return res.status(409).json({ message: "Nomor pengganti sudah tidak tersedia, tidak sehat, atau kuotanya habis. Muat ulang daftar nomor." });
  return res.json({ count });
}
export default apiAuthMiddleware(handler);
