// Task 30: edge cases in topics mode — Assign, an operator leaving, the bot removed and back,
// End chat from the widget (FR-19, FR-20, FR-39; SC-6, SC-8, SC-9).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { texts } from '../src/bot/texts.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, visitors, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_300
const owner: TgUser = { id: 3001, first_name: 'Olga', username: 'owner' }
const adam: TgUser = { id: 3002, first_name: 'Adam', username: 'adam' }
const anna: TgUser = { id: 3003, first_name: 'Anna', username: 'anna' }
const config: Config = { ...testConfig(), telegram: { mode: 'topics' } }

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let topicsCheck: ReturnType<typeof createBot>['topics']
let seq = 0

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const groupOnly = () => tg.callsOf('sendMessage', GROUP).filter((c) => c.payload.message_thread_id === undefined).map((c) => c.payload.text)

async function visitor(name = 'Jane Doe') {
  const sub = `edge-${Date.now()}-${++seq}`
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub, name }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  const self = {
    sub,
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return load(res.json().conversation.id)
    },
    async end() {
      await app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth })
    },
    async thread() {
      const [v] = await db.select().from(visitors).where(eq(visitors.externalId, sub))
      return v!.tgTopicId!
    },
  }
  return self
}

async function takenBy(user: TgUser) {
  const jane = await visitor()
  const conversation = await jane.say('Hello')
  await send(tg.callback(user, `take:${conversation.number}`, { chatId: GROUP, messageId: conversation.tgCardMessageId! }))
  tg.reset()
  return { jane, conversation: await load(conversation.id), thread: await jane.thread() }
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  const created = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-30',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    logTopics: () => undefined,
  })
  bot = created.bot
  topicsCheck = created.topics
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    deliveryMode: () => created.topics.modeForNewConversation(),
  })
  tg.members.set(owner.id, 'creator').set(adam.id, 'administrator').set(anna.id, 'member')
  // The admin picks from the Assign list in a private chat (FR-14).
  await send(tg.privateMessage(adam, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(async () => {
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  tg.admins = [
    { user: owner, status: 'creator' },
    { user: adam, status: 'administrator' },
  ]
  if (!topicsCheck.available) await topicsCheck.check('startup')
  tg.reset()
})

describe('Assign in topics mode (FR-39)', () => {
  it('is announced in the topic, which notifies the new assignee; nobody gets a private message about it', async () => {
    const { conversation, thread } = await takenBy(anna)
    await send(tg.callback(adam, `assign:${conversation.number}`, { chatId: GROUP, messageId: conversation.tgCardMessageId! }))
    const [adamOp] = await db.select().from(operators).where(eq(operators.tgUserId, adam.id))
    tg.reset()

    await send(tg.callback(adam, `assign_to:${conversation.number}:${adam.id}`, { chatId: adam.id, messageId: 1 }))

    expect((await load(conversation.id)).assigneeId).toBe(adamOp!.id)
    expect(tg.inTopic(thread).map((m) => m.text)).toEqual([texts.assignedInTopic('@adam', conversation.number, '@adam')])
    expect(tg.sent(anna.id)).toEqual([])
    expect(tg.sent(adam.id).filter((t) => t.includes('assigned chat'))).toEqual([])
  })
})

describe('SC-8 in topics mode: an operator leaves the group', () => {
  it('their topic chats go to the owner, the card says so, no private message is needed', async () => {
    const { conversation } = await takenBy(anna)

    await send(tg.chatMember(GROUP, anna, 'member', 'left'))

    const [ownerOp] = await db.select().from(operators).where(eq(operators.tgUserId, owner.id))
    const now = await load(conversation.id)
    expect(now.assigneeId).toBe(ownerOp!.id)
    expect(tg.callsOf('editMessageText', GROUP).at(-1)!.payload.text).toContain('Handed over from @anna')
    expect(groupOnly()).toEqual([texts.leftReassigned('@anna', 1, '@owner')])
    expect(tg.sent(owner.id)).toEqual([])
    await send(tg.chatMember(GROUP, anna, 'left', 'member'))
  })
})

describe('SC-9 in topics mode: the bot is removed and added back', () => {
  it('the topic gets a fresh card and the messages written meanwhile', async () => {
    const jane = await visitor()
    const first = await jane.say('Hello')
    const thread = await jane.thread()
    await send(tg.myChatMember(GROUP, 'administrator', 'left'))
    tg.reset()

    await jane.say('Anyone there?')
    await jane.say('Hello??')
    // A new visitor meanwhile: topics are unavailable, so private-chat mode (FR-37).
    const bob = await (await visitor('Bob Example')).say('Hi')
    expect(tg.calls.filter((c) => c.method.startsWith('send'))).toEqual([])
    expect(bob.deliveryMode).toBe('dm')

    await send(tg.myChatMember(GROUP, 'left', 'administrator'))

    expect(groupOnly()[0]).toMatch(/^I'm back! \d+ chats are still open/)
    const posted = tg.inTopic(thread).map((m) => m.text)
    expect(posted[0]).toContain(`New chat! · #${first.number}`)
    expect(posted.slice(1)).toEqual(['<b>Jane:</b> Anyone there?', '<b>Jane:</b> Hello??'])
    // Bob's card is in General, as in private-chat mode.
    expect(groupOnly().some((t) => String(t).includes(`#${bob.number}`))).toBe(true)
    expect(topicsCheck.available).toBe(true)
  })
})

describe('SC-6 in topics mode: End chat from the widget', () => {
  it('the topic says the visitor ended the chat, then closes; the assignee gets no private message', async () => {
    const { jane, conversation, thread } = await takenBy(anna)

    await jane.end()

    expect(tg.inTopic(thread).map((m) => m.text)).toEqual([texts.visitorEnded('Jane', conversation.number)])
    expect(tg.topics.get(thread)!.closed).toBe(true)
    expect(tg.callsOf('editMessageText', GROUP).at(-1)!.payload.text).toContain('Finished by visitor')
    expect(tg.sent(anna.id)).toEqual([])
  })
})
