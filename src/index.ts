import { buildApp } from './app.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { createDb, runMigrations } from './db/client.js'

let config: Config
try {
  config = loadConfig()
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message)
    process.exit(1)
  }
  throw e
}

const { db, pool } = createDb(config.env.databaseUrl)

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

await app.listen({ port: config.env.port, host: config.env.host })
