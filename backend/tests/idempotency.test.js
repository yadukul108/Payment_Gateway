// Integration tests for idempotent order and payment creation.
// Needs MongoDB (MONGO_URI) and Redis running. Uses a separate database
// (TEST_MONGO_DB, default "payment_gateway_test"), never your dev data.
//
//   npm run test:idempotency

import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

import app from "../app.js";
import Customer from "../models/customer.model.js";
import Product from "../models/products.model.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import PaymentEvent from "../models/paymentsEvents.model.js";
import { getAppRedis, closeAppRedis } from "../config/redis.js";
import { setRazorpayClient } from "../config/razorpay.js";

const TEST_DB = process.env.TEST_MONGO_DB || "payment_gateway_test";
const CONCURRENT_ORDER_REQUESTS = 50;
const CONCURRENT_PAYMENT_REQUESTS = 20;

let server;
let baseUrl;
let redis;
let customer;
let product;

const post = async (path, body, idempotencyKey) => {
  const headers = { "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: await res.json() };
};

const orderBody = (quantity = 2) => ({
  customer_id: customer._id.toString(),
  products: [{ product_id: product._id.toString(), quantity }],
});

const countBy = (values) => values.reduce((acc, v) => ({ ...acc, [v]: (acc[v] || 0) + 1 }), {});

// Wait for "ready" without letting a connection-error event reject the wait
// (events.once rejects on "error"), so a down Redis gives a clear message.
const waitForRedis = (client, ms = 3000) => {
  if (client.status === "ready") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off("ready", onReady);
      reject(new Error(
        `Redis is not reachable at ${process.env.REDIS_HOST || "localhost"}:${process.env.REDIS_PORT || 6379}. ` +
        "Start it (e.g. `docker start payment-redis`) and re-run."));
    }, ms);
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    client.once("ready", onReady);
  });
};

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { dbName: TEST_DB });
  assert.equal(mongoose.connection.name, TEST_DB, "refusing to run against a non-test database");

  await Promise.all([Order.init(), Payment.init()]); // wait for the backstop indexes
  await Promise.all([Customer, Product, Order, Payment, PaymentEvent].map((m) => m.deleteMany({})));

  redis = getAppRedis();
  await waitForRedis(redis);

  server = app.listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  customer = await Customer.create({ name: "Idempotency Test", email: `idem-${Date.now()}@example.com` });
  product = await Product.create({ name: "Widget", amount: 250 });
});

after(async () => {
  setRazorpayClient(null);
  if (redis?.status === "ready" && customer) {
    const keys = await redis.keys(`idem:order:${customer._id}:*`);
    if (keys.length) await redis.del(keys);
  }
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await closeAppRedis();
  await mongoose.disconnect();
});

test(`${CONCURRENT_ORDER_REQUESTS} concurrent requests with one Idempotency-Key create exactly one order`, async (t) => {
  const key = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: CONCURRENT_ORDER_REQUESTS }, () => post("/orders", orderBody(), key)),
  );

  const statuses = countBy(responses.map((r) => r.status));
  t.diagnostic(`status codes: ${JSON.stringify(statuses)}`);

  const orders = await Order.find({ customer_id: customer._id, idempotency_key: key });
  assert.equal(orders.length, 1, "exactly one order must exist for the key");
  assert.equal(orders[0].items.length, 1);
  assert.equal(orders[0].total_amt, 500);

  for (const r of responses) {
    assert.ok([201, 409].includes(r.status), `unexpected status ${r.status}: ${JSON.stringify(r.body)}`);
  }
  const successes = responses.filter((r) => r.status === 201);
  assert.ok(successes.length >= 1);
  for (const r of successes) {
    assert.equal(r.body.order_id, orders[0]._id.toString(), "every 201 must point at the same order");
  }
});

test("a retry after completion replays the original response", async () => {
  const key = randomUUID();
  const first = await post("/orders", orderBody(), key);
  const retry = await post("/orders", orderBody(), key);

  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(retry.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(retry.body, first.body);
  assert.equal(await Order.countDocuments({ idempotency_key: key }), 1);
});

test("reusing a key with a different payload is rejected with 422", async () => {
  const key = randomUUID();
  const first = await post("/orders", orderBody(2), key);
  const different = await post("/orders", orderBody(5), key);

  assert.equal(first.status, 201);
  assert.equal(different.status, 422);
  assert.equal(await Order.countDocuments({ idempotency_key: key }), 1);
});

test("the MongoDB backstop prevents a duplicate when Redis loses the key", async () => {
  const key = randomUUID();
  const first = await post("/orders", orderBody(), key);
  assert.equal(first.status, 201);

  // Simulate a Redis failover that lost the key.
  await redis.del(`idem:order:${customer._id}:${key}`);

  const retry = await post("/orders", orderBody(), key);
  assert.equal(retry.status, 201);
  assert.equal(retry.body.order_id, first.body.order_id);
  assert.equal(retry.headers.get("idempotent-replayed"), "true");
  assert.equal(await Order.countDocuments({ idempotency_key: key }), 1);
});

test("a rejected request releases the key so a corrected retry succeeds", async () => {
  const key = randomUUID();
  const invalid = await post("/orders", orderBody(0), key);
  const corrected = await post("/orders", orderBody(1), key);

  assert.equal(invalid.status, 400);
  assert.equal(corrected.status, 201);
  assert.equal(await Order.countDocuments({ idempotency_key: key }), 1);
});

test(`${CONCURRENT_PAYMENT_REQUESTS} concurrent payment creations for one order call Razorpay once`, async (t) => {
  let razorpayCalls = 0;
  setRazorpayClient({
    orders: {
      create: async ({ amount, currency, receipt }) => {
        razorpayCalls += 1;
        await new Promise((r) => setTimeout(r, 50)); // simulated gateway latency
        return { id: `order_test_${razorpayCalls}`, entity: "order", amount, currency, receipt, status: "created" };
      },
    },
  });

  const order = await Order.create({ customer_id: customer._id, total_amt: 300, status: "processing" });
  const body = { order_id: order._id.toString() };

  const responses = await Promise.all(
    Array.from({ length: CONCURRENT_PAYMENT_REQUESTS }, () => post("/payments/create", body)),
  );
  t.diagnostic(`status codes: ${JSON.stringify(countBy(responses.map((r) => r.status)))}`);

  assert.equal(razorpayCalls, 1, "Razorpay must be called exactly once");
  assert.equal(await Payment.countDocuments({ order_id: order._id, status: "created" }), 1);

  const ok = responses.filter((r) => r.status === 200 || r.status === 201);
  for (const r of responses) {
    assert.ok([200, 201, 409].includes(r.status), `unexpected status ${r.status}: ${JSON.stringify(r.body)}`);
  }
  assert.ok(ok.length >= 1);
  for (const r of ok) assert.equal(r.body.razorpay_order_id, "order_test_1");

  // A later retry (e.g. the user clicks Pay again) reuses the open payment.
  const retry = await post("/payments/create", body);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.reused, true);
  assert.equal(retry.body.razorpay_order_id, "order_test_1");
  assert.equal(razorpayCalls, 1);
});

test("the payments unique index rejects a second open payment for an order", async () => {
  const order = await Order.create({ customer_id: customer._id, total_amt: 100, status: "processing" });
  const base = { order_id: order._id, customer_id: customer._id, amount: 100, status: "created" };

  await Payment.create({ ...base, gateway_order_id: "order_a" });
  await assert.rejects(Payment.create({ ...base, gateway_order_id: "order_b" }), (err) => err.code === 11000);

  // A failed attempt leaves the index, so a new attempt is allowed.
  await Payment.updateOne({ gateway_order_id: "order_a" }, { status: "failed" });
  await Payment.create({ ...base, gateway_order_id: "order_c" });
});
