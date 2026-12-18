import { buildApp } from './app.js'
import { ALLOWED_UPDATES, createBot, WEBHOOK_PATH, webhookSecret } from './bot/bot.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { createDb, runMigrations } from './db/client.js'
import { TelegramInbox } from './bot/inbox.js'
import { groupSendLimit } from './bot/group-limit.js'
import { startWorkers } from './bot/workers.js'
import { outbox as createOutbox, startQueue, type Outbox } from './queue.js'
import { LiveHub } from './widget/live.js'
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
const live = new LiveHub(db)

let telegram: { bot: ReturnType<typeof createBot>['bot']; webhookSecret: string; inbox: TelegramInbox } | undefined
let topics: ReturnType<typeof createBot>['topics'] | undefined
let stopInbox: (() => void) | undefined
let outbox: Outbox | undefined
let stopQueue: (() => Promise<void>) | undefined
if (config.env.telegramBotToken) {
  const boss = await startQueue(config.env.databaseUrl)
  outbox = createOutbox(boss)
  stopQueue = () => boss.stop({ graceful: true })

  const chadderBot = createBot({
    token: config.env.telegramBotToken,
    setupCode: config.env.setupCode!,
    db,
    config,
    workspaceId: workspace.id,
    outbox,
    live,
  })
  const { bot } = chadderBot
  topics = chadderBot.topics
  // About 20 messages a minute per group, and retry_after on 429 (FR-39, contracts: "Topics mode").
  bot.api.config.use(groupSendLimit())
  await bot.init()
  // The bot's menu button in private chats (FR-22: History is reachable from the menu).
  await bot.api
    .setMyCommands(
      [
        { command: 'history', description: 'Browse past chats' },
        { command: 'switch', description: 'Choose the chat your replies go to' },
        { command: 'finish', description: 'Finish the current chat' },
      ],
      { scope: { type: 'all_private_chats' } },
    )
    .catch(() => undefined)
  // FR-30: updates are saved before the webhook answers; the sweeper retries the ones that failed.
  const inbox = new TelegramInbox({ db, botId: bot.botInfo.id, handle: (update) => bot.handleUpdate(update), api: () => bot.api })
  stopInbox = inbox.start()
  telegram = { bot, webhookSecret: webhookSecret(config.env.telegramBotToken, workspace.sessionSecret), inbox }
  await startWorkers(boss, { db, api: bot.api, config, live, topicsCheck: () => topics })
  // FR-37: in topics mode, check the group now; until it is ready new chats use private chat.
  await topics.check('startup')
}

const app = await buildApp({
  db,
  config,
  workspace,
  telegram,
  outbox,
  live,
  deliveryMode: topics && (() => topics!.modeForNewConversation()),
  logger: true,
})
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
  stopInbox?.()
  await app.close()
  await stopQueue?.()
  await pool.end()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await app.listen({ port: config.env.port, host: config.env.host })
