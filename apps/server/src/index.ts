// oxlint-disable no-magic-numbers
import { logger } from "@deps/logger";

import { app } from "./app";
import { config } from "./config";

app.listen(config.port, () => {
  logger.info(
    `Server is running on port ${config.port} in ${config.env} mode.`,
  );
});

const shutdown = (): void => {
  logger.info("Shutting down server...");
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
