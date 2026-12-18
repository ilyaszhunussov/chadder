// Task 27: visitor topics, the card in the topic and visitor messages posted there (FR-38, FR-39, SC-10).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { texts } from '../src/bot/texts.js'
import { topicTitle } from '../src/bot/topics.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, visitors, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_270
const ilyas: TgUser = { id: 2701, first_name: 'Ilyas', username: 'ilyas' }
const anna: TgUser = { id: 2702, first_name: 'Anna', username: 'anna' }
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const config: Config = {
  ...testConfig(),
  card: {
    fields: [
      { claim: 'name', label: 'Name' },
      { claim: 'meta.companyName', label: 'Company' },
      { claim: 'email', label: 'Email' },
    ],
    pageQueryParams: [],
  },
  telegram: { mode: 'topics' },
}

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let topicsCheck: ReturnType<typeof createBot>['topics']
let seq = 0

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const loadConversation = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const loadVisitor = async (id: string) => (await db.select().from(visitors).where(eq(visitors.id, id)))[0]!
const buttons = (markup: any): string[] => (markup?.inline_keyboard ?? []).flat().map((b: { callback_data: string }) => b.callback_data)

/** A website visitor; `claims` are their identity token claims besides `sub`. */
async function visitor(claims: Record<string, unknown> = { name: 'Jane Doe', meta: { companyName: 'Acme GmbH' } }) {
  const sub = `topic-${Date.now()}-${++seq}`
  let auth: { authorization: string } = { authorization: '' }
  const login = async (c: Record<string, unknown>) => {
    const session = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub, ...c }) },
    })
    auth = { authorization: `Bearer ${session.json().visitorToken}` }
  }
  await login(claims)
  const conversationOf = async (res: { json(): any; statusCode: number }) => {
    expect(res.statusCode).toBeLessThan(300)
    return loadConversation(res.json().conversation.id)
  }
  const self = {
    login,
    say: async (text: string) =>
      conversationOf(await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })),
    async photo(text: string) {
      const boundary = `----b${Date.now()}`
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="s.png"\r\nContent-Type: image/png\r\n\r\n`),
        PNG,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      const up = await app.inject({
        method: 'POST',
        url: '/api/widget/attachments',
        headers: { ...auth, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body,
      })
      return conversationOf(
        await app.inject({
          method: 'POST',
          url: '/api/widget/messages',
          headers: auth,
          payload: { text, attachmentIds: [up.json().attachmentId] },
        }),
      )
    },
    async end() {
      await app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth })
    },
    async topic() {
      const [conversation] = await db.select().from(conversations).innerJoin(visitors, eq(conversations.visitorId, visitors.id)).where(eq(visitors.externalId, sub))
      return conversation!.visitors.tgTopicId!
    },
  }
  return self
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  const created = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-27',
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
  await created.topics.check('startup')
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    deliveryMode: () => created.topics.modeForNewConversation(),
  })
  // Ilyas never started the bot: in topics mode he does not need to (FR-39).
  tg.members.set(ilyas.id, 'member').set(anna.id, 'member')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(async () => {
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  if (!topicsCheck.available) await topicsCheck.check('startup')
  tg.reset()
})

describe('topic title (FR-38)', () => {
  it('joins the first two card lines, or names the chat number', () => {
    expect(topicTitle([{ label: 'Name', value: 'Jane Doe' }, { label: 'Company', value: 'Acme GmbH' }, { label: 'Email', value: 'x' }], 142)).toBe(
      'Jane Doe · Acme GmbH',
    )
    expect(topicTitle([{ label: 'Name', value: 'Jane Doe' }], 142)).toBe('Jane Doe')
    expect(topicTitle([], 142)).toBe('Visitor #142')
    expect([...topicTitle([{ label: 'Name', value: 'J'.repeat(300) }], 1)]).toHaveLength(128)
  })
})

describe('SC-10: a conversation in the visitor topic', () => {
  it("the first message creates the visitor's topic with the card, then the message", async () => {
    const jane = await visitor()
    const conversation = await jane.say('Hello, which file formats do you accept?')

    expect(conversation.deliveryMode).toBe('topics')
    const created = tg.callsOf('createForumTopic')
    expect(created).toHaveLength(1)
    expect(created[0]!.payload).toMatchObject({ chat_id: GROUP, name: 'Jane Doe · Acme GmbH' })
    const thread = await jane.topic()
    const posted = tg.inTopic(thread)
    expect(posted).toHaveLength(2)
    expect(posted[0]!.text).toContain(`New chat! · #${conversation.number}`)
    // FR-39: Take chat and Assign; no View chat and no Check chat in topics mode.
    expect(buttons(posted[0]!.reply_markup)).toEqual([`take:${conversation.number}`, `assign:${conversation.number}`])
    expect(posted[1]!.text).toBe('<b>Jane:</b> Hello, which file formats do you accept?')
    // Nothing in General or in anyone's private chat.
    expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.message_thread_id === undefined)).toHaveLength(0)
  })

  it('every next message is posted in the same topic; the card keeps only the first message', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const thread = await jane.topic()
    tg.reset()

    await jane.say('Are you there?')
    await jane.say('PDF or DOCX?')

    expect(tg.callsOf('createForumTopic')).toHaveLength(0)
    expect(tg.inTopic(thread).map((m) => m.text)).toEqual(['<b>Jane:</b> Are you there?', '<b>Jane:</b> PDF or DOCX?'])
    expect(tg.callsOf('editMessageText')).toHaveLength(0)
  })

  it('Take chat only edits the card: Finish, Release and Assign, no private message, no /start needed', async () => {
    const jane = await visitor()
    const conversation = await jane.say('Hello')
    const thread = await jane.topic()
    tg.reset()

    await send(tg.callback(ilyas, `take:${conversation.number}`, { chatId: GROUP, messageId: conversation.tgCardMessageId! }))

    const taken = await loadConversation(conversation.id)
    expect(taken.status).toBe('taken')
    const me = (await db.select().from(operators).where(eq(operators.tgUserId, ilyas.id)))[0]!
    expect(taken.assigneeId).toBe(me.id)
    // FR-15 does not apply: taking a topics chat does not make it the active private-chat conversation.
    expect(me.activeConversationId).toBeNull()
    const edit = tg.callsOf('editMessageText', GROUP).at(-1)!.payload
    expect(edit.message_id).toBe(conversation.tgCardMessageId)
    expect(edit.text).toContain('Already taken by @ilyas')
    expect(buttons(edit.reply_markup)).toEqual([
      `finish:${conversation.number}`,
      `release:${conversation.number}`,
      `assign:${conversation.number}`,
    ])
    expect(tg.sent(ilyas.id)).toHaveLength(0)
    expect(tg.inTopic(thread)).toHaveLength(0)
    expect(tg.lastAnswer()?.text).toBe(texts.tookTopic(conversation.number))

    // Visitor messages keep arriving in the topic, not in the private chat.
    await jane.say('Thanks!')
    expect(tg.inTopic(thread).map((m) => m.text)).toEqual(['<b>Jane:</b> Thanks!'])
    expect(tg.sent(ilyas.id)).toHaveLength(0)
  })

  it('Release on the card makes it New again; only the assignee can release or finish', async () => {
    const jane = await visitor()
    const conversation = await jane.say('Hello')
    const card = { chatId: GROUP, messageId: conversation.tgCardMessageId! }
    await send(tg.callback(ilyas, `take:${conversation.number}`, card))
    tg.members.set(anna.id, 'member')

    await send(tg.callback(anna, `release:${conversation.number}`, card))
    expect(tg.lastAnswer()).toMatchObject({ text: texts.notYours, show_alert: true })
    await send(tg.callback(anna, `finish:${conversation.number}`, card))
    expect((await loadConversation(conversation.id)).status).toBe('taken')

    await send(tg.callback(ilyas, `release:${conversation.number}`, card))

    expect((await loadConversation(conversation.id)).status).toBe('new')
    const edit = tg.callsOf('editMessageText', GROUP).at(-1)!.payload
    expect(buttons(edit.reply_markup)).toEqual([`take:${conversation.number}`, `assign:${conversation.number}`])
    expect(tg.sent(ilyas.id)).toHaveLength(0)
  })

  it('Finish on the card closes the topic; the next message reopens it with a new card', async () => {
    const jane = await visitor()
    const first = await jane.say('Hello')
    const thread = await jane.topic()
    const card = { chatId: GROUP, messageId: first.tgCardMessageId! }
    await send(tg.callback(ilyas, `take:${first.number}`, card))
    tg.reset()

    await send(tg.callback(ilyas, `finish:${first.number}`, card))

    expect((await loadConversation(first.id)).status).toBe('finished')
    const edit = tg.callsOf('editMessageText', GROUP).at(-1)!.payload
    expect(edit.text).toContain('Finished by @ilyas')
    expect(buttons(edit.reply_markup)).toEqual([])
    expect(tg.callsOf('closeForumTopic')[0]!.payload).toMatchObject({ chat_id: GROUP, message_thread_id: thread })
    expect(tg.topics.get(thread)!.closed).toBe(true)
    expect(tg.sent(ilyas.id)).toHaveLength(0)
    tg.reset()

    const second = await jane.say('One more question')

    expect(second.id).not.toBe(first.id)
    expect(tg.callsOf('createForumTopic')).toHaveLength(0)
    expect(tg.callsOf('reopenForumTopic')[0]!.payload).toMatchObject({ message_thread_id: thread })
    expect(tg.topics.get(thread)!.closed).toBe(false)
    const posted = tg.inTopic(thread)
    expect(posted[0]!.text).toContain(`New chat! · #${second.number}`)
    expect(posted[0]!.text).toContain(`Previous chat: #${first.number}`)
    expect(posted[1]!.text).toBe('<b>Jane:</b> One more question')
  })

  it('End chat from the widget closes the topic too', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const thread = await jane.topic()

    await jane.end()

    expect(tg.topics.get(thread)!.closed).toBe(true)
  })
})

describe('topic lifecycle (FR-38)', () => {
  it('is named "Visitor #142" when the first two card lines are empty', async () => {
    const someone = await visitor({ email: 'someone@example.com' })
    const conversation = await someone.say('Hi')
    expect(tg.callsOf('createForumTopic')[0]!.payload.name).toBe(`Visitor #${conversation.number}`)
  })

  it('is renamed when the card lines change', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const thread = await jane.topic()
    tg.reset()

    await jane.login({ name: 'Jane Smith', meta: { companyName: 'Acme GmbH' } })
    await jane.say('I married last week')

    expect(tg.callsOf('editForumTopic')).toHaveLength(1)
    expect(tg.topics.get(thread)!.name).toBe('Jane Smith · Acme GmbH')
    // Not renamed again while the name stays the same.
    await jane.say('Anyway')
    expect(tg.callsOf('editForumTopic')).toHaveLength(1)
  })

  it('a deleted topic is created again with the card of the open conversation', async () => {
    const jane = await visitor()
    const conversation = await jane.say('Hello')
    const old = await jane.topic()
    tg.deleteTopic(old)
    tg.reset()

    await jane.say('Hello again?')

    const fresh = await jane.topic()
    expect(fresh).not.toBe(old)
    expect(tg.callsOf('createForumTopic')).toHaveLength(1)
    const posted = tg.inTopic(fresh)
    expect(posted[0]!.text).toContain(`New chat! · #${conversation.number}`)
    expect(posted[1]!.text).toBe('<b>Jane:</b> Hello again?')
    expect((await loadConversation(conversation.id)).tgCardMessageId).not.toBe(conversation.tgCardMessageId)
  })

  it('the card edit in a deleted topic posts the card in a new topic', async () => {
    const jane = await visitor()
    const conversation = await jane.say('Hello')
    const old = await jane.topic()
    tg.deleteTopic(old)

    await send(tg.callback(ilyas, `take:${conversation.number}`, { chatId: GROUP, messageId: conversation.tgCardMessageId! }))

    const fresh = await jane.topic()
    expect(fresh).not.toBe(old)
    expect(tg.inTopic(fresh)[0]!.text).toContain('Already taken by @ilyas')
  })

  it('one topic per visitor even when two first messages arrive at once', async () => {
    const jane = await visitor()
    tg.reset()

    await Promise.all([jane.say('Hello'), jane.say('Anyone?')])

    expect(tg.callsOf('createForumTopic')).toHaveLength(1)
    const posted = tg.inTopic(await jane.topic())
    expect(posted.filter((m) => m.text.includes('New chat!'))).toHaveLength(1)
    expect(posted.filter((m) => m.text.startsWith('<b>Jane:</b>'))).toHaveLength(2)
  })

  it('a refused topic call checks topics mode again (FR-37) and the delivery is retried later', async () => {
    tg.refusals.set('createForumTopic', { count: 1, error_code: 400, description: 'Bad Request: not enough rights to manage topics' })
    tg.botMember = { status: 'administrator', can_manage_topics: false }
    const jane = await visitor()

    await jane.say('Hello')

    expect(tg.sent(GROUP)).toContain(texts.topicsUnavailable)
    // The next conversation starts in private-chat mode until the right is back.
    const bob = await visitor({ name: 'Bob Example' })
    expect((await bob.say('Hi')).deliveryMode).toBe('dm')
  })
})

describe('visitor files and long texts in the topic (FR-39, FR-16, FR-33)', () => {
  it('a photo is posted with the label and the text as its caption', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const thread = await jane.topic()
    tg.reset()

    await jane.photo('Screenshot of the error')

    const [photo] = tg.inTopic(thread)
    expect(photo).toMatchObject({ method: 'sendPhoto', text: '<b>Jane:</b> Screenshot of the error' })
  })

  it('a text too long for the caption follows the file in its own message', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const thread = await jane.topic()
    tg.reset()

    await jane.photo('x'.repeat(1500))

    const posted = tg.inTopic(thread)
    expect(posted.map((m) => [m.method, m.text])).toEqual([
      ['sendPhoto', '<b>Jane:</b>'],
      ['sendMessage', `<b>Jane:</b> ${'x'.repeat(1500)}`],
    ])
  })
})
