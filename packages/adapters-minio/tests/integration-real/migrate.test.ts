import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { PgPoolQueryable } from "@use-pith/adapters-pg";
import { runMigrations } from "../../src/index.js";

const url = process.env.PG_DATABASE_URL;

describe.skipIf(!url)("runMigrations (real Postgres)", () => {
  it("is safe when several processes start at once on an empty database", async () => {
    const schema = "migrate_race_minio";
    const admin = new Pool({ connectionString: url });
    const pools = Array.from(
      { length: 4 },
      () => new Pool({ connectionString: url, options: `-c search_path=${schema}` }),
    );
    try {
      for (let round = 0; round < 10; round++) {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await admin.query(`CREATE SCHEMA ${schema}`);
        await Promise.all(pools.map((pool) => runMigrations(new PgPoolQueryable(pool))));
      }
      const { rows } = await admin.query("SELECT to_regclass($1) AS found", [
        `${schema}.freshness_meta`,
      ]);
      expect(rows[0].found).not.toBeNull();
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await Promise.all([admin, ...pools].map((pool) => pool.end()));
    }
  });
});
