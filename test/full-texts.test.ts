// Release 0.2, task 22: the operator always gets the visitor's full text (FR-33).
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { splitText } from '../src/bot/split-text.js'
import type { Db } from '../src/db/client.js'
import { conversations, operators, workspaces } from '../src/db/schema.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, inlineOutbox, testConfig, testDb } from './helpers.js'

const GROUP = -100_940
const anna: TgUser = { id: 71, first_name: 'Anna', username: 'anna' }
const config = testConfig()
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

/** A realistic long text: a pasted log with words and line breaks, exactly 4,000 characters. */
function longText(tag: string) {
  let s = ''
  for (let i = 0; s.length < 4000; i++) s += `${tag}-line-${i} ERROR something failed at step ${i}\n`
  return s.slice(0, 4000).trim()
}
const words = (s: string) => s.split(/\s+/).filter(Boolean)
/** What the operator got, without the "#142 · Jane (1/2):" labels. */
const plain = (t: string) => t.replace(/<\/?b>/g, '')
const strip = (texts: string[]) => texts.map((t) => plain(t).replace(/^#\d+ · \w+( \(\d+\/\d+\))?:\s*/, '')).join(' ')

async function visitor() {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `long-${Date.now()}-${++seq}`, name: 'Jane Doe' }) },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    say: async (text: string) =>
      (await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text } })).json()
        .conversation as { id: string; number: number },
    async photo(text: string) {
      const boundary = `----b${Date.now()}`
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="s.png"\r\nContent-Type: image/png\r\n\r\n`),
        PNG,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      const up = await app.inject({
        method: 'POST',
        url: '/api/widget/attachments',
        headers: { ...auth, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body,
      })
      await app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload: { text, attachmentIds: [up.json().attachmentId] } })
    },
  }
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP, botInGroup: true }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  const outbox = inlineOutbox(db, () => bot.api, config)
  ;({ bot } = createBot({ token: BOT_TOKEN, setupCode: 'x', db, config, workspaceId: workspace.id, botInfo: BOT_INFO, outbox }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox })
  tg.members.set(anna.id, 'member')
  await deliver(app, secret, tg.privateMessage(anna, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(async () => {
  await db.update(conversations).set({ status: 'finished', finishedAt: new Date() })
  await db.update(operators).set({ activeConversationId: null })
  tg.reset()
})

describe('FR-33: long visitor messages arrive in full', () => {
  it('a 4,000-character message (the widget maximum) arrives in full, within the Telegram limit', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.reset()
    const text = longText('a')
    await jane.say(text)

    const parts = tg.sent(anna.id)
    parts.forEach((p) => expect(plain(p).length).toBeLessThanOrEqual(4096))
    expect(words(strip(parts))).toEqual(words(text))
  })

  it('a photo with a 4,000-character text: the photo with the label, then the text in full', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.reset()
    const text = longText('p')
    await jane.photo(text)

    const photo = tg.callsOf('sendPhoto', anna.id).at(-1)!
    expect(photo.payload.caption).toBe(`<b>#${c.number} · Jane:</b>`)
    const after = tg.callsOf('sendMessage', anna.id).map((m) => m.payload.text as string)
    expect(words(strip(after))).toEqual(words(text))
  })

  it('a photo with a short text keeps the text in its caption', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.reset()
    await jane.photo('See the screenshot')
    expect(tg.callsOf('sendPhoto', anna.id).at(-1)!.payload.caption).toBe(`<b>#${c.number} · Jane:</b> See the screenshot`)
    expect(tg.callsOf('sendMessage', anna.id)).toHaveLength(0)
  })

  it('a reply to any part goes to that conversation (FR-15)', async () => {
    const jane = await visitor()
    const c = await jane.say('Hi')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.reset()
    await jane.say(longText('r'))
    const firstPart = tg.callsOf('sendMessage', anna.id)[0]!
    const id = [...tg.messages.entries()].find(([, m]) => m.text === firstPart.payload.text)![0].split(':')[1]
    await db.update(operators).set({ activeConversationId: null })
    const update = tg.privateMessage(anna, 'Thanks for the log') as unknown as { message: Record<string, unknown> }
    update.message.reply_to_message = { message_id: Number(id), date: 0, chat: { id: anna.id, type: 'private' } }
    await deliver(app, secret, update)
    expect(tg.sent(anna.id).at(-1)).not.toBe('Which chat is this for?')
  })
})

describe('FR-33: "You took chat" never drops the start of the conversation', () => {
  it('a long first message: the conversation so far comes first, then the message with the buttons', async () => {
    const jane = await visitor()
    const first = longText('q')
    const c = await jane.say(first)
    await jane.say('Also, one more thing')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))

    const sent = tg.callsOf('sendMessage', anna.id).map((m) => ({ text: m.payload.text as string, markup: m.payload.reply_markup }))
    const took = sent.findIndex((m) => m.text.startsWith(`You took chat #${c.number}`))
    expect(took).toBeGreaterThan(0)
    const before = sent.slice(0, took).map((m) => m.text).join('\n')
    expect(before).toContain(`📜 Chat #${c.number}`)
    for (const w of words(first)) expect(before).toContain(w)
    expect(before).toContain('Also, one more thing')
    expect(JSON.stringify(sent[took]!.markup)).toContain(`finish:${c.number}`)
  })

  it('a short conversation still comes in one message', async () => {
    const jane = await visitor()
    const c = await jane.say('Short question')
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    const first = tg.sent(anna.id)[0]!
    expect(first.startsWith(`You took chat #${c.number}`)).toBe(true)
    expect(first).toContain('Short question')
  })
})

describe('splitText', () => {
  it('splits at line breaks or spaces, never inside an emoji, and loses nothing', () => {
    const text = `${'😀'.repeat(30)} ${'word '.repeat(50)}`
    const parts = splitText(text, 40)
    parts.forEach((p) => expect(p.length).toBeLessThanOrEqual(40))
    expect(parts.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
    for (const p of parts) expect(p).not.toMatch(/[\ud800-\udbff]$|^[\udc00-\udfff]/) // no emoji cut in half
  })

  it('a text longer than the limit becomes numbered parts in order', () => {
    const parts = splitText(longText('n'), 1000)
    expect(parts.length).toBeGreaterThanOrEqual(4) // cut at line breaks, so a little more than 4000/1000
    parts.forEach((p) => expect(p.length).toBeLessThanOrEqual(1000))
    expect(words(parts.join('\n'))).toEqual(words(longText('n')))
  })
})
