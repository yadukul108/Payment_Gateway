import { computeRequestHash } from "../utils/hash.js";
import { tryAcquire, replaceIfOwner, deleteIfOwner, retentionMs } from "../services/idempotencyStore.js";

const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,255}$/;
const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;

/**
 * Idempotency for POST /api/orders.
 *
 * 1. Canonicalise the business payload and hash it (SHA-256).
 * 2. SET idem:order:{customer}:{key} {processing, hash} NX PX lease.
 *    - won the SET            -> run the controller
 *    - exists, different hash -> 422 (key reused for a different cart)
 *    - exists, processing     -> 409 + Retry-After
 *    - exists, completed      -> replay the stored status + body
 * 3. If Redis is unreachable, continue in degraded mode. The unique index on
 *    orders {customer_id, idempotency_key} still prevents duplicates.
 *
 * The processing lease is short (30s by default), so a crashed request frees
 * the key on its own instead of blocking retries for 24h.
 */
export const checkIdempotency = async (req, res, next) => {
  const idempotencyKey = req.get("Idempotency-Key");
  const customerId = req.body?.customer_id;

  if (!idempotencyKey) {
    return res.status(400).json({ success: false, message: "Idempotency-Key header is required" });
  }
  if (!KEY_PATTERN.test(idempotencyKey)) {
    return res.status(400).json({
      success: false,
      message: "Idempotency-Key must be 8-255 characters of letters, digits, '_', '-', '.', ':'",
    });
  }
  if (typeof customerId !== "string" || !OBJECT_ID_PATTERN.test(customerId)) {
    return res.status(400).json({ success: false, message: "A valid customer_id is required" });
  }

  const hash = computeRequestHash(req.body);
  // Scope keys per customer so two customers can never collide on a key.
  const redisKey = `idem:order:${customerId}:${idempotencyKey}`;

  const result = await tryAcquire(redisKey, { state: "processing", hash });

  if (result.status === "unavailable") {
    console.warn(`Idempotency: Redis unavailable (${result.error.message}); relying on MongoDB backstop`);
    req.idempotency = { key: idempotencyKey, hash, redisKey: null, token: null, degraded: true };
    return next();
  }

  if (result.status === "exists") {
    const record = result.record;

    if (record.hash !== hash) {
      return res.status(422).json({
        success: false,
        message: "Idempotency-Key was already used with a different request payload",
      });
    }
    if (record.state === "processing") {
      res.set("Retry-After", "1");
      return res.status(409).json({
        success: false,
        message: "A request with this Idempotency-Key is already in progress",
      });
    }

    res.set("Idempotent-Replayed", "true");
    return res.status(record.status_code).json(record.body);
  }

  req.idempotency = { key: idempotencyKey, hash, redisKey, token: result.token, degraded: false };
  return next();
};

/** Store the final response so retries replay it for the retention window. */
export const completeIdempotency = async (req, statusCode, body) => {
  const idem = req.idempotency;
  if (!idem?.redisKey) return;
  await replaceIfOwner(
    idem.redisKey,
    idem.token,
    { state: "completed", hash: idem.hash, status_code: statusCode, body },
    retentionMs(),
  );
};

/** Free the key after a failure so the client can retry with the same key. */
export const releaseIdempotency = async (req) => {
  const idem = req.idempotency;
  if (!idem?.redisKey) return;
  await deleteIfOwner(idem.redisKey, idem.token);
};
