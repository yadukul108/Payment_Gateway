// Reconciliation throughput benchmark.
//
// Measures the real worker (worker.js, real handler, real MongoDB writes)
// draining a pre-loaded backlog, with the Razorpay call replaced by a
// simulated gateway that has latency and injected transient failures.
//
//   BENCH_WORKERS      worker processes                    (default 1)
//   BENCH_CONCURRENCY  jobs in flight per process           (default 5)
//   BENCH_JOBS         payments to reconcile                (default 3000)
//   BENCH_LATENCY_MS   simulated gateway latency            (default 100)
//   BENCH_JITTER_MS    + uniform random extra latency       (default 50)
//   BENCH_FAILURE_RATE fraction of gateway calls that fail  (default 0.1)
//   BENCH_BACKOFF_MS   first retry delay                    (default 500)
//   BENCH_KILL_ONE=1   SIGKILL one worker at 30% progress
//
// Uses its own database (BENCH_MONGO_DB, default "payment_gateway_bench")
// and a per-run queue. Writes benchmark-results/reconciliation-*.json.

import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

const num = (name, fallback) => Number(process.env[name] ?? fallback);
const cfg = {
  workers: num("BENCH_WORKERS", 1),
  concurrency: num("BENCH_CONCURRENCY", 5),
  jobs: num("BENCH_JOBS", 3000),
  latencyMs: num("BENCH_LATENCY_MS", 100),
  jitterMs: num("BENCH_JITTER_MS", 50),
  failureRate: num("BENCH_FAILURE_RATE", 0.1),
  backoffMs: num("BENCH_BACKOFF_MS", 500),
  killOne: process.env.BENCH_KILL_ONE === "1",
  lockDurationMs: 5000,
  stalledIntervalMs: 2000,
  db: process.env.BENCH_MONGO_DB || "payment_gateway_bench",
  timeoutMs: num("BENCH_TIMEOUT_MS", 10 * 60 * 1000),
};

const QUEUE = `bench-reconciliation-${process.pid}`;
// Read lazily by the queue module; job options are fixed when jobs are added.
process.env.RECONCILIATION_QUEUE_NAME = QUEUE;
process.env.RECONCILIATION_BACKOFF_MS = String(cfg.backoffMs);
process.env.RECONCILIATION_KEEP_COMPLETED = String(cfg.jobs + 100);

const { default: Customer } = await import("../models/customer.model.js");
const { default: Order } = await import("../models/orders.model.js");
const { default: Payment } = await import("../models/payments.model.js");
const { default: PaymentEvent } = await import("../models/paymentsEvents.model.js");
const { closeRedisConnection } = await import("../config/redis.js");
const { getReconciliationQueue, closeReconciliationQueue, queuePaymentReconciliationBulk } =
  await import("../services/reconciliationQueue.js");

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const percentile = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;

const spawnWorker = () => {
  const { NODE_TEST_CONTEXT, ...parentEnv } = process.env;
  const child = spawn(process.execPath, ["worker.js"], {
    cwd: BACKEND_DIR,
    env: {
      ...parentEnv,
      MONGO_DB_NAME: cfg.db,
      RECONCILIATION_QUEUE_NAME: QUEUE,
      RECONCILIATION_SWEEP: "off",
      RECONCILIATION_GATEWAY: "simulated",
      SIM_GATEWAY_LATENCY_MS: String(cfg.latencyMs),
      SIM_GATEWAY_LATENCY_JITTER_MS: String(cfg.jitterMs),
      SIM_GATEWAY_FAILURE_RATE: String(cfg.failureRate),
      WORKER_CONCURRENCY: String(cfg.concurrency),
      WORKER_LOCK_DURATION_MS: String(cfg.lockDurationMs),
      WORKER_STALLED_INTERVAL_MS: String(cfg.stalledIntervalMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.ready = new Promise((resolve, reject) => {
    let out = "";
    const onData = (d) => {
      out += d;
      if (out.includes("Reconciliation worker ready")) resolve();
    };
    child.stdout.on("data", onData); // keep draining so the pipe never blocks
    child.stderr.on("data", () => {});
    child.on("exit", (code) => reject(new Error(`worker exited (code ${code}) before ready:\n${out}`)));
  });
  return child;
};

const seed = async () => {
  await Promise.all([Customer, Order, Payment, PaymentEvent].map((m) => m.deleteMany({})));
  const customer = await Customer.create({ name: "Bench", email: `bench-${Date.now()}@example.com` });
  const createdAt = new Date(Date.now() - 60 * 60 * 1000);
  const orders = [];
  const payments = [];
  for (let i = 0; i < cfg.jobs; i++) {
    const orderId = new mongoose.Types.ObjectId();
    const amount = 100 + (i % 900);
    orders.push({ _id: orderId, customer_id: customer._id, total_amt: amount, items: [], status: "processing",
      payment_status: "pending", paid_at: null, created_at: createdAt });
    payments.push({ _id: new mongoose.Types.ObjectId(), order_id: orderId, customer_id: customer._id,
      gateway_order_id: `order_bench${i}`, gateway_payment_id: null, amount, status: "created",
      reconciliation_status: "pending", last_reconciled_at: null, last_reconciliation_error: null, created_at: createdAt });
  }
  await Order.collection.insertMany(orders);
  await Payment.collection.insertMany(payments);
  return payments.map((p) => p._id.toString());
};

const collectCompletedJobs = async (queue) => {
  const jobs = [];
  for (let start = 0; ; start += 1000) {
    const page = await queue.getCompleted(start, start + 999);
    jobs.push(...page);
    if (page.length < 1000) break;
  }
  return jobs;
};

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI, { dbName: cfg.db });
  if (mongoose.connection.name !== cfg.db) throw new Error("refusing to run against a non-benchmark database");
  await Promise.all([Order.init(), Payment.init(), PaymentEvent.init()]);

  const paymentIds = await seed();

  const queue = getReconciliationQueue();
  await queue.obliterate({ force: true });
  await queue.pause();
  for (let i = 0; i < paymentIds.length; i += 1000) {
    await queuePaymentReconciliationBulk(paymentIds.slice(i, i + 1000));
  }

  const workers = Array.from({ length: cfg.workers }, spawnWorker);
  await Promise.all(workers.map((w) => w.ready));

  const startedAt = Date.now();
  await queue.resume();

  let killedAt = null;
  let done = 0;
  let counts = {};
  while (done < cfg.jobs) {
    if (Date.now() - startedAt > cfg.timeoutMs) throw new Error(`timed out with ${done}/${cfg.jobs} jobs finished`);
    await sleep(100);
    counts = await queue.getJobCounts("completed", "failed");
    done = counts.completed + counts.failed;
    if (cfg.killOne && killedAt === null && counts.completed >= cfg.jobs * 0.3) {
      workers[0].kill("SIGKILL");
      killedAt = Date.now() - startedAt;
    }
  }
  const elapsedMs = Date.now() - startedAt;

  const jobs = await collectCompletedJobs(queue);
  const processing = jobs.map((j) => j.finishedOn - j.processedOn).sort((a, b) => a - b);
  const extraAttempts = jobs.reduce((sum, j) => sum + Math.max(0, (j.attemptsStarted ?? 1) - 1), 0);

  // Steady-state throughput: jobs finished between the 10% and 90% marks,
  // which excludes worker warm-up and the tail of jobs waiting on a retry delay.
  const finished = jobs.map((j) => j.finishedOn).sort((a, b) => a - b);
  const i10 = Math.floor(finished.length * 0.1);
  const i90 = Math.floor(finished.length * 0.9);
  const steadyStateJobsPerSecond = finished.length > 10 && finished[i90] > finished[i10]
    ? Number((((i90 - i10) / (finished[i90] - finished[i10])) * 1000).toFixed(1))
    : null;

  const failedJobDetails = (await queue.getFailed(0, 49)).map((j) => ({
    id: j.id,
    attemptsMade: j.attemptsMade,
    attemptsStarted: j.attemptsStarted,
    failedReason: j.failedReason,
  }));

  const dupAgg = await PaymentEvent.aggregate([
    { $match: { event_type: "captured" } },
    { $group: { _id: "$payment_id", n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $count: "c" },
  ]);
  const capturedPayments = await Payment.countDocuments({ status: "captured" });

  const result = {
    config: {
      workerProcesses: cfg.workers,
      concurrencyPerProcess: cfg.concurrency,
      totalSlots: cfg.workers * cfg.concurrency,
      jobs: cfg.jobs,
      gatewayLatencyMs: `${cfg.latencyMs}+U(0,${cfg.jitterMs})`,
      injectedFailureRate: cfg.failureRate,
      firstRetryDelayMs: cfg.backoffMs,
      maxAttempts: num("RECONCILIATION_MAX_ATTEMPTS", 5),
      killOneWorker: cfg.killOne,
    },
    environment: {
      cpu: os.cpus()[0]?.model?.trim(),
      logicalCpus: os.cpus().length,
      node: process.version,
      mongo: "local standalone",
      redis: "local (Docker)",
    },
    elapsedMs,
    jobsPerSecond: Number(((cfg.jobs / elapsedMs) * 1000).toFixed(1)),
    steadyStateJobsPerSecond,
    processingMs: { p50: percentile(processing, 50), p95: percentile(processing, 95), p99: percentile(processing, 99) },
    jobsCompleted: counts.completed,
    jobsFailed: counts.failed,
    failedJobDetails,
    completionRate: Number((counts.completed / cfg.jobs).toFixed(4)),
    jobsRetried: jobs.filter((j) => (j.attemptsStarted ?? 1) > 1).length,
    extraAttempts,
    stalledJobsRecovered: jobs.filter((j) => (j.stalledCounter ?? 0) > 0).length,
    workerKilledAtMs: killedAt,
    integrity: {
      paymentsCaptured: capturedPayments,
      ordersPaid: await Order.countDocuments({ payment_status: "paid" }),
      paymentsWithDuplicateCaptureEvents: dupAgg[0]?.c ?? 0,
    },
    measuredAt: new Date().toISOString(),
  };

  for (const w of workers) if (w.exitCode === null) w.kill("SIGKILL");
  await queue.obliterate({ force: true });
  await Promise.all([Customer, Order, Payment, PaymentEvent].map((m) => m.deleteMany({})));
  await closeReconciliationQueue();
  await closeRedisConnection();
  await mongoose.disconnect();

  const dir = path.join(BACKEND_DIR, "benchmark-results");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `reconciliation-w${cfg.workers}-c${cfg.concurrency}-n${cfg.jobs}${cfg.killOne ? "-kill" : ""}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
};

run().catch((error) => {
  console.error("BENCHMARK_ERROR", error);
  process.exit(1);
});
