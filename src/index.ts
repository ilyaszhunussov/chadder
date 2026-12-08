import { buildApp } from './app.js'
import { ALLOWED_UPDATES, createBot, WEBHOOK_PATH, webhookSecret } from './bot/bot.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { createDb, runMigrations } from './db/client.js'
import { ensureWorkspace } from './workspace.js'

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
const { workspace, created } = await ensureWorkspace(db)

let telegram: { bot: ReturnType<typeof createBot>['bot']; webhookSecret: string } | undefined
if (config.env.telegramBotToken) {
  const { bot } = createBot({
    token: config.env.telegramBotToken,
    setupCode: config.env.setupCode!,
    db,
    workspaceId: workspace.id,
  })
  await bot.init()
  telegram = { bot, webhookSecret: webhookSecret(config.env.telegramBotToken, workspace.sessionSecret) }
}

const app = await buildApp({ db, config, workspace, telegram, logger: true })
// The siteKey is public (it goes into the website's HTML), so logging it is safe.
app.log.info({ siteKey: workspace.publicKey, created }, 'workspace ready')

if (!telegram) {
  app.log.warn('TELEGRAM_BOT_TOKEN is not set; the Telegram bot is disabled')
} else if (!config.env.publicUrl) {
  app.log.warn('PUBLIC_URL is not set; the Telegram webhook is not registered')
} else {
  await telegram.bot.api.setWebhook(`${config.env.publicUrl}${WEBHOOK_PATH}`, {
    secret_token: telegram.webhookSecret,
    allowed_updates: [...ALLOWED_UPDATES],
  })
  app.log.info({ bot: telegram.bot.botInfo.username }, 'telegram webhook registered')
}

const shutdown = async () => {
  await app.close()
  await pool.end()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await app.listen({ port: config.env.port, host: config.env.host })
