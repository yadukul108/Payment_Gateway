import IORedis from "ioredis";
import dotenv from "dotenv";

dotenv.config();

let redisClient = null;

export const getRedisConnection = () => {
  if (!redisClient) {
    redisClient = new IORedis({
      host: process.env.REDIS_HOST || "localhost",
      port: Number(process.env.REDIS_PORT || 6379),
      db: Number(process.env.REDIS_DB || 0),
      password: process.env.REDIS_PASSWORD || undefined,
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
