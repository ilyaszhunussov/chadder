import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { relayVisitorMessage } from '../src/bot/relay.js'
import { startWorkers } from '../src/bot/workers.js'
import type { Db } from '../src/db/client.js'
import { messages, operators, workspaces } from '../src/db/schema.js'
import { outbox, startQueue, type Outbox } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_700
const anna: TgUser = { id: 21, first_name: 'Anna', last_name: 'M.', username: 'anna' }
const ilyas: TgUser = { id: 22, first_name: 'Ilyas', username: 'ilyas' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

const outboxNow = (): Outbox => inlineOutbox(db, () => bot.api, config)

async function visitor(name = 'Jane Doe') {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `msg-${Date.now()}-${++seq}`, name }),
    },
  })
  const token = session.json().visitorToken as string
  return {
    async say(text: string) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/widget/messages',
        headers: { authorization: `Bearer ${token}` },
        payload: { text },
      })
      return res.json().conversation as { id: string; number: number }
    },
    async transcript() {
      const res = await app.inject({
        method: 'GET',
        url: '/api/widget/conversation',
        headers: { authorization: `Bearer ${token}` },
      })
      return res.json().conversation as {
        messages: { authorType: string; operatorName: string | null; text: string }[]
      }
    },
  }
}

const take = (user: TgUser, n: number) => deliver(app, secret, tg.callback(user, `take:${n}`))
const write = async (user: TgUser, text: string) => void (await deliver(app, secret, tg.privateMessage(user, text)))

async function writeReply(user: TgUser, text: string, replyTo: { messageId: number; text: string }) {
  const update = tg.privateMessage(user, text) as unknown as { message: Record<string, unknown> }
  update.message.reply_to_message = {
    message_id: replyTo.messageId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: user.id, type: 'private' },
    from: { id: BOT_INFO.id, is_bot: true, first_name: 'Chadder Test' },
    text: replyTo.text,
  }
  await deliver(app, secret, update)
}

const operatorOf = async (user: TgUser) =>
  (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!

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
    outbox: outboxNow(),
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox: outboxNow() })
  tg.members.set(anna.id, 'member').set(ilyas.id, 'creator')
  for (const user of [anna, ilyas]) await deliver(app, secret, tg.privateMessage(user, '/start'))
})

afterAll(async () => {
  await app.close()
})

beforeEach(() => tg.reset())

describe('SC-4: visitor → operator', () => {
  it('a visitor message in a taken conversation goes to the operator, labelled with the number', async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await take(anna, c.number)
    tg.reset()

    await jane.say('The <Upload> button does nothing')
    expect(tg.sent(anna.id)).toEqual([`<b>#${c.number} · Jane:</b> The &lt;Upload&gt; button does nothing`])
    const [stored] = await db.select().from(messages).where(eq(messages.text, 'The <Upload> button does nothing'))
    expect(stored!.deliveredToTgAt).not.toBeNull()
    // The card no longer counts messages once the chat is taken (FR-12).
    expect(tg.callsOf('editMessageText', GROUP)).toHaveLength(0)
  })

  it('messages of a conversation nobody took stay on the card', async () => {
    const jane = await visitor()
    await jane.say('Anyone?')
    await jane.say('Hello?')
    expect(tg.sent(anna.id)).toHaveLength(0)
    expect(tg.callsOf('editMessageText', GROUP).at(-1)?.payload.text).toContain('💬 2 messages')
  })

  it('a message is never delivered twice', async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await take(anna, c.number)
    await jane.say('Once only')
    const [stored] = await db.select().from(messages).where(eq(messages.text, 'Once only'))
    expect(await relayVisitorMessage({ db, api: bot.api, config }, stored!.id)).toBe('already_sent')
  })
})

describe('SC-4 / FR-15: operator → visitor', () => {
  it('what the operator writes reaches the visitor, signed with the first name only (FR-28)', async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await take(anna, c.number)
    await write(anna, 'Hi Jane! Which file format are you uploading?')

    const { messages: transcript } = await jane.transcript()
    expect(transcript.at(-1)).toMatchObject({
      authorType: 'operator',
      operatorName: 'Anna',
      text: 'Hi Jane! Which file format are you uploading?',
    })
    // Nothing is echoed back to the operator on success.
    expect(tg.sent(anna.id).filter((t) => t.includes('Which file format'))).toHaveLength(0)
  })

  it('with several chats, a reply goes to the chat of the replied message; plain text to the active one', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Question one')
    const c2 = await marco.say('Question two')
    await take(ilyas, c1.number)
    await take(ilyas, c2.number) // the last taken chat is active
    tg.reset()

    await jane.say('Still there?')
    const relayed = tg.lastSent(ilyas.id)!
    await writeReply(ilyas, 'Yes, Jane!', { messageId: relayed.messageId, text: `#${c1.number} · Jane: Still there?` })
    await write(ilyas, 'Hello Marco')

    expect((await jane.transcript()).messages.at(-1)!.text).toBe('Yes, Jane!')
    expect((await marco.transcript()).messages.at(-1)!.text).toBe('Hello Marco')
    expect((await operatorOf(ilyas)).activeConversationId).toBe(c2.id)
  })

  it('/switch lists my chats and switches the active one', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('One')
    const c2 = await marco.say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    tg.reset()

    await write(anna, '/switch')
    const list = tg.lastSent(anna.id)!
    expect(list.text).toBe('Choose the chat your messages go to:')
    const buttons = list.reply_markup.inline_keyboard.map((row: { text: string; callback_data: string }[]) => row[0])
    expect(buttons).toContainEqual({ text: `#${c1.number} · Jane`, callback_data: `switch:${c1.number}` })
    expect(buttons).toContainEqual({ text: `✓ #${c2.number} · Marco`, callback_data: `switch:${c2.number}` })

    await deliver(app, secret, tg.callback(anna, `switch:${c1.number}`, { chatId: anna.id, messageId: list.messageId }))
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    // With the last messages of that chat, so it is clear where it stopped.
    expect(tg.lastSent(anna.id)!.text).toBe(`Now replying to chat #${c1.number} · Jane.\n\nJane: One`)

    await write(anna, `/switch ${c2.number}`)
    expect((await operatorOf(anna)).activeConversationId).toBe(c2.id)
    await write(anna, 'To Marco')
    expect((await marco.transcript()).messages.at(-1)!.text).toBe('To Marco')
  })

  it('/switch to a chat that is not mine is refused', async () => {
    const c = await (await visitor()).say('Hi')
    await take(ilyas, c.number)
    const mine = await (await visitor()).say('Hi')
    await take(anna, mine.number)
    await write(anna, `/switch ${c.number}`)
    expect(tg.sent(anna.id).at(-1)).toMatch(/not assigned to you/)
  })

  it('replying to a chat that was reassigned away is not sent', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await take(anna, c.number)
    await jane.say('Still there?')
    const relayed = tg.lastSent(anna.id)!
    await deliver(app, secret, tg.callback(ilyas, `assign_to:${c.number}:${ilyas.id}`))
    await writeReply(anna, 'Late answer', { messageId: relayed.messageId, text: `#${c.number} · Jane: Still there?` })
    expect(tg.sent(anna.id).at(-1)).toBe(`Not sent: chat #${c.number} was reassigned to @ilyas.`)
    expect((await jane.transcript()).messages.some((m) => m.text === 'Late answer')).toBe(false)
  })

  it('without any open chat the operator gets a hint', async () => {
    const loner: TgUser = { id: 23, first_name: 'Lena' }
    tg.members.set(loner.id, 'member')
    await write(loner, 'hello?')
    expect(tg.sent(loner.id).at(-1)).toMatch(/no open chats/)
  })

  it('with one open chat and none active, plain text is not sent: the bot asks which chat (FR-15)', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    const solo: TgUser = { id: 24, first_name: 'Sam', username: 'sam' }
    tg.members.set(solo.id, 'member')
    await write(solo, '/start')
    await take(solo, c.number)
    const me = await operatorOf(solo)
    await db.update(operators).set({ activeConversationId: null }).where(eq(operators.id, me.id))
    await write(solo, 'Got it')
    expect((await jane.transcript()).messages.at(-1)!.text).toBe('Hi')
    expect(tg.lastSent(solo.id)!.text).toBe('Which chat is this for?')
  })
})

describe('through the send queue', () => {
  let boss: PgBoss
  let queuedApp: FastifyInstance

  beforeAll(async () => {
    boss = await startQueue(config.env.databaseUrl, { retryLimit: 5, retryDelay: 1, retryBackoff: false })
    await startWorkers(boss, { db, api: bot.api, config })
    queuedApp = await buildApp({ db, config, workspace, outbox: outbox(boss) })
  })

  afterAll(async () => {
    await queuedApp.close()
    await boss.stop({ graceful: false, timeout: 1000 })
    await (await testDb()).close()
  })

  async function waitFor(check: () => boolean, timeoutMs = 15_000) {
    const start = Date.now()
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out')
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  it('messages reach the operator in the order they were written, even through an outage (FR-21)', async () => {
    const session = await queuedApp.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `fifo-${Date.now()}`, name: 'Jane' }) },
    })
    const auth = { authorization: `Bearer ${session.json().visitorToken}` }
    const say = (text: string) =>
      queuedApp.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })

    const first = (await say('m0')).json().conversation
    await take(anna, first.number)
    tg.reset()
    tg.failures.set('sendMessage', 2) // Telegram is down for the first attempts
    for (let i = 1; i <= 5; i++) await say(`m${i}`)

    // Delivered messages only; failed attempts during the outage are not in the chat.
    const relayed = () =>
      [...tg.messages.entries()]
        .filter(([key, m]) => key.startsWith(`${anna.id}:`) && m.text.startsWith(`<b>#${first.number} ·`))
        .map(([, m]) => m.text)
    await waitFor(() => relayed().length === 5)
    expect(relayed().map((t) => t.split(' ').at(-1))).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })
})
