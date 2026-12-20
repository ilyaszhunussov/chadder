// Widget REST API (contracts: "Widget → backend").
import multipart from '@fastify/multipart'
import websocket from '@fastify/websocket'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  AttachmentError,
  cleanFilename,
  cleanMimeType,
  isInlineImage,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  saveAttachment,
  visitorFile,
} from '../attachments.js'
import type { Config, DeliveryMode } from '../config.js'
import { finishConversation } from '../finish.js'
import { texts } from '../bot/texts.js'
import { notifyWatchers, watcherChats } from '../bot/watchers.js'
import { visitorFirstName } from '../identity/visitor-name.js'
import type { Db } from '../db/client.js'
import { verifyIdentityToken } from '../identity/token.js'
import type { Outbox, TxOutbox } from '../queue.js'
import { cleanPageUrl } from './page-url.js'
import type { Workspace } from '../workspace.js'
import { anonymousIdFrom, externalIdOf, formNeeded, validateForm } from './anonymous.js'
import {
  addVisitorMessage,
  ensureVisitor,
  findOpenConversation,
  getOpenConversationView,
  upsertVisitor,
  visitorAttributes,
} from './conversations.js'
import { type LiveHub } from './live.js'
import { MESSAGES_PER_MINUTE, slidingWindow, UPLOADS_PER_MINUTE, type RateLimit } from './rate-limit.js'
import { issueVisitorToken, verifyVisitorToken, type VisitorSession } from './visitor-token.js'

export const MAX_MESSAGE_LENGTH = 4000

export interface WidgetRoutesOptions {
  db: Db
  config: Config
  workspace: Workspace
  /** Sends cards and messages to Telegram; absent when the bot is disabled. */
  outbox?: Outbox
  /** Live updates to open widgets. */
  live: LiveHub
  limits?: { messages: RateLimit; uploads: RateLimit }
  /** FR-36, FR-37: the mode a new conversation starts in; private chat when not given. */
  deliveryMode?: () => DeliveryMode
}

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } })
}

const sessionBody = z.object({
  siteKey: z.string().min(1),
  pageUrl: z.url().max(2000).optional(),
  identityToken: z.string().min(1).optional(),
  // Anonymous mode (FR-3, FR-29)
  anonymousId: z.string().max(100).optional(),
  form: z.record(z.string(), z.unknown()).optional(),
})

const messageBody = z
  .object({
    clientMessageId: z.uuid().optional(),
    text: z.string().trim().max(MAX_MESSAGE_LENGTH).optional(),
    attachmentIds: z.array(z.uuid()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .refine((b) => Boolean(b.text) || (b.attachmentIds?.length ?? 0) > 0, 'text or attachments required')

export async function widgetRoutes(app: FastifyInstance, { db, config, workspace, outbox, live, limits: givenLimits, deliveryMode }: WidgetRoutesOptions) {
  await app.register(multipart, { limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1, fields: 0 } })
  await app.register(websocket)
  const limits = givenLimits ?? {
    messages: slidingWindow(MESSAGES_PER_MINUTE, 60_000),
    uploads: slidingWindow(UPLOADS_PER_MINUTE, 60_000),
  }
  const tooMany = (reply: FastifyReply) =>
    sendError(reply, 429, 'rate_limited', 'Too many messages; please wait a moment and try again')

  // What the widget needs to draw itself (FR-28); none of it is secret.
  const widgetSettings = {
    color: config.widget.color,
    position: config.widget.position,
    // null: the widget greets in the visitor's language (FR-26).
    greeting: config.widget.greeting ?? null,
    defaultLocale: config.widget.defaultLocale,
    privacyPolicyUrl: config.widget.privacyPolicyUrl ?? null,
    // FR-29: what to ask before the first message in anonymous mode (empty: no form).
    anonymousForm: config.identity.mode === 'anonymous' ? config.identity.anonymousForm : [],
  }

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<VisitorSession | null> {
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined
    const session = token ? await verifyVisitorToken(token, workspace.sessionSecret) : null
    if (!session || session.workspaceId !== workspace.id) {
      await sendError(reply, 401, 'invalid_visitor_token', 'Visitor session is missing or expired; start a new session')
      return null
    }
    return session
  }

  app.post('/api/widget/session', async (request, reply) => {
    const body = sessionBody.safeParse(request.body)
    if (!body.success) return sendError(reply, 400, 'invalid_request', 'Invalid session request')
    if (body.data.siteKey !== workspace.publicKey) {
      return sendError(reply, 404, 'unknown_site', 'Unknown siteKey')
    }
    // FR-34: only the cleaned address goes into the session and from there to the conversation.
    const pageUrl = cleanPageUrl(body.data.pageUrl, config.card.pageQueryParams)
    if (config.identity.mode === 'anonymous') {
      const anonymousId = anonymousIdFrom(body.data.anonymousId)
      const externalId = externalIdOf(anonymousId)
      let visitor: { id: string; attributes: Record<string, unknown> }
      if (body.data.form) {
        const form = validateForm(config, body.data.form)
        if (!form.ok) return sendError(reply, 400, 'invalid_form', form.problems.join('; '))
        visitor = { id: await upsertVisitor(db, workspace.id, externalId, form.attributes), attributes: form.attributes }
      } else {
        visitor = await ensureVisitor(db, workspace.id, externalId)
      }
      const visitorToken = await issueVisitorToken(
        { visitorId: visitor.id, workspaceId: workspace.id, pageUrl },
        workspace.sessionSecret,
      )
      return {
        visitorToken,
        // FR-35: the widget notices when a session belongs to someone else than before.
        visitorId: visitor.id,
        anonymousId,
        // No token, so no locale: the configured default (FR-26).
        locale: config.widget.defaultLocale,
        formNeeded: formNeeded(config, visitor.attributes),
        widget: widgetSettings,
        conversation: await getOpenConversationView(db, visitor.id),
      }
    }
    if (!body.data.identityToken) {
      return sendError(reply, 401, 'invalid_identity_token', 'identityToken is required')
    }

    const verified = await verifyIdentityToken(body.data.identityToken, config.env.identitySecret!)
    if (!verified.ok) {
      // FR-7: log the reason only, never the token or its claims.
      request.log.warn({ reason: verified.reason }, 'identity token rejected')
      return sendError(reply, 401, 'invalid_identity_token', `Identity token rejected: ${verified.reason}`)
    }

    const { sub, ...attributes } = verified.claims
    const visitorId = await upsertVisitor(db, workspace.id, sub, attributes)
    const visitorToken = await issueVisitorToken(
      { visitorId, workspaceId: workspace.id, pageUrl },
      workspace.sessionSecret,
    )
    return {
      visitorToken,
      visitorId,
      locale: verified.claims.locale ?? config.widget.defaultLocale,
      formNeeded: false,
      widget: widgetSettings,
      conversation: await getOpenConversationView(db, visitorId),
    }
  })

  app.get('/api/widget/conversation', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    return { conversation: await getOpenConversationView(db, session.visitorId) }
  })

  app.post('/api/widget/messages', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    if (!limits.messages.hit(session.visitorId)) return tooMany(reply)
    if (formNeeded(config, await visitorAttributes(db, session.visitorId))) {
      return sendError(reply, 400, 'form_required', 'Fill in the form before the first message')
    }
    const body = messageBody.safeParse(request.body)
    if (!body.success) {
      return sendError(
        reply,
        400,
        'invalid_message',
        `Send text (up to ${MAX_MESSAGE_LENGTH} characters) and/or up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments`,
      )
    }
    let result: Awaited<ReturnType<typeof addVisitorMessage>>
    let jobs: TxOutbox | undefined
    try {
      result = await addVisitorMessage(db, {
        workspaceId: workspace.id,
        visitorId: session.visitorId,
        text: body.data.text || null,
        attachmentIds: body.data.attachmentIds,
        pageUrl: session.pageUrl,
        clientMessageId: body.data.clientMessageId,
        deliveryMode,
        // FR-21: the job that brings the message to Telegram is saved with it, in one transaction.
        // New conversation: the card appears and its counter follows (FR-9, FR-12).
        // Taken conversation: the message goes to the operator's private chat (FR-15).
        // Topics mode: every message is posted in the visitor's topic, the card first (FR-39).
        inTransaction: outbox
          ? async (tx, { conversation, messageId }) => {
              jobs = outbox.inTransaction(tx)
              if (conversation.deliveryMode === 'topics') await jobs.relay(conversation.id, messageId)
              else if (conversation.status === 'new') await jobs.card(conversation.id)
              else await jobs.relay(conversation.id, messageId)
            }
          : undefined,
      })
    } catch (e) {
      if (e instanceof AttachmentError) {
        return sendError(reply, 400, 'invalid_attachment', 'Unknown or already used attachment')
      }
      throw e
    }
    if (result.duplicate) {
      // FR-31: sent before; nothing new was saved or queued.
      request.log.info({ conversationId: result.conversation.id }, 'visitor message repeated')
      return reply.code(200).send({ message: result.message, conversation: result.conversation })
    }
    request.log.info(
      { conversationId: result.conversation.id, created: result.created },
      'visitor message stored',
    )
    if (outbox) {
      const conversationId = result.conversation.id
      const job = jobs?.afterCommit()
      // FR-25: watchers get a copy of every new message.
      const body = [result.message.text ?? '', ...result.message.attachments.map((a) => `📎 ${a.filename}`)]
        .filter(Boolean)
        .join(' ')
      const copy = visitorAttributes(db, session.visitorId).then((attributes) =>
        notifyWatchers(
          db,
          outbox,
          conversationId,
          `👀 #${result.conversation.number} · ${visitorFirstName(attributes)}: ${body}`,
        ),
      )
      await Promise.all([job, copy]).catch((e: Error) => {
        request.log.error({ conversationId, err: e.name }, 'telegram enqueue failed')
      })
    }
    return reply.code(201).send({ message: result.message, conversation: result.conversation })
  })

  // FR-16: a visitor uploads a file first, then sends it with POST /messages.
  app.post('/api/widget/attachments', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    if (!limits.uploads.hit(session.visitorId)) return tooMany(reply)
    if (!request.isMultipart()) return sendError(reply, 400, 'invalid_request', 'Send the file as multipart/form-data')

    const file = await request.file()
    if (!file) return sendError(reply, 400, 'invalid_request', 'No file in the request')
    let data: Buffer
    try {
      data = await file.toBuffer()
    } catch {
      return sendError(reply, 413, 'file_too_large', 'Files can be up to 20 MB')
    }
    if (data.length === 0) return sendError(reply, 400, 'invalid_request', 'The file is empty')

    const saved = await saveAttachment(db, {
      filename: cleanFilename(file.filename),
      mimeType: cleanMimeType(file.mimetype),
      data,
      uploadedByVisitorId: session.visitorId,
    })
    request.log.info({ attachmentId: saved.id, size: saved.size }, 'attachment uploaded')
    return reply
      .code(201)
      .send({ attachmentId: saved.id, filename: saved.filename, mimeType: saved.mimeType, size: saved.size })
  })

  app.get<{ Params: { id: string } }>('/api/widget/attachments/:id', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    const id = z.uuid().safeParse(request.params.id)
    const file = id.success ? await visitorFile(db, session.visitorId, id.data) : undefined
    if (!file?.data) return sendError(reply, 404, 'not_found', 'File not found')

    // Only known image types are shown inline; anything else is a download that never runs
    // in the browser.
    const inline = isInlineImage(file.mimeType)
    return reply
      .header('Content-Type', inline ? file.mimeType : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=3600')
      .send(file.data)
  })

  // FR-5 / SC-6: the visitor ends the conversation with "End chat".
  app.post('/api/widget/conversation/end', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    const open = await findOpenConversation(db, session.visitorId)
    if (!open) return sendError(reply, 404, 'no_open_conversation', 'There is no open conversation to end')

    const watching = await watcherChats(db, open.conversation.id)
    const finished = await finishConversation(db, open.conversation.id, { by: 'visitor' })
    if (!finished) return sendError(reply, 404, 'no_open_conversation', 'There is no open conversation to end')
    await live.messageCreated(finished.id, finished.closingMessageId)
    await live.finished(finished.id, 'visitor')
    request.log.info({ conversationId: finished.id }, 'conversation ended by visitor')

    if (outbox) {
      const tell = async () => {
        if (open.conversation.deliveryMode === 'topics') {
          // SC-6 in topics mode: "🔚 Jane ended chat #142." in the topic, then the card closes it.
          await outbox.relay(finished.id, finished.closingMessageId)
          await outbox.card(finished.id)
          return
        }
        await outbox.card(finished.id)
        if (open.assigneeTgUserId && open.assigneeId) {
          const name = visitorFirstName(open.visitorAttributes)
          // Also refreshes the assignee's chat buttons: this chat is gone from them (FR-15).
          await outbox.notify(finished.id, open.assigneeTgUserId, texts.visitorEnded(name, finished.number), open.assigneeId)
        }
        for (const chatId of watching) {
          await outbox.notify(finished.id, chatId, `✅ Chat #${finished.number} finished. Watching stopped.`)
        }
      }
      await tell().catch((e: Error) => request.log.error({ conversationId: finished.id, err: e.name }, 'telegram enqueue failed'))
    }
    return { conversation: null }
  })

  // Live updates (contracts: "Backend → widget"). Browsers cannot set headers on a
  // WebSocket, so the visitorToken comes as ?token=…; request logs never include the query.
  app.get('/api/widget/ws', { websocket: true }, async (socket, request) => {
    const token = (request.query as { token?: string }).token
    const session = token ? await verifyVisitorToken(token, workspace.sessionSecret) : null
    if (!session || session.workspaceId !== workspace.id) {
      socket.close(4401, 'invalid visitor token')
      return
    }
    live.add(session.visitorId, socket)
    // Keep idle connections open through proxies.
    const ping = setInterval(() => socket.ping(), 25_000)
    socket.on('close', () => clearInterval(ping))
  })
}
