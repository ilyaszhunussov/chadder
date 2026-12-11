import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { syncCard } from '../src/bot/card-sync.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_600
const ilyas: TgUser = { id: 11, first_name: 'Ilyas', username: 'ilyas' } // group owner (admin)
const anna: TgUser = { id: 12, first_name: 'Anna', last_name: 'M.', username: 'anna' }
const bob: TgUser = { id: 13, first_name: 'Bob' } // member who never started the bot
const eve: TgUser = { id: 14, first_name: 'Eve' } // left the group
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let seq = 0

const press = (user: TgUser, data: string, message?: { chatId: number; messageId: number }) =>
  deliver(app, secret, tg.callback(user, data, message))

async function newConversation(text = 'Hi! I cannot upload my invoice.') {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `assign-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/messages',
    headers: { authorization: `Bearer ${session.json().visitorToken}` },
    payload: { text },
  })
  const conversation = res.json().conversation as { id: string; number: number }
  await syncCard({ db, api: botApi(), config }, conversation.id) // post the "New chat!" card
  return conversation
}

let botApi: () => Parameters<typeof syncCard>[0]['api']

const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const operatorOf = async (user: TgUser) =>
  (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!
const cardText = async (id: string) => {
  const c = await load(id)
  return tg.messages.get(`${GROUP}:${c.tgCardMessageId}`)!
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  const created = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-42',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => created.bot.api, config),
  })
  tg.attach(created.bot)
  botApi = () => created.bot.api
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot: created.bot, webhookSecret: secret } })

  tg.members.set(ilyas.id, 'creator').set(anna.id, 'member').set(bob.id, 'member').set(eve.id, 'left')
  for (const user of [ilyas, anna]) await deliver(app, secret, tg.privateMessage(user, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('SC-3 / FR-13: Take chat', () => {
  it('assigns the conversation, updates the card and sends the start of the conversation privately', async () => {
    const c = await newConversation()
    tg.reset()
    await press(anna, `take:${c.number}`)

    const row = await load(c.id)
    expect(row.status).toBe('taken')
    expect(row.assigneeId).toBe((await operatorOf(anna)).id)
    expect((await operatorOf(anna)).activeConversationId).toBe(c.id)

    const card = await cardText(c.id)
    expect(card.text).toContain(`Chat #${c.number} · Already taken by @anna`)
    expect(card.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '👀 Check chat', callback_data: `check:${c.number}` },
          { text: '👥 Assign', callback_data: `assign:${c.number}` },
        ],
      ],
    })

    const dm = [...tg.messages.entries()]
      .filter(([key, m]) => key.startsWith(`${anna.id}:`) && m.text.includes(`You took chat #${c.number}`))
      .map(([, m]) => m as { text: string; reply_markup: any })
      .at(-1)!
    expect(dm.text).toContain(`You took chat #${c.number}`)
    expect(dm.text).toContain('Name: Jane Doe')
    expect(dm.text).toContain('Jane: Hi! I cannot upload my invoice.')
    expect(dm.reply_markup.inline_keyboard[0].map((b: { callback_data: string }) => b.callback_data)).toEqual([
      `finish:${c.number}`,
      `release:${c.number}`,
    ])
  })

  it('a second operator gets "Already taken by @username"; the owner is told it is theirs', async () => {
    const c = await newConversation()
    await press(anna, `take:${c.number}`)
    await press(ilyas, `take:${c.number}`)
    expect(tg.lastAnswer()).toMatchObject({ text: 'Already taken by @anna', show_alert: true })
    // The owner is taken to their private chat on it (FR-15).
    await press(anna, `take:${c.number}`)
    expect(tg.lastAnswer()?.url).toBe(`https://t.me/chadder_test_bot?start=chat_${c.number}`)
    expect((await load(c.id)).assigneeId).toBe((await operatorOf(anna)).id)
  })

  it('a press Telegram delivers late still gives the operator the chat in private (FR-13)', async () => {
    const c = await newConversation()
    // Telegram refuses to answer a button press older than a few seconds ("query is too old").
    tg.failures.set('answerCallbackQuery', 1)
    await press(anna, `take:${c.number}`)
    expect((await load(c.id)).assigneeId).toBe((await operatorOf(anna)).id)
    expect(tg.sent(anna.id).some((t) => t.includes(`You took chat #${c.number}`))).toBe(true)
  })

  it('two simultaneous presses: exactly one operator gets the conversation', async () => {
    for (let i = 0; i < 5; i++) {
      const c = await newConversation()
      tg.reset()
      await Promise.all([press(anna, `take:${c.number}`), press(ilyas, `take:${c.number}`)])
      const winners = tg.callsOf('sendMessage').filter((call) =>
        String(call.payload.text).includes(`You took chat #${c.number}`),
      )
      expect(winners).toHaveLength(1)
      const alerts = tg.callsOf('answerCallbackQuery').filter((call) => call.payload.show_alert)
      expect(alerts).toHaveLength(1)
      expect(alerts[0]!.payload.text).toMatch(/^Already taken by @(anna|ilyas)$/)
    }
  })

  it('a member who never started the bot is sent to the bot to press Start', async () => {
    const c = await newConversation()
    await press(bob, `take:${c.number}`)
    // The button press opens the bot's private chat, where Bob only has to press Start.
    expect(tg.lastAnswer()).toMatchObject({ url: 'https://t.me/chadder_test_bot?start=team' })
    expect((await load(c.id)).status).toBe('new')
  })

  it('someone who left the group cannot take chats (FR-24)', async () => {
    const c = await newConversation()
    await press(eve, `take:${c.number}`)
    expect(tg.lastAnswer()?.text).toMatch(/only works for members/)
    expect((await load(c.id)).status).toBe('new')
  })

  it('a finished conversation cannot be taken', async () => {
    const c = await newConversation()
    await db.update(conversations).set({ status: 'finished' }).where(eq(conversations.id, c.id))
    await press(anna, `take:${c.number}`)
    expect(tg.lastAnswer()?.text).toMatch(/already finished/)
  })
})

describe('FR-17: Release', () => {
  it('returns the conversation to the pool and the card back to "New chat!"', async () => {
    const c = await newConversation()
    await press(anna, `take:${c.number}`)
    const dm = tg.lastSent(anna.id)!
    tg.reset()

    await press(anna, `release:${c.number}`, { chatId: anna.id, messageId: dm.messageId })
    const row = await load(c.id)
    expect(row).toMatchObject({ status: 'new', assigneeId: null })
    expect((await operatorOf(anna)).activeConversationId).toBeNull()
    expect((await cardText(c.id)).text).toContain(`New chat! · #${c.number}`)
    expect(tg.sent(anna.id).at(-1)).toMatch(/You released chat/)
    expect(tg.callsOf('editMessageReplyMarkup', anna.id)).toHaveLength(1)
  })

  it('only the assignee can release', async () => {
    const c = await newConversation()
    await press(anna, `take:${c.number}`)
    await press(ilyas, `release:${c.number}`)
    expect(tg.lastAnswer()?.text).toMatch(/not assigned to you/)
    expect((await load(c.id)).status).toBe('taken')
  })
})

describe('FR-14: Assign (admins only)', () => {
  it('a non-admin pressing Assign is refused', async () => {
    const c = await newConversation()
    await press(anna, `assign:${c.number}`)
    expect(tg.lastAnswer()).toMatchObject({ text: 'Only chat admins can assign chats', show_alert: true })
  })

  it('an admin gets the list of operators privately and assigns the conversation', async () => {
    const c = await newConversation()
    tg.reset()
    await press(ilyas, `assign:${c.number}`)
    const list = tg.lastSent(ilyas.id)!
    expect(list.text).toBe(`Assign chat #${c.number} to:`)
    const choices = list.reply_markup.inline_keyboard.map((row: { callback_data: string }[]) => row[0]!.callback_data)
    expect(choices).toEqual(expect.arrayContaining([`assign_to:${c.number}:${anna.id}`, `assign_to:${c.number}:${ilyas.id}`]))
    expect(choices.every((d: string) => Buffer.byteLength(d) <= 64)).toBe(true)

    await press(ilyas, `assign_to:${c.number}:${anna.id}`, { chatId: ilyas.id, messageId: list.messageId })
    expect(await load(c.id)).toMatchObject({ status: 'taken', assigneeId: (await operatorOf(anna)).id })
    expect(tg.sent(anna.id).some((t) => t.includes(`@ilyas assigned chat #${c.number} to you`))).toBe(true)
    expect(tg.lastSent(ilyas.id)!.text).toBe(`✅ Chat #${c.number} assigned to @anna.`)
    expect((await cardText(c.id)).text).toContain('Already taken by @anna')
    expect((await cardText(c.id)).text).toContain('↪️ Assigned by @ilyas')
  })

  it('taking or releasing clears the note', async () => {
    const c = await newConversation()
    await press(ilyas, `assign_to:${c.number}:${anna.id}`)
    await press(anna, `release:${c.number}`)
    await press(ilyas, `take:${c.number}`)
    expect((await cardText(c.id)).text).not.toContain('↪️')
  })

  it('reassigning a taken conversation tells the previous operator', async () => {
    const c = await newConversation()
    await press(anna, `take:${c.number}`)
    tg.reset()
    await press(ilyas, `assign_to:${c.number}:${ilyas.id}`)
    expect((await load(c.id)).assigneeId).toBe((await operatorOf(ilyas)).id)
    expect(tg.sent(anna.id).at(-1)).toBe(`Chat #${c.number} was reassigned to @ilyas.`)
    expect((await operatorOf(anna)).activeConversationId).toBeNull()
    expect((await cardText(c.id)).text).toContain('Already taken by @ilyas')
  })

  it('a non-admin cannot use an assign_to button either', async () => {
    const c = await newConversation()
    await press(anna, `assign_to:${c.number}:${anna.id}`)
    expect(tg.lastAnswer()?.text).toBe('Only chat admins can assign chats')
    expect((await load(c.id)).status).toBe('new')
  })

  it('cannot assign to someone who left the group', async () => {
    const c = await newConversation()
    await db
      .insert(operators)
      .values({ workspaceId: workspace.id, tgUserId: eve.id, displayName: 'Eve' })
      .onConflictDoNothing()
    await press(ilyas, `assign_to:${c.number}:${eve.id}`)
    expect(tg.lastAnswer()?.text).toMatch(/no longer in the team group/)
  })
})
