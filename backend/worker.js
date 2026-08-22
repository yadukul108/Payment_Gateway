import dotenv from "dotenv";
import connectDB from "./config/db.js";
import Payment from "./models/payments.model.js";
import Order from "./models/orders.model.js";
import PaymentEvent from "./models/paymentsEvents.model.js";
import { createReconciliationWorker } from "./services/reconciliationQueue.js";
import { getMockRazorpayPayment } from "./services/razorpayMock.js";

dotenv.config();

const handleReconciliation = async (job) => {
  const { paymentId } = job.data;
  const payment = await Payment.findById(paymentId);

  if (!payment) {
    throw new Error(`Payment ${paymentId} not found`);
  }

  const mockFailures = Number(process.env.RECONCILIATION_MOCK_FAILURES || 0);
  if (mockFailures > 0 && job.attemptsMade < mockFailures) {
    throw new Error(`Mock Razorpay failure for payment ${paymentId} (attempt ${job.attemptsMade + 1})`);
  }

  const queueWaitMs = Date.now() - (job.data?.enqueuedAt || Date.now());
  if (job.data?.enqueuedAt) {
    payment.last_reconciliation_error = `queue_wait_ms=${queueWaitMs}`;
  }

  payment.reconciliation_status = "in_progress";
  await payment.save();

  const mockPayment = getMockRazorpayPayment(payment);

  const order = await Order.findById(payment.order_id);

  if (mockPayment.status === "captured" && payment.status !== "captured") {
    payment.status = "captured";
    payment.gateway_payment_id = mockPayment.id;
    payment.last_reconciliation_error = null;
    payment.reconciliation_status = "succeeded";
    payment.last_reconciled_at = new Date();
    await payment.save();

    if (order && order.payment_status !== "paid") {
      order.payment_status = "paid";
      order.status = "completed";
      order.paid_at = new Date();
      await order.save();
    }

    await PaymentEvent.create({
      payment_id: payment._id,
      event_type: "reconciled",
      gateway_event_id: mockPayment.id,
      payload: { source: "worker", status: mockPayment.status, paymentId },
    });

    return { paymentId, reconciled: true, status: "captured" };
  }

  if (mockPayment.status === "created" && payment.status === "created") {
    payment.reconciliation_status = "succeeded";
    payment.last_reconciled_at = new Date();
    payment.last_reconciliation_error = null;
    await payment.save();
    return { paymentId, reconciled: false, status: payment.status };
  }

  payment.reconciliation_status = "failed";
  payment.last_reconciliation_error = `Razorpay status ${mockPayment.status} differs from local status ${payment.status}`;
  payment.last_reconciled_at = new Date();
  await payment.save();

  await PaymentEvent.create({
    payment_id: payment._id,
    event_type: "reconciliation_failed",
    gateway_event_id: mockPayment.id,
    payload: { source: "worker", paymentId, status: mockPayment.status },
  });

  throw new Error(payment.last_reconciliation_error);
};

const startWorker = async () => {
  await connectDB();
  const concurrency = Number(process.env.WORKER_CONCURRENCY || 1);
  const worker = createReconciliationWorker(async (job) => handleReconciliation(job), {
    concurrency,
  });

  process.on("SIGTERM", async () => {
    await worker.close();
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await worker.close();
    process.exit(0);
  });

  worker.on("ready", () => {
    console.log(`Reconciliation worker ready with concurrency=${concurrency}`);
  });
};

startWorker();
