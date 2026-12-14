import IORedis from "ioredis";
import dotenv from "dotenv";

dotenv.config();

const baseOptions = () => ({
  host: process.env.REDIS_HOST || "localhost",
  port: Number(process.env.REDIS_PORT || 6379),
  db: Number(process.env.REDIS_DB || 0),
  password: process.env.REDIS_PASSWORD || undefined,
});

/* ------------------------------------------------------------------ */
/* BullMQ connection: blocking-friendly, retries forever (required).  */
/* ------------------------------------------------------------------ */

let redisClient = null;

export const getRedisConnection = () => {
  if (!redisClient) {
    redisClient = new IORedis({
      ...baseOptions(),
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: false,
    });

    redisClient.on("error", (error) => {
      console.error("Redis connection error:", error.message);
    });
  }

  return redisClient;
};

export const closeRedisConnection = async () => {
  if (redisClient) {
    await redisClient.quit();
    redisClient = null;
  }
};

/* ------------------------------------------------------------------ */
/* Request-path connection: fails fast instead of queueing.           */
/*                                                                    */
/* The BullMQ client above queues commands forever while Redis is     */
/* down. On the HTTP request path that would hang every checkout, so  */
/* this client rejects immediately when Redis is unavailable and the  */
/* caller falls back to the MongoDB uniqueness backstop.              */
/* ------------------------------------------------------------------ */

// Replace the value only if the caller still owns the lease (fencing by token).
const REPLACE_IF_OWNER = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, obj = pcall(cjson.decode, cur)
if (not ok) or obj.token ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

// Delete the key only if the caller still owns the lease.
const DELETE_IF_OWNER = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, obj = pcall(cjson.decode, cur)
if (not ok) or obj.token ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

let appRedis = null;

export const getAppRedis = () => {
  if (!appRedis) {
    appRedis = new IORedis({
      ...baseOptions(),
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: Number(process.env.REDIS_COMMAND_TIMEOUT_MS || 500),
      lazyConnect: false,
    });

    let reportedDown = false;
    appRedis.on("error", (error) => {
      if (!reportedDown) {
        console.error("Redis (request path) unavailable:", error.message);
        reportedDown = true;
      }
    });
    appRedis.on("ready", () => {
      reportedDown = false;
    });

    appRedis.defineCommand("replaceIfOwner", { numberOfKeys: 1, lua: REPLACE_IF_OWNER });
    appRedis.defineCommand("deleteIfOwner", { numberOfKeys: 1, lua: DELETE_IF_OWNER });
  }

  return appRedis;
};

export const closeAppRedis = async () => {
  if (appRedis) {
    await appRedis.quit().catch(() => appRedis.disconnect());
    appRedis = null;
  }
};
