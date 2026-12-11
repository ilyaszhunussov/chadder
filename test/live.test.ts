import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import type { Db } from '../src/db/client.js'
import { workspaces } from '../src/db/schema.js'
import { LiveHub, type LiveEvent } from '../src/widget/live.js'
import { slidingWindow } from '../src/widget/rate-limit.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -101_200
const anna: TgUser = { id: 71, first_name: 'Anna', last_name: 'Meier', username: 'anna' }
const config = { ...testConfig(), widget: { ...testConfig().widget, color: '#16a34a', privacyPolicyUrl: 'https://acme.example/privacy' } }
const WIDGET_JS = '/* widget */ window.Chadder = {}'

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let live: LiveHub
let base: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

async function visitor() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `live-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const session = res.json()
  const auth = { authorization: `Bearer ${session.visitorToken}` }
  return {
    session,
    token: session.visitorToken as string,
    say: async (text: string) =>
      (await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })),
    current: async () => (await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })).json().conversation,
    end: () => app.inject({ method: 'POST', url: '/api/widget/conversation/end', headers: auth }),
  }
}

/** Opens the widget's live connection and collects events. */
async function connect(token: string) {
  const events: LiveEvent[] = []
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/widget/ws?token=${encodeURIComponent(token)}`)
  ws.on('message', (data) => events.push(JSON.parse(String(data))))
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return {
    events,
    close: () => ws.close(),
    async next(type: LiveEvent['type'], timeoutMs = 3000) {
      const start = Date.now()
      for (;;) {
        const found = events.find((e) => e.type === type)
        if (found) {
          events.splice(events.indexOf(found), 1)
          return found
        }
        if (Date.now() - start > timeoutMs) throw new Error(`no ${type}`)
        await new Promise((r) => setTimeout(r, 20))
      }
    },
  }
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  live = new LiveHub(db)
  tg = new FakeTelegram()
  ;({ bot } = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-42',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox(db, () => bot.api, config),
    live,
    downloadFile: (path) => tg.download(path),
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  const dir = mkdtempSync(join(tmpdir(), 'chadder-widget-'))
  writeFileSync(join(dir, 'chadder.js'), WIDGET_JS)
  app = await buildApp({
    db,
    config,
    workspace,
    telegram: { bot, webhookSecret: secret },
    outbox: inlineOutbox(db, () => bot.api, config),
    live,
    limits: { messages: slidingWindow(3, 60_000), uploads: slidingWindow(1, 60_000) },
    widgetScript: join(dir, 'chadder.js'),
  })
  base = await app.listen({ port: 0, host: '127.0.0.1' })
  tg.members.set(anna.id, 'member')
  await deliver(app, secret, tg.privateMessage(anna, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('session gives the widget what it needs to draw itself (FR-28)', () => {
  it('colour, position, greeting, locale and the privacy policy link', async () => {
    const { session } = await visitor()
    expect(session.widget).toEqual({
      color: '#16a34a',
      position: 'right',
      greeting: 'Hi! How can we help?',
      defaultLocale: 'en',
      privacyPolicyUrl: 'https://acme.example/privacy',
      anonymousForm: [],
    })
  })
})

describe('FR-2 / FR-4: live updates over WebSocket', () => {
  it('a bad token closes the connection', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/widget/ws?token=nope`)
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)))
    expect(code).toBe(4401)
  })

  it('the visitor sees who took the chat, the replies, files and the end, as they happen', async () => {
    const jane = await visitor()
    const c = (await jane.say('Hello')).json().conversation
    const socket = await connect(jane.token)

    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    expect((await socket.next('conversation.assigned')).data).toEqual({ conversationId: c.id, operatorName: 'Anna' })

    await deliver(app, secret, tg.privateMessage(anna, 'Hi Jane!'))
    const reply = await socket.next('message.created')
    expect(reply.data).toMatchObject({ authorType: 'operator', operatorName: 'Anna', text: 'Hi Jane!' })

    tg.files.set('pic', Buffer.from('89504e47', 'hex'))
    await deliver(app, secret, tg.privatePhoto(anna, 'pic', 'Like this?'))
    const photo = await socket.next('message.created')
    expect(photo.data).toMatchObject({ text: 'Like this?', attachments: [{ mimeType: 'image/jpeg' }] })

    await deliver(app, secret, tg.callback(anna, `finish:${c.number}`))
    const closing = await socket.next('message.created')
    expect(closing.data).toMatchObject({
      authorType: 'system',
      systemEvent: 'finished_by_operator',
      operatorName: 'Anna',
      text: expect.stringMatching(/^Anna finished the chat/),
    })
    expect((await socket.next('conversation.finished')).data).toEqual({ conversationId: c.id, by: 'operator' })
    socket.close()
  })

  it('Release tells the widget it is waiting again', async () => {
    const jane = await visitor()
    const c = (await jane.say('Hello')).json().conversation
    const socket = await connect(jane.token)
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    await socket.next('conversation.assigned')
    await deliver(app, secret, tg.callback(anna, `release:${c.number}`))
    expect((await socket.next('conversation.assigned')).data).toEqual({ conversationId: c.id, operatorName: null })
    socket.close()
  })

  it('End chat from one tab reaches the other tabs of the same visitor', async () => {
    const jane = await visitor()
    await jane.say('Hello')
    const otherTab = await connect(jane.token)
    await jane.end()
    expect((await otherTab.next('message.created')).data).toMatchObject({ authorType: 'system' })
    expect((await otherTab.next('conversation.finished')).data).toMatchObject({ by: 'visitor' })
    otherTab.close()
  })

  it('other visitors get nothing', async () => {
    const jane = await visitor()
    const marco = await visitor()
    const c = (await jane.say('Hello')).json().conversation
    const marcoSocket = await connect(marco.token)
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    await deliver(app, secret, tg.privateMessage(anna, 'For Jane only'))
    await new Promise((r) => setTimeout(r, 200))
    expect(marcoSocket.events).toHaveLength(0)
    marcoSocket.close()
  })
})

describe('the conversation tells who is answering (FR-4)', () => {
  it('operatorName is the first name of the assignee, null while waiting', async () => {
    const jane = await visitor()
    const c = (await jane.say('Hello')).json().conversation
    expect(c.operatorName).toBeNull()
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    expect((await jane.current()).operatorName).toBe('Anna')
  })
})

describe('rate limits (NFR)', () => {
  it('too many messages in a minute get 429', async () => {
    const jane = await visitor()
    for (let i = 0; i < 3; i++) expect((await jane.say(`m${i}`)).statusCode).toBe(201)
    const blocked = await jane.say('one too many')
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json().error.code).toBe('rate_limited')
    // Another visitor is not affected.
    expect((await (await visitor()).say('hi')).statusCode).toBe(201)
  })

  it('the window slides', () => {
    let now = 0
    const limit = slidingWindow(2, 1000, () => now)
    expect([limit.hit('a'), limit.hit('a'), limit.hit('a')]).toEqual([true, true, false])
    now = 1001
    expect(limit.hit('a')).toBe(true)
  })
})

describe('GET /widget.js (FR-1)', () => {
  it('serves the built widget as JavaScript', async () => {
    const res = await app.inject({ method: 'GET', url: '/widget.js' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(res.body).toBe(WIDGET_JS)
  })
})
