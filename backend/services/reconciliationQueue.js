import { Queue, Worker } from "bullmq";
import { getRedisConnection } from "../config/redis.js";

export const RECONCILE_JOB = "reconcile-payment";
export const SWEEP_JOB = "sweep-stale-payments";
const SWEEP_SCHEDULER_ID = "reconciliation-sweep";

const num = (name, fallback) => Number(process.env[name] ?? fallback);
const queueName = () => process.env.RECONCILIATION_QUEUE_NAME || "payment-reconciliation";

let queueInstance = null;

export const getReconciliationQueue = () => {
  if (!queueInstance) {
    queueInstance = new Queue(queueName(), {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: num("RECONCILIATION_MAX_ATTEMPTS", 5),
        // 2s, 4s, 8s, 16s... with up to 50% random jitter, so a gateway
        // outage doesn't make every job retry at the same instant.
        backoff: { type: "exponential", delay: num("RECONCILIATION_BACKOFF_MS", 2000), jitter: 0.5 },
        removeOnComplete: { age: 3600, count: num("RECONCILIATION_KEEP_COMPLETED", 1000) },
        // Failed jobs are kept for a week for inspection and alerting. They no
        // longer block re-enqueueing (see queuePaymentReconciliation).
        removeOnFail: { age: 7 * 24 * 3600, count: 10000 },
      },
    });
  }
  return queueInstance;
};

export const closeReconciliationQueue = async () => {
  if (queueInstance) {
    await queueInstance.close();
    queueInstance = null;
  }
};

/**
 * Deduplication, not a fixed jobId: while a job for this payment is waiting,
 * delayed or active, adding another is a no-op. Once it completes or fails,
 * the payment can be enqueued again.
 *
 * (The old version used jobId = payment id with removeOnFail: false. BullMQ
 * ignores an add whose jobId already exists in any state, so after one
 * permanent failure the payment could never be reconciled again.)
 */
const reconcileJob = (paymentId, delay = 0) => ({
  name: RECONCILE_JOB,
  data: { paymentId, enqueuedAt: Date.now() },
  opts: { deduplication: { id: `reconcile:${paymentId}` }, delay },
});

export const queuePaymentReconciliation = async (paymentId, { delay = 0 } = {}) => {
  const { name, data, opts } = reconcileJob(paymentId, delay);
  return getReconciliationQueue().add(name, data, opts);
};

export const queuePaymentReconciliationBulk = async (paymentIds) => {
  if (paymentIds.length === 0) return [];
  return getReconciliationQueue().addBulk(paymentIds.map((id) => reconcileJob(id)));
};

/**
 * One repeatable sweep job, owned by Redis rather than by any process. However
 * many API or worker processes call this, there is exactly one schedule, so
 * the sweep runs once per interval (the old setInterval ran once per API process).
 */
export const ensureSweepScheduler = async (everyMs) =>
  getReconciliationQueue().upsertJobScheduler(SWEEP_SCHEDULER_ID, { every: everyMs }, {
    name: SWEEP_JOB,
    data: {},
    opts: { attempts: 1 },
  });

export const createReconciliationWorker = (handler, options = {}) => {
  const worker = new Worker(queueName(), handler, {
    connection: getRedisConnection(),
    concurrency: options.concurrency || 1,
    // A worker holds a lock on each active job and renews it at half this
    // interval. If the process dies, the lock expires and the stalled-job
    // check hands the job to another worker (at-least-once delivery).
    lockDuration: num("WORKER_LOCK_DURATION_MS", 30000),
    stalledInterval: num("WORKER_STALLED_INTERVAL_MS", 30000),
    maxStalledCount: 2,
  });

  worker.on("failed", (job, error) => {
    const final = !job || job.attemptsMade >= (job.opts.attempts ?? 1) || error?.name === "UnrecoverableError";
    console.error(`Reconciliation job ${job?.id} ${final ? "failed permanently" : "will retry"}: ${error.message}`);
  });

  return worker;
};
