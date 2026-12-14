import Payment from "../models/payments.model.js";
import Order from "../models/orders.model.js";
import PaymentEvent from "../models/paymentsEvents.model.js";

/**
 * The single place allowed to change a payment's status. Used by the client
 * verify call, the Razorpay webhook and the reconciliation worker.
 *
 *            created ──▶ authorized ──▶ captured ──▶ refunded
 *               │          ▲  │            ▲
 *               └────────▶ failed ─────────┘  (a new attempt on the same order
 *                                             can be authorized or captured)
 *
 * Each transition lists the states it may come FROM. The update is a single
 * conditional write (compare-and-set): the filter includes the allowed
 * from-states, so under concurrency exactly one caller wins and an illegal
 * transition is a no-op, whatever order events arrive in. In particular,
 * nothing moves a captured payment back to authorized or failed.
 */
export const ALLOWED_FROM = {
  authorized: ["created", "failed"],
  captured: ["created", "authorized", "failed"],
  failed: ["created", "authorized"],
  refunded: ["captured"],
};

const DUPLICATE_KEY = 11000;

/** Insert an audit event; a duplicate dedupe_key means it was already recorded. */
export const recordEvent = async (fields) => {
  try {
    await PaymentEvent.create(fields);
    return true;
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return false;
    throw error;
  }
};

/**
 * Make the order agree with the payment. Idempotent, so it runs on every
 * call, not only for the caller that won the transition. That makes the
 * system self-healing: if a process crashed after capturing the payment but
 * before updating the order, the next webhook redelivery, verify retry or
 * reconciliation run repairs the order.
 */
const syncOrder = async (payment) => {
  if (payment.status === "captured") {
    await Order.updateOne(
      { _id: payment.order_id, payment_status: { $ne: "paid" } },
      { $set: { payment_status: "paid", status: "completed", paid_at: new Date() } },
    );
  } else if (payment.status === "failed") {
    await Order.updateOne(
      { _id: payment.order_id, payment_status: "pending" },
      { $set: { payment_status: "failed" } },
    );
  }
};

/**
 * Apply a status transition.
 *
 * @param {string|ObjectId} paymentId
 * @param {"authorized"|"captured"|"failed"|"refunded"} to
 * @param {object} opts
 * @param {string} [opts.gatewayPaymentId] Razorpay payment (attempt) id, e.g. "pay_..."
 * @param {string} opts.source              "verify" | "webhook" | "reconciliation"
 * @param {object} [opts.payload]           stored on the audit event
 * @returns {Promise<{ applied: boolean, from: string|null, payment: object|null }>}
 */
export const transitionPayment = async (paymentId, to, { gatewayPaymentId, source, payload = {} }) => {
  const allowedFrom = ALLOWED_FROM[to];
  if (!allowedFrom) throw new Error(`Unknown payment status: ${to}`);

  const filter = { _id: paymentId, status: { $in: allowedFrom } };

  // One Razorpay order can have several payment attempts, all on this one
  // document. A late "failed" for an older attempt must not override a newer
  // attempt that was already authorized, so a failure only applies if no
  // attempt is recorded yet or it is the same attempt.
  if (to === "failed" && gatewayPaymentId) {
    filter.$or = [{ gateway_payment_id: null }, { gateway_payment_id: gatewayPaymentId }];
  }

  const update = { status: to };
  if (gatewayPaymentId) update.gateway_payment_id = gatewayPaymentId;

  const before = await Payment.findOneAndUpdate(filter, { $set: update }, { returnDocument: "before" });
  const payment = await Payment.findById(paymentId);
  if (!payment) return { applied: false, from: null, payment: null };

  if (before) {
    await recordEvent({
      payment_id: payment._id,
      event_type: to,
      gateway_event_id: gatewayPaymentId ?? null,
      dedupe_key: gatewayPaymentId ? `transition:${to}:${gatewayPaymentId}` : undefined,
      payload: { source, from: before.status, ...payload },
    });
  }

  await syncOrder(payment);

  return { applied: Boolean(before), from: before?.status ?? null, payment };
};
