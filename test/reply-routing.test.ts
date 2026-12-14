// Release 0.2, task 18: an operator's message never reaches the wrong visitor (FR-14, FR-15).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, pendingDms, workspaces } from '../src/db/schema.js'
import type { Outbox } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_900
const anna: TgUser = { id: 41, first_name: 'Anna', username: 'anna' }
const ilyas: TgUser = { id: 42, first_name: 'Ilyas', username: 'ilyas' }
const config = testConfig()
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0
/** Runs while the operator's file is "downloading" from Telegram (FR-15, checked when saved). */
let duringDownload: (() => Promise<void>) | undefined

const outboxNow = (): Outbox => inlineOutbox(db, () => bot.api, config)

function multipart(filename: string, mimeType: string, data: Buffer) {
  const boundary = `----chadder${Date.now()}`
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

async function visitor(name: string) {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `route-${Date.now()}-${++seq}`, name }),
    },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return res.json().conversation as { id: string; number: number }
    },
    async sendFile(filename: string, mimeType: string, data: Buffer, text?: string) {
      const { body, contentType } = multipart(filename, mimeType, data)
      const up = await app.inject({
        method: 'POST',
        url: '/api/widget/attachments',
        headers: { ...auth, 'content-type': contentType },
        payload: body,
      })
      await app.inject({
        method: 'POST',
        url: '/api/widget/messages',
        headers: auth,
        payload: { attachmentIds: [up.json().attachmentId], ...(text ? { text } : {}) },
      })
    },
    async end() {
      await app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth })
    },
    async transcript() {
      const res = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return (res.json().conversation ?? { messages: [] }) as {
        messages: { authorType: string; text: string | null; attachments: { filename: string }[] }[]
      }
    },
    /** Did the visitor ever get this text from an operator, in this or an earlier conversation? */
    async got(text: string) {
      return (await this.transcript()).messages.some((m) => m.authorType === 'operator' && m.text === text)
    },
  }
}

/** Adds "this is a reply to message N" to a private update, like swiping a message in Telegram. */
function asReplyTo(update: Record<string, unknown>, user: TgUser, messageId: number) {
  ;(update as { message: Record<string, unknown> }).message.reply_to_message = {
    message_id: messageId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: user.id, type: 'private' },
    from: { id: BOT_INFO.id, is_bot: true, first_name: 'Chadder Test' },
    text: 'whatever the text says, routing must not depend on it',
  }
  return update
}

const take = (user: TgUser, n: number) => deliver(app, secret, tg.callback(user, `take:${n}`))
const assign = (admin: TgUser, n: number, to: TgUser) => deliver(app, secret, tg.callback(admin, `assign_to:${n}:${to.id}`))
const write = (user: TgUser, text: string) => deliver(app, secret, tg.privateMessage(user, text))
const reply = (user: TgUser, text: string, to: number) => deliver(app, secret, asReplyTo(tg.privateMessage(user, text), user, to))
const operatorOf = async (user: TgUser) => (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!
/** The id of the last message the bot sent to this chat with the given kind (photo/document) or text. */
const lastBotMessage = (chatId: number, match: (m: { text: string; kind?: string }) => boolean) => {
  const found = [...tg.messages.entries()].filter(([key, m]) => key.startsWith(`${chatId}:`) && match(m as never)).at(-1)
  return Number(found![0].split(':')[1])
}
/** "Which chat is this for?" with its buttons, as the operator sees it. */
const whichChatQuestion = (user: TgUser) => {
  const q = tg.lastSent(user.id)!
  expect(q.text).toBe('Which chat is this for?')
  return {
    messageId: q.messageId,
    buttons: q.reply_markup.inline_keyboard.map((row: { text: string; callback_data: string }[]) => row[0]!),
  }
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
    outbox: outboxNow(),
    downloadFile: async (path) => {
      if (duringDownload) await duringDownload()
      return tg.download(path)
    },
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox: outboxNow() })
  tg.members.set(anna.id, 'member').set(ilyas.id, 'creator')
  for (const user of [anna, ilyas]) await write(user, '/start')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(async () => {
  tg.reset()
  duringDownload = undefined
  // Every test starts with nobody holding a chat.
  await db.update(conversations).set({ status: 'finished', finishedAt: new Date() })
  await db.update(operators).set({ activeConversationId: null })
})

describe('FR-15: a reply goes to the conversation of the replied message', () => {
  it('a reply to a visitor photo goes to that visitor, not to the active chat', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await take(anna, c2.number) // Marco's chat is active now

    await jane.sendFile('screen.png', 'image/png', PNG)
    const photo = lastBotMessage(anna.id, (m) => m.kind === 'photo')
    await reply(anna, 'Thanks, I see the error on your screenshot', photo)

    expect(await jane.got('Thanks, I see the error on your screenshot')).toBe(true)
    expect(await marco.got('Thanks, I see the error on your screenshot')).toBe(false)
  })

  it('a reply to a visitor document with text goes to that visitor', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await take(anna, c2.number)

    await jane.sendFile('invoice.pdf', 'application/pdf', Buffer.from('%PDF-1.4'), 'Here is the invoice')
    const doc = lastBotMessage(anna.id, (m) => m.kind === 'document')
    await reply(anna, 'Got the invoice', doc)
    expect(await jane.got('Got the invoice')).toBe(true)
    expect(await marco.got('Got the invoice')).toBe(false)
  })

  it('a photo sent as a reply goes to the conversation of the replied message', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Where do I click?')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await jane.say('Still lost')
    const relayed = lastBotMessage(anna.id, (m) => m.text.includes('Still lost'))

    tg.files.set('howto-1', PNG)
    await deliver(app, secret, asReplyTo(tg.privatePhoto(anna, 'howto-1', 'Here'), anna, relayed))
    const files = (await jane.transcript()).messages.filter((m) => m.authorType === 'operator' && m.attachments.length)
    expect(files.at(-1)!.text).toBe('Here')
    expect((await marco.transcript()).messages.some((m) => m.attachments.length > 0)).toBe(false)
  })

  it('a reply to the "You took chat" message and to my own earlier message go to that chat', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    await take(anna, c1.number)
    const tookMessage = lastBotMessage(anna.id, (m) => m.text.startsWith(`You took chat #${c1.number}`))
    const c2 = await marco.say('Hello')
    await take(anna, c2.number)

    await reply(anna, 'First answer', tookMessage)
    expect(await jane.got('First answer')).toBe(true)

    const mine = tg.privateMessage(anna, 'placeholder') // the operator's own earlier message in chat #c1
    await deliver(app, secret, asReplyTo(mine, anna, tookMessage))
    const ownId = (mine as unknown as { message: { message_id: number } }).message.message_id
    await reply(anna, 'And one more thing', ownId)
    expect(await jane.got('And one more thing')).toBe(true)
    expect(await marco.got('And one more thing')).toBe(false)
  })

  it('a reply to a watch copy is refused: watchers cannot reply (FR-25)', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('Hi')
    await take(ilyas, c.number)
    await deliver(app, secret, tg.callback(anna, `check:${c.number}`))
    await jane.say('Anyone?')
    const copy = lastBotMessage(anna.id, (m) => m.text.startsWith(`👀 #${c.number}`))

    await reply(anna, 'I am only watching', copy)
    expect(tg.sent(anna.id).at(-1)).toBe(`You're only watching #${c.number} — only @ilyas can reply.`)
    expect(await jane.got('I am only watching')).toBe(false)
  })

  it('a reply to a chat that was reassigned says to whom, and is not offered elsewhere', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await jane.say('Are you there?')
    const relayed = lastBotMessage(anna.id, (m) => m.text.includes('Are you there?'))
    await assign(ilyas, c1.number, ilyas)

    await reply(anna, 'Late answer for Jane', relayed)
    expect(tg.sent(anna.id).at(-1)).toBe(`Not sent: chat #${c1.number} was reassigned to @ilyas.`)
    expect(await jane.got('Late answer for Jane')).toBe(false)
    expect(await marco.got('Late answer for Jane')).toBe(false)
  })

  it('a reply to a finished chat says it is finished', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('Hi')
    await take(anna, c.number)
    await jane.say('Bye')
    const relayed = lastBotMessage(anna.id, (m) => m.text.includes('Bye'))
    await jane.end()
    await reply(anna, 'Too late', relayed)
    expect(tg.sent(anna.id).at(-1)).toBe(`Chat #${c.number} is already finished, so this message was not sent.`)
  })
})

describe('FR-14 / FR-15: only the operator changes where plain messages go', () => {
  it('an assignment while I write to Jane does not redirect my message to the new chat', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await assign(ilyas, c2.number, anna)

    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    await write(anna, 'Long answer meant for Jane')
    expect(await jane.got('Long answer meant for Jane')).toBe(true)
    expect(await marco.got('Long answer meant for Jane')).toBe(false)
  })

  it('the assignment notice has a button to switch to the new chat', async () => {
    const marco = await visitor('Marco Rossi')
    const c = await marco.say('Hello')
    await assign(ilyas, c.number, anna)
    const notice = tg.sent(anna.id).find((t) => t.startsWith(`@ilyas assigned chat #${c.number} to you`))
    expect(notice).toBeDefined()
    const markups = tg.callsOf('sendMessage', anna.id).map((call) => JSON.stringify(call.payload.reply_markup ?? {}))
    expect(markups.some((m) => m.includes(`"callback_data":"switch:${c.number}"`))).toBe(true)

    await deliver(app, secret, tg.callback(anna, `switch:${c.number}`))
    expect((await operatorOf(anna)).activeConversationId).toBe(c.id)
  })

  it('when the visitor ends my active chat, my next message is not sent to my other chat', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await marco.say('Hello')
    const c2 = await jane.say('Hi')
    await take(anna, c1.number)
    await take(anna, c2.number) // Jane is active
    await jane.end()

    await write(anna, 'Here is how to reset your password')
    expect(await marco.got('Here is how to reset your password')).toBe(false)
    const q = whichChatQuestion(anna)
    expect(q.buttons.map((b: { text: string }) => b.text)).toEqual([`#${c1.number} · Marco`])
  })

  it('when I finish my active chat myself and one is left, that one becomes active', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await marco.say('Hello')
    const c2 = await jane.say('Hi')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await write(anna, `/finish ${c2.number}`)

    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    await write(anna, 'Back to you, Marco')
    expect(await marco.got('Back to you, Marco')).toBe(true)
  })

  it('a handover after someone left does not change the successor\'s active chat (FR-19)', async () => {
    const leaver: TgUser = { id: 43, first_name: 'Lena', username: 'lena' }
    tg.members.set(leaver.id, 'member')
    tg.admins = [{ user: ilyas, status: 'creator' }]
    await write(leaver, '/start')
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const mine = await jane.say('Hi')
    const theirs = await marco.say('Hello')
    await take(ilyas, mine.number)
    await take(leaver, theirs.number)

    await deliver(app, secret, tg.chatMember(GROUP, leaver, 'member', 'left'))
    expect((await operatorOf(ilyas)).activeConversationId).toBe(mine.id)
    await write(ilyas, 'Still for Jane')
    expect(await jane.got('Still for Jane')).toBe(true)
  })
})

describe('FR-15: an unclear target is not sent; the bot asks', () => {
  it('a reply to a message that belongs to no chat asks, and the button sends that same text', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('Hi')
    const c2 = await marco.say('Hello')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await write(anna, '/start')
    const welcome = tg.lastSent(anna.id)!.messageId

    await reply(anna, 'Which one did I mean?', welcome)
    expect(await jane.got('Which one did I mean?')).toBe(false)
    expect(await marco.got('Which one did I mean?')).toBe(false)
    const q = whichChatQuestion(anna)
    const forJane = q.buttons.find((b: { text: string }) => b.text === `#${c1.number} · Jane`)!
    expect(forJane.callback_data).toMatch(new RegExp(`^send:[0-9a-f-]{36}:${c1.number}$`))

    await deliver(app, secret, tg.callback(anna, forJane.callback_data, { chatId: anna.id, messageId: q.messageId }))
    expect(await jane.got('Which one did I mean?')).toBe(true)
    expect(await marco.got('Which one did I mean?')).toBe(false)
    // Picking the chat makes it active, so the next messages go there too.
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    // The question is answered: its buttons are gone, and the message can't be sent twice.
    await deliver(app, secret, tg.callback(anna, forJane.callback_data))
    expect((await jane.transcript()).messages.filter((m) => m.text === 'Which one did I mean?')).toHaveLength(1)
  })

  it('a photo without a clear target waits and is sent with its caption when a chat is picked', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await marco.say('Hello')
    const c2 = await jane.say('Hi')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await jane.end() // no active chat now

    tg.files.set('steps-1', PNG)
    await deliver(app, secret, tg.privatePhoto(anna, 'steps-1', 'Follow these steps'))
    expect((await marco.transcript()).messages.some((m) => m.attachments.length > 0)).toBe(false)
    const q = whichChatQuestion(anna)
    await deliver(app, secret, tg.callback(anna, q.buttons[0]!.callback_data, { chatId: anna.id, messageId: q.messageId }))
    const sent = (await marco.transcript()).messages.filter((m) => m.authorType === 'operator').at(-1)!
    expect(sent.text).toBe('Follow these steps')
    expect(sent.attachments).toHaveLength(1)
  })

  it('a waiting message older than 24 hours is not sent', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await marco.say('Hello')
    const c2 = await jane.say('Hi')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await jane.end()
    await write(anna, 'Old draft')
    const q = whichChatQuestion(anna)
    await db.update(pendingDms).set({ createdAt: new Date(Date.now() - 25 * 3600_000) })

    await deliver(app, secret, tg.callback(anna, q.buttons[0]!.callback_data))
    expect(await marco.got('Old draft')).toBe(false)
    expect(tg.lastAnswer()?.text).toBe('This message is no longer waiting. Please send it again.')
  })

  it('someone else cannot press my "Which chat" button', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await marco.say('Hello')
    const c2 = await jane.say('Hi')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await jane.end()
    await write(anna, 'Private draft')
    const q = whichChatQuestion(anna)
    await deliver(app, secret, tg.callback(ilyas, q.buttons[0]!.callback_data))
    expect(await marco.got('Private draft')).toBe(false)
  })
})

describe('FR-15: checked when saved', () => {
  it('a file that finishes downloading after the chat was reassigned is not sent', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('Can you send the manual?')
    await take(anna, c.number)
    tg.files.set('manual-1', Buffer.from('%PDF-1.4 manual'))
    duringDownload = async () => {
      duringDownload = undefined
      await assign(ilyas, c.number, ilyas)
    }

    await deliver(app, secret, tg.privateDocument(anna, 'manual-1', 'manual.pdf', 'application/pdf', 'Here you go'))
    expect((await jane.transcript()).messages.some((m) => m.text === 'Here you go')).toBe(false)
    expect(tg.sent(anna.id).at(-1)).toBe(`Not sent: chat #${c.number} was reassigned to @ilyas.`)
  })

  it('after a release the previous assignee cannot send to the chat', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('Hi')
    await take(anna, c.number)
    await jane.say('Hello?')
    const relayed = lastBotMessage(anna.id, (m) => m.text.includes('Hello?'))
    await deliver(app, secret, tg.callback(anna, `release:${c.number}`))
    await reply(anna, 'After release', relayed)
    expect(await jane.got('After release')).toBe(false)
  })
})
