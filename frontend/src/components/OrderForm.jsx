import React, { useState } from "react";

export default function OrderForm({ customerId, onOrderCreated, onLog, onNotify, backendUrl }) {
  const [localCustomerId, setLocalCustomerId] = useState(customerId || "");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState(2);
  const [loading, setLoading] = useState(false);

  const [productsList, setProductsList] = useState([]);

  // One idempotency key per checkout intent, not per click. Retries of the
  // same cart (timeouts, network errors, double-clicks) reuse it, so the
  // server can recognise them. A new key is made only after success or when
  // the cart changes.
  const idempotencyKeyRef = React.useRef(null);
  React.useEffect(() => {
    idempotencyKeyRef.current = null;
  }, [localCustomerId, productId, quantity]);

  // Sync prop changes to local state
  React.useEffect(() => {
    if (customerId) {
      setLocalCustomerId(customerId);
    }
  }, [customerId]);

  // Fetch products from backend
  React.useEffect(() => {
    const fetchProducts = async () => {
      try {
        onLog("Request: GET /api/products", null, "request");
        const res = await fetch(`${backendUrl}/products`);
        const data = await res.json();
        onLog(`Response: GET /api/products [Status: ${res.status}]`, data, res.ok ? "response" : "error");

        if (res.ok && data.success) {
          setProductsList(data.data);
          if (data.data.length > 0) {
            setProductId(data.data[0]._id);
          }
        } else {
          onNotify("Error", "Failed to fetch products from backend", false);
        }
      } catch (err) {
        onLog("Network Error fetching products", err.message, "error");
        onNotify("Error", "Unable to connect to product catalog API", false);
      }
    };
    fetchProducts();
  }, [backendUrl]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!localCustomerId.trim()) {
      onLog("Validation Error", "Customer ID is required.", "error");
      return;
    }

    setLoading(true);
    const payload = {
      customer_id: localCustomerId.trim(),
      products: [
        { product_id: productId, quantity: parseInt(quantity) }
      ]
    };

    onLog("Request: POST /api/orders", payload, "request");

    try {
      if (!idempotencyKeyRef.current) {
        idempotencyKeyRef.current = crypto.randomUUID();
      }
      const idempotencyKey = idempotencyKeyRef.current;
      const res = await fetch(`${backendUrl}/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      onLog(`Response: POST /api/orders [Status: ${res.status}]`, data, res.ok ? "response" : "error");

      if (res.ok && data.success) {
        idempotencyKeyRef.current = null; // the next order is a new intent
        onOrderCreated(data.order_id, data.total_amt);
        onNotify("Order Created", `ID: ${data.order_id}`, true);
      } else {
        onNotify("Order Failed", data.message || "Could not create order", false);
      }
    } catch (err) {
      onLog("Network Error", err.message, "error");
      onNotify("Network Error", "Unable to reach server", false);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card">
      <div className="card-header">
        <div className="card-title">
          <span>📦</span> Create Order
        </div>
        <div className="card-step">Step 2</div>
      </div>
      <form onSubmit={handleSubmit}>
        <div className="form-group">
          <label htmlFor="order-customer-id">Customer ID</label>
          <input
            type="text"
            id="order-customer-id"
            className="form-control"
            placeholder="6a722bd2ead298d4ab75997f"
            value={localCustomerId}
            onChange={(e) => setLocalCustomerId(e.target.value)}
            disabled={loading}
          />
        </div>
        <div className="form-group">
          <label htmlFor="order-product">Select Product</label>
          <select
            id="order-product"
            className="form-control"
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
            disabled={loading}
          >
            {productsList.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name} - ₹{p.amount}
              </option>
            ))}
          </select>
        </div>
        <div className="form-group">
          <label htmlFor="order-qty">Quantity</label>
          <input
            type="number"
            id="order-qty"
            className="form-control"
            min="1"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            disabled={loading}
          />
        </div>
        <button type="submit" className="btn btn-blue" disabled={loading}>
          {loading ? "Creating..." : "Create Order"}
        </button>
      </form>
    </div>
  );
}
