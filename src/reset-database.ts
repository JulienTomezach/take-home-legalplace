import fs from "fs";
import path from "path";
import { Pool } from "pg";

const ROOT = path.join(__dirname, "..");

/** Drops everything, then runs the migrations and the seeds, in name order. */
export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query("drop schema public cascade");
  await pool.query("create schema public");
  await runSqlFiles(pool, path.join(ROOT, "migrations"));
  await runSqlFiles(pool, path.join(ROOT, "seeds"));
}

async function runSqlFiles(pool: Pool, directory: string): Promise<void> {
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    await pool.query(fs.readFileSync(path.join(directory, file), "utf8"));
  }
}
