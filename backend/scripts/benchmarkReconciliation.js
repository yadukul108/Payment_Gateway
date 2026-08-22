import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import connectDB from "../config/db.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import Customer from "../models/customer.model.js";
import { createReconciliationWorker, getReconciliationQueue, queuePaymentReconciliation } from "../services/reconciliationQueue.js";

dotenv.config();

const metrics = {
  workers: Number(process.env.BENCH_WORKERS || 1),
  jobsToSubmit: Number(process.env.BENCH_JOBS || 100),
};

const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
};

const resetBenchmarkData = async () => {
  await Payment.deleteMany({});
  await Order.deleteMany({});
  await Customer.deleteMany({});
  const queue = getReconciliationQueue();
  await queue.obliterate({ force: true });
};

const runBench = async () => {
  await connectDB();
  await resetBenchmarkData();

  const workers = [];
  const jobStats = {
    enqueued: 0,
    completed: 0,
    failed: 0,
    retried: 0,
    endToEndLatency: [],
    waitingLatency: [],
    processingLatency: [],
  };

  const startedAt = Date.now();

  for (let i = 0; i < metrics.workers; i++) {
    const worker = createReconciliationWorker(async (job) => {
      const { paymentId, enqueuedAt } = job.data;
      const payment = await Payment.findById(paymentId);
      if (!payment) {
        throw new Error(`Missing payment ${paymentId}`);
      }

      const now = Date.now();
      const waitingLatency = now - enqueuedAt;
      const processingStart = now;

      payment.reconciliation_status = "succeeded";
      payment.last_reconciled_at = new Date();
      payment.status = "captured";
      await payment.save();

      const processingLatency = Date.now() - processingStart;
      jobStats.completed += 1;
      jobStats.waitingLatency.push(waitingLatency);
      jobStats.processingLatency.push(processingLatency);
      jobStats.endToEndLatency.push(Date.now() - enqueuedAt);
      return { ok: true, paymentId };
    }, { concurrency: 1 });
    workers.push(worker);
  }

  for (let i = 0; i < metrics.jobsToSubmit; i++) {
    const email = `bench-${metrics.workers}-${i}-${Date.now()}@example.com`;
    const customer = await Customer.create({ name: `Bench ${i}`, email });
    const order = await Order.create({
      customer_id: customer._id,
      total_amt: 100 + i,
      status: "processing",
      payment_status: "pending",
    });
    const payment = await Payment.create({
      order_id: order._id,
      customer_id: customer._id,
      gateway_order_id: `bench-${metrics.workers}-${i}`,
      amount: order.total_amt,
      status: "created",
      reconciliation_status: "pending",
    });

    const enqueuedAt = Date.now();
    await queuePaymentReconciliation(payment._id.toString(), {
      dedupeKey: `bench-${metrics.workers}-${i}`,
    }, { enforceDelays: false });
    jobStats.enqueued += 1;
  }

  while (jobStats.completed < metrics.jobsToSubmit) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const queue = getReconciliationQueue();
  const summary = {
    workers: metrics.workers,
    jobsSubmitted: metrics.jobsToSubmit,
    jobsAddedPerSecond: Number(((metrics.jobsToSubmit / (Date.now() - startedAt)) * 1000).toFixed(2)),
    jobsProcessedPerSecond: Number(((jobStats.completed / (Date.now() - startedAt)) * 1000).toFixed(2)),
    jobsCompleted: jobStats.completed,
    jobsFailed: jobStats.failed,
    jobsRetried: jobStats.retried,
    queueWaiting: await queue.getWaitingCount(),
    queueActive: await queue.getActiveCount(),
    queueDelayed: await queue.getDelayedCount(),
    p50EndToEndLatency: percentile(jobStats.endToEndLatency, 50),
    p95EndToEndLatency: percentile(jobStats.endToEndLatency, 95),
    p99EndToEndLatency: percentile(jobStats.endToEndLatency, 99),
    p50ProcessingLatency: percentile(jobStats.processingLatency, 50),
    p95ProcessingLatency: percentile(jobStats.processingLatency, 95),
    p99ProcessingLatency: percentile(jobStats.processingLatency, 99),
  };

  for (const worker of workers) {
    await worker.close();
  }

  const outputDir = path.join(process.cwd(), "benchmark-results");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, `benchmark-workers-${metrics.workers}-${metrics.jobsToSubmit}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
};

runBench().catch((error) => {
  console.error("BENCHMARK_ERROR", error);
  process.exit(1);
});
