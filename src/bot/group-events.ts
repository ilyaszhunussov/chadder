// Edge cases in the team group (FR-19, FR-20, SC-8, SC-9).
// - An operator leaves or is removed: their open chats go to the owner or the first admin.
// - The bot is removed: nothing is lost (everything is in the database); when it comes
//   back it says so and reposts the cards of open conversations.
import { and, asc, eq, ne } from 'drizzle-orm'
import type { Api } from 'grammy'
import type { ChatMember } from 'grammy/types'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { conversations, operators, watchers, workspaces } from '../db/schema.js'
import type { Outbox } from '../queue.js'
import type { Live } from '../widget/live.js'
import { assignConversation, findOperator } from './assignment.js'
import type { MembershipChecker } from './membership.js'
import { operatorHandle } from './operators.js'
import { takenMessage } from './taken-message.js'
import { chatKeyboard } from './chat-keyboard.js'
import { myOpenChats, rememberDm } from './operator-messages.js'
import { texts } from './texts.js'

export function isInChat(member: ChatMember): boolean {
  return (
    member.status === 'creator' ||
    member.status === 'administrator' ||
    member.status === 'member' ||
    (member.status === 'restricted' && member.is_member)
  )
}

export interface GroupEventDeps {
  db: Db
  api: Api
  config: Config
  workspaceId: string
  membership: MembershipChecker
  outbox?: Outbox
  live?: Live
}

/** The owner if they are a person, otherwise the first human admin; never the one who left. */
export async function pickSuccessor(api: Api, groupId: number, leftUserId: number) {
  const admins = await api.getChatAdministrators(groupId)
  const humans = admins.filter((a) => !a.user.is_bot && a.user.id !== leftUserId)
  return humans.find((a) => a.status === 'creator')?.user ?? humans[0]?.user
}

/** FR-19 / SC-8: someone left the team group or was removed from it. */
export async function memberLeft(deps: GroupEventDeps, groupId: number, userId: number): Promise<void> {
  const { db, api, config, workspaceId, membership, outbox, live } = deps
  membership.forget(groupId, userId)
  const leaver = await findOperator(db, workspaceId, userId)
  if (!leaver) return

  await db
    .update(operators)
    .set({ leftGroupAt: new Date(), activeConversationId: null })
    .where(eq(operators.id, leaver.id))
  await db.delete(watchers).where(eq(watchers.operatorId, leaver.id))

  const open = await db
    .select({ id: conversations.id, number: conversations.number })
    .from(conversations)
    .where(and(eq(conversations.assigneeId, leaver.id), ne(conversations.status, 'finished')))
    .orderBy(asc(conversations.number))
  if (open.length === 0) return

  const successorUser = await pickSuccessor(api, groupId, userId).catch(() => undefined)
  if (!successorUser) {
    // No human admin to hand the chats to: back to the shared pool, visible on the cards.
    for (const c of open) {
      await db
        .update(conversations)
        .set({ status: 'new', assigneeId: null, assignmentNote: null })
        .where(eq(conversations.id, c.id))
      await outbox?.card(c.id)
      await live?.assigneeChanged(c.id)
    }
    await api.sendMessage(groupId, texts.leftReleased(operatorHandle(leaver), open.length)).catch(() => undefined)
    return
  }

  // The successor may never have started the bot; make sure they exist as an operator.
  const displayName = [successorUser.first_name, successorUser.last_name].filter(Boolean).join(' ')
  const [successor] = await db
    .insert(operators)
    .values({ workspaceId, tgUserId: successorUser.id, tgUsername: successorUser.username ?? null, displayName })
    .onConflictDoUpdate({
      target: [operators.workspaceId, operators.tgUserId],
      set: { tgUsername: successorUser.username ?? null, displayName, leftGroupAt: null },
    })
    .returning()

  for (const c of open) {
    await assignConversation(db, c.id, successor!.id, texts.handedOverNote(operatorHandle(leaver)))
    await outbox?.card(c.id)
    await live?.assigneeChanged(c.id)
    const dm = await takenMessage(db, config, c.id, texts.inheritedDmIntro(operatorHandle(leaver), c.number), {
      withSwitch: true,
    })
    await api
      .sendMessage(successor!.tgUserId, dm.text, { parse_mode: 'HTML', reply_markup: dm.reply_markup })
      .then((sent) => rememberDm(db, successor!.tgUserId, sent.message_id, c.id))
      .catch(() => undefined) // they may never have started the bot; the card still shows the owner
  }
  // A handover does not change where the successor's messages go (FR-15); show the chat buttons.
  const mine = await myOpenChats(db, successor!.id)
  const active = mine.find((c) => c.id === successor!.activeConversationId)
  const last = open.at(-1)!.number
  await api
    .sendMessage(successor!.tgUserId, active ? texts.assignedKeepActive(last, active.number) : texts.assignedPick(last), {
      reply_markup: await chatKeyboard(db, successor!.id),
    })
    .catch(() => undefined)
  await api
    .sendMessage(groupId, texts.leftReassigned(operatorHandle(leaver), open.length, operatorHandle(successor!)))
    .catch(() => undefined)
}

/** Someone (re)joined the group: they can take chats again. */
export async function memberJoined(deps: GroupEventDeps, groupId: number, userId: number): Promise<void> {
  deps.membership.forget(groupId, userId)
  await deps.db
    .update(operators)
    .set({ leftGroupAt: null })
    .where(and(eq(operators.workspaceId, deps.workspaceId), eq(operators.tgUserId, userId)))
}

/** FR-20 / SC-9: the bot was removed from the team group. Nothing is deleted. */
export async function botRemoved(deps: GroupEventDeps): Promise<void> {
  await deps.db.update(workspaces).set({ botInGroup: false }).where(eq(workspaces.id, deps.workspaceId))
}

/** FR-20 / SC-9: the bot is back. Post a summary and repost the cards of open conversations. */
export async function botReturned(deps: GroupEventDeps, groupId: number): Promise<void> {
  const { db, api, workspaceId, outbox } = deps
  await db.update(workspaces).set({ botInGroup: true }).where(eq(workspaces.id, workspaceId))

  const open = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.workspaceId, workspaceId), ne(conversations.status, 'finished')))
    .orderBy(asc(conversations.number))

  await api.sendMessage(groupId, texts.botBack(open.length))
  for (const c of open) {
    // Post a fresh card below the summary instead of editing one far up the chat.
    await db.update(conversations).set({ tgCardMessageId: null }).where(eq(conversations.id, c.id))
    await outbox?.card(c.id)
  }
}
