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

describe('FR-15: open chats as buttons in the private chat', () => {
  it('taking a chat puts it under the input field, marked as the one messages go to', async () => {
    const c = await (await visitor('Jane Doe')).say('Hello')
    await take(anna, c.number)
    expect(tg.sent(anna.id).at(-1)).toBe(`Now replying to chat #${c.number} · Jane.`)
    expect(keyboardOf(anna)).toEqual([`✅ #${c.number} · Jane`])
    const markup = tg.callsOf('sendMessage', anna.id).at(-1)!.payload.reply_markup as Record<string, unknown>
    expect(markup).toMatchObject({ is_persistent: true, resize_keyboard: true })
  })

  it('with two chats both are there and the last taken is marked', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    expect(keyboardOf(anna)).toEqual([`#${c1.number} · Jane`, `✅ #${c2.number} · Marco`])
  })

  it('pressing a chat button switches to it; the button text never reaches the visitor', async () => {
    const jane = await visitor('Jane Doe')
    const marco = await visitor('Marco Rossi')
    const c1 = await jane.say('One')
    const c2 = await marco.say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)

    await write(anna, `#${c1.number} · Jane`)
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    expect(tg.sent(anna.id).at(-1)).toBe(`Now replying to chat #${c1.number} · Jane.\n\nJane: One`)
    expect(keyboardOf(anna)).toEqual([`✅ #${c1.number} · Jane`, `#${c2.number} · Marco`])
    expect(await jane.texts()).not.toContain(`#${c1.number} · Jane`)

    // The marked button again: nothing changes, nothing is sent to the visitor.
    await write(anna, `✅ #${c1.number} · Jane`)
    expect((await operatorOf(anna)).activeConversationId).toBe(c1.id)
    expect(await jane.texts()).toEqual(['One'])

    await write(anna, 'Hi Jane')
    expect((await jane.texts()).at(-1)).toBe('Hi Jane')
  })

  it('a button left over for a chat that is no longer mine is not sent anywhere', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('One')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(anna, `release:${c.number}`))
    await write(anna, `#${c.number} · Jane`)
    expect(tg.sent(anna.id).at(-1)).toMatch(/not assigned to you/)
    expect(await jane.texts()).toEqual(['One'])
  })

  it('/switch updates the buttons too', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)
    await write(anna, `/switch ${c1.number}`)
    expect(keyboardOf(anna)).toEqual([`✅ #${c1.number} · Jane`, `#${c2.number} · Marco`])
  })

  it('release and finish take the chat off; with none left the buttons go away', async () => {
    const c1 = await (await visitor('Jane Doe')).say('One')
    const c2 = await (await visitor('Marco Rossi')).say('Two')
    await take(anna, c1.number)
    await take(anna, c2.number)

    // One chat left: plain messages go there, so it is the marked one.
    await deliver(app, secret, tg.callback(anna, `release:${c2.number}`))
    expect(keyboardOf(anna)).toEqual([`✅ #${c1.number} · Jane`])

    await deliver(app, secret, tg.callback(anna, `finish:${c1.number}`))
    expect(keyboardOf(anna)).toBe('removed')
  })

  it('when the visitor ends the chat, the notice updates the buttons', async () => {
    const jane = await visitor('Jane Doe')
    const c = await jane.say('One')
    await take(anna, c.number)
    await jane.end()
    expect(tg.sent(anna.id).at(-1)).toBe(`🔚 Jane ended chat #${c.number}.`)
    expect(keyboardOf(anna)).toBe('removed')
  })

  it('an admin assigning a chat: the new owner gets it marked, the previous one loses it', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    await deliver(app, secret, tg.callback(boss, `assign_to:${c.number}:${boss.id}`))
    expect(keyboardOf(boss)).toEqual([`✅ #${c.number} · Jane`])
    expect(keyboardOf(anna)).toBe('removed')
  })

  it('/start shows the buttons of the open chats', async () => {
    const c = await (await visitor('Jane Doe')).say('One')
    await take(anna, c.number)
    tg.reset()
    await write(anna, '/start')
    expect(keyboardOf(anna)).toEqual([`✅ #${c.number} · Jane`])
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
    expect(keyboardOf(anna)).toEqual([`✅ #${c1.number} · Jane`, `#${c2.number} · Marco`])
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
