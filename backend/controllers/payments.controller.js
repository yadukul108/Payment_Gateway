import crypto from "crypto";
import mongoose from "mongoose";
import { getRazorpayClient } from "../config/razorpay.js";
import Order from "../models/orders.model.js";
import Payment from "../models/payments.model.js";
import PaymentEvent from "../models/paymentsEvents.model.js";
import { queuePaymentReconciliation } from "../services/reconciliationQueue.js";
import { tryAcquire, deleteIfOwner, leaseMs } from "../services/idempotencyStore.js";
import { transitionPayment, recordEvent } from "../services/paymentStateMachine.js";
import { getSecret, hmacSha256Hex, signaturesMatch } from "../utils/signature.js";

const DUPLICATE_KEY = 11000;

const paymentResponse = (payment, reused) => ({
  success: true,
  razorpay_order_id: payment.gateway_order_id,
  amount: Math.round(payment.amount * 100), // in paise
  currency: "INR",
  razorpay_key: process.env.RAZORPAY_KEY_ID,
  reused,
});

/**
 * Create a payment order on Razorpay and save state locally.
 *
 * Idempotent per order (the order id is the natural idempotency key):
 * - a short Redis lock serialises concurrent calls for the same order, so
 *   Razorpay is called once even on a double-click;
 * - an existing open payment is returned instead of creating a new one;
 * - the unique index "one created payment per order" is the backstop if
 *   Redis is unavailable.
 * @route POST /api/payments/create
 */
export const createPayment = async (req, res) => {
  let lock = null;
  let lockKey = null;
  try {
    const { order_id } = req.body;

    // 1. Validate Request Input
    if (!order_id) {
      return res.status(400).json({
        success: false,
        message: "order_id is required",
      });
    }

    if (typeof order_id !== "string" || !mongoose.Types.ObjectId.isValid(order_id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order_id format",
      });
    }

    // 2. Fetch Order from Database
    const order = await Order.findById(order_id);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // 3. Check if order is already paid
    if (order.payment_status === "paid") {
      return res.status(400).json({
        success: false,
        message: "Order has already been paid",
      });
    }

    if (order.status === "cancelled") {
      return res.status(400).json({
        success: false,
        message: "Order has been cancelled",
      });
    }

    // 4. Serialise concurrent creation for this order
    lockKey = `lock:payment-create:${order._id.toString()}`;
    lock = await tryAcquire(lockKey, { state: "locked" }, leaseMs());
    if (lock.status === "exists") {
      res.set("Retry-After", "1");
      return res.status(409).json({
        success: false,
        message: "Payment creation for this order is already in progress",
      });
    }
    if (lock.status === "unavailable") {
      console.warn(`createPayment: Redis unavailable (${lock.error.message}); relying on unique index`);
    }

    // 5. Reuse the open payment if one exists
    const existingPayment = await Payment.findOne({ order_id: order._id, status: "created" });
    if (existingPayment) {
      return res.status(200).json(paymentResponse(existingPayment, true));
    }

    // 6. Calculate Amount in Paise (INR only)
    const amountInRupees = order.total_amt;
    const amountInPaise = Math.round(amountInRupees * 100);

    // 7. Create Razorpay Order
    let razorpayOrder;
    try {
      const razorpay = getRazorpayClient();
      razorpayOrder = await razorpay.orders.create({
        amount: amountInPaise,
        currency: "INR",
        receipt: `receipt_order_${order._id.toString()}`,
      });
    } catch (rzpError) {
      console.error("Razorpay order creation failed:", rzpError);
      return res.status(502).json({
        success: false,
        message: "Failed to create order with Razorpay gateway",
        details: rzpError.message,
      });
    }

    // 8. Create Payment row in database
    let payment;
    try {
      payment = await Payment.create({
        order_id: order._id,
        customer_id: order.customer_id,
        gateway_order_id: razorpayOrder.id,
        amount: amountInRupees,
        status: "created",
      });
    } catch (error) {
      if (error?.code !== DUPLICATE_KEY) throw error;
      // Lost a race while Redis was unavailable: another request already
      // stored the open payment. Return it. The extra Razorpay order we just
      // created stays unpaid and expires on Razorpay's side.
      const winner = await Payment.findOne({ order_id: order._id, status: "created" });
      if (!winner) throw error;
      return res.status(200).json(paymentResponse(winner, true));
    }

    // 9. Create PaymentEvent (created) row in database
    const paymentEvent = new PaymentEvent({
      payment_id: payment._id,
      event_type: "created",
      gateway_event_id: null,
      payload: razorpayOrder,
    });
    await paymentEvent.save();

    // 10. Return response to frontend
    return res.status(201).json(paymentResponse(payment, false));

  } catch (error) {
    console.error("Error in createPayment controller:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  } finally {
    if (lock?.status === "acquired") {
      await deleteIfOwner(lockKey, lock.token);
    }
  }
};

const RAZORPAY_PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const RAZORPAY_ORDER_ID = /^order_[A-Za-z0-9_]+$/;
const GATEWAY_STATUSES = new Set(["authorized", "captured", "failed"]);

/**
 * Verify the checkout callback from the browser.
 *
 * The signature proves Razorpay issued this payment for this order
 * (authenticity). It does not prove the money was captured, so the status is
 * fetched from Razorpay's API, and the change goes through the shared state
 * machine like the webhook and the reconciliation worker.
 * @route POST /api/payments/verify
 */
export const verifyPayment = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body ?? {};

    // 1. Type-check first: a value like {"$ne": null} must never reach a query.
    if (
      typeof razorpay_payment_id !== "string" || !RAZORPAY_PAYMENT_ID.test(razorpay_payment_id) ||
      typeof razorpay_order_id !== "string" || !RAZORPAY_ORDER_ID.test(razorpay_order_id) ||
      typeof razorpay_signature !== "string"
    ) {
      return res.status(400).json({
        success: false,
        message: "razorpay_payment_id, razorpay_order_id, and razorpay_signature are required and must be valid Razorpay ids",
      });
    }

    // 2. Fail closed if the secret is missing, then compare in constant time
    const secret = getSecret("RAZORPAY_KEY_SECRET");
    if (!secret) {
      console.error("RAZORPAY_KEY_SECRET is not set; refusing to verify payments");
      return res.status(500).json({ success: false, message: "Payment verification is not configured" });
    }

    const expected = hmacSha256Hex(secret, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (!signaturesMatch(expected, razorpay_signature)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment signature verification failed",
      });
    }

    // 3. Find the Payment row using gateway_order_id
    const payment = await Payment.findOne({ gateway_order_id: razorpay_order_id });
    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment record not found for the given razorpay_order_id",
      });
    }

    // 4. Ask Razorpay for the authoritative status. If that call fails, the
    //    signature still proves authorization; the webhook or reconciliation
    //    will confirm capture later.
    let target = "authorized";
    try {
      const gatewayPayment = await getRazorpayClient().payments.fetch(razorpay_payment_id);
      const expectedAmount = Math.round(payment.amount * 100);
      if (gatewayPayment.order_id !== razorpay_order_id || Number(gatewayPayment.amount) !== expectedAmount) {
        console.error(`verify: Razorpay payment ${razorpay_payment_id} does not match order ${razorpay_order_id} / amount ${expectedAmount}`);
        return res.status(400).json({ success: false, message: "Payment details do not match the order" });
      }
      if (GATEWAY_STATUSES.has(gatewayPayment.status)) target = gatewayPayment.status;
    } catch (error) {
      console.warn(`verify: could not fetch ${razorpay_payment_id} from Razorpay (${error.message}); recording as authorized`);
    }

    // 5. Apply through the state machine (atomic, idempotent, updates the order)
    const { payment: updated } = await transitionPayment(payment._id, target, {
      gatewayPaymentId: razorpay_payment_id,
      source: "verify",
    });

    if (updated.status === "failed") {
      return res.status(400).json({ success: false, message: "Payment failed", payment_status: updated.status });
    }

    return res.status(200).json({
      success: true,
      message: updated.status === "captured"
        ? "Payment verified successfully"
        : "Payment verified; waiting for Razorpay to confirm capture",
      payment_status: updated.status,
    });

  } catch (error) {
    console.error("Error in verifyPayment controller:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error during payment verification",
    });
  }
};

export const reconcilePayments = async (req, res) => {
  try {
    const { payment_id, order_id } = req.body || {};

    let payment;
    if (payment_id) {
      if (!mongoose.Types.ObjectId.isValid(payment_id)) {
        return res.status(400).json({ success: false, message: "Invalid payment_id format" });
      }
      payment = await Payment.findById(payment_id);
    } else if (order_id) {
      if (!mongoose.Types.ObjectId.isValid(order_id)) {
        return res.status(400).json({ success: false, message: "Invalid order_id format" });
      }
      // An order can have several payment attempts; reconcile the latest one.
      payment = await Payment.findOne({ order_id }).sort({ created_at: -1 });
    }

    if (!payment) {
      return res.status(404).json({ success: false, message: "Payment record not found" });
    }

    // Mark pending before enqueueing: a fast worker may finish the job before
    // this request returns, and writing "pending" afterwards would hide its result.
    await Payment.updateOne(
      { _id: payment._id },
      { $set: { reconciliation_status: "pending", last_reconciliation_error: null } },
    );
    const job = await queuePaymentReconciliation(payment._id.toString());

    return res.status(202).json({
      success: true,
      message: "Payment reconciliation queued",
      payment_id: payment._id,
      job_id: job.id,
      status: "queued",
    });
  } catch (error) {
    console.error("Error queueing reconciliation:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while scheduling reconciliation",
    });
  }
};

// Razorpay events that change a payment's status. Everything else is recorded
// in the audit log and acknowledged.
const WEBHOOK_TRANSITIONS = {
  "payment.authorized": "authorized",
  "payment.captured": "captured",
  "payment.failed": "failed",
};

/**
 * Handle webhook events sent by Razorpay.
 *
 * Delivery is at-least-once and unordered, so:
 * - the HMAC is checked over the exact raw bytes (express.raw on this route),
 *   in constant time, and a missing secret fails closed;
 * - each delivery is recorded once, keyed by x-razorpay-event-id
 *   (redeliveries reuse it); duplicates are still acknowledged with 200;
 * - status changes go through the state machine, whose allowed from-states
 *   make late or repeated events harmless (e.g. failed-after-captured).
 *
 * Response codes are the retry strategy: 2xx stops Razorpay retrying
 * (processed, duplicate or deliberately ignored), 5xx makes it redeliver
 * later (our failure), 4xx means the request itself is invalid.
 * @route POST /api/payments/webhook
 */
export const handleWebhook = async (req, res) => {
  try {
    const secret = getSecret("RAZORPAY_WEBHOOK_SECRET");
    if (!secret) {
      console.error("RAZORPAY_WEBHOOK_SECRET is not set; refusing webhooks");
      // 5xx so Razorpay keeps retrying until the configuration is fixed.
      return res.status(500).json({ success: false, message: "Webhook verification is not configured" });
    }

    const signature = req.get("x-razorpay-signature");
    if (!signature) {
      return res.status(400).json({ success: false, message: "Missing x-razorpay-signature header" });
    }

    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return res.status(400).json({ success: false, message: "Expected a JSON request body" });
    }

    // 1. Verify the signature over the raw bytes
    if (!signaturesMatch(hmacSha256Hex(secret, rawBody), signature)) {
      return res.status(400).json({ success: false, message: "Invalid webhook signature verification failed" });
    }

    let body;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return res.status(400).json({ success: false, message: "Webhook body is not valid JSON" });
    }

    const { event, payload } = body ?? {};
    if (typeof event !== "string" || !payload) {
      return res.status(400).json({ success: false, message: "Invalid webhook payload structure" });
    }

    // 2. Only payment-related events touch our state
    const entity = payload.payment?.entity;
    if (!entity?.order_id || !entity?.id) {
      return res.status(200).json({ success: true, message: "Event ignored: no payment entity" });
    }

    const payment = await Payment.findOne({ gateway_order_id: String(entity.order_id) });
    if (!payment) {
      console.warn(`Payment record not found for webhook order_id: ${entity.order_id}`);
      return res.status(200).json({ success: true, message: `Payment record not found for order ${entity.order_id}` });
    }

    // 3. Record the delivery once. Fall back to a hash of the exact bytes if
    //    the event id header is missing (a redelivery has identical bytes).
    const eventId = req.get("x-razorpay-event-id") || crypto.createHash("sha256").update(rawBody).digest("hex");
    const firstDelivery = await recordEvent({
      payment_id: payment._id,
      event_type: "webhook_received",
      gateway_event_id: eventId,
      dedupe_key: `webhook:${eventId}`,
      payload: body,
    });

    // 4. Apply the transition. Runs on duplicates too: it's idempotent, and it
    //    repairs state if an earlier delivery crashed halfway.
    const target = WEBHOOK_TRANSITIONS[event];
    let result = null;
    if (target) {
      result = await transitionPayment(payment._id, target, {
        gatewayPaymentId: String(entity.id),
        source: "webhook",
        payload: { event, event_id: eventId },
      });
    }

    return res.status(200).json({
      success: true,
      message: firstDelivery ? "Webhook processed successfully" : "Duplicate delivery; already recorded",
      duplicate: !firstDelivery,
      applied: result?.applied ?? false,
      payment_status: result?.payment?.status ?? payment.status,
    });

  } catch (error) {
    console.error("Error handling webhook:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error during webhook handling",
    });
  }
};
