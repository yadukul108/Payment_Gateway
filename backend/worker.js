import "dotenv/config"; // first, so env vars exist before other modules load
import mongoose from "mongoose";
import connectDB from "./config/db.js";
import { closeRedisConnection } from "./config/redis.js";
import { reconcilePayment } from "./services/reconciliationHandler.js";
import { enqueueStalePayments } from "./services/reconciliationSweep.js";
import {
  createReconciliationWorker,
  ensureSweepScheduler,
  closeReconciliationQueue,
  SWEEP_JOB,
} from "./services/reconciliationQueue.js";

const processJob = async (job) => {
  if (job.name === SWEEP_JOB) {
    return { enqueued: await enqueueStalePayments() };
  }
  return reconcilePayment(job.data.paymentId);
};

const startWorker = async () => {
  await connectDB();
  const concurrency = Number(process.env.WORKER_CONCURRENCY || 1);
  const worker = createReconciliationWorker(processJob, { concurrency });

  // The sweep schedule lives in Redis, so starting it from every worker is safe.
  if (process.env.RECONCILIATION_SWEEP !== "off") {
    const everyMs = Number(process.env.RECONCILIATION_SCHEDULE_MS || 600000);
    await ensureSweepScheduler(everyMs);
    console.log(`Reconciliation sweep scheduled every ${everyMs} ms`);
  }

  const shutdown = async () => {
    await worker.close(); // waits for active jobs to finish
    await closeReconciliationQueue();
    await closeRedisConnection();
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await worker.waitUntilReady();
  console.log(`Reconciliation worker ready with concurrency=${concurrency} pid=${process.pid}`);
};

startWorker().catch((error) => {
  console.error("Worker failed to start:", error);
  process.exit(1);
});
