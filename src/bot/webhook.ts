// Telegram → backend (contracts): POST /api/telegram/webhook with the secret header.
import type { FastifyInstance } from 'fastify'
import { webhookCallback, type Bot } from 'grammy'
import { WEBHOOK_PATH } from './bot.js'

export interface WebhookOptions {
  bot: Bot
  secret: string
}

export async function telegramWebhook(app: FastifyInstance, { bot, secret }: WebhookOptions) {
  const handle = webhookCallback(bot, 'fastify', { secretToken: secret })
  app.post(WEBHOOK_PATH, async (request, reply) => {
    if (request.headers['x-telegram-bot-api-secret-token'] !== secret) {
      return reply.code(401).send({ error: { code: 'invalid_webhook_secret', message: 'Unauthorized' } })
    }
    return handle(request, reply)
  })
}
