import crypto from "crypto";

const HEX_SHA256 = /^[a-f0-9]{64}$/i;

/**
 * Read a signing secret, failing closed. HMAC with an empty key is
 * computable by anyone, so a missing secret must never fall back to "".
 * @returns {string|null} the secret, or null if it isn't configured
 */
export const getSecret = (name) => {
  const value = process.env[name];
  return typeof value === "string" && value.length > 0 ? value : null;
};

export const hmacSha256Hex = (secret, data) =>
  crypto.createHmac("sha256", secret).update(data).digest("hex");

/**
 * Constant-time comparison of two hex HMAC-SHA256 digests.
 * `!==` returns at the first differing character, which leaks timing.
 */
export const signaturesMatch = (expectedHex, receivedHex) => {
  if (typeof receivedHex !== "string" || !HEX_SHA256.test(receivedHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const received = Buffer.from(receivedHex, "hex");
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
};
