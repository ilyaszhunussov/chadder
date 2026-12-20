// Task 29: internal notes in visitor topics (FR-41, SC-11).
import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { transcriptText } from '../src/bot/history.js'
import { texts } from '../src/bot/texts.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { attachments, conversations, messages, operators, visitors, workspaces } from '../src/db/schema.js'
import { getOpenConversationView, messageViewById } from '../src/widget/conversations.js'
import type { Live } from '../src/widget/live.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_290
const ilyas: TgUser = { id: 2901, first_name: 'Ilyas', username: 'ilyas' }
const anna: TgUser = { id: 2902, first_name: 'Anna', username: 'anna' }
const config: Config = { ...testConfig(), telegram: { mode: 'topics' } }

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0
/** Messages the bot pushed to open widgets (FR-2). */
const pushed: string[] = []
const live: Live = {
  messageCreated: async (_c, id) => void pushed.push(id),
  messageUpdated: async (_c, id) => void pushed.push(`updated:${id}`),
  assigneeChanged: async () => undefined,
  finished: async () => undefined,
}

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const idOf = (update: Record<string, unknown>) => (update.message as { message_id: number }).message_id
const notesOf = (conversationId: string) =>
  db
    .select({ message: messages, author: operators.tgUsername })
    .from(messages)
    .leftJoin(operators, eq(messages.authorId, operators.id))
    .where(and(eq(messages.conversationId, conversationId), eq(messages.visibility, 'internal')))
const reactionsOn = (messageId: number) =>
  tg.callsOf('setMessageReaction', GROUP).filter((c) => c.payload.message_id === messageId).map((c) => c.payload.reaction)
const repliesTo = (thread: number, messageId: number) =>
  tg
    .callsOf('sendMessage', GROUP)
    .filter((c) => c.payload.message_thread_id === thread && (c.payload.reply_parameters as { message_id?: number } | undefined)?.message_id === messageId)
    .map((c) => c.payload.text)

async function visitor() {
  const sub = `note-${Date.now()}-${++seq}`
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
    visitorId: v!.id,
    thread: v!.tgTopicId!,
    async widgetTexts() {
      const got = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return (got.json().conversation.messages as { text: string | null }[]).map((m) => m.text)
    },
    async say(text: string) {
      await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
    },
  }
}

async function takenBy(user: TgUser) {
  const jane = await visitor()
  await send(tg.callback(user, `take:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))
  tg.reset()
  pushed.length = 0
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
    setupCode: 'setup-code-29',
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
  tg.members.set(ilyas.id, 'member').set(anna.id, 'member')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => {
  tg.reset()
  pushed.length = 0
})

describe('SC-11: notes stay in the team', () => {
  it("another member's message is saved as a note and marked with ✍", async () => {
    const jane = await takenBy(ilyas)
    const update = tg.topicMessage(GROUP, jane.thread, anna, "She's on the pro plan")

    await send(update)

    const [note] = await notesOf(jane.conversation.id)
    expect(note).toMatchObject({ message: { authorType: 'operator', text: "She's on the pro plan", tgMessageId: idOf(update) }, author: 'anna' })
    expect(reactionsOn(idOf(update))).toEqual([[{ type: 'emoji', emoji: '✍' }]])
    expect(repliesTo(jane.thread, idOf(update))).toEqual([])
    expect(pushed).toEqual([])
    expect(await jane.widgetTexts()).toEqual(['Hello'])
  })

  it("a message starting with // is a note, the assignee's included", async () => {
    const jane = await takenBy(ilyas)
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, '// checking the invoice first')

    await send(update)

    expect((await notesOf(jane.conversation.id)).map((n) => n.message.text)).toEqual(['// checking the invoice first'])
    expect(reactionsOn(idOf(update))).toHaveLength(1)
    expect(await jane.widgetTexts()).toEqual(['Hello'])
  })

  it('in a New conversation every message is a note, and the bot asks to take the chat first', async () => {
    const jane = await visitor()
    tg.reset()
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi there')

    await send(update)

    expect((await notesOf(jane.conversation.id)).map((n) => n.message.text)).toEqual(['Hi there'])
    expect(reactionsOn(idOf(update))).toHaveLength(1)
    expect(repliesTo(jane.thread, idOf(update))).toEqual([texts.notSentTakeFirst])
  })

  it('when the group does not allow the ✍ reaction, the bot replies instead', async () => {
    const jane = await takenBy(ilyas)
    tg.refusals.set('setMessageReaction', { count: 1, error_code: 400, description: 'Bad Request: REACTION_INVALID' })
    const update = tg.topicMessage(GROUP, jane.thread, anna, 'Internal remark')

    await send(update)

    expect(repliesTo(jane.thread, idOf(update))).toEqual([texts.internalNote])
    expect(await notesOf(jane.conversation.id)).toHaveLength(1)
  })

  it("the assignee's message that fails the check when saved stays a note", async () => {
    const jane = await takenBy(ilyas)
    tg.files.set('late-doc', Buffer.from('%PDF-1.4'))
    // Released while the file was downloading (FR-40).
    const download = tg.download
    tg.download = async (path) => {
      await send(tg.callback(ilyas, `release:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))
      return download(path)
    }
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, {
      document: { file_id: 'late-doc', file_unique_id: 'l', file_name: 'offer.pdf', mime_type: 'application/pdf', file_size: 8 },
      caption: 'Our offer',
    })

    try {
      await send(update)
    } finally {
      tg.download = download
    }

    const [note] = await notesOf(jane.conversation.id)
    expect(note!.message.text).toBe('Our offer')
    const files = await db.select({ filename: attachments.filename }).from(attachments).where(eq(attachments.messageId, note!.message.id))
    expect(files).toEqual([{ filename: 'offer.pdf' }])
    expect(reactionsOn(idOf(update))).toHaveLength(1)
    expect(await jane.widgetTexts()).toEqual(['Hello'])
  })

  it('a note handled twice is saved once (FR-30)', async () => {
    const jane = await takenBy(ilyas)
    const update = tg.topicMessage(GROUP, jane.thread, anna, 'Once')

    await send(update)
    await bot.handleUpdate(update as never)

    expect(await notesOf(jane.conversation.id)).toHaveLength(1)
  })
})

describe('the widget never gets a note (FR-41)', () => {
  it('not from the conversation, not one by one, not as a file', async () => {
    const jane = await takenBy(ilyas)
    const [note] = await db
      .insert(messages)
      .values({ conversationId: jane.conversation.id, authorType: 'operator', visibility: 'internal', text: 'Secret' })
      .returning()
    const [file] = await db
      .insert(attachments)
      .values({ messageId: note!.id, filename: 'secret.txt', mimeType: 'text/plain', size: 1, data: Buffer.from('x') })
      .returning()

    const view = await getOpenConversationView(db, jane.visitorId)
    expect(view!.messages.map((m) => m.text)).not.toContain('Secret')
    // What the WebSocket would push for this message.
    expect(await messageViewById(db, note!.id)).toBeUndefined()
    const download = await app.inject({
      method: 'GET',
      url: `/api/widget/attachments/${file!.id}`,
      headers: { authorization: (await sessionOf(jane.visitorId)) },
    })
    expect(download.statusCode).toBe(404)
  })
})

describe('History shows notes (FR-41)', () => {
  it('marked 📝 in the transcript', async () => {
    const jane = await takenBy(ilyas)
    await send(tg.topicMessage(GROUP, jane.thread, anna, 'Pro plan, renews in March'))
    await send(tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi Jane!'))

    const { text } = await transcriptText(db, jane.conversation.id)

    expect(text).toMatch(/ 📝 @anna: Pro plan, renews in March\n/)
    expect(text).toMatch(/ @ilyas: Hi Jane!$/)
  })
})

/** A visitorToken for an existing visitor, for direct API calls. */
async function sessionOf(visitorId: string) {
  const [v] = await db.select().from(visitors).where(eq(visitors.id, visitorId))
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: v!.externalId, name: 'Jane Doe' }) },
  })
  return `Bearer ${session.json().visitorToken}`
}
