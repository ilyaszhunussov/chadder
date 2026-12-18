// Task 26: telegram.mode, the topics check and private-chat mode as the fallback (FR-36, FR-37, FR-42).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { texts } from '../src/bot/texts.js'
import type { TopicsCheck, TopicsLogEntry } from '../src/bot/topics-check.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_260
const SETUP_CODE = 'setup-code-26'
const owner: TgUser = { id: 2601, first_name: 'Olga', last_name: 'Owner', username: 'owner' }
const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

const withMode = (mode: Config['telegram']['mode']): Config => ({ ...testConfig(), telegram: { mode } })

let db: Db
let workspace: Workspace
let seq = 0
const open: FastifyInstance[] = []

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
})

afterEach(async () => {
  for (const app of open.splice(0)) await app.close()
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
})

afterAll(async () => {
  await (await testDb()).close()
})

/** A Chadder instance with its own bot, clock and topics check, as after a (re)start with this config. */
async function instance(config: Config, tg = new FakeTelegram()) {
  let clock = Date.parse('2026-12-18T09:00:00Z')
  const logs: TopicsLogEntry[] = []
  const { bot, topics } = createBot({
    token: BOT_TOKEN,
    setupCode: SETUP_CODE,
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => bot.api, config),
    now: () => clock,
    logTopics: (entry) => logs.push(entry),
  })
  tg.attach(bot)
  const secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  const app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config),
    deliveryMode: () => topics.modeForNewConversation(),
  })
  open.push(app)
  return {
    app,
    tg,
    topics: topics as TopicsCheck,
    logs,
    send: (update: Record<string, unknown>) => deliver(app, secret, update),
    advance: (ms: number) => void (clock += ms),
    warnings: () => tg.callsOf('sendMessage', GROUP).filter((c) => c.payload.text === texts.topicsUnavailable),
  }
}

/** A visitor of the website, who can talk to any running instance (they share the database). */
async function visitor(app: FastifyInstance) {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `topics-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    async say(text: string, via = app) {
      const res = await via.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })
      expect(res.statusCode).toBeLessThan(300)
      const { id } = res.json().conversation as { id: string }
      return (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
    },
    async end(via = app) {
      const res = await via.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth })
      expect(res.statusCode).toBeLessThan(300)
    },
  }
}

const ready = (tg: FakeTelegram) => {
  tg.forum = true
  tg.botMember = { status: 'administrator', can_manage_topics: true }
  return tg
}

describe('topics check (FR-37)', () => {
  it('topics turned off in the group: one warning in General and new chats in private-chat mode', async () => {
    const tg = new FakeTelegram()
    tg.botMember = { status: 'administrator', can_manage_topics: true }
    const { app, topics, warnings } = await instance(withMode('topics'), tg)

    expect(await topics.check('startup')).toBe(false)

    expect(warnings()).toHaveLength(1)
    // General is the group itself, without a topic.
    expect(warnings()[0]!.payload.message_thread_id).toBeUndefined()
    const conversation = await (await visitor(app)).say('Hello')
    expect(conversation.deliveryMode).toBe('dm')
  })

  it('the bot lacks the "Manage topics" right: the same warning and private-chat mode', async () => {
    const tg = new FakeTelegram()
    tg.forum = true
    tg.botMember = { status: 'administrator', can_manage_topics: false }
    const { app, topics, warnings } = await instance(withMode('topics'), tg)

    expect(await topics.check('startup')).toBe(false)

    expect(warnings()).toHaveLength(1)
    expect((await (await visitor(app)).say('Hello')).deliveryMode).toBe('dm')
  })

  it('the bot is not an admin: the same warning and private-chat mode', async () => {
    const tg = new FakeTelegram()
    tg.forum = true
    tg.botMember = { status: 'member' }
    const { topics, warnings } = await instance(withMode('topics'), tg)

    expect(await topics.check('startup')).toBe(false)
    expect(warnings()).toHaveLength(1)
  })

  it('everything in place: new chats start in topics mode, no warning', async () => {
    const { app, topics, warnings, tg } = await instance(withMode('topics'), ready(new FakeTelegram()))

    expect(await topics.check('startup')).toBe(true)

    expect(warnings()).toHaveLength(0)
    expect(tg.callsOf('getChat')[0]!.payload.chat_id).toBe(GROUP)
    expect(tg.callsOf('getChatMember')[0]!.payload).toMatchObject({ chat_id: GROUP, user_id: BOT_INFO.id })
    expect((await (await visitor(app)).say('Hello')).deliveryMode).toBe('topics')
  })

  it('warns at most once an hour', async () => {
    const { topics, warnings, advance } = await instance(withMode('topics'))

    await topics.check('startup')
    advance(59 * MINUTE)
    await topics.check('refused')
    expect(warnings()).toHaveLength(1)

    advance(2 * MINUTE)
    await topics.check('refused')
    expect(warnings()).toHaveLength(2)
  })

  it('a refused topic call checks again (hook for task 27)', async () => {
    const { topics, tg } = await instance(withMode('topics'), ready(new FakeTelegram()))
    await topics.check('startup')
    tg.forum = false

    await topics.refused()

    expect(topics.available).toBe(false)
  })

  it('private-chat mode in the config: no checks, no warning, chats in private-chat mode', async () => {
    const { app, topics, tg } = await instance(withMode('dm'))

    expect(await topics.check('startup')).toBe(false)

    expect(tg.callsOf('getChat')).toHaveLength(0)
    expect(tg.sent(GROUP)).not.toContain(texts.topicsUnavailable)
    expect((await (await visitor(app)).say('Hello')).deliveryMode).toBe('dm')
  })

  it('a Telegram outage during the check posts no warning and keeps private-chat mode', async () => {
    const tg = ready(new FakeTelegram())
    tg.failures.set('getChat', 1)
    const { topics, warnings, logs } = await instance(withMode('topics'), tg)

    expect(await topics.check('startup')).toBe(false)

    expect(warnings()).toHaveLength(0)
    expect(logs.at(-1)).toMatchObject({ reason: 'check_failed' })
  })

  it('logs only the reason and ids, never names or the group title', async () => {
    const tg = new FakeTelegram()
    const { topics, send, logs } = await instance(withMode('topics'), tg)
    await topics.check('startup')
    await send(tg.groupMessage(GROUP, owner, `/setup ${SETUP_CODE}`))

    expect(logs.length).toBeGreaterThan(0)
    expect(logs[0]).toMatchObject({ msg: 'topics mode unavailable', reason: 'topics_off', trigger: 'startup' })
    const output = JSON.stringify(logs)
    for (const secret of ['Acme Support', 'Olga', 'Owner', 'owner', 'Jane']) expect(output).not.toContain(secret)
  })
})

describe('checking again without a restart', () => {
  it('on a new conversation while topics are unavailable, at most once a minute', async () => {
    const { app, topics, tg, advance } = await instance(withMode('topics'))
    await topics.check('startup')
    ready(tg)

    // The check runs beside the visitor's message: this conversation stays in private-chat mode...
    expect((await (await visitor(app)).say('First')).deliveryMode).toBe('dm')
    await topics.idle()
    // ...and the next one is in topics mode.
    expect((await (await visitor(app)).say('Second')).deliveryMode).toBe('topics')

    // Unavailable again: at most one check a minute, however many chats start.
    tg.forum = false
    await topics.refused()
    tg.reset()
    advance(MINUTE + 1000)
    await (await visitor(app)).say('Third')
    await topics.idle()
    expect(tg.callsOf('getChat')).toHaveLength(1)
    advance(30 * 1000)
    await (await visitor(app)).say('Fourth')
    await topics.idle()
    expect(tg.callsOf('getChat')).toHaveLength(1)
    advance(31 * 1000)
    await (await visitor(app)).say('Fifth')
    await topics.idle()
    expect(tg.callsOf('getChat')).toHaveLength(2)
  })

  it("when the bot's rights in the group change", async () => {
    const { topics, tg, send } = await instance(withMode('topics'))
    await topics.check('startup')
    ready(tg)

    await send(tg.myChatMember(GROUP, 'member', 'administrator'))

    expect(topics.available).toBe(true)
  })

  it('the bot removed from the group: private-chat mode without a warning', async () => {
    const { topics, tg, send, warnings } = await instance(withMode('topics'), ready(new FakeTelegram()))
    await topics.check('startup')

    await send(tg.myChatMember(GROUP, 'administrator', 'left'))

    expect(topics.available).toBe(false)
    expect(warnings()).toHaveLength(0)
  })

  it('after the group becomes a supergroup with a new id (turning topics on)', async () => {
    const tg = new FakeTelegram()
    const { topics, send } = await instance(withMode('topics'), tg)
    await topics.check('startup')
    const upgraded = GROUP - 1_000_000_000_000
    ready(tg)
    tg.reset()

    await send(tg.groupMessage(GROUP, owner, '', { text: undefined, migrate_to_chat_id: upgraded }))

    expect(topics.available).toBe(true)
    expect(tg.callsOf('getChat')[0]!.payload.chat_id).toBe(upgraded)
  })
})

describe('/setup (FR-37)', () => {
  it('in a group without topics: connected, then the warning', async () => {
    await db.update(workspaces).set({ tgGroupId: null, botInGroup: false }).where(eq(workspaces.id, workspace.id))
    const tg = new FakeTelegram()
    tg.botMember = { status: 'administrator', can_manage_topics: true }
    const { send, warnings, topics } = await instance(withMode('topics'), tg)

    await send(tg.groupMessage(GROUP, owner, `/setup ${SETUP_CODE}`))

    expect(tg.sent(GROUP)[0]).toContain('Chadder is connected to this group')
    expect(warnings()).toHaveLength(1)
    expect(topics.available).toBe(false)
  })

  it('in a group with topics and the right: topics mode, no warning', async () => {
    await db.update(workspaces).set({ tgGroupId: null, botInGroup: false }).where(eq(workspaces.id, workspace.id))
    const { send, warnings, topics, tg } = await instance(withMode('topics'), ready(new FakeTelegram()))

    await send(tg.groupMessage(GROUP, owner, `/setup ${SETUP_CODE}`))

    expect(warnings()).toHaveLength(0)
    expect(topics.available).toBe(true)
  })

  it('before /setup there is no group to check: private-chat mode, nothing posted', async () => {
    await db.update(workspaces).set({ tgGroupId: null, botInGroup: false }).where(eq(workspaces.id, workspace.id))
    const { topics, tg, logs } = await instance(withMode('topics'), ready(new FakeTelegram()))

    expect(await topics.check('startup')).toBe(false)

    expect(tg.calls).toHaveLength(0)
    expect(logs.at(-1)).toMatchObject({ reason: 'no_group' })
  })
})

describe('switching telegram.mode (FR-42, SC-12)', () => {
  it('an open private-chat conversation stays there after the switch to topics; the next one is in topics', async () => {
    const before = await instance(withMode('dm'))
    const jane = await visitor(before.app)
    const first = await jane.say('Hello')
    expect(first.deliveryMode).toBe('dm')

    // Config changed to topics and Chadder restarted.
    const after = await instance(withMode('topics'), ready(new FakeTelegram()))
    await after.topics.check('startup')
    const same = await jane.say('Still there?', after.app)
    expect(same.id).toBe(first.id)
    expect(same.deliveryMode).toBe('dm')

    await jane.end(after.app)
    const next = await jane.say('One more question', after.app)
    expect(next.id).not.toBe(first.id)
    expect(next.deliveryMode).toBe('topics')
    expect(next.previousConversationId).toBe(first.id)
  })

  it('and the other way round: an open topics conversation stays in topics after the switch to dm', async () => {
    const before = await instance(withMode('topics'), ready(new FakeTelegram()))
    await before.topics.check('startup')
    const jane = await visitor(before.app)
    const first = await jane.say('Hello')
    expect(first.deliveryMode).toBe('topics')

    const after = await instance(withMode('dm'))
    const same = await jane.say('Still there?', after.app)
    expect(same.id).toBe(first.id)
    expect(same.deliveryMode).toBe('topics')

    await jane.end(after.app)
    expect((await jane.say('One more question', after.app)).deliveryMode).toBe('dm')
  })
})
