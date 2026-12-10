// Widget REST API (contracts: "Widget → backend").
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { verifyIdentityToken } from '../identity/token.js'
import type { Outbox } from '../queue.js'
import type { Workspace } from '../workspace.js'
import { addVisitorMessage, getOpenConversationView, upsertVisitor } from './conversations.js'
import { issueVisitorToken, verifyVisitorToken, type VisitorSession } from './visitor-token.js'

export const MAX_MESSAGE_LENGTH = 4000

export interface WidgetRoutesOptions {
  db: Db
  config: Config
  workspace: Workspace
  /** Sends cards and messages to Telegram; absent when the bot is disabled. */
  outbox?: Outbox
}

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } })
}

const sessionBody = z.object({
  siteKey: z.string().min(1),
  pageUrl: z.url().max(2000).optional(),
  identityToken: z.string().min(1).optional(),
})

const messageBody = z.object({
  text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
  attachmentIds: z.array(z.string()).max(0, 'attachments arrive in a later version').optional(),
})

export async function widgetRoutes(app: FastifyInstance, { db, config, workspace, outbox }: WidgetRoutesOptions) {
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
    if (config.identity.mode !== 'token') {
      // Anonymous mode is work plan task 14.
      return sendError(reply, 501, 'anonymous_mode_unavailable', 'Anonymous mode is not available yet')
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
      { visitorId, workspaceId: workspace.id, pageUrl: body.data.pageUrl },
      workspace.sessionSecret,
    )
    return { visitorToken, conversation: await getOpenConversationView(db, visitorId) }
  })

  app.get('/api/widget/conversation', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    return { conversation: await getOpenConversationView(db, session.visitorId) }
  })

  app.post('/api/widget/messages', async (request, reply) => {
    const session = await authenticate(request, reply)
    if (!session) return reply
    const body = messageBody.safeParse(request.body)
    if (!body.success) {
      return sendError(reply, 400, 'invalid_message', `Text is required, up to ${MAX_MESSAGE_LENGTH} characters`)
    }
    const result = await addVisitorMessage(db, {
      workspaceId: workspace.id,
      visitorId: session.visitorId,
      text: body.data.text,
      pageUrl: session.pageUrl,
    })
    request.log.info(
      { conversationId: result.conversation.id, created: result.created },
      'visitor message stored',
    )
    // New conversation: the card appears and its counter follows (FR-9, FR-12).
    // Taken conversation: the message goes to the operator's private chat (FR-15).
    if (outbox) {
      const conversationId = result.conversation.id
      const job =
        result.conversation.status === 'new'
          ? outbox.card(conversationId)
          : outbox.relay(conversationId, result.message.id)
      await job.catch((e: Error) => {
        request.log.error({ conversationId, err: e.name }, 'telegram enqueue failed')
      })
    }
    return reply.code(201).send({ message: result.message, conversation: result.conversation })
  })
}
