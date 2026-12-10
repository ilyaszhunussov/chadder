import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createBot, webhookSecret } from '../src/bot/bot.js'
import { syncCard } from '../src/bot/card-sync.js'
import { relayVisitorMessage } from '../src/bot/relay.js'
import type { Db } from '../src/db/client.js'
import { messages, workspaces } from '../src/db/schema.js'
import type { Outbox } from '../src/queue.js'
import type { Workspace } from '../src/workspace.js'
import { BOT_INFO, BOT_TOKEN, deliver, FakeTelegram, type TgUser } from './fake-telegram.js'
import { identityToken, testConfig, testDb } from './helpers.js'

const GROUP = -100_800
const anna: TgUser = { id: 31, first_name: 'Anna', username: 'anna' }
const config = testConfig()
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const PDF = Buffer.from('%PDF-1.4 fake invoice')

let app: FastifyInstance
let db: Db
let workspace: Workspace
let tg: FakeTelegram
let secret: string
let bot: ReturnType<typeof createBot>['bot']
let seq = 0

const inlineOutbox: Outbox = {
  card: async (id) => void (await syncCard({ db, api: bot.api, config }, id)),
  relay: async (_c, messageId) => void (await relayVisitorMessage(db, bot.api, messageId)),
}

function multipart(filename: string, mimeType: string, data: Buffer) {
  const boundary = `----chadder${Date.now()}`
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

async function visitor() {
  const session = await app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: {
      siteKey: workspace.publicKey,
      identityToken: await identityToken({ sub: `file-${Date.now()}-${++seq}`, name: 'Jane Doe' }),
    },
  })
  const auth = { authorization: `Bearer ${session.json().visitorToken}` }
  return {
    auth,
    upload(filename: string, mimeType: string, data: Buffer) {
      const { body, contentType } = multipart(filename, mimeType, data)
      return app.inject({
        method: 'POST',
        url: '/api/widget/attachments',
        headers: { ...auth, 'content-type': contentType },
        payload: body,
      })
    },
    async send(payload: { text?: string; attachmentIds?: string[] }) {
      return app.inject({ method: 'POST', url: '/api/widget/messages', headers: auth, payload })
    },
    download(id: string) {
      return app.inject({ method: 'GET', url: `/api/widget/attachments/${id}`, headers: auth })
    },
    async transcript() {
      const res = await app.inject({ method: 'GET', url: '/api/widget/conversation', headers: auth })
      return res.json().conversation
    },
  }
}

beforeAll(async () => {
  ;({ db, workspace } = await testDb())
  await db.update(workspaces).set({ tgGroupId: GROUP }).where(eq(workspaces.id, workspace.id))
  tg = new FakeTelegram()
  ;({ bot } = createBot({
    token: BOT_TOKEN,
    setupCode: 'setup-code-42',
    db,
    config,
    workspaceId: workspace.id,
    botInfo: BOT_INFO,
    outbox: inlineOutbox,
    downloadFile: (path) => tg.download(path),
  }))
  tg.attach(bot)
  secret = webhookSecret(BOT_TOKEN, workspace.sessionSecret)
  app = await buildApp({ db, config, workspace, telegram: { bot, webhookSecret: secret }, outbox: inlineOutbox })
  tg.members.set(anna.id, 'member')
  await deliver(app, secret, tg.privateMessage(anna, '/start'))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

beforeEach(() => tg.reset())

describe('FR-16: visitor uploads', () => {
  it('a file is uploaded, then sent in a message', async () => {
    const jane = await visitor()
    const up = await jane.upload('../../etc/invoice.pdf', 'application/pdf', PDF)
    expect(up.statusCode).toBe(201)
    expect(up.json()).toEqual({
      attachmentId: expect.any(String),
      filename: 'invoice.pdf',
      mimeType: 'application/pdf',
      size: PDF.length,
    })

    const sent = await jane.send({ attachmentIds: [up.json().attachmentId] })
    expect(sent.statusCode).toBe(201)
    expect(sent.json().message).toMatchObject({
      text: null,
      attachments: [{ id: up.json().attachmentId, filename: 'invoice.pdf', mimeType: 'application/pdf', size: PDF.length }],
    })
  })

  it('refuses empty files, files over 20 MB and non-multipart requests', async () => {
    const jane = await visitor()
    expect((await jane.upload('empty.txt', 'text/plain', Buffer.alloc(0))).statusCode).toBe(400)
    const big = await jane.upload('big.bin', 'application/octet-stream', Buffer.alloc(20 * 1024 * 1024 + 1))
    expect(big.statusCode).toBe(413)
    expect(big.json().error.code).toBe('file_too_large')
    const plain = await app.inject({ method: 'POST', url: '/api/widget/attachments', headers: jane.auth, payload: {} })
    expect(plain.statusCode).toBe(400)
  })

  it("cannot send someone else's upload, or the same upload twice", async () => {
    const jane = await visitor()
    const marco = await visitor()
    const id = (await jane.upload('a.pdf', 'application/pdf', PDF)).json().attachmentId
    const stolen = await marco.send({ attachmentIds: [id] })
    expect(stolen.statusCode).toBe(400)
    expect(stolen.json().error.code).toBe('invalid_attachment')

    expect((await jane.send({ attachmentIds: [id] })).statusCode).toBe(201)
    expect((await jane.send({ attachmentIds: [id] })).statusCode).toBe(400)
  })

  it('a failed attachment check stores nothing', async () => {
    const jane = await visitor()
    const res = await jane.send({ text: 'with a fake file', attachmentIds: ['00000000-0000-4000-8000-000000000000'] })
    expect(res.statusCode).toBe(400)
    expect(await db.select().from(messages).where(eq(messages.text, 'with a fake file'))).toHaveLength(0)
  })
})

describe('FR-16: downloads are safe and private', () => {
  it('images are shown inline; other files are downloads that never run in the browser', async () => {
    const jane = await visitor()
    const img = (await jane.upload('shot.png', 'image/png', PNG)).json().attachmentId
    const html = (await jane.upload('page.html', 'text/html', Buffer.from('<script>alert(1)</script>'))).json()
      .attachmentId

    const imgRes = await jane.download(img)
    expect(imgRes.statusCode).toBe(200)
    expect(imgRes.headers['content-type']).toBe('image/png')
    expect(imgRes.headers['content-disposition']).toMatch(/^inline/)
    expect(imgRes.rawPayload.equals(PNG)).toBe(true)

    const htmlRes = await jane.download(html)
    expect(htmlRes.headers['content-type']).toBe('application/octet-stream')
    expect(htmlRes.headers['content-disposition']).toMatch(/^attachment/)
    expect(htmlRes.headers['x-content-type-options']).toBe('nosniff')
  })

  it("another visitor cannot download someone's file", async () => {
    const jane = await visitor()
    const marco = await visitor()
    const id = (await jane.upload('a.pdf', 'application/pdf', PDF)).json().attachmentId
    await jane.send({ attachmentIds: [id] })
    expect((await marco.download(id)).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: `/api/widget/attachments/${id}` })).statusCode).toBe(401)
  })
})

describe('FR-16: files reach the operator', () => {
  it('in a taken chat, images go as photos and other files as documents, labelled with the chat', async () => {
    const jane = await visitor()
    const c = (await jane.send({ text: 'Hello' })).json().conversation
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    tg.reset()

    const png = (await jane.upload('shot.png', 'image/png', PNG)).json().attachmentId
    const pdf = (await jane.upload('invoice.pdf', 'application/pdf', PDF)).json().attachmentId
    await jane.send({ text: 'Here you go', attachmentIds: [png, pdf] })

    const [photo] = tg.callsOf('sendPhoto', anna.id)
    const [doc] = tg.callsOf('sendDocument', anna.id)
    expect(photo!.payload.caption).toBe(`<b>#${c.number} · Jane:</b> Here you go`)
    expect(doc!.payload.caption).toBe(`<b>#${c.number} · Jane:</b>`)
  })

  it('a file sent before anyone took the chat shows on the card and reaches the operator on take', async () => {
    const jane = await visitor()
    const pdf = (await jane.upload('invoice.pdf', 'application/pdf', PDF)).json().attachmentId
    const c = (await jane.send({ attachmentIds: [pdf] })).json().conversation
    const [card] = tg.callsOf('sendMessage', GROUP)
    expect(card!.payload.text).toContain('“📎 File”')
    tg.reset()

    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    expect(tg.lastSent(anna.id)).toBeDefined()
    const taken = tg.sent(anna.id).find((t) => t.includes('You took chat'))!
    expect(taken).toContain('Jane: 📎 invoice.pdf')
    expect(tg.callsOf('sendDocument', anna.id)).toHaveLength(1)
  })
})

describe('FR-16: files from the operator reach the visitor', () => {
  async function takenChat() {
    const jane = await visitor()
    const c = (await jane.send({ text: 'Hello' })).json().conversation
    await deliver(app, secret, tg.callback(anna, `take:${c.number}`))
    return { jane, c }
  }

  it('a photo with a caption becomes an operator message with the image', async () => {
    const { jane } = await takenChat()
    tg.files.set('photo-1', PNG)
    await deliver(app, secret, tg.privatePhoto(anna, 'photo-1', 'Like this?'))

    const last = (await jane.transcript()).messages.at(-1)
    expect(last).toMatchObject({ authorType: 'operator', operatorName: 'Anna', text: 'Like this?' })
    expect(last.attachments).toHaveLength(1)
    expect(last.attachments[0].mimeType).toBe('image/jpeg')
    const file = await jane.download(last.attachments[0].id)
    expect(file.rawPayload.equals(PNG)).toBe(true)
  })

  it('a document keeps its name and type', async () => {
    const { jane } = await takenChat()
    tg.files.set('doc-1', PDF)
    await deliver(app, secret, tg.privateDocument(anna, 'doc-1', 'guide.pdf', 'application/pdf'))
    const last = (await jane.transcript()).messages.at(-1)
    expect(last.text).toBeNull()
    expect(last.attachments[0]).toMatchObject({ filename: 'guide.pdf', mimeType: 'application/pdf', size: PDF.length })
  })

  it('files over 20 MB are refused with a note', async () => {
    const { jane } = await takenChat()
    tg.files.set('huge', PDF)
    await deliver(app, secret, tg.privateDocument(anna, 'huge', 'huge.zip', 'application/zip', undefined, 25 * 1024 * 1024))
    expect(tg.sent(anna.id).at(-1)).toMatch(/up to 20 MB/)
    expect((await jane.transcript()).messages).toHaveLength(1)
  })

  it('voice messages, stickers and the like get a note', async () => {
    await takenChat()
    await deliver(app, secret, tg.privateMedia(anna, { voice: { file_id: 'v', file_unique_id: 'v', duration: 2 } }))
    expect(tg.sent(anna.id).at(-1)).toMatch(/text, photos and files/)
  })
})
