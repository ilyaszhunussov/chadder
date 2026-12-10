import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { MembershipChecker } from '../src/bot/membership.js'
import type { Db } from '../src/db/client.js'
import { operators, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { testConfig, testDb } from './helpers.js'

const SETUP_CODE = 'setup-code-42'
const GROUP = -100_111
const OTHER_GROUP = -100_222
const owner: TgUser = { id: 1, first_name: 'Ilyas', username: 'ilyas' }
const anna: TgUser = { id: 2, first_name: 'Anna', last_name: 'M.', username: 'anna' }
const stranger: TgUser = { id: 3, first_name: 'Eve' }

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string

const send = (update: Record<string, unknown>) => deliver(app, secret, update)
const groupOf = async () =>
  (await db.select().from(workspaces).where(eq(workspaces.id, workspace.id)))[0]!.tgGroupId

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: null, botInGroup: false }).where(eq(workspaces.id, workspace.id))
  const { bot } = createBot({
    token: BOT_TOKEN,
    setupCode: SETUP_CODE,
    db,
    config: testConfig(),
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
  })
  tg = new FakeTelegram()
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config: testConfig(), workspace, telegram: { bot, webhookSecret: secret } })
  tg.members.set(owner.id, 'creator').set(anna.id, 'member').set(stranger.id, 'left')
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('webhook', () => {
  it('rejects updates without the right secret header', async () => {
    const res = await deliver(app, 'wrong', tg.privateMessage(owner, '/start'))
    expect(res.statusCode).toBe(401)
    expect(tg.calls).toHaveLength(0)
  })
})

describe('before /setup', () => {
  it('a private message explains how to connect the bot', async () => {
    await send(tg.privateMessage(owner, '/start'))
    expect(tg.sent(owner.id)[0]).toMatch(/not connected to a team group/)
  })
})

describe('/setup <code> binds the team group', () => {
  it('a wrong code is refused and the group is not bound', async () => {
    await send(tg.groupMessage(GROUP, owner, '/setup nope'))
    expect(tg.sent(GROUP)[0]).toMatch(/setup code is not right/)
    expect(await groupOf()).toBeNull()
  })

  it('a missing code explains the command', async () => {
    await send(tg.groupMessage(GROUP, owner, '/setup'))
    expect(tg.sent(GROUP)[0]).toMatch(/Send \/setup <code>/)
  })

  it('the right code binds the group, shows the siteKey and removes the code from the chat', async () => {
    await send(tg.groupMessage(GROUP, owner, `/setup@chadder_test_bot ${SETUP_CODE}`))
    expect(await groupOf()).toBe(GROUP)
    expect(tg.sent(GROUP)[0]).toContain(workspace.publicKey)
    expect(tg.calls.some((c) => c.method === 'deleteMessage')).toBe(true)
  })

  it('running it again in the same group is harmless', async () => {
    await send(tg.groupMessage(GROUP, owner, `/setup ${SETUP_CODE}`))
    expect(tg.sent(GROUP)[0]).toMatch(/already connected to this group/)
  })

  it('another group cannot take over the instance', async () => {
    await send(tg.groupMessage(OTHER_GROUP, owner, `/setup ${SETUP_CODE}`))
    expect(tg.sent(OTHER_GROUP)[0]).toMatch(/already connected to another group/)
    expect(await groupOf()).toBe(GROUP)
  })

  it('/setup in a private chat points to the group', async () => {
    await send(tg.privateMessage(owner, `/setup ${SETUP_CODE}`))
    expect(tg.sent(owner.id)[0]).toMatch(/in your team group/)
  })
})

describe('FR-24: only team chat members can use the bot', () => {
  it('a member who starts the bot is greeted and registered as an operator', async () => {
    await send(tg.privateMessage(anna, '/start'))
    expect(tg.sent(anna.id)[0]).toMatch(/^Hi, Anna!/)
    const [op] = await db.select().from(operators).where(eq(operators.tgUserId, anna.id))
    expect(op).toMatchObject({ tgUsername: 'anna', displayName: 'Anna M.', workspaceId: workspace.id })
  })

  it('someone who left the group is refused and not registered', async () => {
    await send(tg.privateMessage(stranger, '/start'))
    expect(tg.sent(stranger.id)[0]).toMatch(/only works for members of the team group/)
    expect(await db.select().from(operators).where(eq(operators.tgUserId, stranger.id))).toHaveLength(0)
  })

  it('someone Telegram has never seen in the group is refused', async () => {
    const unknown: TgUser = { id: 99, first_name: 'Mallory' }
    await send(tg.privateMessage(unknown, 'hello'))
    expect(tg.sent(unknown.id)[0]).toMatch(/only works for members/)
  })

  it('a non-member pressing a button gets an alert', async () => {
    await send(tg.callback(stranger, 'take:1'))
    const answer = tg.calls.find((c) => c.method === 'answerCallbackQuery')
    expect(answer?.payload).toMatchObject({ show_alert: true, text: expect.stringMatching(/only works for members/) })
  })

  it('other private messages from a member get a hint, not an error', async () => {
    await send(tg.privateMessage(owner, 'hello?'))
    expect(tg.sent(owner.id)[0]).toMatch(/You have no open chats/)
  })
})

describe('group upgraded to a supergroup', () => {
  it('follows the new chat id', async () => {
    const upgraded = -100_999
    await send(tg.groupMessage(GROUP, owner, '', { text: undefined, migrate_to_chat_id: upgraded }))
    expect(await groupOf()).toBe(upgraded)
    await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  })
})

describe('membership cache (FR-24: cached for 5 minutes)', () => {
  it('asks Telegram once per user per 5 minutes', async () => {
    let now = 0
    let calls = 0
    const api = {
      getChatMember: async () => {
        calls++
        return { status: 'member' }
      },
    } as unknown as ConstructorParameters<typeof MembershipChecker>[0]
    const checker = new MembershipChecker(api, () => now)

    expect(await checker.isMember(GROUP, 7)).toBe(true)
    now += 4 * 60 * 1000
    expect(await checker.isMember(GROUP, 7)).toBe(true)
    expect(calls).toBe(1)
    now += 2 * 60 * 1000
    await checker.isMember(GROUP, 7)
    expect(calls).toBe(2)
  })
})

describe('errors inside handlers', () => {
  it('still answer the webhook with 200, so Telegram does not resend the update', async () => {
    tg.failures.set('sendMessage', 1)
    const res = await send(tg.privateMessage(owner, '/start'))
    expect(res.statusCode).toBe(200)
  })
})
