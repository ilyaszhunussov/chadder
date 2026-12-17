// Release 0.2, task 23: the page address without query string and fragment (FR-34).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot } from '../src/bot/bot.js'
import type { Config } from '../src/config.js'
import type { Db } from '../src/db/client.js'
import { conversations, workspaces } from '../src/db/schema.js'
import { cleanPageUrl } from '../src/widget/page-url.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, FakeTelegram } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_950
const PAGE = 'https://acme.example/cars/123?session=s3cr3t&email=jane%40acme.example&lot=7#bids'
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let seq = 0

async function conversationFrom(config: Config) {
  const { bot } = createBot({ token: BOT_TOKEN, setupCode: 'x', db, config, workspaceId: workspace.id, botInfo: BOT_INFO })
  tg.attach(bot)
  const app: FastifyInstance = await buildApp({ db, config, workspace, outbox: inlineOutbox(db, () => bot.api, config) })
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, pageUrl: PAGE, identityToken: await identityToken({ sub: `page-${Date.now()}-${++seq}`, name: 'Jane' }) },
  })
  const res = await app.inject({
    method: 'POST',
    url: '/api/widget/messages',
    headers: { authorization: `Bearer ${session.json().visitorToken}` },
    payload: { text: 'Why can I not bid?' },
  })
  await app.close()
  const id = res.json().conversation.id as string
  return (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
})

afterAll(async () => {
  await (await testDb()).close()
})

describe('FR-34: the page address is kept without its query string and fragment', () => {
  it('by default: nothing after the path is stored or shown on the card', async () => {
    tg.reset()
    const c = await conversationFrom(testConfig())
    expect(c.pageUrl).toBe('https://acme.example/cars/123')
    const card = tg.sent(GROUP).at(-1)!
    expect(card).toContain('🌐 Page: /cars/123')
    expect(card).not.toContain('s3cr3t')
    expect(card).not.toContain('jane')
  })

  it('parameters listed in card.pageQueryParams are kept', async () => {
    tg.reset()
    const base = testConfig()
    const c = await conversationFrom({ ...base, card: { ...base.card, pageQueryParams: ['lot'] } })
    expect(c.pageUrl).toBe('https://acme.example/cars/123?lot=7')
    expect(tg.sent(GROUP).at(-1)).toContain('🌐 Page: /cars/123?lot=7')
  })

  it('cleanPageUrl', () => {
    expect(cleanPageUrl('https://a.example/x#frag', [])).toBe('https://a.example/x')
    expect(cleanPageUrl('https://a.example/?a=1&b=2&a=3', ['a'])).toBe('https://a.example/?a=1&a=3')
    expect(cleanPageUrl('not a url', [])).toBeUndefined()
    expect(cleanPageUrl(undefined, [])).toBeUndefined()
  })
})
