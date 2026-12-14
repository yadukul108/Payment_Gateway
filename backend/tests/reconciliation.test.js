// Integration tests for the reconciliation pipeline: handler outcomes, queue
// deduplication and retries, the sweep, and recovery from a SIGKILLed worker.
// Needs MongoDB (MONGO_URI) and Redis. Uses a separate database and a
// per-run queue name, never your dev data or queue.
//
//   npm run test:reconciliation

import "dotenv/config";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

import Customer from "../models/customer.model.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import PaymentEvent from "../models/paymentsEvents.model.js";
import { setRazorpayClient } from "../config/razorpay.js";
import { closeRedisConnection } from "../config/redis.js";
import { reconcilePayment } from "../services/reconciliationHandler.js";
import { enqueueStalePayments } from "../services/reconciliationSweep.js";
import {
  getReconciliationQueue,
  closeReconciliationQueue,
  queuePaymentReconciliation,
  createReconciliationWorker,
} from "../services/reconciliationQueue.js";

const TEST_DB = process.env.TEST_MONGO_DB || "payment_gateway_test";
const QUEUE = `test-reconciliation-${process.pid}`;
const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Read lazily by the queue module, so setting them here is early enough.
process.env.RECONCILIATION_QUEUE_NAME = QUEUE;
process.env.RECONCILIATION_BACKOFF_MS = "50";
process.env.RECONCILIATION_GATEWAY = "razorpay"; // real code path, stubbed client

let customer;
let counter = 0;
const gateway = new Map(); // gateway_order_id -> attempts[] | { error }
let fetchCalls = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const makePayment = async ({ amount = 250, status = "created", gatewayPaymentId = null } = {}) => {
  counter += 1;
  const order = await Order.create({ customer_id: customer._id, total_amt: amount, status: "processing" });
  const payment = await Payment.create({
    order_id: order._id,
    customer_id: customer._id,
    gateway_order_id: `order_rc${Date.now()}x${counter}`,
    amount,
    status,
    gateway_payment_id: gatewayPaymentId,
  });
  return { order, payment };
};

const attempt = (payment, id, status, amount = Math.round(payment.amount * 100), createdAt = 0) =>
  ({ id, entity: "payment", order_id: payment.gateway_order_id, amount, status, created_at: createdAt });

const countEvents = (payment, event_type) => PaymentEvent.countDocuments({ payment_id: payment._id, event_type });

const startWorkerProcess = async (env) => {
  // node --test sets NODE_TEST_CONTEXT for subprocesses, which would make the
  // worker behave like a test file. It must run as a normal process.
  const { NODE_TEST_CONTEXT, ...parentEnv } = process.env;
  const child = spawn(process.execPath, ["worker.js"], {
    cwd: BACKEND_DIR,
    env: {
      ...parentEnv,
      MONGO_DB_NAME: TEST_DB,
      RECONCILIATION_QUEUE_NAME: QUEUE,
      RECONCILIATION_GATEWAY: "simulated",
      SIM_GATEWAY_LATENCY_JITTER_MS: "0",
      SIM_GATEWAY_FAILURE_RATE: "0",
      RECONCILIATION_SWEEP: "off",
      WORKER_CONCURRENCY: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  await waitFor(() => output.includes("Reconciliation worker ready") || child.exitCode !== null, 15000, "worker ready");
  if (child.exitCode !== null) throw new Error(`worker exited early (code ${child.exitCode}):\n${output}`);
  return child;
};

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { dbName: TEST_DB });
  assert.equal(mongoose.connection.name, TEST_DB, "refusing to run against a non-test database");
  await Promise.all([Order.init(), Payment.init(), PaymentEvent.init()]);
  await Promise.all([Customer, Order, Payment, PaymentEvent].map((m) => m.deleteMany({})));
  customer = await Customer.create({ name: "Reconcile Test", email: `rc-${Date.now()}@example.com` });

  setRazorpayClient({
    orders: {
      fetchPayments: async (orderId) => {
        fetchCalls += 1;
        const entry = gateway.get(orderId) ?? [];
        if (typeof entry === "function") return entry();
        return { entity: "collection", count: entry.length, items: entry };
      },
    },
  });
});

beforeEach(async () => {
  gateway.clear();
  fetchCalls = 0;
  await getReconciliationQueue().obliterate({ force: true });
});

after(async () => {
  setRazorpayClient(null);
  await getReconciliationQueue().obliterate({ force: true }).catch(() => {});
  await closeReconciliationQueue();
  await closeRedisConnection();
  await mongoose.disconnect();
});

/* -------------------------------- handler -------------------------------- */

test("a payment captured on Razorpay but missed locally is captured and the order paid", async () => {
  const ctx = await makePayment();
  gateway.set(ctx.payment.gateway_order_id, [attempt(ctx.payment, "pay_RC1", "captured")]);

  const result = await reconcilePayment(ctx.payment._id);

  assert.equal(result.changed, true);
  const payment = await Payment.findById(ctx.payment._id);
  assert.equal(payment.status, "captured");
  assert.equal(payment.gateway_payment_id, "pay_RC1");
  assert.equal(payment.reconciliation_status, "succeeded");
  assert.equal((await Order.findById(ctx.order._id)).payment_status, "paid");
  assert.equal(await countEvents(payment, "captured"), 1);
});

test("a failed attempt followed by a captured one reconciles to the captured attempt", async () => {
  const ctx = await makePayment();
  gateway.set(ctx.payment.gateway_order_id, [
    attempt(ctx.payment, "pay_RA1", "failed", undefined, 1),
    attempt(ctx.payment, "pay_RA2", "captured", undefined, 2),
  ]);
  await reconcilePayment(ctx.payment._id);
  const payment = await Payment.findById(ctx.payment._id);
  assert.equal(payment.status, "captured");
  assert.equal(payment.gateway_payment_id, "pay_RA2");
});

test("no payment attempts means nothing to change", async () => {
  const ctx = await makePayment();
  const result = await reconcilePayment(ctx.payment._id);
  assert.equal(result.changed, false);
  const payment = await Payment.findById(ctx.payment._id);
  assert.equal(payment.status, "created");
  assert.equal(payment.reconciliation_status, "succeeded");
});

test("transient gateway errors are retryable; client errors are not", async () => {
  const ctx = await makePayment();

  gateway.set(ctx.payment.gateway_order_id, () => { throw { statusCode: 503, error: { description: "Service unavailable" } }; });
  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "GatewayError" && e.retryable === true);
  assert.equal((await Payment.findById(ctx.payment._id)).reconciliation_status, "pending");

  gateway.set(ctx.payment.gateway_order_id, () => { throw new Error("socket hang up"); }); // network error, no status
  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "GatewayError" && e.retryable === true);

  gateway.set(ctx.payment.gateway_order_id, () => { throw { statusCode: 400, error: { description: "The id provided does not exist" } }; });
  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "UnrecoverableError");
  assert.equal((await Payment.findById(ctx.payment._id)).reconciliation_status, "failed");
});

test("a real discrepancy fails without retries and is recorded once", async () => {
  // We think it's captured; Razorpay says the only attempt failed.
  const ctx = await makePayment({ status: "captured", gatewayPaymentId: "pay_DX1" });
  gateway.set(ctx.payment.gateway_order_id, [attempt(ctx.payment, "pay_DX1", "failed")]);

  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "UnrecoverableError");
  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "UnrecoverableError");

  const payment = await Payment.findById(ctx.payment._id);
  assert.equal(payment.status, "captured", "reconciliation never silently downgrades a capture");
  assert.equal(payment.reconciliation_status, "failed");
  assert.match(payment.last_reconciliation_error, /Razorpay reports failed/);
  assert.equal(await countEvents(payment, "reconciliation_failed"), 1);
});

test("an amount mismatch is a discrepancy", async () => {
  const ctx = await makePayment({ amount: 250 });
  gateway.set(ctx.payment.gateway_order_id, [attempt(ctx.payment, "pay_AM1", "captured", 100)]);
  await assert.rejects(reconcilePayment(ctx.payment._id), (e) => e.name === "UnrecoverableError");
  assert.equal((await Payment.findById(ctx.payment._id)).status, "created");
});

/* --------------------------------- queue --------------------------------- */

test("enqueueing the same payment while its job is pending adds one job", async () => {
  const { payment } = await makePayment();
  for (let i = 0; i < 5; i++) await queuePaymentReconciliation(payment._id.toString());
  assert.equal(await getReconciliationQueue().getWaitingCount(), 1);
});

test("a payment whose job failed permanently can be enqueued again", async () => {
  // Regression: with a fixed jobId and removeOnFail:false, BullMQ silently
  // ignored every later enqueue for this payment.
  const { payment } = await makePayment();
  gateway.set(payment.gateway_order_id, () => { throw { statusCode: 400, error: { description: "bad id" } }; });

  const worker = createReconciliationWorker((job) => reconcilePayment(job.data.paymentId));
  const failed = once(worker, "failed");
  const first = await queuePaymentReconciliation(payment._id.toString());
  await failed;
  await worker.close();

  assert.equal(await (await getReconciliationQueue().getJob(first.id)).getState(), "failed");
  assert.equal(fetchCalls, 1, "a permanent error is not retried");

  const second = await queuePaymentReconciliation(payment._id.toString());
  assert.notEqual(second.id, first.id);
  assert.equal(await getReconciliationQueue().getWaitingCount(), 1);
});

test("transient failures are retried with backoff until the job succeeds", async () => {
  const ctx = await makePayment();
  let calls = 0;
  gateway.set(ctx.payment.gateway_order_id, () => {
    calls += 1;
    if (calls <= 2) throw { statusCode: 503, error: { description: "Gateway timeout" } };
    return { items: [attempt(ctx.payment, "pay_RT1", "captured")] };
  });

  const worker = createReconciliationWorker((job) => reconcilePayment(job.data.paymentId));
  const completed = once(worker, "completed");
  await queuePaymentReconciliation(ctx.payment._id.toString());
  await completed;
  await worker.close();

  assert.equal(calls, 3);
  assert.equal((await Payment.findById(ctx.payment._id)).status, "captured");
  assert.equal(await countEvents(ctx.payment, "captured"), 1);
});

test("the sweep enqueues only unsettled payments inside the time window", async () => {
  await Payment.deleteMany({});
  const now = Date.now();
  const minutes = (m) => new Date(now - m * 60 * 1000);
  const base = { customer_id: customer._id, amount: 100 };
  const docs = {
    staleCreated: { status: "created", created_at: minutes(10), last_reconciled_at: null },
    staleAuthorized: { status: "authorized", created_at: minutes(30), last_reconciled_at: null },
    staleFailed: { status: "failed", created_at: minutes(60), last_reconciled_at: minutes(20) },
    tooNew: { status: "created", created_at: minutes(1), last_reconciled_at: null },
    tooOld: { status: "created", created_at: minutes(48 * 60), last_reconciled_at: null },
    captured: { status: "captured", created_at: minutes(10), last_reconciled_at: null },
    justChecked: { status: "created", created_at: minutes(10), last_reconciled_at: minutes(1) },
  };
  const ids = {};
  for (const [name, fields] of Object.entries(docs)) {
    const _id = new mongoose.Types.ObjectId();
    ids[name] = _id.toString();
    // Bypass Mongoose timestamps so created_at can be set in the past.
    await Payment.collection.insertOne({
      _id, ...base, ...fields,
      order_id: new mongoose.Types.ObjectId(), // one open payment per order (unique index)
      gateway_order_id: `order_sw_${name}_${now}`,
    });
  }

  const enqueued = await enqueueStalePayments({ now });

  const waiting = await getReconciliationQueue().getWaiting();
  const queued = new Set(waiting.map((j) => j.data.paymentId));
  assert.equal(enqueued, 3);
  assert.deepEqual(queued, new Set([ids.staleCreated, ids.staleAuthorized, ids.staleFailed]));
});

/* ---------------------------- crash recovery ----------------------------- */

test("a job running on a SIGKILLed worker process is recovered by another worker, once", async (t) => {
  const ctx = await makePayment();
  const stallEnv = { WORKER_LOCK_DURATION_MS: "2000", WORKER_STALLED_INTERVAL_MS: "1000" };

  // Worker A takes the job and sits in a 6s gateway call.
  const workerA = await startWorkerProcess({ ...stallEnv, SIM_GATEWAY_LATENCY_MS: "6000" });
  const job = await queuePaymentReconciliation(ctx.payment._id.toString());
  await waitFor(async () => (await getReconciliationQueue().getActiveCount()) === 1, 10000, "job active on worker A");

  // kill -9: no graceful shutdown, the lock is simply never renewed again.
  workerA.kill("SIGKILL");
  await once(workerA, "exit");
  const killedAt = Date.now();

  const workerB = await startWorkerProcess({ ...stallEnv, SIM_GATEWAY_LATENCY_MS: "100" });
  try {
    // The handler writes "succeeded" just before BullMQ marks the job completed, so wait for both.
    await waitFor(async () => (await Payment.findById(ctx.payment._id)).reconciliation_status === "succeeded" &&
      (await (await getReconciliationQueue().getJob(job.id)).getState()) === "completed",
      30000, "job completed by worker B");
    t.diagnostic(`recovered ${Date.now() - killedAt} ms after SIGKILL`);
    const payment = await Payment.findById(ctx.payment._id);
    assert.equal(payment.status, "captured");
    assert.equal((await Order.findById(ctx.order._id)).payment_status, "paid");
    assert.equal(await countEvents(payment, "captured"), 1, "processed to completion exactly once");
  } finally {
    workerB.kill("SIGKILL");
    await once(workerB, "exit").catch(() => {});
  }
});
