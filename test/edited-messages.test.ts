// Task 31: an operator edits a message in Telegram (FR-43), in both modes.
import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { ALLOWED_UPDATES, createBot, webhookSecret } from '../src/bot/bot.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, visitors, workspaces } from '../src/db/schema.js'
import type { Live } from '../src/widget/live.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_310
const ilyas: TgUser = { id: 3101, first_name: 'Ilyas', username: 'ilyas' }
const anna: TgUser = { id: 3102, first_name: 'Anna', username: 'anna' }
const config: Config = { ...testConfig(), telegram: { mode: 'topics' } }

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let topicsCheck: ReturnType<typeof createBot>['topics']
/** Topics mode right now: new conversations start in it, or in private chat when false. */
let topicsMode = true
let seq = 0
const updated: string[] = []
const live: Live = {
  messageCreated: async () => undefined,
  messageUpdated: async (_c, id) => void updated.push(id),
  assigneeChanged: async () => undefined,
  finished: async () => undefined,
}

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const idOf = (update: Record<string, unknown>) => (update.message as { message_id: number }).message_id

async function visitor() {
  const sub = `edit-${Date.now()}-${++seq}`
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text: 'Hello' } })
  const conversation = (await db.select().from(conversations).where(eq(conversations.id, res.json().conversation.id)))[0]!
  const [v] = await db.select().from(visitors).where(eq(visitors.externalId, sub))
  return {
    conversation,
    thread: v!.tgTopicId!,
    /** The operator messages the widget shows. */
    async replies() {
      const got = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return ((got.json().conversation?.messages ?? []) as { authorType: string; text: string | null; editedAt: string | null }[])
        .filter((m) => m.authorType === 'operator')
        .map((m) => ({ text: m.text, edited: m.editedAt !== null }))
    },
    async end() {
      await app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth })
    },
  }
}

async function takenBy(user: TgUser) {
  const jane = await visitor()
  await send(tg.callback(user, `take:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))
  tg.reset()
  updated.length = 0
  return jane
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  const created = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-31',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    live,
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    downloadFile: (path) => tg.download(path),
    logTopics: () => undefined,
  })
  bot = created.bot
  topicsCheck = created.topics
  tg.attach(bot)
  await topicsCheck.check('startup')
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    deliveryMode: () => (topicsMode ? created.topics.modeForNewConversation() : 'dm'),
  })
  tg.members.set(ilyas.id, 'member').set(anna.id, 'member')
  await send(tg.privateMessage(ilyas, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => {
  tg.reset()
  updated.length = 0
  topicsMode = true
})

it('the bot asks Telegram for edits (FR-43)', () => {
  expect(ALLOWED_UPDATES).toContain('edited_message')
})

describe('topics mode', () => {
  it("the assignee's edit reaches the widget, marked edited, and is pushed live", async () => {
    const jane = await takenBy(ilyas)
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi Jnae!')
    await send(sent)

    await send(tg.edited(ilyas, idOf(sent), { text: 'Hi Jane!' }, { groupId: GROUP, threadId: jane.thread }))

    expect(await jane.replies()).toEqual([{ text: 'Hi Jane!', edited: true }])
    expect(updated).toHaveLength(1)
  })

  it('a caption edit of a photo changes its text', async () => {
    const jane = await takenBy(ilyas)
    tg.files.set('photo-31', Buffer.from('jpeg'))
    const photo = [{ file_id: 'photo-31', file_unique_id: 'p31', width: 10, height: 10, file_size: 4 }]
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, { photo, caption: 'Liek this' })
    await send(sent)

    await send(tg.edited(ilyas, idOf(sent), { photo, caption: 'Like this' }, { groupId: GROUP, threadId: jane.thread }))

    expect(await jane.replies()).toEqual([{ text: 'Like this', edited: true }])
  })

  it('a sent message stays sent when the edit starts with //', async () => {
    const jane = await takenBy(ilyas)
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, 'Price is 10')
    await send(sent)

    await send(tg.edited(ilyas, idOf(sent), { text: '// Price is 10' }, { groupId: GROUP, threadId: jane.thread }))

    expect(await jane.replies()).toEqual([{ text: '// Price is 10', edited: true }])
  })

  it('an edited note gets the new text for History and never reaches the widget', async () => {
    const jane = await takenBy(ilyas)
    const note = tg.topicMessage(GROUP, jane.thread, anna, 'She is on the pro plan')
    await send(note)

    await send(tg.edited(anna, idOf(note), { text: 'She is on the free plan' }, { groupId: GROUP, threadId: jane.thread }))

    const [saved] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, jane.conversation.id), eq(messages.visibility, 'internal')))
    expect(saved).toMatchObject({ text: 'She is on the free plan' })
    expect(saved!.editedAt).not.toBeNull()
    expect(await jane.replies()).toEqual([])
    expect(updated).toEqual([])
  })

  it('a message the bot did not send is not sent by editing it', async () => {
    const jane = await visitor()
    const early = tg.topicMessage(GROUP, jane.thread, ilyas, '// later')
    await send(early)
    await send(tg.callback(ilyas, `take:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))

    await send(tg.edited(ilyas, idOf(early), { text: 'Hello Jane' }, { groupId: GROUP, threadId: jane.thread }))

    expect(await jane.replies()).toEqual([])
  })

  it('after the conversation is finished an edit changes nothing', async () => {
    const jane = await takenBy(ilyas)
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, 'Bye')
    await send(sent)
    await jane.end()

    await send(tg.edited(ilyas, idOf(sent), { text: 'Bye, have a nice day' }, { groupId: GROUP, threadId: jane.thread }))

    const [saved] = await db.select().from(messages).where(and(eq(messages.conversationId, jane.conversation.id), eq(messages.text, 'Bye')))
    expect(saved!.editedAt).toBeNull()
    expect(updated).toEqual([])
  })

  it('the same edit handled twice is one change (FR-30)', async () => {
    const jane = await takenBy(ilyas)
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi')
    await send(sent)
    const edit = tg.edited(ilyas, idOf(sent), { text: 'Hi Jane' }, { groupId: GROUP, threadId: jane.thread })

    await send(edit)
    await bot.handleUpdate(edit as never)

    expect(updated).toHaveLength(1)
  })
})

describe('private-chat mode', () => {
  it("the operator's edit in the private chat reaches the widget", async () => {
    topicsMode = false
    const jane = await visitor()
    expect(jane.conversation.deliveryMode).toBe('dm')
    await send(tg.callback(ilyas, `take:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))
    const sent = tg.privateMessage(ilyas, 'Wich file?')
    await send(sent)
    expect(await jane.replies()).toEqual([{ text: 'Wich file?', edited: false }])

    await send(tg.edited(ilyas, idOf(sent), { text: 'Which file?' }))

    expect(await jane.replies()).toEqual([{ text: 'Which file?', edited: true }])
    expect(updated).toHaveLength(1)
  })

  it('an edit in a private chat never touches a topics conversation with the same message id', async () => {
    const jane = await takenBy(ilyas)
    const sent = tg.topicMessage(GROUP, jane.thread, ilyas, 'In the topic')
    await send(sent)

    await send(tg.edited(ilyas, idOf(sent), { text: 'Changed' }))

    expect(await jane.replies()).toEqual([{ text: 'In the topic', edited: false }])
  })
})
