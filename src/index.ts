import { buildApp } from './app.js'
import { createDb, runMigrations } from './db/client.js'

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error('DATABASE_URL is not set')
  process.exit(1)
}
const port = Number(process.env.PORT ?? 3000)
const host = process.env.HOST ?? '0.0.0.0'

const { db, pool } = createDb(databaseUrl)

// Migrations run before the service accepts requests (spec: "Architecture and stack").
await runMigrations(db)

const app = buildApp({ db, logger: true })

const shutdown = async () => {
  await app.close()
  await pool.end()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await app.listen({ port, host })
