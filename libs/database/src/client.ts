import type { AnyRelations, EmptyRelations } from "drizzle-orm";

import { drizzle } from "drizzle-orm/bun-sql";

const DEFAULT_OPTIONS = {
  // Bun.SQL reads idleTimeout in seconds.
  idleTimeout: 30,
  max: 10,
};

export const createDb = <TRelations extends AnyRelations = EmptyRelations>(
  connectionString: string,
  relations: TRelations,
  options: {
    max?: number;
    idleTimeout?: number;
  } = DEFAULT_OPTIONS,
) => {
  const client = new Bun.SQL({ ...options, url: connectionString });

  const db = drizzle<TRelations>({
    client,
    relations,
  });

  return {
    client: db,
    close: () => client.end(),
    ping: () => db.execute("SELECT 1"),
  };
};

/** A client with any relations, for code that only builds queries. */
export type Database = ReturnType<typeof createDb<AnyRelations>>["client"];
