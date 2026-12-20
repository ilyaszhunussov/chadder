// Data model from specs/spec.md, "Data model and statuses".
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
})

const id = () => uuid('id').primaryKey().defaultRandom()
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const tgId = (name: string) => bigint(name, { mode: 'number' })

export const conversationStatus = pgEnum('conversation_status', ['new', 'taken', 'finished'])
export const finishedBy = pgEnum('finished_by', ['operator', 'visitor'])
export const authorType = pgEnum('author_type', ['visitor', 'operator', 'system'])
// FR-36: where a conversation is handled, fixed when it starts.
export const deliveryMode = pgEnum('delivery_mode', ['dm', 'topics'])
// FR-41: an internal note is never shown to the visitor.
export const messageVisibility = pgEnum('message_visibility', ['public', 'internal'])

export const workspaces = pgTable('workspaces', {
  id: id(),
  name: text('name').notNull(),
  // The widget's siteKey; public, it is embedded in the website's HTML.
  publicKey: text('public_key').notNull().unique(),
  // Signs visitorTokens issued to the widget. Generated on first start, never leaves the server.
  sessionSecret: text('session_secret').notNull(),
  // Last conversation number handed out (#142); incremented atomically.
  lastConversationNumber: integer('last_conversation_number').notNull().default(0),
  tgGroupId: tgId('tg_group_id'),
  botInGroup: boolean('bot_in_group').notNull().default(false),
  createdAt: createdAt(),
})

export const visitors = pgTable(
  'visitors',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    // `sub` from the identity token, or an anonymous visitor ID.
    externalId: text('external_id').notNull(),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull().default({}),
    attributesUpdatedAt: timestamp('attributes_updated_at', { withTimezone: true }),
    // FR-38: the visitor's topic in the team group (its message_thread_id), created in topics mode.
    tgTopicId: tgId('tg_topic_id'),
    // The topic's current title, so the bot renames it only when the card lines change (FR-38).
    tgTopicTitle: text('tg_topic_title'),
    createdAt: createdAt(),
  },
  (t) => [unique('visitors_workspace_external_id_unique').on(t.workspaceId, t.externalId)],
)

export const operators = pgTable(
  'operators',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    tgUserId: tgId('tg_user_id').notNull(),
    tgUsername: text('tg_username'),
    displayName: text('display_name').notNull(),
    activeConversationId: uuid('active_conversation_id').references(
      (): AnyPgColumn => conversations.id,
      { onDelete: 'set null' },
    ),
    leftGroupAt: timestamp('left_group_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique('operators_workspace_tg_user_unique').on(t.workspaceId, t.tgUserId)],
)

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    // Human-facing number shown on cards (#142), sequential per workspace.
    number: integer('number').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    visitorId: uuid('visitor_id')
      .notNull()
      .references(() => visitors.id, { onDelete: 'cascade' }),
    status: conversationStatus('status').notNull().default('new'),
    assigneeId: uuid('assignee_id').references(() => operators.id, { onDelete: 'set null' }),
    finishedBy: finishedBy('finished_by'),
    previousConversationId: uuid('previous_conversation_id').references(
      (): AnyPgColumn => conversations.id,
      { onDelete: 'set null' },
    ),
    tgCardMessageId: tgId('tg_card_message_id'),
    // How the current assignee got the chat, shown on the card: "Assigned by @admin",
    // "Handed over from @anna (left the group)". Empty when they took it themselves.
    assignmentNote: text('assignment_note'),
    pageUrl: text('page_url'),
    // FR-36, FR-42: the mode the conversation started in; kept until it is finished.
    deliveryMode: deliveryMode('delivery_mode').notNull().default('dm'),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    unique('conversations_workspace_number_unique').on(t.workspaceId, t.number),
    // One open conversation per visitor (work plan, task 3).
    uniqueIndex('conversations_one_open_per_visitor')
      .on(t.visitorId)
      .where(sql`${t.status} <> 'finished'`),
    index('conversations_visitor_idx').on(t.visitorId),
    index('conversations_workspace_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    authorType: authorType('author_type').notNull(),
    // Operator id for operator messages and for the closing message of a chat an operator finished; otherwise null.
    authorId: uuid('author_id').references(() => operators.id, { onDelete: 'set null' }),
    // FR-41: internal notes are never returned by the widget API or sent over the WebSocket.
    visibility: messageVisibility('visibility').notNull().default('public'),
    text: text('text'),
    // FR-43: when the operator last edited the text in Telegram; null if never.
    editedAt: timestamp('edited_at', { withTimezone: true }),
    // FR-31: the id the widget gave a visitor message, so a resend is recognised.
    clientMessageId: uuid('client_message_id'),
    tgMessageId: tgId('tg_message_id'),
    deliveredToTgAt: timestamp('delivered_to_tg_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('messages_conversation_created_idx').on(t.conversationId, t.createdAt),
    index('messages_client_message_id_idx').on(t.clientMessageId),
    // FR-30: an operator's Telegram message is saved once, even when its update is handled again.
    uniqueIndex('messages_operator_tg_message_unique')
      .on(t.conversationId, t.tgMessageId)
      .where(sql`${t.authorType} = 'operator'`),
  ],
)

export const watchers = pgTable(
  'watchers',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    operatorId: uuid('operator_id')
      .notNull()
      .references(() => operators.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [unique('watchers_conversation_operator_unique').on(t.conversationId, t.operatorId)],
)

export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    // Uploaded before the message is sent (POST /api/widget/attachments), linked on send.
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    // Set for widget uploads: only this visitor may attach and download the file.
    uploadedByVisitorId: uuid('uploaded_by_visitor_id').references(() => visitors.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    size: integer('size').notNull(),
    data: bytea('data'),
    s3Key: text('s3_key'),
    createdAt: createdAt(),
  },
  (t) => [index('attachments_message_idx').on(t.messageId)],
)

/**
 * FR-15: which conversation each message in an operator's private chat belongs to (relayed
 * visitor messages and files, notices, the "You took chat" message, the operator's own
 * messages). A reply is routed by this map, never by the text of the replied message.
 */
export const dmMessages = pgTable(
  'dm_messages',
  {
    tgChatId: tgId('tg_chat_id').notNull(),
    tgMessageId: tgId('tg_message_id').notNull(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tgChatId, t.tgMessageId] })],
)

/**
 * FR-15: an operator's message with no clear target, waiting for "Which chat is this for?".
 * Deleted when sent; older than 24 hours it is no longer sent.
 */
export const pendingDms = pgTable('pending_dms', {
  id: id(),
  operatorId: uuid('operator_id')
    .notNull()
    .references(() => operators.id, { onDelete: 'cascade' }),
  // The operator's own message in Telegram; becomes the sent message's tg_message_id.
  tgMessageId: tgId('tg_message_id').notNull(),
  // The text, or a file's caption.
  text: text('text'),
  tgFileId: text('tg_file_id'),
  fileKind: text('file_kind'), // photo | document
  fileName: text('file_name'),
  mimeType: text('mime_type'),
  fileSize: integer('file_size'),
  createdAt: createdAt(),
})

/**
 * FR-30: every update from Telegram is saved before the webhook answers and handled from
 * here: retried after a failure, handled once when it arrives twice. Keyed by the bot too,
 * because update ids start over with a new bot token. The payload is dropped once handled;
 * the row stays 7 days to recognise repeats.
 */
export const telegramUpdates = pgTable(
  'telegram_updates',
  {
    botId: tgId('bot_id').notNull(),
    updateId: tgId('update_id').notNull(),
    payload: jsonb('payload'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    handledAt: timestamp('handled_at', { withTimezone: true }),
    failed: boolean('failed').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.botId, t.updateId] }), index('telegram_updates_due').on(t.handledAt, t.nextAttemptAt)],
)
