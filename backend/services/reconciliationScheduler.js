import { queuePaymentReconciliation } from "./reconciliationQueue.js";
import Payment from "../models/payments.model.js";

let schedulerStarted = false;

export const startReconciliationScheduler = () => {
  if (schedulerStarted) return;

  const scheduleMs = Number(process.env.RECONCILIATION_SCHEDULE_MS || 600000);
  const staleAfterMs = Number(process.env.RECONCILIATION_STALE_AFTER_MS || 300000);

  const run = async () => {
    try {
      const staleBefore = new Date(Date.now() - staleAfterMs);
      const stalePayments = await Payment.find({
        status: { $ne: "captured" },
        created_at: { $lt: staleBefore },
      }).limit(1000);

      for (const payment of stalePayments) {
        await queuePaymentReconciliation(payment._id.toString(), {
          dedupeKey: `reconcile-payment:${payment._id.toString()}`,
        });
      }
    } catch (error) {
      console.error("Scheduled reconciliation failed:", error);
    }
  };

  setInterval(run, scheduleMs);
  schedulerStarted = true;
  console.log(`Reconciliation scheduler started every ${scheduleMs} ms`);
};

export const enqueueStalePayments = async () => {
  const staleAfterMs = Number(process.env.RECONCILIATION_STALE_AFTER_MS || 300000);
  const staleBefore = new Date(Date.now() - staleAfterMs);
  const stalePayments = await Payment.find({
    status: { $ne: "captured" },
    created_at: { $lt: staleBefore },
  }).limit(1000);

  for (const payment of stalePayments) {
    await queuePaymentReconciliation(payment._id.toString(), {
      dedupeKey: `reconcile-payment:${payment._id.toString()}`,
    });
  }

  return stalePayments.length;
};
