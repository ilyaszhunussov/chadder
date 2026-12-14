import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, operators, watchers, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_900
const anna: TgUser = { id: 41, first_name: 'Anna', username: 'anna' }
const ilyas: TgUser = { id: 42, first_name: 'Ilyas', username: 'ilyas' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

async function visitor(sub = `fin-${Date.now()}-${++seq}`) {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return res.json().conversation as { id: string; number: number }
    },
    end: () => app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth }),
    current: async () =>
      (await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })).json().conversation,
  }
}

const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const cardOf = async (id: string) => tg.messages.get(`${GROUP}:${(await load(id)).tgCardMessageId}`)!
const systemMessages = async (id: string) =>
  (
    await db
      .select({ text: messages.text })
      .from(messages)
      .where(and(eq(messages.conversationId, id), eq(messages.authorType, 'system')))
  ).map((m) => m.text)
const take = (user: TgUser, n: number) => deliver(app, secret, tg.callback(user, `take:${n}`))
const command = (user: TgUser, text: string) => deliver(app, secret, tg.privateMessage(user, text))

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
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config),
  })
  tg.members.set(anna.id, 'member').set(ilyas.id, 'creator')
  for (const user of [anna, ilyas]) await command(user, '/start')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('SC-4 / FR-17: the operator finishes the conversation', () => {
  it('the Finish button ends it: the visitor gets the closing text, the card shows who and how long', async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await take(anna, c.number)
    const takenDm = tg.lastSent(anna.id)!
    tg.reset()

    await deliver(app, secret, tg.callback(anna, `finish:${c.number}`, { chatId: anna.id, messageId: takenDm.messageId }))

    expect(await load(c.id)).toMatchObject({ status: 'finished', finishedBy: 'operator' })
    expect((await load(c.id)).finishedAt).not.toBeNull()
    expect(await systemMessages(c.id)).toEqual([
      "Anna finished the chat. Thanks for reaching out! If you need anything else, just write — we'll start a new chat.",
    ])
    const card = await cardOf(c.id)
    expect(card.text).toMatch(new RegExp(`^<b>✅ Chat #${c.number} · Finished by @anna · \\d+ min</b>`))
    expect(card.reply_markup).toEqual({ inline_keyboard: [] })
    expect(tg.sent(anna.id).at(-1)).toBe(`✅ Chat #${c.number} finished.`)
    expect(tg.callsOf('editMessageReplyMarkup', anna.id)).toHaveLength(1)
    expect(await jane.current()).toBeNull()
  })

  it('/finish ends the active chat; /finish <n> a specific one', async () => {
    const a = await (await visitor()).say('A')
    const b = await (await visitor()).say('B')
    await take(ilyas, a.number)
    await take(ilyas, b.number) // b is active
    await command(ilyas, '/finish')
    expect((await load(b.id)).status).toBe('finished')
    expect((await load(a.id)).status).toBe('taken')
    await command(ilyas, `/finish ${a.number}`)
    expect((await load(a.id)).status).toBe('finished')
    expect(tg.sent(ilyas.id).at(-1)).toBe(`✅ Chat #${a.number} finished.`)
  })

  it("only the assignee can finish; others are refused", async () => {
    const c = await (await visitor()).say('Hi')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(ilyas, `finish:${c.number}`))
    expect(tg.lastAnswer()?.text).toMatch(/not assigned to you/)
    await command(ilyas, `/finish ${c.number}`)
    expect(tg.sent(ilyas.id).at(-1)).toMatch(/not assigned to you/)
    expect((await load(c.id)).status).toBe('taken')
  })

  it('pressing Finish twice is harmless', async () => {
    const c = await (await visitor()).say('Hi')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(anna, `finish:${c.number}`))
    await deliver(app, secret, tg.callback(anna, `finish:${c.number}`))
    expect(tg.lastAnswer()?.text).toMatch(/already finished/)
    expect(await systemMessages(c.id)).toHaveLength(1)
  })

  it('finishing stops replies and watching', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await take(anna, c.number)
    const watcher = (await db.select().from(operators).where(eq(operators.tgUserId, ilyas.id)))[0]!
    await db.insert(watchers).values({ conversationId: c.id, operatorId: watcher.id })
    await command(anna, '/finish')

    expect(await db.select().from(watchers).where(eq(watchers.conversationId, c.id))).toHaveLength(0)
    const annaRow = (await db.select().from(operators).where(eq(operators.tgUserId, anna.id)))[0]!
    expect(annaRow.activeConversationId).not.toBe(c.id)

    // A reply to the "You took chat" message of the finished chat (FR-15: routed by the message).
    const took = [...tg.messages.entries()].find(([key, m]) => key.startsWith(`${anna.id}:`) && m.text.startsWith(`You took chat #${c.number}`))!
    const update = tg.privateMessage(anna, 'One more thing') as unknown as { message: Record<string, unknown> }
    update.message.reply_to_message = {
      message_id: Number(took[0].split(':')[1]),
      date: 0,
      chat: { id: anna.id, type: 'private' },
      text: `#${c.number} · Jane: Hi`,
    }
    await deliver(app, secret, update)
    expect(tg.sent(anna.id).at(-1)).toBe(`Chat #${c.number} is already finished, so this message was not sent.`)
  })
})

describe('SC-6 / FR-5: the visitor ends the conversation', () => {
  it('End chat finishes it, tells the operator and marks the card', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await take(anna, c.number)
    tg.reset()

    const res = await jane.end()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ conversation: null })
    expect(await load(c.id)).toMatchObject({ status: 'finished', finishedBy: 'visitor' })
    expect(await systemMessages(c.id)).toEqual(['Chat ended. Thanks! Need anything else? Just send a new message.'])
    expect(tg.sent(anna.id).at(-1)).toBe(`🔚 Jane ended chat #${c.number}.`)
    expect((await cardOf(c.id)).text).toContain(`🔚 Chat #${c.number} · Finished by visitor`)
  })

  it('ending a chat nobody took only updates the card', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    tg.reset()
    await jane.end()
    expect((await cardOf(c.id)).text).toContain('Finished by visitor')
    expect(tg.callsOf('sendMessage')).toHaveLength(0)
  })

  it('there is nothing to end without an open conversation', async () => {
    const jane = await visitor()
    const res = await jane.end()
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('no_open_conversation')
  })
})

describe('FR-18: after the end, a new message starts a new conversation', () => {
  it('with a new card that links to the previous one', async () => {
    const sub = `again-${Date.now()}`
    const jane = await visitor(sub)
    const first = await jane.say('First question')
    await jane.end()
    tg.reset()

    const second = await jane.say('Another question')
    expect(second.id).not.toBe(first.id)
    const [card] = tg.callsOf('sendMessage', GROUP)
    expect(card!.payload.text).toContain(`New chat! · #${second.number}`)
    expect(card!.payload.text).toContain(`↩️ Previous chat: #${first.number}`)
  })
})
