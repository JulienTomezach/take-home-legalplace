// A separate database for the integration tests, so running the tests never
// wipes the data you are working with. Created on first use, on the same
// server as the PG* environment variables point to.

import { Pool } from "pg";
import { poolConfig } from "./db";
import { resetDatabase } from "./reset-database";

const TEST_DATABASE = process.env.PGTEST_DATABASE ?? "matching_test";

/** Returns a pool on a freshly reset test database. */
export async function freshTestDatabase(): Promise<Pool> {
  const admin = new Pool(poolConfig());
  try {
    const exists = await admin.query("select 1 from pg_database where datname = $1", [TEST_DATABASE]);
    if (exists.rowCount === 0) {
      // Identifiers can't be query parameters; the name comes from our own config.
      await admin.query(`create database "${TEST_DATABASE.replace(/"/g, '""')}"`);
    }
  } finally {
    await admin.end();
  }
  const pool = new Pool(poolConfig(TEST_DATABASE));
  await resetDatabase(pool);
  return pool;
}
