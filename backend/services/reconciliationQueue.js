import { Queue, Worker } from "bullmq";
import { getRedisConnection } from "../config/redis.js";

const DEFAULT_QUEUE_NAME = process.env.RECONCILIATION_QUEUE_NAME || "payment-reconciliation";

let queueInstance = null;

export const getReconciliationQueue = () => {
  if (!queueInstance) {
    queueInstance = new Queue(DEFAULT_QUEUE_NAME, {
      connection: getRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 86400, count: 5000 },
        attempts: Number(process.env.RECONCILIATION_MAX_ATTEMPTS || 5),
        backoff: {
          type: "exponential",
          delay: 2000,
        },
      },
    });
  }

  return queueInstance;
};

const normalizeJobId = (value) => String(value).replace(/[^a-zA-Z0-9_.-]/g, "-");

export const queuePaymentReconciliation = async (paymentId, { dedupeKey = null, delay = 0 } = {}) => {
  const queue = getReconciliationQueue();
  const jobName = "reconcile-payment";
  const jobId = normalizeJobId(dedupeKey || `${jobName}-${paymentId}`);

  const existing = await queue.getJob(jobId);
  if (existing && (existing.finished || existing.active || existing.waiting || existing.delayed)) {
    return existing;
  }

  return queue.add(jobName, { paymentId, enqueuedAt: Date.now() }, {
    jobId,
    delay,
    removeOnComplete: true,
    removeOnFail: false,
  });
};

export const createReconciliationWorker = (handler, options = {}) => {
  const connection = getRedisConnection();
  const worker = new Worker(DEFAULT_QUEUE_NAME, handler, {
    connection,
    concurrency: options.concurrency || 1,
    stalledInterval: 30000,
    maxStalledCount: 3,
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 },
  });

  worker.on("completed", (job) => {
    console.log(`Reconciliation job ${job.id} completed`);
  });

  worker.on("failed", (job, error) => {
    console.error(`Reconciliation job ${job?.id} failed:`, error.message);
  });

  return worker;
};
