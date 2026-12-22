import type { RobotsOverride, RobotsOverrideLog } from "@use-pith/core";
import type { Queryable } from "./queryable.js";

/** Postgres-backed {@link RobotsOverrideLog} over the `robots_overrides` table. */
export class PgRobotsOverrideLog implements RobotsOverrideLog {
  constructor(private readonly client: Queryable) {}

  async record({ operation, url, apiKeyId }: RobotsOverride): Promise<void> {
    await this.client.query(
      `INSERT INTO robots_overrides (operation, url, api_key_id) VALUES ($1, $2, $3)`,
      [operation, url, apiKeyId ?? null],
    );
  }
}

/** Thin factory mirroring the package convention. */
export function createPgRobotsOverrideLog(client: Queryable): PgRobotsOverrideLog {
  return new PgRobotsOverrideLog(client);
}
