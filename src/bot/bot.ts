// Telegram bot (work plan task 4): binding the team group with /setup, the membership
// check (FR-24) and operator registration on /start. Runs in webhook mode.
import { createHmac } from 'node:crypto'
import { Bot, type Context } from 'grammy'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { operators, workspaces } from '../db/schema.js'
import { MembershipChecker } from './membership.js'
import { texts } from './texts.js'

export const WEBHOOK_PATH = '/api/telegram/webhook'
export const ALLOWED_UPDATES = ['message', 'callback_query', 'chat_member', 'my_chat_member'] as const

export interface CreateBotOptions {
  token: string
  setupCode: string
  db: Db
  workspaceId: string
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

export function createBot({ token, setupCode, db, workspaceId, botInfo }: CreateBotOptions): ChadderBot {
  const bot = new Bot(token, botInfo ? { botInfo } : {})
  const membership = new MembershipChecker(bot.api)

  const loadWorkspace = async () => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
    return ws!
  }

  // --- Team group ---------------------------------------------------------------

  bot.chatType(['group', 'supergroup']).command('setup', async (ctx) => {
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
  bot.on('message:migrate_to_chat_id', async (ctx) => {
    await db
      .update(workspaces)
      .set({ tgGroupId: ctx.message.migrate_to_chat_id })
      .where(eq(workspaces.tgGroupId, ctx.chat.id))
  })

  // --- Private chats: members only (FR-24) ---------------------------------------

  const privateChat = bot.chatType('private')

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
  privateChat.on('message', (ctx) => ctx.reply(texts.nothingToReply))

  // --- Button presses: members only (FR-24) --------------------------------------

  bot.on('callback_query', async (ctx) => {
    const ws = await loadWorkspace()
    const allowed = ws.tgGroupId !== null && (await membership.isMember(ws.tgGroupId, ctx.from.id))
    // Buttons arrive in later tasks; for now only the membership gate exists.
    await ctx.answerCallbackQuery(allowed ? {} : { text: texts.notMember, show_alert: true })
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
