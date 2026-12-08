import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { conversations, visitors } from '../src/db/schema.js'
import type { Db } from '../src/db/client.js'
import type { Workspace } from '../src/workspace.js'
import { identityToken, SITE_ORIGIN, testApp, testConfig, testDb } from './helpers.js'

let app: FastifyInstance
let db: Db
let workspace: Workspace
let userSeq = 0
const newUserId = () => `user-${Date.now()}-${++userSeq}`

beforeAll(async () => {
  ;({ app, db, workspace } = await testApp())
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

async function startSession(sub: string, extra: Record<string, unknown> = {}, pageUrl?: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub, name: 'Jane Doe', ...extra }),
      ...(pageUrl ? { pageUrl } : {}),
    },
  })
  return res
}

async function send(visitorToken: string, text: string) {
  return app.inject({
    method: 'POST',
    url: '/api/widget/messages',
    headers: { authorization: `Bearer ${visitorToken}` },
    payload: { text },
  })
}

describe('POST /api/widget/session', () => {
  it('creates the visitor from a valid identity token and returns a visitorToken', async () => {
    const sub = newUserId()
    const res = await startSession(sub, { meta: { companyName: 'Acme Inc.' } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.visitorToken).toEqual(expect.any(String))
    expect(body.conversation).toBeNull()

    const [visitor] = await db.select().from(visitors).where(eq(visitors.externalId, sub))
    expect(visitor!.attributes).toEqual({ name: 'Jane Doe', meta: { companyName: 'Acme Inc.' } })
  })

  it('rejects an invalid identity token and creates nothing (FR-7)', async () => {
    const sub = newUserId()
    const res = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: {
        siteKey: workspace.publicKey,
        identityToken: await identityToken({ sub }, 'wrong-secret-that-is-at-least-32-chars'),
      },
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.code).toBe('invalid_identity_token')
    expect(await db.select().from(visitors).where(eq(visitors.externalId, sub))).toHaveLength(0)
  })

  it('rejects an unknown siteKey', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: 'pk_unknown', identityToken: await identityToken({ sub: '1' }) },
    })
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('unknown_site')
  })

  it('says anonymous mode is not available yet (work plan task 14)', async () => {
    const { app: anonApp } = await testApp(testConfig({ mode: 'anonymous' }))
    const res = await anonApp.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey },
    })
    expect(res.statusCode).toBe(501)
    await anonApp.close()
  })
})

describe('SC-1: new conversation', () => {
  it('the first message opens a conversation with status "new"; later messages join it', async () => {
    const { visitorToken } = (await startSession(newUserId(), {}, 'https://acme.example/pricing')).json()

    const first = await send(visitorToken, 'Hi! I cannot upload my invoice.')
    expect(first.statusCode).toBe(201)
    const conversation = first.json().conversation
    expect(conversation.status).toBe('new')
    expect(first.json().message).toMatchObject({ authorType: 'visitor', text: 'Hi! I cannot upload my invoice.' })

    const second = await send(visitorToken, 'The Upload button does nothing.')
    expect(second.json().conversation.id).toBe(conversation.id)
    expect(second.json().conversation.messages.map((m: { text: string }) => m.text)).toEqual([
      'Hi! I cannot upload my invoice.',
      'The Upload button does nothing.',
    ])

    const [row] = await db.select().from(conversations).where(eq(conversations.id, conversation.id))
    expect(row!.pageUrl).toBe('https://acme.example/pricing')
  })

  it('conversation numbers go up across visitors', async () => {
    const a = (await startSession(newUserId())).json().visitorToken
    const b = (await startSession(newUserId())).json().visitorToken
    const numA = (await send(a, 'Hello')).json().conversation.number
    const numB = (await send(b, 'Hello')).json().conversation.number
    expect(numB).toBe(numA + 1)
  })

  it('simultaneous first messages from one visitor still open only one conversation', async () => {
    const { visitorToken } = (await startSession(newUserId())).json()
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => send(visitorToken, `msg ${i}`)))
    const ids = new Set(results.map((r) => r.json().conversation.id))
    expect(ids.size).toBe(1)
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(5)
  })

  it('rejects an empty or too long message', async () => {
    const { visitorToken } = (await startSession(newUserId())).json()
    expect((await send(visitorToken, '   ')).statusCode).toBe(400)
    expect((await send(visitorToken, 'x'.repeat(4001))).statusCode).toBe(400)
  })
})

describe('SC-7 / FR-3: the conversation follows the user, not the browser', () => {
  it('a new session for the same user (another device) returns the open conversation and transcript', async () => {
    const sub = newUserId()
    const deviceA = (await startSession(sub)).json().visitorToken
    const conversationId = (await send(deviceA, 'Started on my laptop')).json().conversation.id

    const deviceB = (await startSession(sub, { name: 'Jane D.' })).json()
    expect(deviceB.conversation.id).toBe(conversationId)
    expect(deviceB.conversation.messages.map((m: { text: string }) => m.text)).toEqual(['Started on my laptop'])

    // Attributes are refreshed from the latest token.
    const [visitor] = await db.select().from(visitors).where(eq(visitors.externalId, sub))
    expect(visitor!.attributes).toMatchObject({ name: 'Jane D.' })
  })

  it('GET /api/widget/conversation returns the current conversation for reconnecting', async () => {
    const { visitorToken } = (await startSession(newUserId())).json()
    const empty = await app.inject({
      method: 'GET',
      url: '/api/widget/conversation',
      headers: { authorization: `Bearer ${visitorToken}` },
    })
    expect(empty.json()).toEqual({ conversation: null })

    await send(visitorToken, 'Are you there?')
    const res = await app.inject({
      method: 'GET',
      url: '/api/widget/conversation',
      headers: { authorization: `Bearer ${visitorToken}` },
    })
    expect(res.json().conversation.messages).toHaveLength(1)
  })
})

describe('FR-18: a finished conversation is never reopened', () => {
  it('the next message opens a new conversation that links to the previous one', async () => {
    const { visitorToken } = (await startSession(newUserId())).json()
    const firstId = (await send(visitorToken, 'First question')).json().conversation.id
    await db
      .update(conversations)
      .set({ status: 'finished', finishedBy: 'operator', finishedAt: new Date() })
      .where(eq(conversations.id, firstId))

    const next = (await send(visitorToken, 'Another question')).json().conversation
    expect(next.id).not.toBe(firstId)
    expect(next.status).toBe('new')
    expect(next.messages).toHaveLength(1)
    const [row] = await db.select().from(conversations).where(eq(conversations.id, next.id))
    expect(row!.previousConversationId).toBe(firstId)
  })
})

describe('visitor session security', () => {
  it('rejects requests without a valid visitorToken', async () => {
    for (const authorization of [undefined, 'Bearer nope']) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/widget/conversation',
        headers: authorization ? { authorization } : {},
      })
      expect(res.statusCode).toBe(401)
      expect(res.json().error.code).toBe('invalid_visitor_token')
    }
  })

  it('the website cannot mint a visitorToken with the identity secret', async () => {
    const forged = await identityToken({ sub: 'some-visitor-id' })
    const res = await app.inject({
      method: 'GET',
      url: '/api/widget/conversation',
      headers: { authorization: `Bearer ${forged}` },
    })
    expect(res.statusCode).toBe(401)
  })

  it('allows the website origin and refuses other origins (CORS)', async () => {
    const ok = await app.inject({
      method: 'OPTIONS',
      url: '/api/widget/session',
      headers: { origin: SITE_ORIGIN, 'access-control-request-method': 'POST' },
    })
    expect(ok.headers['access-control-allow-origin']).toBe(SITE_ORIGIN)

    const bad = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      headers: { origin: 'https://evil.example' },
      payload: { siteKey: workspace.publicKey },
    })
    expect(bad.statusCode).toBe(403)
    expect(bad.json().error.code).toBe('origin_not_allowed')
  })
})
