import { config } from "@config";
import Redis from "ioredis";

import { logger } from "./logger";

export const redis = new Redis(config.redisUrl, {
  commandTimeout: 2000,
  maxRetriesPerRequest: 1,
});

redis.on("error", (err) => {
  logger.error(err, "Redis error");
});
