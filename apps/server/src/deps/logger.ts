import { config } from "@config";
import { createLogger } from "@libs/logger";

const logger = createLogger({
  env: config.env,
  level: config.env === "development" ? "debug" : "info",
  namespace: "umbra",
  pretty: config.env === "development" && process.env.NODE_ENV !== "production",
});

export { logger };
