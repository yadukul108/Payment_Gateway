import { randomUUID } from "node:crypto";
import { getAppRedis } from "../config/redis.js";

/**
 * Redis-backed leases for idempotency and short-lived locks.
 *
 * - tryAcquire: SET key value NX PX ttl. Atomic "create if absent", so two
 *   concurrent requests can never both win (no check-then-act race).
 * - Every lease carries a random owner token. replaceIfOwner / deleteIfOwner
 *   run as Lua scripts that compare the token first, so a request whose lease
 *   already expired can't overwrite or delete a newer owner's record (fencing).
 *
 * Redis is the fast path, not the guarantee: replication is asynchronous, so a
 * failover can lose keys. Callers must keep a uniqueness constraint in MongoDB
 * as the correctness backstop.
 */

export const leaseMs = () => Number(process.env.IDEMPOTENCY_LEASE_MS || 30_000);
export const retentionMs = () => Number(process.env.IDEMPOTENCY_TTL_MS || 24 * 60 * 60 * 1000);

/**
 * @returns {Promise<
 *   | { status: "acquired", token: string }
 *   | { status: "exists", record: object }
 *   | { status: "unavailable", error: Error }
 * >}
 */
export const tryAcquire = async (key, record, ttlMs = leaseMs()) => {
  const redis = getAppRedis();
  const token = randomUUID();

  try {
    // The key can expire between a failed SET NX and the GET; retry a couple of times.
    for (let attempt = 0; attempt < 3; attempt++) {
      const ok = await redis.set(key, JSON.stringify({ ...record, token }), "PX", ttlMs, "NX");
      if (ok === "OK") return { status: "acquired", token };

      const raw = await redis.get(key);
      if (raw !== null) return { status: "exists", record: JSON.parse(raw) };
    }
    return { status: "unavailable", error: new Error(`Could not acquire or read ${key}`) };
  } catch (error) {
    return { status: "unavailable", error };
  }
};

/** Overwrite the record if we still own it. Never throws. */
export const replaceIfOwner = async (key, token, record, ttlMs) => {
  try {
    const value = JSON.stringify({ ...record, token });
    return (await getAppRedis().replaceIfOwner(key, token, value, ttlMs)) === 1;
  } catch (error) {
    console.warn(`Idempotency store: could not update ${key}: ${error.message}`);
    return false;
  }
};

/** Delete the record if we still own it. Never throws. */
export const deleteIfOwner = async (key, token) => {
  try {
    return (await getAppRedis().deleteIfOwner(key, token)) === 1;
  } catch (error) {
    console.warn(`Idempotency store: could not release ${key}: ${error.message}`);
    return false;
  }
};
