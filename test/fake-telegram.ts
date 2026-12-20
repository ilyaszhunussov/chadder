// A stand-in for the Telegram Bot API: records every call the bot makes and answers
// like Telegram would. Updates are delivered through the real webhook route.
import type { FastifyInstance } from 'fastify'
import type { Bot } from 'grammy'
import type { CreateBotOptions } from '../src/bot/bot.js'

export const BOT_TOKEN = '123456:TEST-TOKEN'
export const BOT_INFO = {
  id: 123456,
  is_bot: true,
  first_name: 'Chadder Test',
  username: 'chadder_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
} as unknown as NonNullable<CreateBotOptions['botInfo']>

export type MemberStatus = 'creator' | 'administrator' | 'member' | 'left' | 'kicked' | 'unknown'

export interface ApiCall {
  method: string
  payload: Record<string, unknown>
}

export class FakeTelegram {
  calls: ApiCall[] = []
  /** Status per user id; users not listed are unknown to the chat (Telegram answers 400). */
  members = new Map<number, MemberStatus>()
  /** Messages the bot has posted, by `${chatId}:${messageId}`. */
  messages = new Map<string, { text: string; reply_markup?: unknown; thread?: number }>()
  /** Files operators "uploaded" to Telegram, by file_id. */
  files = new Map<string, Buffer>()
  /** Stands in for downloading https://api.telegram.org/file/bot<token>/<file_path>. */
  download = async (filePath: string): Promise<Buffer> => {
    const file = this.files.get(filePath.replace(/^files\//, ''))
    if (!file) throw new Error('not found')
    return file
  }
  /** Users who blocked the bot: sending to them fails with 403, as in Telegram (FR-32). */
  blocked = new Set<number>()
  /** getChat: whether topics are turned on in the group (FR-37). */
  forum = false
  /** getChatMember for the bot itself (FR-37): its status and the "Manage topics" right. */
  botMember: { status: 'administrator' | 'member' | 'left'; can_manage_topics?: boolean } = { status: 'member' }
  /** Forum topics the bot created (FR-38), by message_thread_id. */
  topics = new Map<number, { name: string; closed: boolean; deleted: boolean }>()
  // Different for every fake, like update ids: test files share one database and its visitors' topic ids.
  private nextThreadId = 500 + Math.floor(Math.random() * 1_000_000_000)
  /** Make the next N calls of a method fail with this Telegram answer (e.g. a 400 refusal or a 429). */
  refusals = new Map<string, { count: number; error_code: number; description: string; retry_after?: number }>()
  /** Make the next N calls of a method fail like a Telegram outage (HTTP 500). */
  failures = new Map<string, number>()
  private nextMessageId = 1000
  // Like Telegram's: large and different for every fake, since test files share one database (FR-30 keeps update ids).
  private nextUpdateId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000)

  attach(bot: Bot): void {
    bot.api.config.use(async (_prev, method, payload) => {
      const p = (payload ?? {}) as Record<string, unknown>
      this.calls.push({ method, payload: p })
      return this.answer(method, p) as never
    })
  }

  private answer(method: string, p: Record<string, unknown>) {
    const failing = this.failures.get(method) ?? 0
    if (failing > 0) {
      this.failures.set(method, failing - 1)
      return { ok: false, error_code: 500, description: 'Internal Server Error' }
    }
    const refusal = this.refusals.get(method)
    if (refusal && refusal.count > 0) {
      refusal.count--
      const { error_code, description, retry_after } = refusal
      return { ok: false, error_code, description, ...(retry_after ? { parameters: { retry_after } } : {}) }
    }
    if (['sendMessage', 'sendPhoto', 'sendDocument'].includes(method) && this.blocked.has(p.chat_id as number)) {
      return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }
    }
    const thread = p.message_thread_id as number | undefined
    if (['sendMessage', 'sendPhoto', 'sendDocument'].includes(method) && thread !== undefined) {
      const topic = this.topics.get(thread)
      if (!topic || topic.deleted) return { ok: false, error_code: 400, description: 'Bad Request: message thread not found' }
    }
    switch (method) {
      case 'createForumTopic': {
        const message_thread_id = this.nextThreadId++
        this.topics.set(message_thread_id, { name: p.name as string, closed: false, deleted: false })
        return { ok: true, result: { message_thread_id, name: p.name, icon_color: 7322096 } }
      }
      case 'editForumTopic':
      case 'closeForumTopic':
      case 'reopenForumTopic': {
        const topic = this.topics.get(p.message_thread_id as number)
        if (!topic || topic.deleted) return { ok: false, error_code: 400, description: 'Bad Request: TOPIC_ID_INVALID' }
        const notModified = { ok: false, error_code: 400, description: 'Bad Request: TOPIC_NOT_MODIFIED' }
        if (method === 'editForumTopic') {
          if (topic.name === p.name) return notModified
          topic.name = p.name as string
        } else {
          const closed = method === 'closeForumTopic'
          if (topic.closed === closed) return notModified
          topic.closed = closed
        }
        return { ok: true, result: true }
      }
      case 'getChat':
        return {
          ok: true,
          result: { id: p.chat_id, type: 'supergroup', title: 'Acme Support', ...(this.forum ? { is_forum: true } : {}) },
        }
      case 'getChatMember': {
        if (p.user_id === BOT_INFO.id) {
          return { ok: true, result: { ...this.botMember, user: { id: BOT_INFO.id, is_bot: true, first_name: 'Chadder Test' } } }
        }
        const status = this.members.get(p.user_id as number) ?? 'unknown'
        if (status === 'unknown') {
          return { ok: false, error_code: 400, description: 'Bad Request: user not found' }
        }
        return { ok: true, result: { status, user: { id: p.user_id, is_bot: false, first_name: 'X' } } }
      }
      case 'sendMessage': {
        const message_id = this.nextMessageId++
        this.messages.set(`${p.chat_id}:${message_id}`, { text: p.text as string, reply_markup: p.reply_markup, thread } as never)
        return {
          ok: true,
          result: { message_id, date: Math.floor(Date.now() / 1000), chat: { id: p.chat_id }, text: p.text },
        }
      }
      case 'sendPhoto':
      case 'sendDocument': {
        const message_id = this.nextMessageId++
        this.messages.set(`${p.chat_id}:${message_id}`, {
          text: (p.caption as string | undefined) ?? '',
          reply_markup: p.reply_markup,
          kind: method === 'sendPhoto' ? 'photo' : 'document',
          file: p.photo ?? p.document,
          thread,
        } as never)
        return { ok: true, result: { message_id, date: Math.floor(Date.now() / 1000), chat: { id: p.chat_id } } }
      }
      case 'getChatAdministrators':
        return {
          ok: true,
          result: this.admins.map((a) => ({ status: a.status, user: { is_bot: false, ...a.user } })),
        }
      case 'getFile': {
        const file = this.files.get(p.file_id as string)
        if (!file) return { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }
        return { ok: true, result: { file_id: p.file_id, file_unique_id: p.file_id, file_size: file.length, file_path: `files/${p.file_id}` } }
      }
      case 'editMessageText': {
        const key = `${p.chat_id}:${p.message_id}`
        const current = this.messages.get(key) as { text: string; reply_markup?: unknown; thread?: number } | undefined
        if (current?.thread !== undefined && this.topics.get(current.thread)?.deleted) this.messages.delete(key)
        if (!this.messages.has(key) || !current) return { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }
        if (current.text === p.text && JSON.stringify(current.reply_markup) === JSON.stringify(p.reply_markup)) {
          return {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same',
          }
        }
        this.messages.set(key, { text: p.text as string, reply_markup: p.reply_markup, thread: current.thread } as never)
        return { ok: true, result: true }
      }
      default:
        return { ok: true, result: true }
    }
  }

  /** Someone deleted a topic in the group, with everything in it. */
  deleteTopic(threadId: number): void {
    this.topics.get(threadId)!.deleted = true
  }

  /** What the bot posted in a topic, in order: texts and captions, with the method and buttons. */
  inTopic(threadId: number): { method: string; text: string; reply_markup?: any }[] {
    return this.calls
      .filter((c) => ['sendMessage', 'sendPhoto', 'sendDocument'].includes(c.method) && c.payload.message_thread_id === threadId)
      .map((c) => ({ method: c.method, text: (c.payload.text ?? c.payload.caption ?? '') as string, reply_markup: c.payload.reply_markup }))
  }

  sent(chatId?: number): string[] {
    return this.calls
      .filter((c) => c.method === 'sendMessage' && (chatId === undefined || c.payload.chat_id === chatId))
      .map((c) => c.payload.text as string)
  }

  /** Calls of one method, optionally to one chat. */
  callsOf(method: string, chatId?: number): ApiCall[] {
    return this.calls.filter((c) => c.method === method && (chatId === undefined || c.payload.chat_id === chatId))
  }

  reset(): void {
    this.calls = []
    this.failures.clear()
    this.refusals.clear()
    this.blocked.clear()
  }

  // --- updates --------------------------------------------------------------------

  groupMessage(groupId: number, from: TgUser, text: string, extra: Record<string, unknown> = {}) {
    return this.update({
      message: {
        message_id: this.nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: groupId, type: 'supergroup', title: 'Acme Support' },
        from: { is_bot: false, ...from },
        text,
        ...entitiesFor(text),
        ...extra,
      },
    })
  }

  /** A member writes in a forum topic of the group: text, or media such as { photo } or { document }. */
  topicMessage(groupId: number, threadId: number, from: TgUser & { is_bot?: boolean }, content: string | Record<string, unknown>) {
    return this.update({
      message: {
        message_id: this.nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: groupId, type: 'supergroup', title: 'Acme Support', is_forum: true },
        from: { is_bot: false, ...from },
        message_thread_id: threadId,
        is_topic_message: true,
        ...(typeof content === 'string' ? { text: content, ...entitiesFor(content) } : content),
      },
    })
  }

  /** FR-43: a member edits their message; `chat` is the private chat (their id) or a topic of the group. */
  edited(
    from: TgUser,
    messageId: number,
    content: { text: string } | { caption: string; photo?: unknown[] },
    chat: { groupId: number; threadId: number } | 'private' = 'private',
  ) {
    return this.update({
      edited_message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000) - 60,
        edit_date: Math.floor(Date.now() / 1000),
        from: { is_bot: false, ...from },
        ...(chat === 'private'
          ? { chat: { id: from.id, type: 'private', first_name: from.first_name } }
          : {
              chat: { id: chat.groupId, type: 'supergroup', title: 'Acme Support', is_forum: true },
              message_thread_id: chat.threadId,
              is_topic_message: true,
            }),
        ...content,
      },
    })
  }

  privateMessage(from: TgUser, text: string) {
    return this.update({
      message: {
        message_id: this.nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: { is_bot: false, ...from },
        text,
        ...entitiesFor(text),
      },
    })
  }

  callback(from: TgUser, data: string, message?: { chatId: number; messageId: number }) {
    return this.update({
      callback_query: {
        id: String(this.nextUpdateId),
        from: { is_bot: false, ...from },
        chat_instance: 'x',
        data,
        ...(message
          ? {
              message: {
                message_id: message.messageId,
                date: Math.floor(Date.now() / 1000),
                chat: { id: message.chatId, type: message.chatId < 0 ? 'supergroup' : 'private' },
              },
            }
          : {}),
      },
    })
  }

  /** The text of the last alert/toast shown for a button press. */
  lastAnswer(): { text?: string; show_alert?: boolean; url?: string } | undefined {
    return this.callsOf('answerCallbackQuery').at(-1)?.payload as
      | { text?: string; show_alert?: boolean; url?: string }
      | undefined
  }

  /** Group admins returned by getChatAdministrators. */
  admins: { user: TgUser & { is_bot?: boolean }; status: 'creator' | 'administrator' }[] = []

  chatMember(groupId: number, user: TgUser, oldStatus: string, newStatus: string) {
    const member = (status: string) => ({ status, user: { is_bot: false, ...user } })
    return this.update({
      chat_member: {
        chat: { id: groupId, type: 'supergroup', title: 'Acme Support' },
        from: { id: user.id, is_bot: false, first_name: user.first_name },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: member(oldStatus),
        new_chat_member: member(newStatus),
      },
    })
  }

  myChatMember(chatId: number, oldStatus: string, newStatus: string, type = 'supergroup') {
    const bot = { id: 123456, is_bot: true, first_name: 'Chadder Test', username: 'chadder_test_bot' }
    return this.update({
      my_chat_member: {
        chat: { id: chatId, type, title: 'Acme Support' },
        from: { id: 1, is_bot: false, first_name: 'Ilyas' },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: oldStatus, user: bot },
        new_chat_member: { status: newStatus, user: bot },
      },
    })
  }

  /** The last message the bot sent to a chat, with its id. */
  lastSent(chatId: number): { messageId: number; text: string; reply_markup?: any } | undefined {
    const entries = [...this.messages.entries()].filter(([key]) => key.startsWith(`${chatId}:`))
    const last = entries.at(-1)
    if (!last) return undefined
    return { messageId: Number(last[0].split(':')[1]), ...last[1] } as never
  }

  privatePhoto(from: TgUser, fileId: string, caption?: string, fileSize?: number) {
    return this.privateMedia(from, {
      photo: [
        { file_id: `${fileId}-small`, file_unique_id: 's', width: 90, height: 90, file_size: 100 },
        { file_id: fileId, file_unique_id: fileId, width: 1280, height: 960, file_size: fileSize ?? this.files.get(fileId)?.length },
      ],
      ...(caption ? { caption } : {}),
    })
  }

  privateDocument(from: TgUser, fileId: string, fileName: string, mimeType: string, caption?: string, fileSize?: number) {
    return this.privateMedia(from, {
      document: {
        file_id: fileId,
        file_unique_id: fileId,
        file_name: fileName,
        mime_type: mimeType,
        file_size: fileSize ?? this.files.get(fileId)?.length,
      },
      ...(caption ? { caption } : {}),
    })
  }

  privateMedia(from: TgUser, media: Record<string, unknown>) {
    return this.update({
      message: {
        message_id: this.nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: { is_bot: false, ...from },
        ...media,
      },
    })
  }

  private update(body: Record<string, unknown>) {
    return { update_id: this.nextUpdateId++, ...body }
  }
}

export interface TgUser {
  id: number
  first_name: string
  last_name?: string
  username?: string
}

function entitiesFor(text: string) {
  // Like Telegram: a slash, then letters, digits or _ (so "// note" is no command), then an optional @bot.
  const command = /^\/[A-Za-z0-9_]+(@\w+)?/.exec(text)
  return command ? { entities: [{ type: 'bot_command', offset: 0, length: command[0].length }] } : {}
}

export function deliver(app: FastifyInstance, secret: string, update: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/api/telegram/webhook',
    headers: { 'x-telegram-bot-api-secret-token': secret },
    payload: update,
  })
}
