import express from "express";
import customerRoutes from "./routes/customer.route.js";
import orderRoutes from "./routes/order.route.js";
import paymentRoutes from "./routes/payment.route.js";
import productRoutes from "./routes/product.route.js";

// The Express app, without connecting to databases or listening on a port,
// so tests can mount it on an ephemeral port.
const app = express();

// Webhook signatures are HMACs over the exact request bytes, so this route
// keeps the raw body as a Buffer. express.json then skips it, and no other
// route pays for an extra copy of its body.
app.use("/api/payments/webhook", express.raw({ type: "application/json", limit: "1mb" }));
app.use(express.json());

// CORS Middleware
app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Idempotency-Key");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.header("Access-Control-Expose-Headers", "Idempotent-Replayed, Retry-After");
    if (req.method === "OPTIONS") {
        return res.status(200).end();
    }
    next();
});

// Routes
app.use("/api/customers", customerRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/products", productRoutes);

app.get("/health", (req, res) => {
    res.status(200).json({
        success: true,
        message: "Payment backend is fine"
    });
});

export default app;
