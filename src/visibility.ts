// FR-41: internal notes are never shown to the visitor. This is the one filter the widget API,
// the WebSocket and file downloads use for the messages they may return.
import { eq } from 'drizzle-orm'
import { messages } from './db/schema.js'

export const visibleToVisitor = () => eq(messages.visibility, 'public')
