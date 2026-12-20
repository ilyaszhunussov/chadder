// Live updates for the widget over WebSocket (contracts: "Backend → widget").
// One Chadder instance, so connections live in memory, grouped by visitor.
import { eq } from 'drizzle-orm'
import type { WebSocket } from 'ws'
import type { Db } from '../db/client.js'
import { conversations, operators } from '../db/schema.js'
import { firstName, messageViewById, type MessageView } from './conversations.js'

export type LiveEvent =
  | { type: 'message.created'; data: MessageView }
  | { type: 'message.updated'; data: MessageView }
  | { type: 'conversation.assigned'; data: { conversationId: string; operatorName: string | null } }
  | { type: 'conversation.finished'; data: { conversationId: string; by: 'operator' | 'visitor' } }

/** What the rest of Chadder calls when something the visitor should see happens. */
export interface Live {
  messageCreated(conversationId: string, messageId: string): Promise<void>
  /** FR-43: an operator edited a message the visitor has; notes are never sent (FR-41). */
  messageUpdated(conversationId: string, messageId: string): Promise<void>
  /** Someone took, was assigned or released the conversation (operatorName null = waiting again). */
  assigneeChanged(conversationId: string): Promise<void>
  finished(conversationId: string, by: 'operator' | 'visitor'): Promise<void>
}

export class LiveHub implements Live {
  private sockets = new Map<string, Set<WebSocket>>()

  constructor(private db: Db) {}

  add(visitorId: string, socket: WebSocket): void {
    const set = this.sockets.get(visitorId) ?? new Set()
    set.add(socket)
    this.sockets.set(visitorId, set)
    socket.on('close', () => {
      set.delete(socket)
      if (set.size === 0) this.sockets.delete(visitorId)
    })
  }

  connections(visitorId: string): number {
    return this.sockets.get(visitorId)?.size ?? 0
  }

  async messageCreated(conversationId: string, messageId: string) {
    const visitorId = await this.visitorOf(conversationId)
    const message = visitorId && this.sockets.has(visitorId) ? await messageViewById(this.db, messageId) : undefined
    if (visitorId && message) this.send(visitorId, { type: 'message.created', data: message })
  }

  async messageUpdated(conversationId: string, messageId: string) {
    const visitorId = await this.visitorOf(conversationId)
    const message = visitorId && this.sockets.has(visitorId) ? await messageViewById(this.db, messageId) : undefined
    if (visitorId && message) this.send(visitorId, { type: 'message.updated', data: message })
  }

  async assigneeChanged(conversationId: string) {
    const [row] = await this.db
      .select({ visitorId: conversations.visitorId, name: operators.displayName })
      .from(conversations)
      .leftJoin(operators, eq(conversations.assigneeId, operators.id))
      .where(eq(conversations.id, conversationId))
    if (!row) return
    this.send(row.visitorId, {
      type: 'conversation.assigned',
      data: { conversationId, operatorName: row.name ? firstName(row.name) : null },
    })
  }

  async finished(conversationId: string, by: 'operator' | 'visitor') {
    const visitorId = await this.visitorOf(conversationId)
    if (visitorId) this.send(visitorId, { type: 'conversation.finished', data: { conversationId, by } })
  }

  private async visitorOf(conversationId: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ visitorId: conversations.visitorId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
    return row?.visitorId
  }

  private send(visitorId: string, event: LiveEvent): void {
    const payload = JSON.stringify(event)
    for (const socket of this.sockets.get(visitorId) ?? []) {
      if (socket.readyState === socket.OPEN) socket.send(payload)
    }
  }
}

/** Does nothing; used when there is no live hub (some tests). */
export const noLive: Live = {
  messageCreated: async () => undefined,
  messageUpdated: async () => undefined,
  assigneeChanged: async () => undefined,
  finished: async () => undefined,
}
