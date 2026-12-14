import { getRazorpayClient } from "../config/razorpay.js";

/**
 * Looks up the payment attempts Razorpay has for one of our payments.
 *
 * RECONCILIATION_GATEWAY=razorpay (default) calls the real API:
 *   GET /orders/:gateway_order_id/payments
 * RECONCILIATION_GATEWAY=simulated returns a captured attempt after a
 * configurable delay, failing a configurable fraction of calls. It's used by
 * the benchmark and tests to model gateway latency and outages without
 * hitting Razorpay's rate limits.
 */

export class GatewayError extends Error {
  constructor(message, { retryable, statusCode } = {}) {
    super(message);
    this.name = "GatewayError";
    this.retryable = retryable;
    this.statusCode = statusCode;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Transient: network errors (no status), 429 rate limits and 5xx. Worth retrying.
 * Permanent: other 4xx (bad order id, auth). Retrying can't fix them.
 */
export const classifyGatewayError = (error) => {
  const statusCode = error?.statusCode ?? error?.status;
  const message = error?.error?.description || error?.message || "Razorpay request failed";
  const retryable = statusCode === undefined || statusCode === 429 || statusCode >= 500;
  return new GatewayError(message, { retryable, statusCode });
};

const simulatedFetch = async (payment) => {
  const latency = Number(process.env.SIM_GATEWAY_LATENCY_MS ?? 100);
  const jitter = Number(process.env.SIM_GATEWAY_LATENCY_JITTER_MS ?? latency / 2);
  await sleep(latency + Math.random() * jitter);

  if (Math.random() < Number(process.env.SIM_GATEWAY_FAILURE_RATE ?? 0)) {
    throw new GatewayError("Simulated gateway timeout", { retryable: true, statusCode: 503 });
  }

  return [{
    id: `pay_sim${payment._id.toString()}`,
    order_id: payment.gateway_order_id,
    amount: Math.round(payment.amount * 100),
    status: process.env.SIM_GATEWAY_PAYMENT_STATUS || "captured",
    created_at: Math.floor(Date.now() / 1000),
  }];
};

export const fetchGatewayPayments = async (payment) => {
  if ((process.env.RECONCILIATION_GATEWAY || "razorpay").toLowerCase() === "simulated") {
    return simulatedFetch(payment);
  }
  try {
    const result = await getRazorpayClient().orders.fetchPayments(payment.gateway_order_id);
    return result?.items ?? [];
  } catch (error) {
    throw classifyGatewayError(error);
  }
};

/**
 * Reduce all attempts on a Razorpay order to the one that decides its state:
 * any captured attempt wins, then any authorized one; "failed" only if every
 * attempt failed; no attempts means the customer never paid ("created").
 */
export const summarizeAttempts = (attempts) => {
  const find = (status) => attempts.find((a) => a.status === status);

  const captured = find("captured");
  if (captured) return { status: "captured", attempt: captured };

  const authorized = find("authorized");
  if (authorized) return { status: "authorized", attempt: authorized };

  if (attempts.length > 0 && attempts.every((a) => a.status === "failed")) {
    const latest = [...attempts].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
    return { status: "failed", attempt: latest };
  }

  return { status: "created", attempt: null };
};
