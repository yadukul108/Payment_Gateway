import "dotenv/config"; // must be the first import so env vars exist before other modules load
import app from "./app.js";
import connectDB from "./config/db.js";
import { getAppRedis } from "./config/redis.js";
import Order from "./models/orders.model.js";
import Payment from "./models/payments.model.js";
import PaymentEvent from "./models/paymentsEvents.model.js";

const PORT = process.env.PORT || 3000;

// The unique indexes on orders and payments are the idempotency backstop.
// Wait for them to build and say loudly if one can't be created (for example
// because existing data already contains duplicates).
const ensureBackstopIndexes = async () => {
    for (const model of [Order, Payment, PaymentEvent]) {
        try {
            await model.init();
        } catch (error) {
            console.error(
                `WARNING: could not build indexes for ${model.modelName}: ${error.message}. ` +
                "The duplicate-protection backstop for this collection is NOT active."
            );
        }
    }
};

// Signing secrets are checked again on every request (fail closed), but say
// so at startup instead of on the first payment.
const warnMissingSecrets = () => {
    for (const name of ["RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"]) {
        if (!process.env[name]) {
            console.error(`WARNING: ${name} is not set. Requests that need it will be refused.`);
        }
    }
};

// only start the server when db connection is established
const start = async () => {
    warnMissingSecrets();
    await connectDB();
    await ensureBackstopIndexes();
    getAppRedis(); // open the request-path Redis connection early
    // The reconciliation sweep is scheduled by the worker process (worker.js).

    app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
    });
};

start();
