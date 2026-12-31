import { config } from "@config";
import { createLogger } from "@libs/logger";

const logger = createLogger({
  env: config.env,
  level: "debug",
  namespace: "umbra",
  pretty: config.env !== "production",
});

export { logger };
