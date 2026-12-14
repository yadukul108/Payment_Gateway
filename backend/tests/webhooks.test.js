// Integration tests for webhook + verify handling and the payment state machine.
// Needs MongoDB (MONGO_URI). Uses a separate database (TEST_MONGO_DB,
// default "payment_gateway_test") and test-only signing secrets.
//
//   npm run test:webhooks

import "dotenv/config";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import crypto from "node:crypto";
import mongoose from "mongoose";

import app from "../app.js";
import Customer from "../models/customer.model.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import PaymentEvent from "../models/paymentsEvents.model.js";
import { closeAppRedis } from "../config/redis.js";
import { setRazorpayClient } from "../config/razorpay.js";

const TEST_DB = process.env.TEST_MONGO_DB || "payment_gateway_test";
const WEBHOOK_SECRET = "test_webhook_secret";
const KEY_SECRET = "test_key_secret";

let server;
let baseUrl;
let customer;
let counter = 0;

// What the stubbed Razorpay API reports for each payment id.
const gatewayPayments = new Map();

const hmac = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest("hex");

const makePayment = async (amount = 499) => {
  counter += 1;
  const order = await Order.create({ customer_id: customer._id, total_amt: amount, status: "processing" });
  const payment = await Payment.create({
    order_id: order._id,
    customer_id: customer._id,
    gateway_order_id: `order_wh${Date.now()}x${counter}`,
    amount,
    status: "created",
  });
  return { order, payment };
};

const webhookBody = (event, payment, paymentId) => ({
  entity: "event",
  event,
  payload: {
    payment: {
      entity: {
        id: paymentId,
        entity: "payment",
        order_id: payment.gateway_order_id,
        amount: Math.round(payment.amount * 100),
        currency: "INR",
        status: event.split(".")[1],
      },
    },
  },
});

const sendWebhook = async (body, { eventId = crypto.randomUUID(), signature, raw } = {}) => {
  const rawBody = raw ?? JSON.stringify(body);
  const headers = { "Content-Type": "application/json", "X-Razorpay-Event-Id": eventId };
  const sig = signature === undefined ? hmac(WEBHOOK_SECRET, rawBody) : signature;
  if (sig !== null) headers["X-Razorpay-Signature"] = sig;
  const res = await fetch(`${baseUrl}/payments/webhook`, { method: "POST", headers, body: rawBody });
  return { status: res.status, body: await res.json() };
};

const sendVerify = async (payment, paymentId, { signature, body } = {}) => {
  const payload = body ?? {
    razorpay_order_id: payment.gateway_order_id,
    razorpay_payment_id: paymentId,
    razorpay_signature: signature ?? hmac(KEY_SECRET, `${payment.gateway_order_id}|${paymentId}`),
  };
  const res = await fetch(`${baseUrl}/payments/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
};

const reload = async ({ order, payment }) => ({
  order: await Order.findById(order._id),
  payment: await Payment.findById(payment._id),
});

const countEvents = (payment, event_type) => PaymentEvent.countDocuments({ payment_id: payment._id, event_type });

before(async () => {
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;

  await mongoose.connect(process.env.MONGO_URI, { dbName: TEST_DB });
  assert.equal(mongoose.connection.name, TEST_DB, "refusing to run against a non-test database");
  await Promise.all([Order.init(), Payment.init(), PaymentEvent.init()]);
  await Promise.all([Customer, Order, Payment, PaymentEvent].map((m) => m.deleteMany({})));

  setRazorpayClient({
    payments: {
      fetch: async (id) => {
        const p = gatewayPayments.get(id);
        if (!p) throw new Error(`stub: unknown payment ${id}`);
        return { id, entity: "payment", currency: "INR", ...p };
      },
    },
  });

  server = app.listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  customer = await Customer.create({ name: "Webhook Test", email: `wh-${Date.now()}@example.com` });
});

beforeEach(() => gatewayPayments.clear());

after(async () => {
  setRazorpayClient(null);
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await closeAppRedis();
  await mongoose.disconnect();
});

/* ------------------------------ signatures ------------------------------ */

test("a valid payment.captured webhook captures the payment and pays the order", async () => {
  const ctx = await makePayment();
  const res = await sendWebhook(webhookBody("payment.captured", ctx.payment, "pay_A1"));

  assert.equal(res.status, 200);
  assert.equal(res.body.applied, true);
  const { order, payment } = await reload(ctx);
  assert.equal(payment.status, "captured");
  assert.equal(payment.gateway_payment_id, "pay_A1");
  assert.equal(order.payment_status, "paid");
  assert.equal(order.status, "completed");
  assert.equal(await countEvents(payment, "webhook_received"), 1);
  assert.equal(await countEvents(payment, "captured"), 1);
});

test("missing, malformed, wrong or tampered signatures are rejected", async () => {
  const ctx = await makePayment();
  const body = webhookBody("payment.captured", ctx.payment, "pay_S1");
  const raw = JSON.stringify(body);

  assert.equal((await sendWebhook(body, { signature: null })).status, 400, "missing header");
  assert.equal((await sendWebhook(body, { signature: "not-hex" })).status, 400, "malformed");
  assert.equal((await sendWebhook(body, { signature: hmac("wrong_secret", raw) })).status, 400, "wrong secret");

  // Signed over the original bytes, then the amount is changed in transit.
  const tampered = raw.replace(`"amount":${Math.round(ctx.payment.amount * 100)}`, '"amount":1');
  assert.notEqual(tampered, raw);
  assert.equal((await sendWebhook(null, { raw: tampered, signature: hmac(WEBHOOK_SECRET, raw) })).status, 400, "tampered");

  // Same JSON, different bytes (whitespace): the signature is over bytes, so it must fail.
  const reformatted = JSON.stringify(body, null, 2);
  assert.equal((await sendWebhook(null, { raw: reformatted, signature: hmac(WEBHOOK_SECRET, raw) })).status, 400, "re-serialised");

  const { payment } = await reload(ctx);
  assert.equal(payment.status, "created", "nothing may change on a rejected webhook");
});

test("webhooks fail closed when the secret is not configured", async () => {
  const ctx = await makePayment();
  const body = webhookBody("payment.captured", ctx.payment, "pay_F1");
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  try {
    // An attacker who knows the server fell back to "" could sign with an empty key.
    const res = await sendWebhook(body, { signature: hmac("", JSON.stringify(body)) });
    assert.equal(res.status, 500);
  } finally {
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  }
  assert.equal((await reload(ctx)).payment.status, "created");
});

/* --------------------------- duplicate delivery -------------------------- */

test("a redelivered webhook is acknowledged but recorded and applied only once", async () => {
  const ctx = await makePayment();
  const body = webhookBody("payment.captured", ctx.payment, "pay_D1");
  const eventId = "evt_redelivered_1";

  const first = await sendWebhook(body, { eventId });
  const second = await sendWebhook(body, { eventId });
  const third = await sendWebhook(body, { eventId });

  assert.deepEqual([first.status, second.status, third.status], [200, 200, 200]);
  assert.equal(first.body.duplicate, false);
  assert.equal(second.body.duplicate, true);
  assert.equal(third.body.applied, false);
  assert.equal(await countEvents(ctx.payment, "webhook_received"), 1);
  assert.equal(await countEvents(ctx.payment, "captured"), 1);
});

/* ------------------------------ out of order ----------------------------- */

test("a late payment.failed or payment.authorized cannot regress a captured payment", async () => {
  const ctx = await makePayment();
  await sendWebhook(webhookBody("payment.captured", ctx.payment, "pay_O1"));

  const lateFailed = await sendWebhook(webhookBody("payment.failed", ctx.payment, "pay_O1"));
  const lateAuthorized = await sendWebhook(webhookBody("payment.authorized", ctx.payment, "pay_O1"));

  assert.equal(lateFailed.status, 200);
  assert.equal(lateFailed.body.applied, false);
  assert.equal(lateAuthorized.body.applied, false);

  const { order, payment } = await reload(ctx);
  assert.equal(payment.status, "captured");
  assert.equal(order.payment_status, "paid");
  assert.equal(await countEvents(payment, "webhook_received"), 3, "every delivery is still in the audit log");
  assert.equal(await countEvents(payment, "failed"), 0);
});

test("a failed attempt followed by a successful retry ends captured and paid", async () => {
  const ctx = await makePayment();

  await sendWebhook(webhookBody("payment.failed", ctx.payment, "pay_R1"));
  let state = await reload(ctx);
  assert.equal(state.payment.status, "failed");
  assert.equal(state.order.payment_status, "failed");

  await sendWebhook(webhookBody("payment.captured", ctx.payment, "pay_R2"));
  state = await reload(ctx);
  assert.equal(state.payment.status, "captured");
  assert.equal(state.payment.gateway_payment_id, "pay_R2");
  assert.equal(state.order.payment_status, "paid");
});

test("a late failure of an older attempt does not override a newer authorized attempt", async () => {
  const ctx = await makePayment();

  await sendWebhook(webhookBody("payment.authorized", ctx.payment, "pay_N2"));
  const stale = await sendWebhook(webhookBody("payment.failed", ctx.payment, "pay_N1"));

  assert.equal(stale.body.applied, false);
  const { order, payment } = await reload(ctx);
  assert.equal(payment.status, "authorized");
  assert.equal(payment.gateway_payment_id, "pay_N2");
  assert.equal(order.payment_status, "pending");
});

test("a redelivery repairs an order left unpaid by a crash after capture", async () => {
  const ctx = await makePayment();
  // Simulate a crash between capturing the payment and updating the order.
  await Payment.updateOne({ _id: ctx.payment._id }, { status: "captured", gateway_payment_id: "pay_H1" });

  const res = await sendWebhook(webhookBody("payment.captured", ctx.payment, "pay_H1"));
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, false, "payment was already captured");
  assert.equal((await reload(ctx)).order.payment_status, "paid", "order must be repaired anyway");
});

/* ------------------------------ verify + race ---------------------------- */

test("verify and webhook racing on one payment produce one capture and one event", async (t) => {
  const ctx = await makePayment();
  gatewayPayments.set("pay_X1", { order_id: ctx.payment.gateway_order_id, amount: 49900, status: "captured" });
  const body = webhookBody("payment.captured", ctx.payment, "pay_X1");

  const calls = [];
  for (let i = 0; i < 10; i++) {
    calls.push(sendVerify(ctx.payment, "pay_X1"));
    calls.push(sendWebhook(body, { eventId: "evt_race_1" })); // Razorpay redelivering one event
  }
  const responses = await Promise.all(calls);
  t.diagnostic(`statuses: ${JSON.stringify(responses.map((r) => r.status))}`);

  for (const r of responses) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(responses.filter((r) => r.body.applied === true).length <= 1, true);

  const { order, payment } = await reload(ctx);
  assert.equal(payment.status, "captured");
  assert.equal(order.payment_status, "paid");
  assert.equal(await countEvents(payment, "captured"), 1, "exactly one capture event");
  assert.equal(await countEvents(payment, "webhook_received"), 1, "one delivery recorded");
});

test("verify records 'authorized' when Razorpay hasn't captured yet; the webhook completes it", async () => {
  const ctx = await makePayment();
  gatewayPayments.set("pay_V1", { order_id: ctx.payment.gateway_order_id, amount: 49900, status: "authorized" });

  const verified = await sendVerify(ctx.payment, "pay_V1");
  assert.equal(verified.status, 200);
  assert.equal(verified.body.payment_status, "authorized");
  let state = await reload(ctx);
  assert.equal(state.payment.status, "authorized");
  assert.equal(state.order.payment_status, "pending", "not paid until capture is confirmed");

  await sendWebhook(webhookBody("payment.captured", ctx.payment, "pay_V1"));
  state = await reload(ctx);
  assert.equal(state.payment.status, "captured");
  assert.equal(state.order.payment_status, "paid");
});

test("verify rejects a bad signature, a NoSQL operator and a mismatched amount", async () => {
  const ctx = await makePayment();
  gatewayPayments.set("pay_B1", { order_id: ctx.payment.gateway_order_id, amount: 1, status: "captured" });

  const badSig = await sendVerify(ctx.payment, "pay_B1", { signature: hmac("wrong", "x") });
  assert.equal(badSig.status, 400);

  const injection = await sendVerify(ctx.payment, "pay_B1", {
    body: { razorpay_order_id: { $ne: null }, razorpay_payment_id: "pay_B1", razorpay_signature: hmac("", "[object Object]|pay_B1") },
  });
  assert.equal(injection.status, 400);

  const wrongAmount = await sendVerify(ctx.payment, "pay_B1");
  assert.equal(wrongAmount.status, 400, "Razorpay says 1 paise, the order is 49900");

  assert.equal((await reload(ctx)).payment.status, "created");
});
