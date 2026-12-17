// Release 0.2, task 19: Telegram updates are saved, retried and handled once (FR-30).
import type { FastifyInstance } from 'fastify'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { TelegramInbox } from '../src/bot/inbox.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, operators, telegramUpdates, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_910
const anna: TgUser = { id: 51, first_name: 'Anna', username: 'anna' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let inbox: TelegramInbox
let bot: ReturnType<typeof createBot>['bot']
let seq = 0
let downloadDelayMs = 0

async function visitor() {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `inbox-${Date.now()}-${++seq}`, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return res.json().conversation as { id: string; number: number }
    },
  }
}

const operatorTexts = async (conversationId: string) =>
  (await db.select().from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.authorType, 'operator')))).map(
    (m) => m.text,
  )

/**
 * Makes the next N inserts into messages fail, like a database hiccup. Counted with a sequence,
 * because the failed transaction rolls back everything else.
 */
async function failMessageInserts(n: number) {
  await db.execute(sql`drop sequence if exists test_fail_seq`)
  await db.execute(sql`create sequence test_fail_seq`)
  await db.execute(
    sql.raw(`
    create or replace function test_fail_message_insert() returns trigger language plpgsql as $$
    begin
      if nextval('test_fail_seq') <= ${n} then raise exception 'simulated database failure'; end if;
      return new;
    end $$`),
  )
  await db.execute(sql`drop trigger if exists test_fail_message_insert on messages`)
  await db.execute(sql`create trigger test_fail_message_insert before insert on messages for each row execute function test_fail_message_insert()`)
}

/** Everything that failed is due now (instead of waiting for the backoff). */
const makeDue = () => db.update(telegramUpdates).set({ nextAttemptAt: sql`now()` })

async function takenChat() {
  const c = await (await visitor()).say('Hi')
  await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
  return c
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  ;({ bot } = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-42',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => bot.api, config),
    downloadFile: async (path) => {
      if (downloadDelayMs) await new Promise((r) => setTimeout(r, downloadDelayMs))
      return tg.download(path)
    },
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  inbox = new TelegramInbox({ db, botId: BOT_INFO.id, handle: (u) => bot.handleUpdate(u), api: () => bot.api, maxAttempts: 3 })
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret, inbox },
    outbox: inlineOutbox(db, () => bot.api, config),
  })
  tg.members.set(anna.id, 'member')
  await deliver(app, secret, tg.privateMessage(anna, '/start'))
})

afterAll(async () => {
  await db.execute(sql`drop trigger if exists test_fail_message_insert on messages`)
  await db.execute(sql`drop sequence if exists test_fail_seq`)
  await app.close()
  await (await testDb()).close()
})

beforeEach(async () => {
  tg.reset()
  downloadDelayMs = 0
  ;(inbox as unknown as { budgetMs: number }).budgetMs = 8_000
  await db.execute(sql`drop trigger if exists test_fail_message_insert on messages`)
  await db.update(conversations).set({ status: 'finished', finishedAt: new Date() })
  await db.update(operators).set({ activeConversationId: null })
})

describe('FR-30: an update that arrives twice is handled once', () => {
  it('the same operator message delivered twice reaches the visitor once', async () => {
    const c = await takenChat()
    const update = tg.privateMessage(anna, 'Your invoice is fixed')
    const first = await deliver(app, secret, update)
    const second = await deliver(app, secret, update)
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(await operatorTexts(c.id)).toEqual(['Your invoice is fixed'])
  })

  it('a slow update is answered within the budget, and its repeat is not handled again', async () => {
    const c = await takenChat()
    ;(inbox as unknown as { budgetMs: number }).budgetMs = 50
    downloadDelayMs = 400
    tg.files.set('slow-1', Buffer.from('%PDF-1.4 big'))
    const update = tg.privateDocument(anna, 'slow-1', 'big.pdf', 'application/pdf', 'The big file')

    const started = Date.now()
    await deliver(app, secret, update)
    expect(Date.now() - started).toBeLessThan(350) // answered before the download finished
    await deliver(app, secret, update) // Telegram resends it
    await inbox.idle()
    expect(await operatorTexts(c.id)).toEqual(['The big file'])
  })

  it('a repeated button press update does not run twice', async () => {
    const c = await (await visitor()).say('Hi')
    const press = tg.callback(anna, `take:${c.number}`)
    await deliver(app, secret, press)
    tg.reset()
    await deliver(app, secret, press)
    expect(tg.callsOf('sendMessage', anna.id)).toHaveLength(0)
  })
})

describe('FR-30: a failed handling is retried', () => {
  it('an operator message that hit a database failure reaches the visitor on the retry', async () => {
    const c = await takenChat()
    await failMessageInserts(1)
    const res = await deliver(app, secret, tg.privateMessage(anna, 'Here is the answer'))
    expect(res.statusCode).toBe(200) // saved, so Telegram need not resend
    expect(await operatorTexts(c.id)).toEqual([])

    await makeDue()
    await inbox.processDue()
    expect(await operatorTexts(c.id)).toEqual(['Here is the answer'])
    expect(tg.sent(anna.id).some((t) => t.includes('was not sent'))).toBe(false)
  })

  it('after the last attempt the operator is told the message was not sent', async () => {
    const c = await takenChat()
    await failMessageInserts(10)
    await deliver(app, secret, tg.privateMessage(anna, 'This will not go through'))
    for (let i = 0; i < 3; i++) {
      await makeDue()
      await inbox.processDue()
    }
    expect(await operatorTexts(c.id)).toEqual([])
    expect(tg.sent(anna.id).at(-1)).toBe('⚠️ This message was not sent. Please send it again.')
    // Given up: no more attempts.
    await db.execute(sql`drop trigger if exists test_fail_message_insert on messages`)
    await makeDue()
    expect(await inbox.processDue()).toBe(0)
  })

  it('an update that cannot be saved is answered 500, so Telegram sends it again', async () => {
    const c = await takenChat()
    await db.execute(sql`
      create or replace function test_refuse_update() returns trigger language plpgsql as $$
      begin raise exception 'simulated database failure'; end $$`)
    await db.execute(sql`create trigger test_refuse_update before insert on telegram_updates for each row execute function test_refuse_update()`)
    const update = tg.privateMessage(anna, 'Saved later')
    const refused = await deliver(app, secret, update)
    await db.execute(sql`drop trigger test_refuse_update on telegram_updates`)
    expect(refused.statusCode).toBe(500)

    const resent = await deliver(app, secret, update)
    expect(resent.statusCode).toBe(200)
    expect(await operatorTexts(c.id)).toEqual(['Saved later'])
  })
})
