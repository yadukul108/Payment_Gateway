export const getMockRazorpayPayment = (payment, overrides = {}) => {
  const baseStatus = payment.status === "captured" ? "captured" : "created";
  const status = overrides.status ?? baseStatus;

  return {
    id: `pay_mock_${payment.gateway_order_id || payment._id.toString()}`,
    order_id: payment.gateway_order_id,
    amount: Math.round(payment.amount * 100),
    currency: "INR",
    status,
    entity: "payment",
    ...overrides,
  };
};

export const createMockRazorpayResponse = (payment) => ({
  id: payment.gateway_order_id,
  amount: Math.round(payment.amount * 100),
  currency: "INR",
  status: payment.status === "captured" ? "paid" : "pending",
  entity: "order",
});
