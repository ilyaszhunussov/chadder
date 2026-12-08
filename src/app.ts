import cors from '@fastify/cors'
import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import type { Bot } from 'grammy'
import { telegramWebhook } from './bot/webhook.js'
import type { Config } from './config.js'
import type { CardQueue } from './queue.js'
import type { Db } from './db/client.js'
import { widgetRoutes } from './widget/routes.js'
import type { Workspace } from './workspace.js'

export interface AppOptions {
  db: Db
  config: Config
  workspace: Workspace
  /** The Telegram bot and its webhook secret; absent when TELEGRAM_BOT_TOKEN is not set. */
  telegram?: { bot: Bot; webhookSecret: string }
  cards?: CardQueue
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
  cards,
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

  await app.register(widgetRoutes, { db, config, workspace, cards })
  if (telegram) await app.register(telegramWebhook, { bot: telegram.bot, secret: telegram.webhookSecret })

  return app
}
