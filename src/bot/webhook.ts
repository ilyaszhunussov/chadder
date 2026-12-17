// Telegram → backend (contracts): POST /api/telegram/webhook with the secret header.
// FR-30: the update is saved before the answer; a repeat is answered 200 and ignored; when it
// cannot be saved the answer is 500, so Telegram sends it again.
import type { FastifyInstance } from 'fastify'
import type { Update } from 'grammy/types'
import { WEBHOOK_PATH } from './bot.js'
import type { TelegramInbox } from './inbox.js'

export interface WebhookOptions {
  secret: string
  inbox: TelegramInbox
}

export async function telegramWebhook(app: FastifyInstance, { secret, inbox }: WebhookOptions) {
  app.post(WEBHOOK_PATH, async (request, reply) => {
    if (request.headers['x-telegram-bot-api-secret-token'] !== secret) {
      return reply.code(401).send({ error: { code: 'invalid_webhook_secret', message: 'Unauthorized' } })
    }
    const update = request.body as Update | undefined
    if (typeof update?.update_id !== 'number') {
      return reply.code(400).send({ error: { code: 'invalid_update', message: 'Not a Telegram update' } })
    }
    let isNew: boolean
    try {
      isNew = await inbox.receive(update)
    } catch {
      request.log.error({ updateId: update.update_id }, 'telegram update not saved')
      return reply.code(500).send({ error: { code: 'not_saved', message: 'Try again' } })
    }
    if (isNew) await inbox.processWithin(update.update_id)
    return { ok: true }
  })
}
