import cors from '@fastify/cors'
import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import type { Bot } from 'grammy'
import { TelegramInbox } from './bot/inbox.js'
import { telegramWebhook } from './bot/webhook.js'
import type { Config, DeliveryMode } from './config.js'
import type { Outbox } from './queue.js'
import type { Db } from './db/client.js'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { LiveHub } from './widget/live.js'
import type { RateLimit } from './widget/rate-limit.js'
import { widgetRoutes } from './widget/routes.js'
import type { Workspace } from './workspace.js'

export interface AppOptions {
  db: Db
  config: Config
  workspace: Workspace
  /**
   * The Telegram bot and its webhook secret; absent when TELEGRAM_BOT_TOKEN is not set. The inbox
   * (FR-30) is created when not given; index.ts passes its own to run the retry sweeper.
   */
  telegram?: { bot: Bot; webhookSecret: string; inbox?: TelegramInbox }
  outbox?: Outbox
  /** Live updates to open widgets; one is created when not given. */
  live?: LiveHub
  /** FR-36, FR-37: the mode a new conversation starts in; private chat when not given (no bot). */
  deliveryMode?: () => DeliveryMode
  /** Rate limits for visitors; tests pass their own. */
  limits?: { messages: RateLimit; uploads: RateLimit }
  /** Path of the built widget bundle served at /widget.js. */
  widgetScript?: string
  logger?: boolean
  /** Where logs go; stdout by default. Used by tests. */
  logStream?: NodeJS.WritableStream
}

// Privacy (spec: "Data privacy"): request logs carry only the method and path,
// never IP addresses, query strings, headers or bodies.
const loggerOptions = {
  serializers: {
    req: (req: { method: string; url: string }) => ({
      method: req.method,
      path: req.url.split('?')[0],
    }),
  },
}

export async function buildApp({
  db,
  config,
  workspace,
  telegram,
  outbox,
  live = new LiveHub(db),
  deliveryMode,
  limits,
  widgetScript = fileURLToPath(new URL('../widget/dist/chadder.js', import.meta.url)),
  logger = false,
  logStream,
}: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger ? { ...loggerOptions, ...(logStream ? { stream: logStream } : {}) } : false,
  })

  // Browsers may call the widget API only from the website's own origins (NFR: security).
  const allowed = new Set(config.widget.allowedOrigins)
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin
    if (origin && request.url.startsWith('/api/widget/') && !allowed.has(origin)) {
      return reply.code(403).send({ error: { code: 'origin_not_allowed', message: 'Origin not allowed' } })
    }
  })
  await app.register(cors, {
    origin: (origin, cb) => cb(null, origin !== undefined && allowed.has(origin)),
    allowedHeaders: ['Content-Type', 'Authorization'],
    methods: ['GET', 'POST'],
  })

  app.get('/health', async (_request, reply) => {
    try {
      await db.execute(sql`select 1`)
      return { status: 'ok' }
    } catch {
      return reply.code(503).send({ status: 'error', database: 'unavailable' })
    }
  })

  await app.register(widgetRoutes, { db, config, workspace, outbox, live, limits, deliveryMode })

  // The widget script for the website's <script> tag (FR-1). Loaded once, then cached.
  let script: Buffer | undefined
  app.get('/widget.js', async (_request, reply) => {
    try {
      script ??= await readFile(widgetScript)
    } catch {
      return reply.code(404).send('// The widget is not built. Run: npm run build:widget\n')
    }
    return reply
      .header('Content-Type', 'text/javascript; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300')
      .send(script)
  })
  if (telegram) {
    const { bot } = telegram
    const inbox =
      telegram.inbox ??
      new TelegramInbox({ db, botId: bot.botInfo.id, handle: (update) => bot.handleUpdate(update), api: () => bot.api })
    await app.register(telegramWebhook, { secret: telegram.webhookSecret, inbox })
    // Handlings still running finish before the database closes.
    app.addHook('onClose', async () => inbox.idle())
  }

  return app
}
