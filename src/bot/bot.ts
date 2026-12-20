// Telegram bot (work plan task 4): binding the team group with /setup, the membership
// check (FR-24) and operator registration on /start. Runs in webhook mode.
import { createHmac } from 'node:crypto'
import { Bot, BotError, GrammyError, InputFile, type Context } from 'grammy'
import { and, asc, eq, exists, isNull } from 'drizzle-orm'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { attachments, messages, operators, workspaces } from '../db/schema.js'
import { cleanFilename, cleanMimeType, MAX_ATTACHMENT_BYTES } from '../attachments.js'
import { finishConversation } from '../finish.js'
import type { Outbox } from '../queue.js'
import { noLive, type Live } from '../widget/live.js'
import {
  activeOperators,
  assignConversation,
  findConversation,
  findOperator,
  releaseConversation,
  takeConversation,
  type Operator,
} from './assignment.js'
import { MembershipChecker } from './membership.js'
import { operatorHandle } from './operators.js'
import {
  afterOwnClose,
  myOpenChats,
  rememberDm,
  resolveTarget,
  restorePending,
  applyOperatorEdit,
  saveNote,
  saveOperatorMessage,
  savePending,
  setActiveChat,
  takePending,
  type OperatorFile,
  type TargetResult,
} from './operator-messages.js'
import { botRemoved, botReturned, isInChat, memberJoined, memberLeft } from './group-events.js'
import { historyPage, packTranscript, periodPicker, transcriptText, type Period } from './history.js'
import { isWatching, notifyWatchers, unwatch, watch, watcherChats } from './watchers.js'
import { chatKeyboard, pressedButton, switchedText, type Pressed, type View } from './chat-keyboard.js'
import type { OpenChat } from './operator-messages.js'
import { texts } from './texts.js'
import { TopicsCheck, type TopicsLogEntry } from './topics-check.js'
import { inVisitorTopic } from './topics.js'
import { commandOf, isServiceMessage, NOTE_PREFIX, topicTarget } from './topic-messages.js'

export const WEBHOOK_PATH = '/api/telegram/webhook'
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'chat_member', 'my_chat_member'] as const

export interface CreateBotOptions {
  token: string
  setupCode: string
  db: Db
  config: Config
  workspaceId: string
  /** Sends cards and relayed messages to Telegram. */
  outbox?: Outbox
  /** Pushes updates to open widgets (FR-2, FR-4). */
  live?: Live
  /** Downloads a file from Telegram by its file_path; replaced in tests. */
  downloadFile?: (filePath: string) => Promise<Buffer>
  /** Skips the getMe call; used by tests. */
  botInfo?: NonNullable<NonNullable<ConstructorParameters<typeof Bot>[1]>['botInfo']>
  /** The clock of the topics check (FR-37); replaced in tests. */
  now?: () => number
  /** Where the topics check logs; stdout by default, replaced in tests. */
  logTopics?: (entry: TopicsLogEntry) => void
}

/** A photo or file an operator sent, as Telegram describes it. */
interface OperatorTgFile {
  fileId: string
  kind: 'photo' | 'document'
  fileName: string | null
  mimeType: string | null
  size: number
}

export interface ChadderBot {
  bot: Bot
  membership: MembershipChecker
  /** FR-37: whether new conversations can start in topics mode. */
  topics: TopicsCheck
}

/** The secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token. Derived, not configured. */
export function webhookSecret(botToken: string, sessionSecret: string): string {
  return createHmac('sha256', sessionSecret).update(`telegram-webhook:${botToken}`).digest('hex')
}

export function createBot({
  token,
  setupCode,
  db,
  config,
  workspaceId,
  outbox,
  live = noLive,
  downloadFile = (filePath) => telegramDownload(token, filePath),
  botInfo,
  now,
  logTopics,
}: CreateBotOptions): ChadderBot {
  const bot = new Bot(token, botInfo ? { botInfo } : {})
  const membership = new MembershipChecker(bot.api)
  const topics = new TopicsCheck({
    api: bot.api,
    db,
    config,
    workspaceId,
    botId: () => bot.botInfo.id,
    now,
    log: logTopics,
  })


  // Errors in handlers: log the error type and update id only, never message content. The
  // webhook answers Telegram regardless; retries are the inbox's job (FR-30, inbox.ts).
  const handlers = bot.errorBoundary((err: BotError) => {
    const name = err.error instanceof Error ? err.error.name : 'UnknownError'
    console.error(JSON.stringify({ level: 50, msg: 'bot handler failed', err: name, updateId: err.ctx.update.update_id }))
    // FR-30: a refusal from Telegram (bot blocked, message gone) won't change on a retry; anything
    // else (the database, the network) is rethrown so the inbox retries the update.
    if (!(err.error instanceof GrammyError)) throw err.error
  })

  const loadWorkspace = async () => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    return ws!
  }

  /** Why a message to chat #n was not sent: it is finished, or someone else has it now (FR-15). */
  const whyNotSent = async (n: number, me: { id: string }) => {
    const found = await findConversation(db, workspaceId, n)
    if (found?.conversation.status === 'finished') return texts.chatAlreadyFinished(n)
    if (found?.assignee && (await isWatching(db, found.conversation.id, me.id))) {
      return texts.onlyWatching(n, operatorHandle(found.assignee))
    }
    if (found?.assignee && found.assignee.id !== me.id) return texts.reassignedNotSent(n, operatorHandle(found.assignee))
    return texts.notYourChatToReply(n)
  }

  /** FR-25: a copy of an operator's message for everyone watching the conversation. */
  const copyToWatchers = async (conversationId: string, number: number, author: string, body: string) =>
    notifyWatchers(db, outbox, conversationId, texts.watchCopy(number, author, body))

  /** FR-23: the transcript as up to five messages, or as a .txt file. */
  const sendTranscript = async (chatId: number, conversationId: string) => {
    const { number, text } = await transcriptText(db, conversationId)
    const packed = packTranscript(number, text)
    if (packed.kind === 'file') {
      await bot.api.sendDocument(chatId, new InputFile(Buffer.from(packed.text, 'utf8'), packed.filename), {
        caption: texts.historyFileCaption(number),
      })
    } else {
      for (const chunk of packed.chunks) await bot.api.sendMessage(chatId, chunk)
    }
  }

  /** FR-17: the assignee finishes a conversation; the card and the visitor are updated. */
  const finishAsOperator = async (conversationId: string, from: { id: number; first_name: string }) => {
    const me = await findOperator(db, workspaceId, from.id)
    if (!me) return undefined
    const watching = await watcherChats(db, conversationId)
    const finished = await finishConversation(db, conversationId, {
      by: 'operator',
      operatorId: me.id,
      operatorFirstName: from.first_name,
    })
    if (finished) {
      await afterOwnClose(db, me.id)
      await live.messageCreated(conversationId, finished.closingMessageId)
      await live.finished(conversationId, 'operator')
      await outbox?.card(conversationId)
      for (const chatId of watching) await outbox?.notify(conversationId, chatId, texts.watchEndedByFinish(finished.number))
    }
    return finished
  }

  // --- Team group ---------------------------------------------------------------

  handlers.chatType(['group', 'supergroup']).command('setup', async (ctx) => {
    const code = ctx.match.trim()
    // The code is a secret: try to remove it from the chat (works when the bot is an admin).
    if (code) await ctx.deleteMessage().catch(() => undefined)

    if (!code) return void (await ctx.reply(texts.setupMissingCode))
    if (code !== setupCode) return void (await ctx.reply(texts.setupWrongCode))

    const ws = await loadWorkspace()
    if (ws.tgGroupId !== null && ws.tgGroupId !== ctx.chat.id) {
      return void (await ctx.reply(texts.setupOtherGroup))
    }
    if (ws.tgGroupId === ctx.chat.id) {
      await ctx.reply(texts.setupAlreadyHere)
    } else {
      await db
        .update(workspaces)
        .set({ tgGroupId: ctx.chat.id, botInGroup: true })
        .where(eq(workspaces.id, workspaceId))
      await ctx.reply(texts.setupDone(ws.publicKey))
    }
    // FR-37: in topics mode, say right away if the group is not ready for it.
    await topics.check('setup')
  })

  // A group becomes a supergroup (for example when a bot is made admin) and gets a new id.
  handlers.on('message:migrate_to_chat_id', async (ctx) => {
    await db
      .update(workspaces)
      .set({ tgGroupId: ctx.message.migrate_to_chat_id })
      .where(eq(workspaces.tgGroupId, ctx.chat.id))
    // Turning topics on in a basic group is one way this happens (FR-37).
    await topics.check('group_migrated')
  })

  // --- Visitor topics (FR-40) ---------------------------------------------------------

  // A message in a visitor topic goes to that visitor's open conversation, and reaches them only
  // when the conversation is in topics mode and taken, the author is the assignee and it does not
  // start with "//". Everything else stays in the team (internal notes, task 29).
  handlers.chatType('supergroup').on('message', async (ctx) => {
    const msg = ctx.message
    // General, bots and Telegram's own service messages (topic created, renamed, closed) are ignored.
    if (!msg.is_topic_message || msg.message_thread_id === undefined) return
    if (msg.from.is_bot || isServiceMessage(msg)) return
    const ws = await loadWorkspace()
    if (ws.tgGroupId !== ctx.chat.id) return
    const threadId = msg.message_thread_id
    const target = await topicTarget(db, workspaceId, threadId)
    if (!target) return

    const replyHere = (text: string, reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] }) =>
      bot.api.sendMessage(ctx.chat.id, text, {
        message_thread_id: threadId,
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
        ...(reply_markup ? { reply_markup } : {}),
      })
    // Whoever writes in the group can be picked in the Assign list (FR-39).
    await registerOperator(db, workspaceId, ctx)
    const me = (await findOperator(db, workspaceId, ctx.from.id))!

    const command = commandOf(msg, bot.botInfo.username ?? '')
    if (command !== undefined) {
      if (command !== 'finish') return
      if (target.kind === 'finished') return void (await replyHere(texts.chatFinished))
      const { conversation } = target
      if (conversation.deliveryMode === 'dm') {
        return void (await replyHere(texts.notSentInDm(conversation.number, target.assignee ? operatorHandle(target.assignee) : undefined)))
      }
      // The same rights as the Finish chat button: the assignee only.
      if (!(await finishAsOperator(conversation.id, ctx.from))) await replyHere(texts.notYours)
      return
    }

    const text = msg.text ?? msg.caption ?? null
    const notePrefix = text?.trimStart().startsWith(NOTE_PREFIX) ?? false
    // A note belongs to an open conversation; with none, a deliberate note just stays in the topic.
    if (target.kind === 'finished') {
      if (!notePrefix) await replyHere(texts.notSentFinished(target.number))
      return
    }
    const { conversation, assignee } = target
    if (conversation.deliveryMode === 'dm') {
      if (!notePrefix) await replyHere(texts.notSentInDm(conversation.number, assignee ? operatorHandle(assignee) : undefined))
      return
    }

    const photo = msg.photo?.at(-1) // the largest size
    const doc = msg.document
    let file: OperatorFile | string | undefined
    const fetchFile = async () =>
      (file ??=
        photo || doc
          ? await fetchOperatorFile(
              {
                fileId: photo?.file_id ?? doc!.file_id,
                kind: photo ? 'photo' : 'document',
                fileName: photo ? null : (doc!.file_name ?? null),
                mimeType: photo ? 'image/jpeg' : (doc!.mime_type ?? null),
                size: photo?.file_size ?? doc?.file_size ?? 0,
              },
              msg.message_id,
            )
          : undefined)

    /** FR-41: saved for History, marked ✍ in the topic, or with a reply where that reaction is not allowed. */
    const keepNote = async () => {
      const fetched = await fetchFile()
      const noteFile = typeof fetched === 'object' ? fetched : undefined
      if (text === null && !noteFile) return // a sticker or a voice message: nothing to keep
      const note = await saveNote(db, { conversationId: conversation.id, operatorId: me.id, text, tgMessageId: msg.message_id, file: noteFile })
      if (!note) return // FR-30: handled again, already kept and marked
      try {
        await bot.api.setMessageReaction(ctx.chat.id, msg.message_id, [{ type: 'emoji', emoji: '✍' }])
      } catch (e) {
        if (!(e instanceof GrammyError) || e.error_code !== 400) throw e
        await replyHere(texts.internalNote)
      }
    }

    // FR-40: while New nobody reaches the visitor; whoever writes is asked to take the chat first.
    if (conversation.status === 'new') {
      await keepNote()
      if (!notePrefix) {
        await replyHere(texts.notSentTakeFirst, {
          inline_keyboard: [[{ text: '✋ Take chat', callback_data: `take:${conversation.number}` }]],
        })
      }
      return
    }
    if (notePrefix || assignee?.id !== me.id) return void (await keepNote())

    if (!msg.text && !photo && !doc) return void (await replyHere(texts.unsupportedMedia))
    const fetched = await fetchFile()
    if (typeof fetched === 'string') return void (await replyHere(fetched))
    // Checked when saved (FR-40): still open and still this author's, also after a slow download.
    const saved = await saveOperatorMessage(db, {
      conversationId: conversation.id,
      operatorId: me.id,
      text,
      tgChatId: ctx.chat.id,
      tgMessageId: msg.message_id,
      file: fetched,
      rememberDm: false,
    })
    if (!saved) return void (await keepNote())
    if (saved) await live.messageCreated(conversation.id, saved.message.id)
  })

  // --- Edits (FR-43) -----------------------------------------------------------------

  // An operator fixed a message in Telegram: the visitor sees the new text, marked edited.
  // Where the message went does not change (see applyOperatorEdit).
  handlers.on('edited_message', async (ctx) => {
    const edit = ctx.editedMessage
    if (!edit.from || edit.from.is_bot) return
    let where: { kind: 'private' } | { kind: 'topic'; threadId: number }
    if (ctx.chat.type === 'private') {
      where = { kind: 'private' }
    } else {
      if (!edit.is_topic_message || edit.message_thread_id === undefined) return
      if ((await loadWorkspace()).tgGroupId !== ctx.chat.id) return
      where = { kind: 'topic', threadId: edit.message_thread_id }
    }
    const changed = await applyOperatorEdit(db, {
      workspaceId,
      tgUserId: edit.from.id,
      tgMessageId: edit.message_id,
      text: edit.text ?? edit.caption ?? null,
      where,
    })
    if (changed?.visible) await live.messageUpdated(changed.conversationId, changed.messageId)
  })

  // --- Membership changes (FR-19, FR-20) -------------------------------------------

  const groupDeps = () => ({ db, api: bot.api, config, workspaceId, membership, outbox, live })

  // Someone joined or left the team group. Telegram sends these only when the bot is an admin.
  handlers.on('chat_member', async (ctx) => {
    const ws = await loadWorkspace()
    const update = ctx.chatMember
    if (ws.tgGroupId !== update.chat.id || update.new_chat_member.user.is_bot) return
    const userId = update.new_chat_member.user.id
    const wasIn = isInChat(update.old_chat_member)
    const isIn = isInChat(update.new_chat_member)
    if (wasIn && !isIn) await memberLeft(groupDeps(), update.chat.id, userId)
    if (!wasIn && isIn) await memberJoined(groupDeps(), update.chat.id, userId)
  })

  // The bot itself was added to or removed from a chat.
  handlers.on('my_chat_member', async (ctx) => {
    const update = ctx.myChatMember
    if (update.chat.type !== 'group' && update.chat.type !== 'supergroup') return // e.g. a user blocked the bot
    const ws = await loadWorkspace()
    const wasIn = isInChat(update.old_chat_member)
    const isIn = isInChat(update.new_chat_member)
    if (ws.tgGroupId === update.chat.id) {
      if (wasIn && !isIn) await botRemoved(groupDeps())
      if (!wasIn && isIn) await botReturned(groupDeps(), update.chat.id)
      // FR-37: the bot's rights may have changed (made admin, "Manage topics" given or taken away).
      if (isIn) await topics.check('bot_rights')
      else topics.botLeft()
    } else if (ws.tgGroupId === null && !wasIn && isIn) {
      await bot.api.sendMessage(update.chat.id, texts.addedNotSetUp).catch(() => undefined)
    }
  })

  // --- Private chats: members only (FR-24) ---------------------------------------

  const privateChat = handlers.chatType('private')

  privateChat.command('setup', (ctx) => ctx.reply(texts.setupInPrivate))

  privateChat.use(async (ctx, next) => {
    const ws = await loadWorkspace()
    if (ws.tgGroupId === null) return void (await ctx.reply(texts.notSetUp))
    if (!(await membership.isMember(ws.tgGroupId, ctx.from.id))) {
      return void (await ctx.reply(texts.notMember))
    }
    await registerOperator(db, workspaceId, ctx)
    await next()
  })

  privateChat.command('start', async (ctx) => {
    // Opened from "Take chat" on one's own card: the switch message is already on its way.
    if (ctx.match.startsWith('chat_')) return
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    await ctx.reply(texts.welcome(ctx.from.first_name), { reply_markup: await chatKeyboard(db, me.id) })
  })

  // FR-22: history lives in the private chat only.
  privateChat.command('history', async (ctx) => {
    const picker = periodPicker()
    await ctx.reply(picker.text, { reply_markup: picker.reply_markup })
  })

  // FR-15: /switch picks the conversation plain messages go to; "/switch 142" picks directly.
  privateChat.command('switch', async (ctx) => {
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    const chats = await myOpenChats(db, me.id)
    if (chats.length === 0) return void (await ctx.reply(texts.noOpenChats))

    const wanted = Number(ctx.match.trim().replace(/^#/, ''))
    if (ctx.match.trim() && Number.isInteger(wanted)) {
      const chat = chats.find((c) => c.number === wanted)
      if (!chat) return void (await ctx.reply(texts.notYours))
      await setActiveChat(db, me.id, chat.id)
      return void (await switchTo(ctx.from.id, me.id, chat))
    }

    await ctx.reply(texts.pickChat, {
      reply_markup: {
        inline_keyboard: chats.map((c) => [
          {
            text: `${c.id === me.activeConversationId ? '✓ ' : ''}#${c.number} · ${c.visitorName}`,
            callback_data: `switch:${c.number}`,
          },
        ]),
      },
    })
  })

  // FR-17: /finish ends the active chat (or the only one); /finish 142 ends chat #142.
  privateChat.command('finish', async (ctx) => {
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    const chats = await myOpenChats(db, me.id)
    if (chats.length === 0 && !ctx.match.trim()) return void (await ctx.reply(texts.noOpenChats))
    const wanted = Number(ctx.match.trim().replace(/^#/, ''))
    const chat = ctx.match.trim()
      ? chats.find((c) => c.number === wanted)
      : (chats.find((c) => c.id === me.activeConversationId) ?? (chats.length === 1 ? chats[0] : undefined))
    if (!chat) return void (await ctx.reply(ctx.match.trim() ? texts.notYours : texts.finishWhich))
    const finished = await finishAsOperator(chat.id, ctx.from)
    await sendWithChats(ctx.from.id, me.id, finished ? texts.finishedDm(chat.number) : texts.chatFinished)
  })

  // FR-15: what an operator writes goes to the visitor of the chosen conversation, or nowhere.
  privateChat.on('message:text', async (ctx) => {
    if (ctx.message.text.startsWith('/')) return void (await ctx.reply(texts.nothingToReply))
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    // A button under the input field: never send its text to a visitor.
    const pressed = pressedButton(ctx.message.text)
    if (pressed) return void (await onMenuButton(ctx.from, me.id, pressed))
    const target = await resolveTarget(db, me, ctx.chat.id, ctx.message.reply_to_message?.message_id)
    if (!target.ok) {
      return notSent(ctx.chat.id, me, target, { tgMessageId: ctx.message.message_id, text: ctx.message.text })
    }
    await sendTextAs(me, target.chat, ctx.message.text, ctx.chat.id, ctx.message.message_id)
  })

  // FR-16: photos and files from the operator go to the visitor; the caption is the text.
  privateChat.on(['message:photo', 'message:document'], async (ctx) => {
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    const photo = ctx.message.photo?.at(-1) // the largest size
    const doc = ctx.message.document
    const file: OperatorTgFile = {
      fileId: photo?.file_id ?? doc!.file_id,
      kind: photo ? 'photo' : 'document',
      fileName: photo ? null : (doc!.file_name ?? null),
      mimeType: photo ? 'image/jpeg' : (doc!.mime_type ?? null),
      size: photo?.file_size ?? doc?.file_size ?? 0,
    }
    if (file.size > MAX_ATTACHMENT_BYTES) return void (await ctx.reply(texts.fileTooLarge))
    const caption = ctx.message.caption ?? null
    const target = await resolveTarget(db, me, ctx.chat.id, ctx.message.reply_to_message?.message_id)
    if (!target.ok) {
      return notSent(ctx.chat.id, me, target, {
        tgMessageId: ctx.message.message_id,
        text: caption,
        tgFileId: file.fileId,
        fileKind: file.kind,
        fileName: file.fileName,
        mimeType: file.mimeType,
        fileSize: file.size,
      })
    }
    await sendFileAs(me, target.chat, file, caption, ctx.chat.id, ctx.message.message_id)
  })

  privateChat.on('message', (ctx) => ctx.reply(texts.unsupportedMedia))

  // --- Button presses: members only (FR-24) --------------------------------------

  const refreshCard = (conversationId: string) => outbox?.card(conversationId)

  /** Files a visitor sent before the chat was taken: the history only names them, so send them. */
  const relayWaitingFiles = async (conversationId: string) => {
    if (!outbox) return
    const waiting = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.authorType, 'visitor'),
          isNull(messages.deliveredToTgAt),
          exists(db.select({ one: attachments.id }).from(attachments).where(eq(attachments.messageId, messages.id))),
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messages.id))
    for (const m of waiting) await outbox.relay(conversationId, m.id)
  }
  const handleOf = (from: { username?: string; first_name: string }) =>
    from.username ? `@${from.username}` : from.first_name
  /**
   * Answers a button press. Telegram refuses this for a press it delivered late ("query is too
   * old"), e.g. while Chadder restarted. The answer is only a toast, so that must not stop the
   * rest of the action (the operator would own the chat without getting it in private).
   */
  const answer = async (ctx: Context, options: Parameters<Context['answerCallbackQuery']>[0] = {}) => {
    try {
      await ctx.answerCallbackQuery(options)
    } catch (err) {
      const code = (err as { error_code?: number }).error_code
      console.error(JSON.stringify({ level: 40, msg: 'button answer refused', code }))
    }
  }
  const alert = (ctx: Context, text: string) => answer(ctx, { text, show_alert: true })

  /** Best effort: editing can fail (message too old, no message on the button) and that is fine. */
  const tryTo = async (action: () => Promise<unknown>) => {
    try {
      await action()
    } catch {
      // ignore
    }
  }

  /**
   * The bot cannot write to someone who never opened a private chat with it. Telegram lets a
   * button press open the bot's chat directly, where the person only has to press Start.
   */
  const askToStart = async (ctx: Context) => {
    const username = bot.botInfo.username
    if (username) await answer(ctx, { url: `https://t.me/${username}?start=team` })
    else await alert(ctx, texts.startBotFirst)
  }

  const isAdmin = async (groupId: number, userId: number) => {
    try {
      const m = await bot.api.getChatMember(groupId, userId)
      return m.status === 'creator' || m.status === 'administrator'
    } catch {
      return false
    }
  }

  /**
   * A private message; returns its id, or undefined if Telegram refused it. With a conversation,
   * a reply to it is routed there (FR-15).
   */
  const sendPrivately = async (
    chatId: number,
    text: string,
    extra: Parameters<typeof bot.api.sendMessage>[2] = {},
    conversationId?: string,
  ): Promise<number | undefined> => {
    try {
      const sent = await bot.api.sendMessage(chatId, text, extra)
      if (conversationId) await rememberDm(db, chatId, sent.message_id, conversationId)
      return sent.message_id
    } catch (err) {
      // Usually the person blocked the bot. Log Telegram's reason, never the text.
      const e = err as { error_code?: number; description?: string }
      console.error(
        JSON.stringify({ level: 40, msg: 'private message not sent', code: e.error_code, reason: e.description?.slice(0, 120) }),
      )
      return undefined
    }
  }

  /** A private message that also brings the operator's buttons up to date (FR-15). */
  const sendWithChats = async (chatId: number, operatorId: string, text: string, view?: View, conversationId?: string) =>
    sendPrivately(chatId, text, { reply_markup: await chatKeyboard(db, operatorId, view) }, conversationId)

  // --- Operator → visitor (FR-15, FR-16) ---------------------------------------------

  /**
   * The message has no clear target: explain why, or keep it and ask "Which chat is this for?"
   * with a button per open chat. The button sends this very message (FR-15).
   */
  const notSent = async (
    tgChatId: number,
    me: { id: string },
    target: Exclude<TargetResult, { ok: true }>,
    message: Omit<Parameters<typeof savePending>[1], 'operatorId'>,
  ) => {
    if (target.reason === 'not_yours') return void (await sendPrivately(tgChatId, await whyNotSent(target.number, me)))
    if (target.reason === 'no_chats') return void (await sendPrivately(tgChatId, texts.noOpenChats))
    const pending = await savePending(db, { operatorId: me.id, ...message })
    const chats = await myOpenChats(db, me.id)
    await sendPrivately(tgChatId, texts.whichChat, {
      reply_markup: {
        inline_keyboard: chats.map((c) => [
          { text: `#${c.number} · ${c.visitorName}`, callback_data: `send:${pending.id}:${c.number}` },
        ]),
      },
    })
  }

  /** Saves and delivers an operator's text; false (and the reason sent) if the chat is no longer theirs. */
  const sendTextAs = async (me: Operator, chat: OpenChat, text: string, tgChatId: number, tgMessageId: number) => {
    const saved = await saveOperatorMessage(db, { conversationId: chat.id, operatorId: me.id, text, tgChatId, tgMessageId })
    if (!saved) {
      await sendPrivately(tgChatId, await whyNotSent(chat.number, me))
      return false
    }
    await live.messageCreated(chat.id, saved.message.id)
    await copyToWatchers(chat.id, chat.number, operatorHandle(me), text)
    return true
  }

  /** FR-16: an operator's photo or file from Telegram, or the text saying why it cannot be sent. */
  const fetchOperatorFile = async (file: OperatorTgFile, tgMessageId: number): Promise<OperatorFile | string> => {
    if (file.size > MAX_ATTACHMENT_BYTES) return texts.fileTooLarge
    let data: Buffer
    try {
      const found = await bot.api.getFile(file.fileId)
      data = await downloadFile(found.file_path!)
    } catch {
      return texts.fileFailed
    }
    if (data.length > MAX_ATTACHMENT_BYTES) return texts.fileTooLarge
    return {
      filename: file.kind === 'photo' ? `photo-${tgMessageId}.jpg` : cleanFilename(file.fileName ?? undefined),
      mimeType: file.kind === 'photo' ? 'image/jpeg' : cleanMimeType(file.mimeType ?? undefined),
      data,
    }
  }

  /** Downloads an operator's file from Telegram, then saves and delivers it like a text. */
  const sendFileAs = async (
    me: Operator,
    chat: OpenChat,
    file: OperatorTgFile,
    caption: string | null,
    tgChatId: number,
    tgMessageId: number,
  ) => {
    const fetched = await fetchOperatorFile(file, tgMessageId)
    if (typeof fetched === 'string') {
      await sendPrivately(tgChatId, fetched)
      return false
    }
    // Checked again here: the download may have taken a while (FR-15).
    const saved = await saveOperatorMessage(db, {
      conversationId: chat.id,
      operatorId: me.id,
      text: caption,
      tgChatId,
      tgMessageId,
      file: fetched,
    })
    if (!saved) {
      await sendPrivately(tgChatId, await whyNotSent(chat.number, me))
      return false
    }
    await live.messageCreated(chat.id, saved.message.id)
    const body = [caption ?? '', `📎 ${saved.filename}`].filter(Boolean).join(' ')
    await copyToWatchers(chat.id, chat.number, operatorHandle(me), body)
    return true
  }

  /** FR-17: the assignee hands the chat back to the team. */
  const releaseAs = async (operatorId: string, conversationId: string) => {
    const released = await releaseConversation(db, conversationId, operatorId)
    if (released) {
      await afterOwnClose(db, operatorId)
      await refreshCard(conversationId)
      await live.assigneeChanged(conversationId)
    }
    return released
  }

  /** The menu under the input field (FR-15): chats, then the chosen chat's actions. */
  const onMenuButton = async (from: { id: number; first_name: string }, operatorId: string, pressed: Pressed) => {
    const chats = await myOpenChats(db, operatorId)
    if (pressed.kind === 'list') {
      if (chats.length === 0) return sendWithChats(from.id, operatorId, texts.noOpenChats)
      return sendWithChats(from.id, operatorId, texts.pickChat, { kind: 'list' })
    }
    const chat = chats.find((c) => c.number === pressed.number)
    if (!chat) return sendWithChats(from.id, operatorId, texts.notYours)
    switch (pressed.kind) {
      case 'chat':
        await setActiveChat(db, operatorId, chat.id)
        return switchTo(from.id, operatorId, chat)
      case 'finish':
        // The actions are for the chat they belong to; make it the active one.
        await setActiveChat(db, operatorId, chat.id)
        return sendWithChats(from.id, operatorId, texts.finishAsk(chat.number, chat.visitorName), {
          kind: 'confirm',
          number: chat.number,
        })
      case 'keep':
        return sendWithChats(from.id, operatorId, texts.kept(chat.number))
      case 'finish_yes': {
        const finished = await finishAsOperator(chat.id, from)
        return sendWithChats(from.id, operatorId, finished ? texts.finishedDm(chat.number) : texts.chatFinished)
      }
      case 'release': {
        const released = await releaseAs(operatorId, chat.id)
        return sendWithChats(from.id, operatorId, released ? texts.released(chat.number) : texts.notYours)
      }
    }
  }
  /** "Now replying to chat #142 · Jane." with the last messages, and the buttons. */
  const switchTo = async (chatId: number, operatorId: string, chat: OpenChat) =>
    sendWithChats(chatId, operatorId, await switchedText(db, chat), undefined, chat.id)
  /** Pressed "Take chat" or "Check chat" on a card of one's own chat: go to it in the private chat. */
  const openOwnChat = async (ctx: Context, operatorId: string, conversationId: string) => {
    const chat = (await myOpenChats(db, operatorId)).find((c) => c.id === conversationId)
    const username = bot.botInfo.username
    if (!chat || !username) return void (await alert(ctx, texts.alreadyYours))
    await setActiveChat(db, operatorId, chat.id)
    await answer(ctx, { url: `https://t.me/${username}?start=chat_${chat.number}` })
    await switchTo(ctx.from!.id, operatorId, chat)
  }

  /** "Which chat is this for?": the operator picked chat #n for a waiting message (FR-15). */
  const sendPendingTo = async (ctx: Context, pendingId: string, number: number) => {
    const me = await findOperator(db, workspaceId, ctx.from!.id)
    const pending = me ? await takePending(db, pendingId, me.id) : undefined
    if (!me || !pending) return void (await alert(ctx, texts.pendingGone))
    const chat = (await myOpenChats(db, me.id)).find((c) => c.number === number)
    if (!chat) {
      await restorePending(db, pending)
      return void (await alert(ctx, await whyNotSent(number, me)))
    }
    await answer(ctx)
    const tgChatId = ctx.from!.id
    const sent = pending.tgFileId
      ? await sendFileAs(
          me,
          chat,
          {
            fileId: pending.tgFileId,
            kind: pending.fileKind === 'photo' ? 'photo' : 'document',
            fileName: pending.fileName,
            mimeType: pending.mimeType,
            size: pending.fileSize ?? 0,
          },
          pending.text,
          tgChatId,
          pending.tgMessageId,
        )
      : await sendTextAs(me, chat, pending.text ?? '', tgChatId, pending.tgMessageId)
    if (!sent) {
      // Not sent after all (the chat changed meanwhile): it keeps waiting for another pick.
      await restorePending(db, pending)
      return
    }
    await tryTo(() => ctx.editMessageText(texts.sentTo(chat.number, chat.visitorName)))
    // Picking a chat is the operator's own choice: it becomes the active one.
    await setActiveChat(db, me.id, chat.id)
    await switchTo(tgChatId, me.id, chat)
  }

  /**
   * FR-39: Take chat on a card in a visitor topic. Whoever presses it becomes an operator, with no
   * need to start the bot, and taking only edits the card: the conversation stays in the topic.
   */
  const takeInTopic = async (
    ctx: Context & { from: { id: number } },
    conversation: { id: string; number: number },
    assignee: Operator | null,
  ) => {
    await registerOperator(db, workspaceId, ctx)
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    if (assignee?.id === me.id) return void (await answer(ctx, { text: texts.tookTopic(conversation.number) }))
    if (assignee) return void (await alert(ctx, texts.alreadyTaken(operatorHandle(assignee))))
    if (!(await takeConversation(db, conversation.id, me.id))) {
      const now = await findConversation(db, workspaceId, conversation.number)
      return void (await alert(ctx, now?.assignee ? texts.alreadyTaken(operatorHandle(now.assignee)) : texts.chatFinished))
    }
    await refreshCard(conversation.id)
    await live.assigneeChanged(conversation.id)
    await answer(ctx, { text: texts.tookTopic(conversation.number) })
  }

  handlers.on('callback_query:data', async (ctx) => {
    const ws = await loadWorkspace()
    if (ws.tgGroupId === null || !(await membership.isMember(ws.tgGroupId, ctx.from.id))) {
      return void (await alert(ctx, texts.notMember))
    }
    const groupId = ws.tgGroupId

    // FR-22: history pages (period and page, no conversation involved).
    const historyMatch = /^history:(today|7d|30d|all):(\d+)$/.exec(ctx.callbackQuery.data)
    if (historyMatch) {
      const page = await historyPage(db, workspaceId, historyMatch[1] as Period, Number(historyMatch[2]))
      let edited = false
      await tryTo(async () => {
        await ctx.editMessageText(page.text, { reply_markup: page.reply_markup })
        edited = true
      })
      if (!edited) await sendPrivately(ctx.from.id, page.text, { reply_markup: page.reply_markup })
      return void (await answer(ctx))
    }

    // FR-15: "Which chat is this for?" — send the waiting message to the chat picked.
    const sendMatch = /^send:([0-9a-f-]{36}):(\d+)$/.exec(ctx.callbackQuery.data)
    if (sendMatch) return void (await sendPendingTo(ctx, sendMatch[1]!, Number(sendMatch[2])))

    const match = /^([a-z_]+):(\d+)(?::(\d+))?$/.exec(ctx.callbackQuery.data)
    if (!match) return void (await answer(ctx))
    const [, action, numberText, extra] = match
    const found = await findConversation(db, workspaceId, Number(numberText))
    if (!found) return void (await alert(ctx, texts.chatNotFound))
    const { conversation, assignee } = found

    switch (action) {
      case 'take': {
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        if (conversation.deliveryMode === 'topics') return void (await takeInTopic(ctx, conversation, assignee))
        const me = await findOperator(db, workspaceId, ctx.from.id)
        if (!me) return void (await askToStart(ctx))
        if (assignee?.id === me.id) return void (await openOwnChat(ctx, me.id, conversation.id))
        if (assignee) return void (await alert(ctx, texts.alreadyTaken(operatorHandle(assignee))))
        const taken = await takeConversation(db, conversation.id, me.id)
        if (!taken) {
          // Someone else won the race (FR-13).
          const now = await findConversation(db, workspaceId, conversation.number)
          return void (await alert(ctx, now?.assignee ? texts.alreadyTaken(operatorHandle(now.assignee)) : texts.chatFinished))
        }
        await refreshCard(conversation.id)
        await live.assigneeChanged(conversation.id)
        await answer(ctx, { text: texts.tookToast(conversation.number) })
        // FR-32: the start of the conversation goes through the queue, with retries.
        await outbox?.taken({ conversationId: conversation.id, operatorId: me.id, kind: 'took' })
        await relayWaitingFiles(conversation.id)
        return
      }

      case 'assign': {
        if (!(await isAdmin(groupId, ctx.from.id))) return void (await alert(ctx, texts.onlyAdminsAssign))
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        if (!(await findOperator(db, workspaceId, ctx.from.id))) return void (await askToStart(ctx))
        const team = await activeOperators(db, workspaceId)
        if (team.length === 0) return void (await alert(ctx, texts.noOperators))
        await sendPrivately(ctx.from.id, texts.assignPick(conversation.number), {
          reply_markup: {
            inline_keyboard: team.map((op) => [
              {
                text: `${op.id === assignee?.id ? '✓ ' : ''}${op.displayName}${op.tgUsername ? ` (@${op.tgUsername})` : ''}`,
                callback_data: `assign_to:${conversation.number}:${op.tgUserId}`,
              },
            ]),
          },
        })
        return void (await answer(ctx, { text: texts.assignListSent }))
      }

      case 'assign_to': {
        if (!(await isAdmin(groupId, ctx.from.id))) return void (await alert(ctx, texts.onlyAdminsAssign))
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        const target = await findOperator(db, workspaceId, Number(extra))
        if (!target || target.leftGroupAt || !(await membership.isMember(groupId, target.tgUserId))) {
          return void (await alert(ctx, texts.operatorGone))
        }
        if (assignee?.id === target.id) return void (await alert(ctx, texts.alreadyAssignedTo(operatorHandle(target))))

        const assigned = await assignConversation(db, conversation.id, target.id, texts.assignedByNote(handleOf(ctx.from)))
        if (!assigned) return void (await alert(ctx, texts.chatFinished))
        await refreshCard(conversation.id)
        await live.assigneeChanged(conversation.id)
        await tryTo(() => ctx.editMessageText(texts.assignDone(conversation.number, operatorHandle(target))))
        await answer(ctx)

        // FR-39: in topics mode the assignment is announced in the topic, which notifies the new
        // assignee; nothing goes to private chats.
        if (conversation.deliveryMode === 'topics') {
          const announcement = texts.assignedInTopic(handleOf(ctx.from), conversation.number, operatorHandle(target))
          await inVisitorTopic({ db, api: bot.api, config, topicsCheck: () => topics }, conversation.id, ({ groupId, threadId }) =>
            bot.api.sendMessage(groupId, announcement, { message_thread_id: threadId }),
          )
          return
        }
        // FR-14, FR-15: the new assignee's messages keep going where they went; "Switch to" is one press.
        // FR-32: through the queue, with retries; files that waited follow it in the same FIFO.
        await outbox?.taken({ conversationId: conversation.id, operatorId: target.id, kind: 'assigned', by: handleOf(ctx.from) })
        await relayWaitingFiles(conversation.id)
        if (assignee) {
          await db
            .update(operators)
            .set({ activeConversationId: null })
            .where(and(eq(operators.id, assignee.id), eq(operators.activeConversationId, conversation.id)))
          await sendWithChats(
            assignee.tgUserId,
            assignee.id,
            texts.reassignedAway(conversation.number, operatorHandle(target)),
            undefined,
            conversation.id,
          )
        }
        return
      }

      case 'release': {
        const me = await findOperator(db, workspaceId, ctx.from.id)
        const released = me ? await releaseAs(me.id, conversation.id) : undefined
        if (!released) return void (await alert(ctx, texts.notYours))
        // FR-39: pressed on the card in the topic; the card shows the new state.
        if (conversation.deliveryMode === 'topics') return void (await answer(ctx, { text: texts.releasedTopic(conversation.number) }))
        await tryTo(() => ctx.editMessageReplyMarkup({ reply_markup: undefined }))
        await answer(ctx, { text: texts.releasedToast })
        await sendWithChats(ctx.from.id, me!.id, texts.released(conversation.number))
        return
      }

      case 'switch': {
        const me = await findOperator(db, workspaceId, ctx.from.id)
        const chat = me ? (await myOpenChats(db, me.id)).find((c) => c.id === conversation.id) : undefined
        if (!me || !chat) return void (await alert(ctx, texts.notYours))
        await setActiveChat(db, me.id, chat.id)
        await tryTo(() => ctx.editMessageReplyMarkup({ reply_markup: undefined }))
        await answer(ctx)
        return void (await switchTo(ctx.from.id, me.id, chat))
      }

      case 'finish': {
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        const finished = await finishAsOperator(conversation.id, ctx.from)
        if (!finished) return void (await alert(ctx, texts.notYours))
        if (conversation.deliveryMode === 'topics') return void (await answer(ctx, { text: texts.finishedTopic(conversation.number) }))
        await tryTo(() => ctx.editMessageReplyMarkup({ reply_markup: undefined }))
        await answer(ctx)
        const me = (await findOperator(db, workspaceId, ctx.from.id))!
        await sendWithChats(ctx.from.id, me.id, texts.finishedDm(conversation.number))
        return
      }

      case 'view': {
        // FR-12: the conversation so far, privately, without taking it.
        if (!(await findOperator(db, workspaceId, ctx.from.id))) return void (await askToStart(ctx))
        await answer(ctx, { text: texts.sentPrivately })
        await sendTranscript(ctx.from.id, conversation.id)
        return
      }

      case 'history_open': {
        await answer(ctx)
        await sendTranscript(ctx.from.id, conversation.id)
        return
      }

      case 'check': {
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        if (!assignee) return void (await alert(ctx, texts.notTakenYet))
        const me = await findOperator(db, workspaceId, ctx.from.id)
        if (!me) return void (await askToStart(ctx))
        if (assignee.id === me.id) return void (await openOwnChat(ctx, me.id, conversation.id))
        if (!(await watch(db, conversation.id, me.id))) {
          return void (await alert(ctx, texts.alreadyWatching(conversation.number)))
        }
        await answer(ctx)
        await sendPrivately(ctx.from.id, texts.watchStarted(conversation.number, operatorHandle(assignee)), {
          reply_markup: {
            inline_keyboard: [[{ text: '🙈 Stop watching', callback_data: `unwatch:${conversation.number}` }]],
          },
        })
        await tryTo(() => sendTranscript(ctx.from.id, conversation.id))
        return
      }

      case 'unwatch': {
        const me = await findOperator(db, workspaceId, ctx.from.id)
        if (!me || !(await unwatch(db, conversation.id, me.id))) return void (await alert(ctx, texts.notWatching))
        await tryTo(() => ctx.editMessageReplyMarkup({ reply_markup: undefined }))
        await answer(ctx)
        await sendPrivately(ctx.from.id, texts.watchStopped(conversation.number))
        return
      }

      default:
        return void (await answer(ctx))
    }
  })

  return { bot, membership, topics }
}

/** Operators are the team members who started the bot (FR-14 uses this list). */
async function registerOperator(db: Db, workspaceId: string, ctx: Context): Promise<void> {
  const from = ctx.from!
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ')
  await db
    .insert(operators)
    .values({ workspaceId, tgUserId: from.id, tgUsername: from.username ?? null, displayName })
    .onConflictDoUpdate({
      target: [operators.workspaceId, operators.tgUserId],
      set: { tgUsername: from.username ?? null, displayName, leftGroupAt: null },
    })
}

async function telegramDownload(token: string, filePath: string): Promise<Buffer> {
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`)
  if (!res.ok) throw new Error(`telegram file download failed: ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}
