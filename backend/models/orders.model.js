import mongoose from "mongoose";

// Items are embedded so an order and its line items are written in one
// single-document (atomic) insert. MongoDB here is a standalone server, so
// multi-document transactions aren't available.
const orderItemSchema = new mongoose.Schema(
  {
    product_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
    },
    unit_price: {
      type: Number,
      required: true,
      min: 0,
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    customer_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    items: {
      type: [orderItemSchema],
      default: [],
    },
    total_amt: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "cancelled"],
      default: "pending",
    },
    payment_status: {
      type: String,
      enum: ["pending", "paid", "failed", "refunded"],
      default: "pending",
    },
    paid_at: {
      type: Date,
      default: null,
    },
    // Set only for orders created through POST /api/orders.
    idempotency_key: {
      type: String,
      default: undefined,
    },
    request_hash: {
      type: String,
      default: undefined,
    },
  },
  {
    timestamps: { createdAt: "created_at", updatedAt: false },
  }
);

// Correctness backstop for idempotency: even if Redis loses a key (failover,
// eviction, outage), a second order for the same customer + key is rejected.
orderSchema.index(
  { customer_id: 1, idempotency_key: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotency_key: { $type: "string" } },
    name: "uniq_customer_idempotency_key",
  }
);

const Order = mongoose.model("Order", orderSchema);

export default Order;
