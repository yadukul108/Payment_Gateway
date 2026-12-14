import mongoose from "mongoose";

const paymentEventSchema = new mongoose.Schema(
  {
    payment_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
      required: true,
    },
    event_type: {
      type: String,
      required: true,
      enum: [
        "created",
        "authorized",
        "captured",
        "failed",
        "refunded",
        "webhook_received",
        "reconciled",
        "reconciliation_failed",
      ],
    },
    gateway_event_id: {
      type: String,
      default: null,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    // Set on events that must be recorded at most once, e.g.
    // "webhook:<razorpay event id>" or "transition:captured:<pay_id>".
    dedupe_key: {
      type: String,
      default: undefined,
    },
  },
  {
    timestamps: { createdAt: "created_at", updatedAt: false },
  }
);

// Redelivered webhooks and replayed verify calls hit this index instead of
// writing duplicate audit rows.
paymentEventSchema.index(
  { dedupe_key: 1 },
  {
    unique: true,
    partialFilterExpression: { dedupe_key: { $type: "string" } },
    name: "uniq_event_dedupe_key",
  }
);
paymentEventSchema.index({ payment_id: 1, created_at: 1 });

const PaymentEvent = mongoose.model("PaymentEvent", paymentEventSchema);

export default PaymentEvent;