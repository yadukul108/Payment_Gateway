import { UnrecoverableError } from "bullmq";
import Payment from "../models/payments.model.js";
import { transitionPayment, recordEvent } from "./paymentStateMachine.js";
import { fetchGatewayPayments, summarizeAttempts, GatewayError } from "./gateway.js";

const setReconciliation = (paymentId, fields) =>
  Payment.updateOne({ _id: paymentId }, { $set: { last_reconciled_at: new Date(), ...fields } });

/**
 * Reconcile one payment against Razorpay.
 *
 * Outcomes:
 * - Gateway is ahead of us (e.g. captured, but our webhook was lost):
 *   apply it through the same state machine as verify and the webhook.
 * - In sync, or the customer never paid: nothing to change.
 * - Transient gateway error: throw, so BullMQ retries with backoff.
 * - Permanent error or a real discrepancy (we think it's captured, Razorpay
 *   doesn't; amounts differ): throw UnrecoverableError. Retrying a
 *   deterministic mismatch only wastes attempts; it needs a human, so the
 *   job fails at once and stays in the failed set for alerting.
 *
 * Safe to run more than once for the same payment (BullMQ delivery is
 * at-least-once): transitions are compare-and-set and events are deduplicated.
 */
export const reconcilePayment = async (paymentId) => {
  const payment = await Payment.findById(paymentId);
  if (!payment) throw new UnrecoverableError(`Payment ${paymentId} not found`);

  await Payment.updateOne({ _id: payment._id }, { $set: { reconciliation_status: "in_progress" } });

  let attempts;
  try {
    attempts = await fetchGatewayPayments(payment);
  } catch (error) {
    const retryable = error instanceof GatewayError ? error.retryable : true;
    await setReconciliation(payment._id, {
      reconciliation_status: retryable ? "pending" : "failed",
      last_reconciliation_error: error.message,
    });
    if (!retryable) throw new UnrecoverableError(`Gateway rejected lookup: ${error.message}`);
    throw error;
  }

  const gateway = summarizeAttempts(attempts);
  const expectedAmount = Math.round(payment.amount * 100);

  let discrepancy = null;
  if (gateway.attempt && Number(gateway.attempt.amount) !== expectedAmount) {
    discrepancy = `Razorpay amount ${gateway.attempt.amount} differs from expected ${expectedAmount}`;
  } else if (payment.status === "captured" && gateway.status !== "captured") {
    discrepancy = `Local status is captured but Razorpay reports ${gateway.status}`;
  }

  if (discrepancy) {
    await setReconciliation(payment._id, { reconciliation_status: "failed", last_reconciliation_error: discrepancy });
    await recordEvent({
      payment_id: payment._id,
      event_type: "reconciliation_failed",
      gateway_event_id: gateway.attempt?.id ?? null,
      dedupe_key: `reconcile-discrepancy:${payment._id}:${gateway.status}:${gateway.attempt?.amount ?? ""}`,
      payload: { source: "reconciliation", local_status: payment.status, gateway_status: gateway.status, discrepancy },
    });
    throw new UnrecoverableError(discrepancy);
  }

  let after = payment.status;
  let changed = false;
  if (gateway.status !== "created" && gateway.status !== payment.status) {
    const result = await transitionPayment(payment._id, gateway.status, {
      gatewayPaymentId: gateway.attempt.id,
      source: "reconciliation",
    });
    after = result.payment.status;
    changed = result.applied;
  }

  await setReconciliation(payment._id, { reconciliation_status: "succeeded", last_reconciliation_error: null });

  return { paymentId: payment._id.toString(), before: payment.status, gateway: gateway.status, after, changed };
};
