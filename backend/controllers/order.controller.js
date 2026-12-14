import mongoose from "mongoose";
import Order from "../models/orders.model.js";
import Customer from "../models/customer.model.js";
import Product from "../models/products.model.js";
import { completeIdempotency, releaseIdempotency } from "../middlewares/idempotency.middleware.js";

const DUPLICATE_KEY = 11000;

/**
 * Create a new order
 * @route POST /api/orders
 */
export const createOrder = async (req, res) => {
    // Client errors free the idempotency key so a corrected retry can reuse it.
    const reject = async (status, message) => {
        await releaseIdempotency(req);
        return res.status(status).json({ success: false, message });
    };

    try {
        const { customer_id, products } = req.body;

        // 1. Validate Request Structure
        if (!customer_id || !mongoose.Types.ObjectId.isValid(customer_id)) {
            return reject(400, "A valid customer_id is required");
        }

        if (!products || !Array.isArray(products) || products.length === 0) {
            return reject(400, "Products array is required and cannot be empty");
        }

        for (const item of products) {
            if (!item.product_id || !mongoose.Types.ObjectId.isValid(item.product_id)) {
                return reject(400, "Each product must have a valid product_id");
            }
            if (!item.quantity || !Number.isInteger(item.quantity) || item.quantity < 1) {
                return reject(400, "Product quantity must be an integer of 1 or more");
            }
        }

        // 2. Validate Customer Exists
        const customer = await Customer.findById(customer_id);
        if (!customer) {
            return reject(404, "Customer not found");
        }

        // 3. Load products and price the order from the database, never the client
        const productIds = products.map(p => p.product_id);
        const dbProducts = await Product.find({ _id: { $in: productIds } });

        const productMap = {};
        dbProducts.forEach(p => {
            productMap[p._id.toString()] = p;
        });

        for (const item of products) {
            if (!productMap[item.product_id.toString()]) {
                return reject(404, `Product with ID ${item.product_id} not found`);
            }
        }

        let total_amt = 0;
        const items = products.map(item => {
            const product = productMap[item.product_id.toString()];
            const subtotal = item.quantity * product.amount;
            total_amt += subtotal;
            return {
                product_id: item.product_id,
                quantity: item.quantity,
                unit_price: product.amount, // price snapshot at order time
                subtotal,
            };
        });

        // 4. One atomic insert: order + embedded items + idempotency key
        let order;
        let replayed = false;
        try {
            order = await Order.create({
                customer_id,
                items,
                total_amt,
                status: "processing",
                payment_status: "pending",
                idempotency_key: req.idempotency?.key,
                request_hash: req.idempotency?.hash,
            });
        } catch (error) {
            if (error?.code !== DUPLICATE_KEY || !req.idempotency?.key) throw error;

            // Backstop hit: Redis lost the key (failover, eviction, outage) or a
            // lease expired mid-request, but MongoDB already has this order.
            const existing = await Order.findOne({ customer_id, idempotency_key: req.idempotency.key });
            if (!existing) throw error;
            if (existing.request_hash !== req.idempotency.hash) {
                return reject(422, "Idempotency-Key was already used with a different request payload");
            }
            order = existing;
            replayed = true;
        }

        // 5. Record the response for replays, then return it
        const responseBody = {
            success: true,
            order_id: order._id,
            total_amt: order.total_amt,
        };

        await completeIdempotency(req, 201, responseBody);

        if (replayed) res.set("Idempotent-Replayed", "true");
        return res.status(201).json(responseBody);

    } catch (error) {
        console.error("Error in createOrder controller:", error);
        await releaseIdempotency(req);
        return res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    }
};
