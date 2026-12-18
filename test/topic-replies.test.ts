// Task 28: what the team writes in a visitor topic (FR-40, SC-10, SC-11).
import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { texts } from '../src/bot/texts.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, operators, visitors, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_280
const ilyas: TgUser = { id: 2801, first_name: 'Ilyas', last_name: 'Zhunussov', username: 'ilyas' }
const anna: TgUser = { id: 2802, first_name: 'Anna', username: 'anna' }
const config: Config = { ...testConfig(), telegram: { mode: 'topics' } }
const dmConfig: Config = { ...testConfig(), telegram: { mode: 'dm' } }

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let topicsCheck: ReturnType<typeof createBot>['topics']
/** Runs while an operator's file downloads; lets a test change the conversation meanwhile. */
let duringDownload: () => Promise<void> = async () => {}
let seq = 0

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!

/** A visitor with an open conversation in topics mode, and their topic. */
async function visitor() {
  const sub = `reply-${Date.now()}-${++seq}`
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text: 'Hello' } })
  const conversation = await load(res.json().conversation.id)
  const [v] = await db.select().from(visitors).where(eq(visitors.externalId, sub))
  return {
    conversation,
    thread: v!.tgTopicId!,
    /** What the widget shows: GET /api/widget/conversation. */
    async widget() {
      const got = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return (got.json().conversation?.messages ?? []) as { authorType: string; text: string | null; operatorName: string | null; attachments: { filename: string }[] }[]
    },
    async operatorTexts() {
      return (await this.widget()).filter((m) => m.authorType === 'operator').map((m) => m.text)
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
  return jane
}

/** The bot's replies in a topic to one message. */
const repliesTo = (thread: number, messageId: number) =>
  tg
    .callsOf('sendMessage', GROUP)
    .filter((c) => c.payload.message_thread_id === thread && (c.payload.reply_parameters as { message_id?: number } | undefined)?.message_id === messageId)
    .map((c) => ({ text: c.payload.text as string, reply_markup: c.payload.reply_markup as any }))

const idOf = (update: Record<string, unknown>) => (update.message as { message_id: number }).message_id

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  const created = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-28',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => bot.api, config, () => created.topics),
    downloadFile: async (path) => {
      await duringDownload()
      return tg.download(path)
    },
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
  duringDownload = async () => {}
})

describe('SC-10: the assignee answers in the topic', () => {
  it("the assignee's text reaches the visitor, with their first name only", async () => {
    const jane = await takenBy(ilyas)

    await send(tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi Jane! Which file format?'))

    const reply = (await jane.widget()).find((m) => m.authorType === 'operator')!
    expect(reply).toMatchObject({ text: 'Hi Jane! Which file format?', operatorName: 'Ilyas' })
    // Nothing to confirm in the topic: the message is already there for everyone to see.
    expect(tg.callsOf('sendMessage')).toHaveLength(0)
  })

  it('photos and documents reach the visitor, the caption as the text (FR-16)', async () => {
    const jane = await takenBy(ilyas)
    tg.files.set('photo-28', Buffer.from('jpeg bytes'))
    tg.files.set('doc-28', Buffer.from('%PDF-1.4'))

    await send(
      tg.topicMessage(GROUP, jane.thread, ilyas, {
        photo: [{ file_id: 'photo-28', file_unique_id: 'p28', width: 800, height: 600, file_size: 10 }],
        caption: 'Like this',
      }),
    )
    await send(
      tg.topicMessage(GROUP, jane.thread, ilyas, {
        document: { file_id: 'doc-28', file_unique_id: 'd28', file_name: 'price list.pdf', mime_type: 'application/pdf', file_size: 8 },
      }),
    )

    const sent = (await jane.widget()).filter((m) => m.authorType === 'operator')
    expect(sent.map((m) => [m.text, m.attachments.map((a) => a.filename)])).toEqual([
      ['Like this', [expect.stringMatching(/\.jpg$/)]],
      [null, ['price list.pdf']],
    ])
  })

  it('other media get a note and are not sent', async () => {
    const jane = await takenBy(ilyas)
    const voice = tg.topicMessage(GROUP, jane.thread, ilyas, { voice: { file_id: 'v', file_unique_id: 'v', duration: 3 } })

    await send(voice)

    expect(await jane.operatorTexts()).toEqual([])
    expect(repliesTo(jane.thread, idOf(voice)).map((r) => r.text)).toEqual([texts.unsupportedMedia])
  })

  it('a message handled twice reaches the visitor once (FR-30)', async () => {
    const jane = await takenBy(ilyas)
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, 'Once only')

    await send(update)
    await bot.handleUpdate(update as never)

    expect(await jane.operatorTexts()).toEqual(['Once only'])
  })
})

describe('SC-11: only the assignee reaches the visitor', () => {
  it("another member's message stays in the team", async () => {
    const jane = await takenBy(ilyas)

    await send(tg.topicMessage(GROUP, jane.thread, anna, "She's on the pro plan"))

    expect(await jane.operatorTexts()).toEqual([])
    // Whoever writes in the group can be picked in the Assign list (FR-39).
    expect(await db.select().from(operators).where(eq(operators.tgUserId, anna.id))).toHaveLength(1)
  })

  it('a message starting with // stays in the team, the assignee\'s included', async () => {
    const jane = await takenBy(ilyas)

    await send(tg.topicMessage(GROUP, jane.thread, ilyas, '// checking the invoice first'))
    await send(tg.topicMessage(GROUP, jane.thread, ilyas, 'Found it!'))

    expect(await jane.operatorTexts()).toEqual(['Found it!'])
  })

  it('while the conversation is New nobody reaches the visitor: "take the chat first"', async () => {
    const jane = await visitor()
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, 'Hi there')

    await send(update)

    expect(await jane.operatorTexts()).toEqual([])
    const [reply] = repliesTo(jane.thread, idOf(update))
    expect(reply!.text).toBe(texts.notSentTakeFirst)
    expect(reply!.reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data)).toEqual([
      `take:${jane.conversation.number}`,
    ])
  })

  it('the check when saved: released while the file downloaded, so it is not sent (FR-40)', async () => {
    const jane = await takenBy(ilyas)
    tg.files.set('slow-doc', Buffer.from('%PDF-1.4'))
    duringDownload = async () => {
      await send(tg.callback(ilyas, `release:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))
    }

    await send(
      tg.topicMessage(GROUP, jane.thread, ilyas, {
        document: { file_id: 'slow-doc', file_unique_id: 's', file_name: 'a.pdf', mime_type: 'application/pdf', file_size: 8 },
      }),
    )

    expect((await load(jane.conversation.id)).status).toBe('new')
    expect(await jane.operatorTexts()).toEqual([])
  })

  it('after a release the former assignee no longer reaches the visitor', async () => {
    const jane = await takenBy(ilyas)
    await send(tg.callback(ilyas, `release:${jane.conversation.number}`, { chatId: GROUP, messageId: jane.conversation.tgCardMessageId! }))

    await send(tg.topicMessage(GROUP, jane.thread, ilyas, 'Still me'))

    expect(await jane.operatorTexts()).toEqual([])
  })
})

describe('messages that are never sent (FR-40)', () => {
  it('in the topic of a finished conversation: the bot says why', async () => {
    const jane = await takenBy(ilyas)
    await jane.end()
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, 'Are you still there?')

    await send(update)

    expect(repliesTo(jane.thread, idOf(update)).map((r) => r.text)).toEqual([texts.notSentFinished(jane.conversation.number)])
    const saved = await db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, jane.conversation.id), eq(messages.authorType, 'operator')))
    expect(saved).toHaveLength(0)
  })

  it('in the topic of a visitor whose open conversation is in private-chat mode (FR-42)', async () => {
    const jane = await visitor()
    await jane.end()
    // Config switched to dm and restarted: the visitor's next conversation is in private chat.
    const dmApp = await buildApp({ db, config: dmConfig, workspace, telegram: { bot, webhookSecret: secret }, outbox: inlineOutbox(db, () => bot.api, dmConfig) })
    const [v] = await db.select().from(visitors).where(eq(visitors.tgTopicId, jane.thread))
    const token = await identityToken({ sub: v!.externalId, name: 'Jane Doe' })
    const session = await dmApp.inject({ method: 'POST', url: '/api/widget/session', payload: { siteKey: workspace.publicKey, identityToken: token } })
    const res = await dmApp.inject({
      method: 'POST',
      url: '/api/widget/messages',
      headers: { authorization: `Bearer ${session.json().visitorToken}` },
      payload: { text: 'Back again' },
    })
    const next = await load(res.json().conversation.id)
    expect(next.deliveryMode).toBe('dm')
    await send(tg.privateMessage(anna, '/start'))
    await send(tg.callback(anna, `take:${next.number}`, { chatId: GROUP, messageId: next.tgCardMessageId! }))
    tg.reset()
    const update = tg.topicMessage(GROUP, jane.thread, ilyas, 'Hello from the topic')

    await send(update)

    expect(repliesTo(jane.thread, idOf(update)).map((r) => r.text)).toEqual([texts.notSentInDm(next.number, '@anna')])
    const sent = await db.select().from(messages).where(and(eq(messages.conversationId, next.id), eq(messages.authorType, 'operator')))
    expect(sent).toHaveLength(0)
    await dmApp.close()
  })

  it('commands, bots, service messages, General and topics of no visitor are ignored', async () => {
    const jane = await takenBy(ilyas)

    await send(tg.topicMessage(GROUP, jane.thread, ilyas, '/help'))
    await send(tg.topicMessage(GROUP, jane.thread, { id: 999, first_name: 'Other bot', is_bot: true }, 'I am a bot'))
    await send(tg.topicMessage(GROUP, jane.thread, ilyas, { forum_topic_edited: { name: 'Renamed' } }))
    await send(tg.groupMessage(GROUP, ilyas, 'In General'))
    await send(tg.topicMessage(GROUP, 99_999, ilyas, 'Some other topic'))

    expect(await jane.operatorTexts()).toEqual([])
    expect(tg.callsOf('sendMessage')).toHaveLength(0)
  })
})

describe('/finish in a visitor topic (contracts: "Commands")', () => {
  it('the assignee finishes the open conversation', async () => {
    const jane = await takenBy(ilyas)

    await send(tg.topicMessage(GROUP, jane.thread, ilyas, '/finish'))

    expect((await load(jane.conversation.id)).status).toBe('finished')
    expect(tg.topics.get(jane.thread)!.closed).toBe(true)
  })

  it('works only for the assignee, like the button', async () => {
    const jane = await takenBy(ilyas)
    const update = tg.topicMessage(GROUP, jane.thread, anna, '/finish@chadder_test_bot')

    await send(update)

    expect((await load(jane.conversation.id)).status).toBe('taken')
    expect(repliesTo(jane.thread, idOf(update)).map((r) => r.text)).toEqual([texts.notYours])
  })
})
