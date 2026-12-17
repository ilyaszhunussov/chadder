import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { Bot } from 'grammy'
import type { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { startWorkers } from '../src/bot/workers.js'
import { syncCard } from '../src/bot/card-sync.js'
import type { Db } from '../src/db/client.js'
import { conversations, workspaces } from '../src/db/schema.js'
import { outbox, startQueue } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, FakeTelegram } from './fake-telegram.js'
import { identityToken, testConfig, testDb } from './helpers.js'

const GROUP = -100_500
const config = {
  ...testConfig(),
  card: {
    fields: [
      { claim: 'name', label: 'Name' },
      { claim: 'meta.companyName', label: 'Company' },
    ],
    pageQueryParams: [],
  },
}

let db: Db
let workspace: Workspace
let tg: FakeTelegram
let bot: Bot
let app: FastifyInstance
let seq = 0

async function newVisitorToken(extra: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      pageUrl: 'https://acme.example/pricing',
      identityToken: await identityToken({
        sub: `card-${Date.now()}-${++seq}`,
        name: 'Jane Doe',
        meta: { companyName: 'Acme Inc.' },
        ...extra,
      }),
    },
  })
  return res.json().visitorToken as string
}

async function send(visitorToken: string, text: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/messages',
    headers: { authorization: `Bearer ${visitorToken}` },
    payload: { text },
  })
  return res.json().conversation.id as string
}

const cardIdOf = async (conversationId: string) =>
  (await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]!.tgCardMessageId

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  bot = new Bot(BOT_TOKEN, { botInfo: BOT_INFO })
  tg = new FakeTelegram()
  tg.attach(bot)
  app = await buildApp({ db, config, workspace })
})

afterAll(async () => {
  await app.close()
})

beforeEach(() => tg.reset())

describe('syncCard: one card per conversation, edited in place', () => {
  const deps = () => ({ db, api: bot.api, config })

  it('posts the card to the team group on the first message (FR-9)', async () => {
    const id = await send(await newVisitorToken(), 'Hi! I cannot upload my invoice.')
    expect(await syncCard(deps(), id)).toBe('posted')

    const [call] = tg.callsOf('sendMessage', GROUP)
    expect(call!.payload.parse_mode).toBe('HTML')
    expect(call!.payload.text).toContain('🆕 New chat!')
    expect(call!.payload.text).toContain('Name: Jane Doe')
    expect(call!.payload.text).toContain('Company: Acme Inc.')
    expect(call!.payload.text).toContain('🌐 Page: /pricing')
    expect(call!.payload.text).toContain('“Hi! I cannot upload my invoice.”')
    expect(await cardIdOf(id)).toEqual(expect.any(Number))
  })

  it('later messages edit the same card and update the counter (FR-11, FR-12)', async () => {
    const vt = await newVisitorToken()
    const id = await send(vt, 'First')
    await syncCard(deps(), id)
    const cardId = await cardIdOf(id)
    await send(vt, 'Second')
    await send(vt, 'Third')

    expect(await syncCard(deps(), id)).toBe('edited')
    expect(tg.callsOf('sendMessage', GROUP)).toHaveLength(1)
    const [edit] = tg.callsOf('editMessageText', GROUP)
    expect(edit!.payload.message_id).toBe(cardId)
    expect(edit!.payload.text).toContain('💬 3 messages')
    expect(edit!.payload.text).toContain('“First”')
  })

  it('treats "message is not modified" as done', async () => {
    const id = await send(await newVisitorToken(), 'Hello')
    await syncCard(deps(), id)
    await syncCard(deps(), id)
    expect(await syncCard(deps(), id)).toBe('unchanged')
  })

  it('posts a new card if someone deleted the old one', async () => {
    const id = await send(await newVisitorToken(), 'Hello')
    await syncCard(deps(), id)
    const oldCard = await cardIdOf(id)
    tg.messages.delete(`${GROUP}:${oldCard}`)
    expect(await syncCard(deps(), id)).toBe('posted')
    expect(await cardIdOf(id)).not.toBe(oldCard)
  })

  it('a finished conversation gets a card without buttons', async () => {
    const id = await send(await newVisitorToken(), 'Hello')
    await syncCard(deps(), id)
    await db
      .update(conversations)
      .set({ status: 'finished', finishedBy: 'visitor', finishedAt: new Date() })
      .where(eq(conversations.id, id))
    expect(await syncCard(deps(), id)).toBe('edited')
    const [edit] = tg.callsOf('editMessageText', GROUP)
    expect(edit!.payload.text).toContain('Finished by visitor')
    expect(edit!.payload.reply_markup).toEqual({ inline_keyboard: [] })
  })

  it('throws when Telegram is down, so the queue retries (FR-21)', async () => {
    const id = await send(await newVisitorToken(), 'Hello')
    tg.failures.set('sendMessage', 1)
    await expect(syncCard(deps(), id)).rejects.toThrow()
    expect(await syncCard(deps(), id)).toBe('posted')
  })

  it('skips when no team group is set up yet', async () => {
    const id = await send(await newVisitorToken(), 'Hello')
    await db.update(workspaces).set({ tgGroupId: null }).where(eq(workspaces.id, workspace.id))
    try {
      expect(await syncCard(deps(), id)).toBe('skipped')
    } finally {
      await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
    }
  })
})

describe('through the send queue (pg-boss)', () => {
  let boss: PgBoss
  let queuedApp: FastifyInstance

  beforeAll(async () => {
    const { databaseUrl } = testConfig().env
    boss = await startQueue(databaseUrl, { retryLimit: 5, retryDelay: 1, retryBackoff: false })
    await startWorkers(boss, { db, api: bot.api, config })
    queuedApp = await buildApp({ db, config, workspace, outbox: outbox(boss) })
  })

  afterAll(async () => {
    await queuedApp.close()
    await boss.stop({ graceful: false, timeout: 1000 })
    await (await testDb()).close()
  })

  async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
    const start = Date.now()
    while (!(await check())) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out')
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  async function sendQueued(visitorToken: string, text: string) {
    const res = await queuedApp.inject({
      method: 'POST',
      url: '/api/widget/messages',
      headers: { authorization: `Bearer ${visitorToken}` },
      payload: { text },
    })
    return res.json().conversation.id as string
  }

  it('a visitor message produces the card within 5 seconds (acceptance: SC-1)', async () => {
    const started = Date.now()
    const id = await sendQueued(await newVisitorToken(), 'Is anyone there?')
    await waitFor(async () => (await cardIdOf(id)) !== null)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('three quick messages give exactly one card with a counter (FR-9, FR-12)', async () => {
    const vt = await newVisitorToken()
    const id = await sendQueued(vt, 'One')
    await sendQueued(vt, 'Two')
    await sendQueued(vt, 'Three')
    await waitFor(async () => {
      const cardId = await cardIdOf(id)
      return cardId !== null && tg.messages.get(`${GROUP}:${cardId}`)?.text.includes('💬 3 messages') === true
    })
    const cardId = await cardIdOf(id)
    expect(tg.callsOf('sendMessage', GROUP).filter((c) => String(c.payload.text).includes('“One”'))).toHaveLength(1)
    expect(tg.messages.get(`${GROUP}:${cardId}`)!.text).toContain('“One”')
  })

  it('nothing is lost while Telegram is down: the card arrives after retries (FR-21)', async () => {
    tg.failures.set('sendMessage', 2)
    const id = await sendQueued(await newVisitorToken(), 'Hello during an outage')
    await waitFor(async () => (await cardIdOf(id)) !== null, 15_000)
    const attempts = tg.callsOf('sendMessage', GROUP).filter((c) =>
      String(c.payload.text).includes('Hello during an outage'),
    )
    expect(attempts).toHaveLength(3)
  })
})
