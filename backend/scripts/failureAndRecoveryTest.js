import dotenv from "dotenv";
import connectDB from "../config/db.js";
import Customer from "../models/customer.model.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import { createReconciliationWorker, queuePaymentReconciliation, getReconciliationQueue } from "../services/reconciliationQueue.js";

dotenv.config();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runRetryTest = async () => {
  await connectDB();
  const customer = await Customer.create({ name: "Retry Test", email: `retry-${Date.now()}@example.com` });
  const order = await Order.create({ customer_id: customer._id, total_amt: 150, status: "processing", payment_status: "pending" });
  const payment = await Payment.create({ order_id: order._id, customer_id: customer._id, gateway_order_id: `retry-${Date.now()}`, amount: 150, status: "created" });

  process.env.RECONCILIATION_MOCK_FAILURES = "1";
  const worker = createReconciliationWorker(async (job) => {
    const { paymentId } = job.data;
    const paymentRecord = await Payment.findById(paymentId);
    if (!paymentRecord) throw new Error("missing");
    if (job.attemptsMade < 1) {
      throw new Error("Mock Razorpay outage");
    }
    paymentRecord.status = "captured";
    paymentRecord.reconciliation_status = "succeeded";
    await paymentRecord.save();
    return { ok: true, attempts: job.attemptsMade };
  }, { concurrency: 1 });

  const job = await queuePaymentReconciliation(payment._id.toString(), { dedupeKey: `retry-test-${payment._id}` });
  await sleep(5000);
  const queue = getReconciliationQueue();
  const finalJob = await queue.getJobState(job.id);
  const paymentAfter = await Payment.findById(payment._id);
  console.log(JSON.stringify({
    jobId: job.id,
    finalState: finalJob,
    paymentStatus: paymentAfter.status,
    reconciliationStatus: paymentAfter.reconciliation_status,
  }, null, 2));
  await worker.close();
};

const runWorkerCrashTest = async () => {
  await connectDB();
  const customer = await Customer.create({ name: "Crash Test", email: `crash-${Date.now()}@example.com` });
  const order = await Order.create({ customer_id: customer._id, total_amt: 200, status: "processing", payment_status: "pending" });
  const payment = await Payment.create({ order_id: order._id, customer_id: customer._id, gateway_order_id: `crash-${Date.now()}`, amount: 200, status: "created" });

  const worker1 = createReconciliationWorker(async (job) => {
    const paymentRecord = await Payment.findById(job.data.paymentId);
    if (!paymentRecord) throw new Error("missing");
    paymentRecord.status = "captured";
    paymentRecord.reconciliation_status = "succeeded";
    await paymentRecord.save();
    return { ok: true };
  }, { concurrency: 1 });

  await queuePaymentReconciliation(payment._id.toString(), { dedupeKey: `crash-test-${payment._id}` });
  await sleep(1500);
  await worker1.close();
  const worker2 = createReconciliationWorker(async (job) => {
    const paymentRecord = await Payment.findById(job.data.paymentId);
    if (!paymentRecord) throw new Error("missing");
    paymentRecord.status = "captured";
    paymentRecord.reconciliation_status = "succeeded";
    await paymentRecord.save();
    return { ok: true };
  }, { concurrency: 1 });
  await sleep(3000);
  const paymentAfter = await Payment.findById(payment._id);
  console.log(JSON.stringify({ recovered: paymentAfter.reconciliation_status === "succeeded", paymentStatus: paymentAfter.status }, null, 2));
  await worker2.close();
};

runRetryTest().then(() => runWorkerCrashTest()).catch((err) => { console.error(err); process.exit(1); });
