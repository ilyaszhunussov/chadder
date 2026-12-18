// FR-32: the private message an operator gets on taking or being given a conversation goes
// through the send queue like visitor messages. If the operator cannot be reached (they
// blocked the bot, or 10 minutes of failures), the conversation goes back to "New", the card
// shows it, and the team group is told. Visitor messages relayed to an operator who blocked
// the bot are handled the same way.
import { and, eq } from 'drizzle-orm'
import { GrammyError, InputFile, type Api } from 'grammy'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, operators, visitors, workspaces } from '../db/schema.js'
import { visitorFirstName } from '../identity/visitor-name.js'
import type { LiveHub } from '../widget/live.js'
import { releaseConversation } from './assignment.js'
import { operatorHandle } from './operators.js'
import { syncCard } from './card-sync.js'
import { chatKeyboard } from './chat-keyboard.js'
import { myOpenChats, rememberDm } from './operator-messages.js'
import { packTranscript, transcriptText } from './history.js'
import { takenMessage } from './taken-message.js'
import { texts } from './texts.js'

export const UNREACHABLE_AFTER_MS = 10 * 60_000

export interface TakenJob {
  conversationId: string
  operatorId: string
  /** took: pressed Take; assigned: by an admin; inherited: handed over after someone left (FR-19). */
  kind: 'took' | 'assigned' | 'inherited'
  /** The admin who assigned, or the operator who left (their handle). */
  by?: string
  /** When the first attempt was made; after 10 minutes of failures the operator is unreachable. */
  since: string
}

export interface DeliveryDeps {
  db: Db
  api: Api
  config: Config
  live?: LiveHub
  /** FR-37: told when Telegram refuses a topic call. */
  topicsCheck?: () => { refused(): Promise<unknown> } | undefined
}

/** Telegram says this chat will never accept messages from the bot (blocked, deleted, never started). */
export function isPermanentRefusal(err: unknown) {
  return err instanceof GrammyError && err.error_code === 403
}

export async function deliverTaken(deps: DeliveryDeps, job: TakenJob): Promise<'sent' | 'skipped' | 'unreachable'> {
  const { db, api, config } = deps
  const [row] = await db
    .select({ conversation: conversations, operator: operators, visitor: visitors })
    .from(conversations)
    .innerJoin(operators, eq(operators.id, job.operatorId))
    .innerJoin(visitors, eq(conversations.visitorId, visitors.id))
    .where(eq(conversations.id, job.conversationId))
  // Released, reassigned or finished meanwhile: nothing to tell this operator any more.
  if (!row || row.conversation.status !== 'taken' || row.conversation.assigneeId !== job.operatorId) return 'skipped'
  const { conversation, operator, visitor } = row
  const n = conversation.number

  try {
    const intro =
      job.kind === 'took'
        ? texts.tookDmIntro(n)
        : job.kind === 'assigned'
          ? texts.assignedDmIntro(job.by ?? 'An admin', n)
          : texts.inheritedDmIntro(job.by ?? 'A teammate', n)
    // An assigned or handed-over chat does not become active by itself (FR-14, FR-15).
    const dm = await takenMessage(db, config, conversation.id, intro, { withSwitch: job.kind !== 'took' })
    if (dm.transcriptFirst) await sendTranscriptTo(deps, operator.tgUserId, conversation.id)
    const sent = await api.sendMessage(operator.tgUserId, dm.text, { parse_mode: 'HTML', reply_markup: dm.reply_markup })
    await rememberDm(db, operator.tgUserId, sent.message_id, conversation.id)
    const follow =
      job.kind === 'took' ? texts.switched(n, visitorFirstName(visitor.attributes)) : await keepActiveText(db, operator.id, n)
    const second = await api.sendMessage(operator.tgUserId, follow, { reply_markup: await chatKeyboard(db, operator.id) })
    await rememberDm(db, operator.tgUserId, second.message_id, conversation.id)
    return 'sent'
  } catch (err) {
    const expired = Date.now() - new Date(job.since).getTime() >= UNREACHABLE_AFTER_MS
    if (isPermanentRefusal(err) || expired) {
      await markUnreachable(deps, conversation.id, operator.id)
      return 'unreachable'
    }
    throw err // the queue retries with backoff
  }
}

/** FR-23 / FR-33: the conversation as up to five messages, or as a .txt file; replies route to it. */
async function sendTranscriptTo({ db, api }: DeliveryDeps, chatId: number, conversationId: string) {
  const { number, text } = await transcriptText(db, conversationId)
  const packed = packTranscript(number, text)
  if (packed.kind === 'file') {
    const sent = await api.sendDocument(chatId, new InputFile(Buffer.from(packed.text, 'utf8'), packed.filename), {
      caption: texts.historyFileCaption(number),
    })
    await rememberDm(db, chatId, sent.message_id, conversationId)
    return
  }
  for (const chunk of packed.chunks) {
    const sent = await api.sendMessage(chatId, chunk)
    await rememberDm(db, chatId, sent.message_id, conversationId)
  }
}

/** After an assignment or handover: where the operator's messages go now (FR-14, FR-15). */
export async function keepActiveText(db: Db, operatorId: string, number: number) {
  const [me] = await db.select().from(operators).where(eq(operators.id, operatorId))
  const active = (await myOpenChats(db, operatorId)).find((c) => c.id === me?.activeConversationId)
  return active && active.number !== number ? texts.assignedKeepActive(number, active.number) : texts.assignedPick(number)
}

/** FR-32: the conversation goes back to "New" and the group is told why. */
export async function markUnreachable(deps: DeliveryDeps, conversationId: string, operatorId: string) {
  const { db, api, config, live } = deps
  const released = await releaseConversation(db, conversationId, operatorId)
  if (!released) return // someone else changed it meanwhile
  console.error(JSON.stringify({ level: 40, msg: 'assignee unreachable, chat back to new', conversationId }))
  await syncCard({ db, api, config }, conversationId)
  await live?.assigneeChanged(conversationId)
  const [ctx] = await db
    .select({ groupId: workspaces.tgGroupId, botInGroup: workspaces.botInGroup, operator: operators })
    .from(conversations)
    .innerJoin(workspaces, eq(conversations.workspaceId, workspaces.id))
    .innerJoin(operators, and(eq(operators.id, operatorId)))
    .where(eq(conversations.id, conversationId))
  if (ctx?.groupId && ctx.botInGroup) {
    await api
      .sendMessage(ctx.groupId, texts.assigneeUnreachable(operatorHandle(ctx.operator), released.number))
      .catch(() => undefined) // the card already shows "New"
  }
}
