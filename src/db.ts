import { Pool, PoolConfig } from 'pg';

/** Connection settings from the PG* environment variables. */
export function poolConfig(database = process.env.PGDATABASE ?? 'matching'): PoolConfig {
  return {
    host: process.env.PGHOST ?? 'localhost',
    port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER ?? 'postgres',
    password: process.env.PGPASSWORD ?? 'postgres',
    database,
  };
}

export const db = new Pool(poolConfig());
