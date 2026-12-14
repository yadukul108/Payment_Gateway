import mongoose from "mongoose";

const paymentSchema = new mongoose.Schema(
  {
    order_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },
    customer_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    gateway_payment_id: {
      type: String,
      default: null,
    },
    gateway_order_id: {
      type: String,
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: [
        "created",
        "authorized",
        "captured",
        "failed",
        "refunded",
      ],
      default: "created",
    },
    reconciliation_status: {
      type: String,
      enum: ["pending", "in_progress", "succeeded", "failed"],
      default: "pending",
    },
    last_reconciled_at: {
      type: Date,
      default: null,
    },
    last_reconciliation_error: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: { createdAt: "created_at", updatedAt: false },
  }
);

// At most one open ("created") payment per order. Backstop for idempotent
// payment creation: a concurrent duplicate insert fails with E11000. Once a
// payment moves to failed/captured it leaves this index, so a new attempt is allowed.
paymentSchema.index(
  { order_id: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "created" },
    name: "uniq_open_payment_per_order",
  }
);

// Verify and webhook look payments up by Razorpay order id on every call.
// One Payment per Razorpay order, so this is also unique.
paymentSchema.index({ gateway_order_id: 1 }, { unique: true, name: "uniq_gateway_order_id" });

// The reconciliation sweep looks for unsettled payments in a time window.
paymentSchema.index({ status: 1, created_at: 1 }, { name: "status_created_at" });

const Payment = mongoose.model("Payment", paymentSchema);

export default Payment;