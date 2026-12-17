// Release 0.2, task 20: a visitor message is saved together with the job that delivers it
// (FR-21), and a resend with the same clientMessageId saves nothing new (FR-31).
import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot } from '../src/bot/bot.js'
import { startWorkers } from '../src/bot/workers.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, workspaces } from '../src/db/schema.js'
import { CARD_SYNC, outbox, startQueue, type Outbox } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, FakeTelegram } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_920
const config = testConfig()
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

async function session(app: FastifyInstance) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `delivery-${Date.now()}-${++seq}`, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${res.json().visitorToken}` }
  return {
    send: (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload }),
    end: () => app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth }),
  }
}

const countMessages = async (conversationId: string) =>
  (await db.select().from(messages).where(eq(messages.conversationId, conversationId))).length

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  ;({ bot } = createBot({ token: BOT_TOKEN, setupCode: 'x', db, config, workspaceId: workspace.id, botInfo: BOT_INFO }))
  tg.attach(bot)
})

afterAll(async () => {
  await (await testDb()).close()
})

describe('FR-21: the delivery job is saved with the message', () => {
  let boss: PgBoss
  let app: FastifyInstance

  beforeAll(async () => {
    boss = await startQueue(config.env.databaseUrl, { retryLimit: 5, retryDelay: 1, retryBackoff: false })
    app = await buildApp({ db, config, workspace, outbox: outbox(boss) })
  })

  afterAll(async () => {
    await app.close()
    await boss.stop({ graceful: false, timeout: 1000 })
  })

  it('an accepted message has its card job in the queue, and the card appears once workers run (a restart in between)', async () => {
    const res = await (await session(app)).send({ text: 'Is anyone there?' })
    expect(res.statusCode).toBe(201)
    const conversationId = res.json().conversation.id as string

    // No workers yet, as if Chadder stopped right after answering: the job is already saved.
    const jobs = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pgboss.job where name = ${CARD_SYNC} and data->>'conversationId' = ${conversationId}`,
    )
    expect(jobs.rows[0]!.n).toBe(1)

    await startWorkers(boss, { db, api: bot.api, config })
    const started = Date.now()
    while (!(await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]!.tgCardMessageId) {
      if (Date.now() - started > 10_000) throw new Error('the card never appeared')
      await new Promise((r) => setTimeout(r, 100))
    }
  })

  it('when the job cannot be saved, the message is not saved either and the widget gets an error', async () => {
    const broken: Outbox = {
      ...inlineOutbox(db, () => bot.api, config),
      inTransaction: () => ({
        card: async () => {
          throw new Error('simulated queue failure')
        },
        relay: async () => {
          throw new Error('simulated queue failure')
        },
        afterCommit: async () => {},
      }),
    }
    const brokenApp = await buildApp({ db, config, workspace, outbox: broken })
    const before = await db.select({ n: sql<number>`count(*)::int` }).from(messages)
    const res = await (await session(brokenApp)).send({ text: 'Lost?' })
    expect(res.statusCode).toBe(500)
    const after = await db.select({ n: sql<number>`count(*)::int` }).from(messages)
    expect(after[0]!.n).toBe(before[0]!.n)
    await brokenApp.close()
  })
})

describe('FR-31: a resend with the same clientMessageId saves nothing new', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await buildApp({ db, config, workspace, outbox: inlineOutbox(db, () => bot.api, config) })
  })
  afterAll(async () => {
    await app.close()
  })

  it('the second send returns 200 with the same message, and the card is not touched again', async () => {
    const jane = await session(app)
    const clientMessageId = randomUUID()
    const first = await jane.send({ clientMessageId, text: 'Hello' })
    tg.reset()
    const again = await jane.send({ clientMessageId, text: 'Hello' })
    expect(first.statusCode).toBe(201)
    expect(again.statusCode).toBe(200)
    expect(again.json().message.id).toBe(first.json().message.id)
    expect(await countMessages(first.json().conversation.id)).toBe(1)
    expect(tg.calls).toHaveLength(0)
  })

  it('ids belong to one visitor: another visitor with the same id gets their own message', async () => {
    const clientMessageId = randomUUID()
    const a = await (await session(app)).send({ clientMessageId, text: 'From A' })
    const b = await (await session(app)).send({ clientMessageId, text: 'From B' })
    expect(b.statusCode).toBe(201)
    expect(b.json().message.id).not.toBe(a.json().message.id)
  })

  it('a resend after the chat ended does not open a new conversation', async () => {
    const jane = await session(app)
    const clientMessageId = randomUUID()
    const first = await jane.send({ clientMessageId, text: 'Bye' })
    await jane.end()
    const again = await jane.send({ clientMessageId, text: 'Bye' })
    expect(again.statusCode).toBe(200)
    expect(again.json().conversation.id).toBe(first.json().conversation.id)
  })

  it('sends without an id still work (an older widget)', async () => {
    const res = await (await session(app)).send({ text: 'No id' })
    expect(res.statusCode).toBe(201)
  })
})
