import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { syncCard } from '../src/bot/card-sync.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { visitors, workspaces } from '../src/db/schema.js'
import { Bot } from 'grammy'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, FakeTelegram } from './fake-telegram.js'
import { testConfig, testDb } from './helpers.js'

const GROUP = -101_300
const withForm: Config = {
  ...testConfig({
    mode: 'anonymous',
    anonymousForm: [
      { key: 'name', label: 'Name', required: true },
      { key: 'email', label: 'Email', required: false },
    ],
  }),
  card: { fields: [], pageQueryParams: [] },
}
const noForm: Config = { ...testConfig({ mode: 'anonymous', anonymousForm: [] }), card: { fields: [], pageQueryParams: [] } }

let db: Db
let workspace: Workspace
let formApp: FastifyInstance
let plainApp: FastifyInstance
let tg: FakeTelegram
let bot: Bot

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  formApp = await buildApp({ db, config: withForm, workspace })
  plainApp = await buildApp({ db, config: noForm, workspace })
  bot = new Bot(BOT_TOKEN, { botInfo: BOT_INFO })
  tg = new FakeTelegram()
  tg.attach(bot)
})

afterAll(async () => {
  await formApp.close()
  await plainApp.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

const session = (app: FastifyInstance, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/api/widget/session', payload: { siteKey: workspace.publicKey, ...payload } })
const say = (app: FastifyInstance, visitorToken: string, text: string) =>
  app.inject({
    method: 'POST',
    url: '/api/widget/messages',
    headers: { authorization: `Bearer ${visitorToken}` },
    payload: { text },
  })

describe('FR-3: anonymous visitors are bound to the browser', () => {
  it('the first visit gets an anonymousId; coming back with it restores the conversation', async () => {
    const first = (await session(plainApp)).json()
    expect(first.anonymousId).toMatch(/^[A-Za-z0-9_-]{32,}$/)
    expect(first.formNeeded).toBe(false)
    const c = (await say(plainApp, first.visitorToken, 'Hello from the browser')).json().conversation

    const again = (await session(plainApp, { anonymousId: first.anonymousId })).json()
    expect(again.anonymousId).toBe(first.anonymousId)
    expect(again.conversation.id).toBe(c.id)
    expect(again.conversation.messages[0].text).toBe('Hello from the browser')
  })

  it('a cleared browser (no id) is a new visitor', async () => {
    const a = (await session(plainApp)).json()
    await say(plainApp, a.visitorToken, 'Hi')
    const b = (await session(plainApp)).json()
    expect(b.anonymousId).not.toBe(a.anonymousId)
    expect(b.conversation).toBeNull()
  })

  it('a malformed id is not an error: the visitor simply starts fresh', async () => {
    const res = await session(plainApp, { anonymousId: 'x' })
    expect(res.statusCode).toBe(200)
    expect(res.json().anonymousId).not.toBe('x')
  })

  it('identity tokens are ignored in anonymous mode', async () => {
    const res = await session(plainApp, { identityToken: 'whatever' })
    expect(res.statusCode).toBe(200)
  })
})

describe('FR-29: the form before the first message', () => {
  it('the widget is told which fields to ask for', async () => {
    const res = (await session(formApp)).json()
    expect(res.formNeeded).toBe(true)
    expect(res.widget.anonymousForm).toEqual([
      { key: 'name', label: 'Name', required: true },
      { key: 'email', label: 'Email', required: false },
    ])
  })

  it('without the required fields no message is accepted', async () => {
    const { visitorToken } = (await session(formApp)).json()
    const res = await say(formApp, visitorToken, 'Hello')
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('form_required')
  })

  it('a missing required field or a bad email is refused', async () => {
    const { anonymousId } = (await session(formApp)).json()
    const missing = await session(formApp, { anonymousId, form: { email: 'jane@acme.example' } })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.code).toBe('invalid_form')
    const badEmail = await session(formApp, { anonymousId, form: { name: 'Jane', email: 'not-an-email' } })
    expect(badEmail.json().error.code).toBe('invalid_form')
  })

  it('after the form the visitor can write, and the card shows the form fields (FR-6)', async () => {
    const { anonymousId } = (await session(formApp)).json()
    const filled = (await session(formApp, { anonymousId, form: { name: '  Jane Doe ', email: 'jane@acme.example', extra: 'ignored' } })).json()
    expect(filled.formNeeded).toBe(false)

    const [visitor] = await db.select().from(visitors).where(eq(visitors.externalId, `anon:${anonymousId}`))
    expect(visitor!.attributes).toEqual({ name: 'Jane Doe', email: 'jane@acme.example' })

    const c = (await say(formApp, filled.visitorToken, 'Do you ship to Italy?')).json().conversation
    await syncCard({ db, api: bot.api, config: withForm }, c.id)
    const [card] = tg.callsOf('sendMessage', GROUP)
    expect(card!.payload.text).toContain('Name: Jane Doe')
    expect(card!.payload.text).toContain('Email: jane@acme.example')

    // Coming back later: the form is not asked again.
    expect((await session(formApp, { anonymousId })).json().formNeeded).toBe(false)
  })

  it('optional fields can stay empty', async () => {
    const { anonymousId } = (await session(formApp)).json()
    const res = await session(formApp, { anonymousId, form: { name: 'Marco', email: '' } })
    expect(res.json().formNeeded).toBe(false)
  })
})

describe('token mode is unchanged', () => {
  it('no anonymousId is given out and a token is still required', async () => {
    const tokenApp = await buildApp({ db, config: testConfig(), workspace })
    const res = await tokenApp.inject({ method: 'POST', url: '/api/widget/session', payload: { siteKey: workspace.publicKey } })
    expect(res.statusCode).toBe(401)
    await tokenApp.close()
  })
})
