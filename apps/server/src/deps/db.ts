import { config } from "@config";
import { schema, createDb } from "@libs/database";

export const db = createDb(config.databaseUrl, {
  ...schema.authRelations,
});
