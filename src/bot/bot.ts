// Telegram bot (work plan task 4): binding the team group with /setup, the membership
// check (FR-24) and operator registration on /start. Runs in webhook mode.
import { createHmac } from 'node:crypto'
import { Bot, BotError, type Context } from 'grammy'
import { eq } from 'drizzle-orm'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { operators, workspaces } from '../db/schema.js'
import type { Outbox } from '../queue.js'
import {
  activeOperators,
  assignConversation,
  findConversation,
  findOperator,
  releaseConversation,
  takeConversation,
} from './assignment.js'
import { MembershipChecker } from './membership.js'
import { operatorHandle } from './operators.js'
import {
  addOperatorMessage,
  conversationNumberIn,
  myOpenChats,
  resolveTarget,
  setActiveChat,
} from './operator-messages.js'
import { takenMessage } from './taken-message.js'
import { texts } from './texts.js'

export const WEBHOOK_PATH = '/api/telegram/webhook'
export const ALLOWED_UPDATES = ['message', 'callback_query', 'chat_member', 'my_chat_member'] as const

export interface CreateBotOptions {
  token: string
  setupCode: string
  db: Db
  config: Config
  workspaceId: string
  /** Sends cards and relayed messages to Telegram. */
  outbox?: Outbox
  /** Skips the getMe call; used by tests. */
  botInfo?: NonNullable<NonNullable<ConstructorParameters<typeof Bot>[1]>['botInfo']>
}

export interface ChadderBot {
  bot: Bot
  membership: MembershipChecker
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
  botInfo,
}: CreateBotOptions): ChadderBot {
  const bot = new Bot(token, botInfo ? { botInfo } : {})
  const membership = new MembershipChecker(bot.api)

  // An unhandled error must not fail the webhook: Telegram would resend the same update forever.
  // (bot.catch only covers polling; webhooks need an error boundary.) Log the error type and
  // update id only, never message content.
  const handlers = bot.errorBoundary((err: BotError) => {
    const name = err.error instanceof Error ? err.error.name : 'UnknownError'
    console.error(JSON.stringify({ level: 50, msg: 'bot handler failed', err: name, updateId: err.ctx.update.update_id }))
  })

  const loadWorkspace = async () => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    return ws!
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
    if (ws.tgGroupId === ctx.chat.id) return void (await ctx.reply(texts.setupAlreadyHere))

    await db
      .update(workspaces)
      .set({ tgGroupId: ctx.chat.id, botInGroup: true })
      .where(eq(workspaces.id, workspaceId))
    await ctx.reply(texts.setupDone(ws.publicKey))
  })

  // A group becomes a supergroup (for example when a bot is made admin) and gets a new id.
  handlers.on('message:migrate_to_chat_id', async (ctx) => {
    await db
      .update(workspaces)
      .set({ tgGroupId: ctx.message.migrate_to_chat_id })
      .where(eq(workspaces.tgGroupId, ctx.chat.id))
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

  privateChat.command('start', (ctx) => ctx.reply(texts.welcome(ctx.from.first_name)))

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
      return void (await ctx.reply(texts.switched(chat.number, chat.visitorName)))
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

  // FR-15: what an operator writes goes to the visitor of the chosen conversation.
  privateChat.on('message:text', async (ctx) => {
    if (ctx.message.text.startsWith('/')) return void (await ctx.reply(texts.nothingToReply))
    const me = (await findOperator(db, workspaceId, ctx.from.id))!
    const replied = conversationNumberIn(ctx.message.reply_to_message?.text)
    const target = await resolveTarget(db, me, replied)
    if (!target.ok) {
      if (target.reason === 'not_yours' && replied !== undefined) {
        return void (await ctx.reply(texts.notYourChatToReply(replied)))
      }
      const open = await myOpenChats(db, me.id)
      return void (await ctx.reply(open.length === 0 ? texts.noOpenChats : texts.noActiveChat))
    }
    await addOperatorMessage(db, {
      conversationId: target.chat.id,
      operatorId: me.id,
      text: ctx.message.text,
      tgMessageId: ctx.message.message_id,
    })
  })

  // Photos and files: second part of task 7 (FR-16).
  privateChat.on('message', (ctx) => ctx.reply(texts.attachmentsLater))

  // --- Button presses: members only (FR-24) --------------------------------------

  const refreshCard = (conversationId: string) => outbox?.card(conversationId)
  const handleOf = (from: { username?: string; first_name: string }) =>
    from.username ? `@${from.username}` : from.first_name
  const alert = (ctx: Context, text: string) =>
    ctx.answerCallbackQuery({ text, show_alert: true })

  /** Best effort: editing can fail (message too old, no message on the button) and that is fine. */
  const tryTo = async (action: () => Promise<unknown>) => {
    try {
      await action()
    } catch {
      // ignore
    }
  }

  const isAdmin = async (groupId: number, userId: number) => {
    try {
      const m = await bot.api.getChatMember(groupId, userId)
      return m.status === 'creator' || m.status === 'administrator'
    } catch {
      return false
    }
  }

  const sendPrivately = async (chatId: number, text: string, extra: Parameters<typeof bot.api.sendMessage>[2] = {}) => {
    try {
      await bot.api.sendMessage(chatId, text, extra)
    } catch {
      // The person blocked the bot; nothing else to do here.
    }
  }

  handlers.on('callback_query:data', async (ctx) => {
    const ws = await loadWorkspace()
    if (ws.tgGroupId === null || !(await membership.isMember(ws.tgGroupId, ctx.from.id))) {
      return void (await alert(ctx, texts.notMember))
    }
    const groupId = ws.tgGroupId

    const match = /^([a-z_]+):(\d+)(?::(\d+))?$/.exec(ctx.callbackQuery.data)
    if (!match) return void (await ctx.answerCallbackQuery())
    const [, action, numberText, extra] = match
    const found = await findConversation(db, workspaceId, Number(numberText))
    if (!found) return void (await alert(ctx, texts.chatNotFound))
    const { conversation, assignee } = found

    switch (action) {
      case 'take': {
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        const me = await findOperator(db, workspaceId, ctx.from.id)
        if (!me) return void (await alert(ctx, texts.startBotFirst))
        if (assignee) {
          return void (await alert(ctx, assignee.id === me.id ? texts.alreadyYours : texts.alreadyTaken(operatorHandle(assignee))))
        }
        const taken = await takeConversation(db, conversation.id, me.id)
        if (!taken) {
          // Someone else won the race (FR-13).
          const now = await findConversation(db, workspaceId, conversation.number)
          return void (await alert(ctx, now?.assignee ? texts.alreadyTaken(operatorHandle(now.assignee)) : texts.chatFinished))
        }
        await refreshCard(conversation.id)
        await ctx.answerCallbackQuery({ text: texts.tookToast(conversation.number) })
        const dm = await takenMessage(db, config, conversation.id, texts.tookDmIntro(conversation.number))
        await sendPrivately(ctx.from.id, dm.text, { parse_mode: 'HTML', reply_markup: dm.reply_markup })
        return
      }

      case 'assign': {
        if (!(await isAdmin(groupId, ctx.from.id))) return void (await alert(ctx, texts.onlyAdminsAssign))
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        if (!(await findOperator(db, workspaceId, ctx.from.id))) return void (await alert(ctx, texts.startBotFirst))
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
        return void (await ctx.answerCallbackQuery({ text: texts.assignListSent }))
      }

      case 'assign_to': {
        if (!(await isAdmin(groupId, ctx.from.id))) return void (await alert(ctx, texts.onlyAdminsAssign))
        if (conversation.status === 'finished') return void (await alert(ctx, texts.chatFinished))
        const target = await findOperator(db, workspaceId, Number(extra))
        if (!target || target.leftGroupAt || !(await membership.isMember(groupId, target.tgUserId))) {
          return void (await alert(ctx, texts.operatorGone))
        }
        if (assignee?.id === target.id) return void (await alert(ctx, texts.alreadyAssignedTo(operatorHandle(target))))

        const assigned = await assignConversation(db, conversation.id, target.id)
        if (!assigned) return void (await alert(ctx, texts.chatFinished))
        await refreshCard(conversation.id)
        await tryTo(() => ctx.editMessageText(texts.assignDone(conversation.number, operatorHandle(target))))
        await ctx.answerCallbackQuery()

        const dm = await takenMessage(
          db,
          config,
          conversation.id,
          texts.assignedDmIntro(handleOf(ctx.from), conversation.number),
        )
        await sendPrivately(target.tgUserId, dm.text, { parse_mode: 'HTML', reply_markup: dm.reply_markup })
        if (assignee) {
          await db
            .update(operators)
            .set({ activeConversationId: null })
            .where(eq(operators.id, assignee.id))
          await sendPrivately(assignee.tgUserId, texts.reassignedAway(conversation.number, operatorHandle(target)))
        }
        return
      }

      case 'release': {
        const me = await findOperator(db, workspaceId, ctx.from.id)
        const released = me ? await releaseConversation(db, conversation.id, me.id) : undefined
        if (!released) return void (await alert(ctx, texts.notYours))
        await refreshCard(conversation.id)
        await tryTo(() => ctx.editMessageReplyMarkup({ reply_markup: undefined }))
        await ctx.answerCallbackQuery({ text: texts.releasedToast })
        await ctx.reply(texts.released(conversation.number))
        return
      }

      case 'switch': {
        const me = await findOperator(db, workspaceId, ctx.from.id)
        const chat = me ? (await myOpenChats(db, me.id)).find((c) => c.id === conversation.id) : undefined
        if (!me || !chat) return void (await alert(ctx, texts.notYours))
        await setActiveChat(db, me.id, chat.id)
        await tryTo(() => ctx.editMessageText(texts.switched(chat.number, chat.visitorName)))
        return void (await ctx.answerCallbackQuery())
      }

      case 'check': // Check chat: task 9
      case 'finish': // Finish conversation: task 8
        return void (await ctx.answerCallbackQuery({ text: texts.comingSoon, show_alert: true }))

      default:
        return void (await ctx.answerCallbackQuery())
    }
  })

  return { bot, membership }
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
