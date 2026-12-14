import Payment from "../models/payments.model.js";
import { queuePaymentReconciliationBulk } from "./reconciliationQueue.js";

const num = (name, fallback) => Number(process.env[name] ?? fallback);

/**
 * Find payments that should have settled by now and enqueue them.
 *
 * - Unsettled states only: created, authorized, and failed (a failed attempt
 *   can be followed by a successful one on the same Razorpay order).
 *   Captured and refunded are final.
 * - A time window: older than RECONCILIATION_STALE_AFTER_MS (give webhooks a
 *   chance first) and newer than RECONCILIATION_MAX_AGE_MS (abandoned
 *   checkouts stop being polled).
 * - Skip payments checked within the stale window.
 * - Walk in _id order in batches (no fixed limit that returns the same rows
 *   forever and starves newer ones), enqueue each batch with one addBulk.
 */
export const enqueueStalePayments = async ({ now = Date.now() } = {}) => {
  const staleAfterMs = num("RECONCILIATION_STALE_AFTER_MS", 5 * 60 * 1000);
  const maxAgeMs = num("RECONCILIATION_MAX_AGE_MS", 24 * 60 * 60 * 1000);
  const batchSize = num("RECONCILIATION_SWEEP_BATCH", 500);
  const maxPerSweep = num("RECONCILIATION_SWEEP_MAX", 5000);

  const staleBefore = new Date(now - staleAfterMs);
  const filter = {
    status: { $in: ["created", "authorized", "failed"] },
    created_at: { $lt: staleBefore, $gte: new Date(now - maxAgeMs) },
    $or: [{ last_reconciled_at: null }, { last_reconciled_at: { $lt: staleBefore } }],
  };

  let lastId = null;
  let total = 0;
  while (total < maxPerSweep) {
    const query = lastId ? { ...filter, _id: { $gt: lastId } } : filter;
    const batch = await Payment.find(query, { _id: 1 })
      .sort({ _id: 1 })
      .limit(Math.min(batchSize, maxPerSweep - total))
      .lean();
    if (batch.length === 0) break;

    await queuePaymentReconciliationBulk(batch.map((p) => p._id.toString()));
    total += batch.length;
    lastId = batch[batch.length - 1]._id;
  }
  return total;
};
