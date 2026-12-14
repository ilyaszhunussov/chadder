import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { MAX_CHUNKS, packTranscript, periodStart, TELEGRAM_LIMIT } from '../src/bot/history.js'
import type { Db } from '../src/db/client.js'
import { conversations, messages, operators, watchers, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_000
const anna: TgUser = { id: 51, first_name: 'Anna', username: 'anna' }
const ilyas: TgUser = { id: 52, first_name: 'Ilyas', username: 'ilyas' }
const eve: TgUser = { id: 53, first_name: 'Eve' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

async function visitor() {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `hist-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return res.json().conversation as { id: string; number: number }
    },
    end: () => app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth }),
  }
}

const press = (user: TgUser, data: string, message?: { chatId: number; messageId: number }) =>
  deliver(app, secret, tg.callback(user, data, message))
const write = (user: TgUser, text: string) => deliver(app, secret, tg.privateMessage(user, text))
const operatorOf = async (user: TgUser) => (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!

/** A reply to the bot's latest message in this private chat that starts with repliedText. */
async function reply(user: TgUser, text: string, repliedText: string) {
  const replied = [...tg.messages.entries()].filter(([key, m]) => key.startsWith(`${user.id}:`) && m.text.startsWith(repliedText)).at(-1)
  const update = tg.privateMessage(user, text) as unknown as { message: Record<string, unknown> }
  update.message.reply_to_message = {
    message_id: replied ? Number(replied[0].split(':')[1]) : 1,
    date: 0,
    chat: { id: user.id, type: 'private' },
    text: repliedText,
  }
  await deliver(app, secret, update)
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
  tg.members.set(anna.id, 'member').set(ilyas.id, 'creator').set(eve.id, 'left')
  for (const user of [anna, ilyas]) await write(user, '/start')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('FR-23: packing transcripts', () => {
  it('a short transcript is one message', () => {
    expect(packTranscript(1, 'a\nb')).toEqual({ kind: 'messages', chunks: ['a\nb'] })
  })

  it('a long one is split at line breaks into messages of up to 4096 characters', () => {
    const line = 'x'.repeat(1000)
    const packed = packTranscript(7, Array.from({ length: 9 }, () => line).join('\n'))
    expect(packed.kind).toBe('messages')
    if (packed.kind !== 'messages') return
    expect(packed.chunks.length).toBe(3)
    expect(packed.chunks.every((c) => c.length <= TELEGRAM_LIMIT)).toBe(true)
  })

  it(`more than ${MAX_CHUNKS} messages become a .txt file`, () => {
    const text = Array.from({ length: 30 }, () => 'y'.repeat(1000)).join('\n')
    expect(packTranscript(142, text)).toEqual({ kind: 'file', filename: 'chat-142.txt', text })
  })

  it('a single very long line is cut into pieces', () => {
    const packed = packTranscript(1, 'z'.repeat(5000))
    expect(packed.kind === 'messages' && packed.chunks.map((c) => c.length)).toEqual([4096, 904])
  })
})

describe('periods (FR-22)', () => {
  it('Today starts at midnight; 7 and 30 days include today; All time has no start', () => {
    const now = new Date(2026, 11, 10, 15, 30)
    expect(periodStart('today', now)).toEqual(new Date(2026, 11, 10))
    expect(periodStart('7d', now)).toEqual(new Date(2026, 11, 4))
    expect(periodStart('30d', now)).toEqual(new Date(2026, 10, 11))
    expect(periodStart('all', now)).toBeUndefined()
  })
})

describe('SC-5 / FR-22: History in the private chat', () => {
  it('/history offers periods; a period lists chats newest first, 10 per page', async () => {
    const created = []
    for (let i = 0; i < 12; i++) created.push(await (await visitor()).say(`Question ${i}`))
    tg.reset()

    await write(anna, '/history')
    const picker = tg.lastSent(anna.id)!
    expect(picker.text).toBe('📜 History — choose a period:')
    expect(picker.reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data)).toEqual([
      'history:today:0',
      'history:7d:0',
      'history:30d:0',
      'history:all:0',
    ])

    await press(anna, 'history:all:0', { chatId: anna.id, messageId: picker.messageId })
    const page = tg.messages.get(`${anna.id}:${picker.messageId}`)! as { text: string; reply_markup: any }
    expect(page.text).toMatch(/^📜 History · All time · \d+ chats · page 1 of \d+$/)
    const rows = page.reply_markup.inline_keyboard as { text: string; callback_data: string }[][]
    expect(rows[0]![0]!.callback_data).toBe(`history_open:${created.at(-1)!.number}`)
    expect(rows[0]![0]!.text).toMatch(new RegExp(`^#${created.at(-1)!.number} · \\d+ \\w+ · Jane · 🆕$`))
    expect(rows.filter((r) => r[0]!.callback_data.startsWith('history_open'))).toHaveLength(10)
    expect(rows.at(-1)!.map((b) => b.text)).toEqual(['Next →'])

    await press(anna, 'history:all:1', { chatId: anna.id, messageId: picker.messageId })
    const second = tg.messages.get(`${anna.id}:${picker.messageId}`)! as { reply_markup: any }
    expect(second.reply_markup.inline_keyboard.at(-1)[0].text).toBe('← Prev')
  })

  it('Today leaves out older chats, 7 days includes them', async () => {
    const old = await (await visitor()).say('Older question')
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    await db.update(conversations).set({ createdAt: threeDaysAgo }).where(eq(conversations.id, old.id))

    const total = async (period: string) => {
      await press(anna, `history:${period}:0`)
      return Number(/· (\d+) chats?/.exec(tg.sent(anna.id).at(-1)!)![1])
    }
    expect(await total('7d')).toBe((await total('today')) + 1)
  })

  it("opening a chat sends the full transcript, even one someone else handled", async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await press(ilyas, `take:${c.number}`)
    await write(ilyas, 'Hi Jane! How can I help?')
    await press(ilyas, `finish:${c.number}`)
    tg.reset()

    await press(anna, `history_open:${c.number}`)
    const [transcript] = tg.sent(anna.id)
    const lines = transcript!.split('\n')
    expect(lines[0]).toBe(`📜 Chat #${c.number} · Jane Doe`)
    expect(lines[1]).toMatch(/^Started \d+ \w+ \d\d:\d\d · Finished by @ilyas · \d+ min$/)
    expect(lines.slice(3).map((l) => l.replace(/^\d\d:\d\d /, ''))).toEqual([
      'Jane: Hello',
      '@ilyas: Hi Jane! How can I help?',
      '✅ @ilyas finished the chat',
    ])
  })

  it('a very long transcript arrives as chat-<n>.txt', async () => {
    const jane = await visitor()
    const c = await jane.say('Start')
    await db.insert(messages).values(
      Array.from({ length: 40 }, (_, i) => ({ conversationId: c.id, authorType: 'visitor' as const, text: `${i} ${'w'.repeat(900)}` })),
    )
    tg.reset()
    await press(anna, `history_open:${c.number}`)
    const [doc] = tg.callsOf('sendDocument', anna.id)
    expect(doc).toBeDefined()
    expect(tg.lastSent(anna.id)!.text).toMatch(/full transcript is long/)
  })

  it('people outside the group cannot use History (FR-24)', async () => {
    await write(eve, '/history')
    expect(tg.sent(eve.id).at(-1)).toMatch(/only works for members/)
    await press(eve, 'history:all:0')
    expect(tg.lastAnswer()?.text).toMatch(/only works for members/)
  })
})

describe('FR-12: View chat before taking it', () => {
  it('sends the conversation so far privately, without taking it', async () => {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await jane.say('My invoice does not upload')
    tg.reset()
    await press(ilyas, `view:${c.number}`)
    expect(tg.lastAnswer()?.text).toBe('Sent to your private chat with me.')
    const transcript = tg.sent(ilyas.id).join('\n')
    expect(transcript).toMatch(new RegExp(`^📜 Chat #${c.number}`))
    expect(transcript).toContain('My invoice does not upload')
    const [row] = await db.select().from(conversations).where(eq(conversations.id, c.id))
    expect(row).toMatchObject({ status: 'new', assigneeId: null })
  })

  it('someone who never started the bot is sent to start it first', async () => {
    const c = await (await visitor()).say('Hi')
    const stranger: TgUser = { id: 9_101, first_name: 'Nora' }
    tg.members.set(stranger.id, 'member')
    await press(stranger, `view:${c.number}`)
    expect(tg.lastAnswer()?.url).toBe('https://t.me/chadder_test_bot?start=team')
  })
})

describe('SC-3 / FR-25: Check chat', () => {
  async function takenByAnna() {
    const jane = await visitor()
    const c = await jane.say('Hello')
    await press(anna, `take:${c.number}`)
    tg.reset()
    return { jane, c }
  }

  it('a chat nobody took cannot be watched', async () => {
    const c = await (await visitor()).say('Hi')
    await press(ilyas, `check:${c.number}`)
    expect(tg.lastAnswer()?.text).toMatch(/Take it instead/)
  })

  it('Check chat sends the transcript and then copies of new messages from both sides', async () => {
    const { jane, c } = await takenByAnna()
    await press(ilyas, `check:${c.number}`)

    const sent = tg.sent(ilyas.id)
    expect(sent[0]).toBe(`👀 You're watching chat #${c.number} (taken by @anna). New messages will appear here.`)
    expect(sent[1]).toMatch(new RegExp(`^📜 Chat #${c.number}`))
    expect(tg.callsOf('sendMessage', ilyas.id)[0]!.payload.reply_markup).toEqual({
      inline_keyboard: [[{ text: '🙈 Stop watching', callback_data: `unwatch:${c.number}` }]],
    })

    await jane.say('My invoice does not upload')
    await write(anna, 'Which format is it?')
    expect(tg.sent(ilyas.id).slice(-2)).toEqual([
      `👀 #${c.number} · Jane: My invoice does not upload`,
      `👀 #${c.number} · @anna: Which format is it?`,
    ])
    // The assignee still gets the visitor message as usual and sees nothing about watchers.
    expect(tg.sent(anna.id).some((t) => t.includes('My invoice does not upload'))).toBe(true)
    expect(tg.sent(anna.id).some((t) => t.includes('👀'))).toBe(false)
  })

  it('a watcher cannot reply to the visitor', async () => {
    const { jane, c } = await takenByAnna()
    await press(ilyas, `check:${c.number}`)
    await jane.say('Hello again')
    await reply(ilyas, 'Let me answer', `👀 #${c.number} · Jane:`)
    expect(tg.sent(ilyas.id).at(-1)).toBe(`You're only watching #${c.number} — only @anna can reply.`)
    const texts = (await db.select().from(messages).where(eq(messages.conversationId, c.id))).map((m) => m.text)
    expect(texts).not.toContain('Let me answer')
  })

  it('pressing twice, or as the assignee, is explained', async () => {
    const { c } = await takenByAnna()
    await press(ilyas, `check:${c.number}`)
    await press(ilyas, `check:${c.number}`)
    expect(tg.lastAnswer()?.text).toBe(`You are already watching chat #${c.number}.`)
    // The assignee is taken to their private chat on it (FR-15).
    await press(anna, `check:${c.number}`)
    expect(tg.lastAnswer()?.url).toBe(`https://t.me/chadder_test_bot?start=chat_${c.number}`)
  })

  it('Stop watching ends the copies', async () => {
    const { jane, c } = await takenByAnna()
    await press(ilyas, `check:${c.number}`)
    await press(ilyas, `unwatch:${c.number}`)
    expect(tg.sent(ilyas.id).at(-1)).toBe(`Stopped watching chat #${c.number}.`)
    tg.reset()
    await jane.say('Anyone?')
    expect(tg.sent(ilyas.id)).toHaveLength(0)
  })

  it('watching stops when the chat is finished, by the operator or by the visitor', async () => {
    const first = await takenByAnna()
    await press(ilyas, `check:${first.c.number}`)
    await press(anna, `finish:${first.c.number}`)
    expect(tg.sent(ilyas.id).at(-1)).toBe(`✅ Chat #${first.c.number} finished. Watching stopped.`)

    const second = await takenByAnna()
    await press(ilyas, `check:${second.c.number}`)
    await second.jane.end()
    expect(tg.sent(ilyas.id).at(-1)).toBe(`✅ Chat #${second.c.number} finished. Watching stopped.`)
    expect(await db.select().from(watchers).where(eq(watchers.conversationId, second.c.id))).toHaveLength(0)
  })

  it('a watcher who gets the chat assigned stops being a watcher', async () => {
    const { c } = await takenByAnna()
    await press(ilyas, `check:${c.number}`)
    await press(ilyas, `assign_to:${c.number}:${ilyas.id}`)
    const me = await operatorOf(ilyas)
    const mine = await db.select().from(watchers).where(eq(watchers.operatorId, me.id))
    expect(mine.filter((w) => w.conversationId === c.id)).toHaveLength(0)
  })
})
