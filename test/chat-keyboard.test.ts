// FR-15: the open chats as buttons under the operator's input field, and "Take chat" on
// one's own card opening the private chat on that conversation.
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import type { Db } from '../src/db/client.js'
import { operators, workspaces } from '../src/db/schema.js'
import type { Outbox } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_710
const anna: TgUser = { id: 31, first_name: 'Anna', username: 'anna' }
const boss: TgUser = { id: 32, first_name: 'Ilyas', username: 'ilyas' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

const outboxNow = (): Outbox => inlineOutbox(db, () => bot.api, config)

async function visitor(name: string) {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `kb-${Date.now()}-${++seq}`, name }) },
  })
  const token = session.json().visitorToken as string
  const auth = { authorization: `Bearer ${token}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return res.json().conversation as { id: string; number: number }
    },
    async texts() {
      const res = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return (res.json().conversation?.messages ?? []).map((m: { text: string }) => m.text) as string[]
    },
    end: () => app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth }),
  }
}

const take = (user: TgUser, n: number) => deliver(app, secret, tg.callback(user, `take:${n}`))
const write = async (user: TgUser, text: string) => void (await deliver(app, secret, tg.privateMessage(user, text)))
const operatorOf = async (user: TgUser) => (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!
/** The keyboard under the input field, as Telegram shows it after the bot's last message that set one. */
function keyboardOf(user: TgUser): string[] | 'removed' | undefined {
  const withKeyboard = tg
    .callsOf('sendMessage', user.id)
    .map((c) => c.payload.reply_markup as { keyboard?: { text: string }[][]; remove_keyboard?: boolean } | undefined)
    .filter((m) => m && (m.keyboard || m.remove_keyboard))
  const last = withKeyboard.at(-1)
  if (!last) return undefined
  return last.remove_keyboard ? 'removed' : last.keyboard!.flat().map((b) => b.text)
}
async function closeAll(user: TgUser) {
  const me = await operatorOf(user)
  await db.update(operators).set({ activeConversationId: null }).where(eq(operators.id, me.id))
  const { conversations } = await import('../src/db/schema.js')
  await db.update(conversations).set({ status: 'finished' }).where(eq(conversations.assigneeId, me.id))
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
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox: outboxNow() })
  tg.members.set(anna.id, 'member').set(boss.id, 'creator')
  for (const user of [anna, boss]) await write(user, '/start')
})

afterAll(async () => {
  await app.close()
})

beforeEach(async () => {
  for (const user of [anna, boss]) await closeAll(user)
  tg.reset()
})

const press = write
const placeholderOf = (user: TgUser) =>
  (tg.callsOf('sendMessage', user.id).at(-1)!.payload.reply_markup as { input_field_placeholder?: string })
    .input_field_placeholder

describe('FR-15: the menu under the input field', () => {
  it('one chat: its actions, no list; the input field says who gets the message', async () => {
    const c = await (await visitor('Jane Doe')).say('Hello')
    await take(anna, c.number)
    expect(tg.sent(anna.id).at(-1)).toBe(`Now replying to chat #${c.number} · Jane.`)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c.number}`, `↩️ Release chat #${c.number}`])
    expect(placeholderOf(anna)).toBe(`Message to Jane (#${c.number})`)
    const markup = tg.callsOf('sendMessage', anna.id).at(-1)!.payload.reply_markup as Record<string, unknown>
    expect(markup).toMatchObject({ is_persistent: true, resize_keyboard: true })
  })

  it('a new chat opens with its actions; the list button appears with a second chat', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c2.number}`, `↩️ Release chat #${c2.number}`, '⬅️ All chats (2)'])
  })

  it('All chats lists them, the active one marked; picking one switches and shows its actions', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('One')
    const c2 = await marco.say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)

    await press(anna, '⬅️ All chats (2)')
    expect(tg.sent(anna.id).at(-1)).toBe('Choose the chat your messages go to:')
    expect(keyboardOf(anna)).toEqual([`#${c1.number} · Jane`, `✅ #${c2.number} · Marco`])

    await press(anna, `#${c1.number} · Jane`)
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    expect(tg.sent(anna.id).at(-1)).toBe(`Now replying to chat #${c1.number} · Jane.\n\nJane: One`)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c1.number}`, `↩️ Release chat #${c1.number}`, '⬅️ All chats (2)'])

    await write(anna, 'Hi Jane')
    expect(await jane.texts()).toEqual(['One', 'Hi Jane'])
    expect(await marco.texts()).toEqual(['Two'])
  })

  it('Finish asks first; Keep leaves it open, Yes finishes it', async () => {
    const jane = await visitor('Jane Doe')
    const c1 = await jane.say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c2.number)
    await take(anna, c1.number)

    await press(anna, `🏁 Finish chat #${c1.number}`)
    expect(tg.sent(anna.id).at(-1)).toBe(`Finish chat #${c1.number} with Jane? They will see that the chat has ended.`)
    expect(keyboardOf(anna)).toEqual([`✔️ Yes, finish chat #${c1.number}`, `✖️ Keep chat #${c1.number}`])

    await press(anna, `✖️ Keep chat #${c1.number}`)
    expect(tg.sent(anna.id).at(-1)).toBe(`Chat #${c1.number} stays open.`)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c1.number}`, `↩️ Release chat #${c1.number}`, '⬅️ All chats (2)'])

    await press(anna, `🏁 Finish chat #${c1.number}`)
    await press(anna, `✔️ Yes, finish chat #${c1.number}`)
    expect(tg.sent(anna.id).at(-1)).toBe(`✅ Chat #${c1.number} finished.`)
    const { conversations } = await import('../src/db/schema.js')
    const [row] = await db.select().from(conversations).where(eq(conversations.id, c1.id))
    expect(row).toMatchObject({ status: 'finished', finishedBy: 'operator' })
    // One chat left: its actions, no list.
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c2.number}`, `↩️ Release chat #${c2.number}`])
  })

  it('Release hands the chat back to the team; with none left the buttons go away', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    await press(anna, `↩️ Release chat #${c.number}`)
    expect(tg.sent(anna.id).at(-1)).toMatch(new RegExp(`You released chat #${c.number}`))
    expect(keyboardOf(anna)).toBe('removed')
    const card = tg.callsOf('editMessageText', GROUP).at(-1)!.payload.text as string
    expect(card).not.toContain('Already taken')
  })

  it('several chats left and none chosen: the list', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    const c3 = await (await visitor('Lea Müller')).say('Three')
    for (const c of [c1, c2, c3]) await take(anna, c.number)
    await press(anna, `🏁 Finish chat #${c3.number}`)
    await press(anna, `✔️ Yes, finish chat #${c3.number}`)
    expect(keyboardOf(anna)).toEqual([`#${c1.number} · Jane`, `#${c2.number} · Marco`])
  })

  it('button texts never reach a visitor, even for a chat that is no longer mine', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('One')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(anna, `release:${c.number}`))
    for (const text of [`#${c.number} · Jane`, `🏁 Finish chat #${c.number}`, `✔️ Yes, finish chat #${c.number}`, `↩️ Release chat #${c.number}`]) {
      await press(anna, text)
      expect(tg.sent(anna.id).at(-1)).toMatch(/not assigned to you/)
    }
    expect(await jane.texts()).toEqual(['One'])
  })

  it('/switch updates the buttons too', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await write(anna, `/switch ${c1.number}`)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c1.number}`, `↩️ Release chat #${c1.number}`, '⬅️ All chats (2)'])
  })

  it('when the visitor ends the chat, the notice updates the buttons', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('One')
    await take(anna, c.number)
    await jane.end()
    expect(tg.sent(anna.id).at(-1)).toBe(`🔚 Jane ended chat #${c.number}.`)
    expect(keyboardOf(anna)).toBe('removed')
  })

  it('an admin assigning a chat: the new owner gets it in the list, the previous one loses it (FR-14)', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(boss, `assign_to:${c.number}:${boss.id}`))
    // An assignment does not make the chat active: it is in the list until the owner picks it.
    expect(keyboardOf(boss)).toContain(`#${c.number} · Jane`)
    expect(keyboardOf(anna)).toBe('removed')
  })

  it('/start shows the menu', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    tg.reset()
    await write(anna, '/start')
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c.number}`, `↩️ Release chat #${c.number}`])
  })
})

describe('FR-15: "Take chat" on my own card opens the private chat on it', () => {
  it('switches to the chat and opens the bot instead of an alert', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    tg.reset()

    await take(anna, c1.number)
    expect(tg.lastAnswer()).toEqual(expect.objectContaining({ url: `https://t.me/chadder_test_bot?start=chat_${c1.number}` }))
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    expect(tg.sent(anna.id).at(-1)).toBe(`Now replying to chat #${c1.number} · Jane.\n\nJane: One`)
    expect(keyboardOf(anna)).toEqual([`🏁 Finish chat #${c1.number}`, `↩️ Release chat #${c1.number}`, '⬅️ All chats (2)'])
  })

  it('"Check chat" on my own card does the same', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    tg.reset()
    await deliver(app, secret, tg.callback(anna, `check:${c.number}`))
    expect(tg.lastAnswer()).toEqual(expect.objectContaining({ url: `https://t.me/chadder_test_bot?start=chat_${c.number}` }))
  })

  it('the /start the link may send is answered with nothing new', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    tg.reset()
    await write(anna, `/start chat_${c.number}`)
    expect(tg.sent(anna.id)).toEqual([])
  })
})
