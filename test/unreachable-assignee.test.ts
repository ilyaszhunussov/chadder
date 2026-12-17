// Release 0.2, task 21: a chat must not look taken while nobody can answer it (FR-32).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { deliverTaken, UNREACHABLE_AFTER_MS } from '../src/bot/taken-delivery.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_930
const anna: TgUser = { id: 61, first_name: 'Anna', username: 'anna' }
const boss: TgUser = { id: 62, first_name: 'Ilyas', username: 'ilyas' }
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
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `unreach-${Date.now()}-${++seq}`, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    say: async (text: string) =>
      (await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })).json()
        .conversation as { id: string; number: number },
  }
}

const load = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
const operatorId = async (user: TgUser) => (await db.select().from(operators).where(eq(operators.tgUserId, user.id)))[0]!.id

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  const outbox = inlineOutbox(db, () => bot.api, config)
  ;({ bot } = createBot({ token: BOT_TOKEN, setupCode: 'x', db, config, workspaceId: workspace.id, botInfo: BOT_INFO, outbox }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox })
  tg.members.set(anna.id, 'member').set(boss.id, 'creator')
  for (const user of [anna, boss]) await deliver(app, secret, tg.privateMessage(user, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('FR-32: an unreachable assignee', () => {
  it('Take by an operator who blocked the bot: the chat goes back to New and the group is told', async () => {
    const c = await (await visitor()).say('Hi')
    tg.blocked.add(anna.id)
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))

    const after = await load(c.id)
    expect(after.status).toBe('new')
    expect(after.assigneeId).toBeNull()
    expect(tg.sent(GROUP).at(-1)).toBe(`⚠️ Couldn't reach @anna in private chat. Chat #${c.number} is free again.`)
  })

  it('an admin assigns a chat to someone who blocked the bot: same', async () => {
    const c = await (await visitor()).say('Hi')
    tg.blocked.add(anna.id)
    await deliver(app, secret, tg.callback(boss, `assign_to:${c.number}:${anna.id}`))
    expect((await load(c.id)).status).toBe('new')
    expect(tg.sent(GROUP).at(-1)).toContain(`Chat #${c.number} is free again`)
  })

  it('a visitor message to an assignee who blocked the bot later: back to New, and the next one gets everything', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.blocked.add(anna.id)
    await jane.say('Are you there?')
    expect((await load(c.id)).status).toBe('new')

    await deliver(app, secret, tg.callback(boss, `take:${c.number}`))
    const intro = tg.sent(boss.id).find((t) => t.startsWith(`You took chat #${c.number}`))!
    expect(intro).toContain('Are you there?')
  })

  it('temporary failures are retried; after 10 minutes the assignee counts as unreachable', async () => {
    const c = await (await visitor()).say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    const job = { conversationId: c.id, operatorId: await operatorId(anna), kind: 'took' as const }

    tg.failures.set('sendMessage', 1)
    await expect(deliverTaken({ db, api: bot.api, config }, { ...job, since: new Date().toISOString() })).rejects.toThrow()
    expect((await load(c.id)).status).toBe('taken') // still trying

    tg.failures.set('sendMessage', 1)
    const since = new Date(Date.now() - UNREACHABLE_AFTER_MS - 1000).toISOString()
    expect(await deliverTaken({ db, api: bot.api, config }, { ...job, since })).toBe('unreachable')
    expect((await load(c.id)).status).toBe('new')
  })

  it('a job for a chat that changed meanwhile does nothing', async () => {
    const c = await (await visitor()).say('Hi') // nobody took it
    tg.reset()
    const job = { conversationId: c.id, operatorId: await operatorId(anna), kind: 'took' as const, since: new Date().toISOString() }
    expect(await deliverTaken({ db, api: bot.api, config }, job)).toBe('skipped')
    expect(tg.sent(GROUP)).toHaveLength(0)
  })
})
