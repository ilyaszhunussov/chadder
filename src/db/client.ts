import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as schema from './schema.js'

export type Db = NodePgDatabase<typeof schema>

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

export function createDb(databaseUrl: string): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: databaseUrl })
  // An idle connection dropped by PostgreSQL (restart, failover) is reported here. Without a
  // listener Node would exit; the pool simply opens a new connection next time (FR-30).
  pool.on('error', (err) => console.error(JSON.stringify({ level: 50, msg: 'database connection lost', err: err.name })))
  return { db: drizzle(pool, { schema }), pool }
}

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder })
}
