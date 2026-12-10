import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, watchers, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_100
const owner: TgUser = { id: 61, first_name: 'Olga', username: 'owner' }
const admin: TgUser = { id: 62, first_name: 'Adam', username: 'adam' }
const anna: TgUser = { id: 63, first_name: 'Anna', username: 'anna' }
const config = testConfig()

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const operatorOf = async (user: TgUser) => (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]
const ws = async () => (await db.select().from(workspaces).where(eq(workspaces.id, workspace.id)))[0]!

async function visitor() {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `grp-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string) {
      const res = await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      return { status: res.statusCode, conversation: res.json().conversation as { id: string; number: number } }
    },
  }
}

async function takenBy(user: TgUser) {
  const { conversation } = await (await visitor()).say('Hello')
  await send(tg.callback(user, `take:${conversation.number}`))
  return conversation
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
  tg.members.set(owner.id, 'creator').set(admin.id, 'administrator').set(anna.id, 'member')
  for (const user of [owner, admin, anna]) await send(tg.privateMessage(user, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => {
  tg.reset()
  tg.admins = [
    { user: { id: 999, first_name: 'Chadder Test', username: 'chadder_test_bot', is_bot: true } as TgUser, status: 'administrator' },
    { user: admin, status: 'administrator' },
    { user: owner, status: 'creator' },
  ]
  tg.members.set(anna.id, 'member')
})

describe('SC-8 / FR-19: an operator leaves the group', () => {
  it('their open chats go to the owner, who gets them privately; the cards and the group are told', async () => {
    const c1 = await takenBy(anna)
    const c2 = await takenBy(anna)
    tg.reset()

    tg.members.set(anna.id, 'left')
    await send(tg.chatMember(GROUP, anna, 'member', 'left'))

    const ownerOp = (await operatorOf(owner))!
    for (const c of [c1, c2]) expect(await load(c.id)).toMatchObject({ status: 'taken', assigneeId: ownerOp.id })
    expect(tg.sent(GROUP).at(-1)).toBe('@anna left the group. 2 open chats were reassigned to @owner.')
    expect(tg.sent(owner.id).filter((t) => t.includes('left the group, so chat #'))).toHaveLength(2)
    const card = tg.messages.get(`${GROUP}:${(await load(c1.id)).tgCardMessageId}`)!.text
    expect(card).toContain('Already taken by @owner')
    expect(card).toContain('↪️ Handed over from @anna (left the group)')
    expect((await operatorOf(anna))!.leftGroupAt).not.toBeNull()
  })

  it('if the owner is a bot, the first human admin gets them', async () => {
    tg.admins = [
      { user: { id: 998, first_name: 'Ownerbot', is_bot: true } as TgUser, status: 'creator' },
      { user: admin, status: 'administrator' },
    ]
    const c = await takenBy(anna)
    await send(tg.chatMember(GROUP, anna, 'member', 'kicked'))
    expect((await load(c.id)).assigneeId).toBe((await operatorOf(admin))!.id)
  })

  it('without any human admin, the chats go back to the pool', async () => {
    const c = await takenBy(anna)
    tg.admins = []
    await send(tg.chatMember(GROUP, anna, 'member', 'left'))
    expect(await load(c.id)).toMatchObject({ status: 'new', assigneeId: null })
    expect(tg.sent(GROUP).at(-1)).toMatch(/back in the pool/)
  })

  it('their watching stops; coming back lets them take chats again', async () => {
    const c = await takenBy(owner)
    await send(tg.callback(anna, `check:${c.number}`))
    await send(tg.chatMember(GROUP, anna, 'member', 'left'))
    const me = (await operatorOf(anna))!
    expect(await db.select().from(watchers).where(eq(watchers.operatorId, me.id))).toHaveLength(0)

    await send(tg.chatMember(GROUP, anna, 'left', 'member'))
    expect((await operatorOf(anna))!.leftGroupAt).toBeNull()
  })

  it('someone who never started the bot leaving changes nothing', async () => {
    const stranger: TgUser = { id: 69, first_name: 'Sam' }
    const res = await send(tg.chatMember(GROUP, stranger, 'member', 'left'))
    expect(res.statusCode).toBe(200)
    expect(tg.sent(GROUP)).toHaveLength(0)
  })
})

describe('SC-9 / FR-20: the bot is removed and added back', () => {
  it('while removed, visitors can still write and nothing is lost; no cards are attempted', async () => {
    await send(tg.myChatMember(GROUP, 'administrator', 'left'))
    expect((await ws()).botInGroup).toBe(false)
    tg.reset()

    const jane = await visitor()
    const first = await jane.say('Is anyone there?')
    expect(first.status).toBe(201)
    await jane.say('Hello?')
    expect(tg.callsOf('sendMessage', GROUP)).toHaveLength(0)

    // Back: a summary, then fresh cards for every open chat, including this one.
    await send(tg.myChatMember(GROUP, 'left', 'member'))
    expect((await ws()).botInGroup).toBe(true)
    const sent = tg.sent(GROUP)
    expect(sent[0]).toMatch(/^I'm back! \d+ chats are still open — reposting their cards below\./)
    const card = sent.find((t) => t.includes(`#${first.conversation.number}`))!
    expect(card).toContain('💬 2 messages')
    expect((await load(first.conversation.id)).tgCardMessageId).not.toBeNull()
  })

  it('finished chats are not reposted', async () => {
    const { conversation } = await (await visitor()).say('Bye')
    await db.update(conversations).set({ status: 'finished', finishedBy: 'visitor', finishedAt: new Date() }).where(eq(conversations.id, conversation.id))
    await send(tg.myChatMember(GROUP, 'administrator', 'kicked'))
    tg.reset()
    await send(tg.myChatMember(GROUP, 'kicked', 'administrator'))
    expect(tg.sent(GROUP).some((t) => t.includes(`#${conversation.number}`))).toBe(false)
  })

  it('added to another group while connected: ignored; a user blocking the bot privately: ignored', async () => {
    await send(tg.myChatMember(-555, 'left', 'member'))
    await send(tg.myChatMember(anna.id, 'member', 'kicked', 'private'))
    expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0)
    expect((await ws()).tgGroupId).toBe(GROUP)
  })
})
