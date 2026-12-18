// FR-37: topics mode needs topics turned on in the team group and the "Manage topics" admin
// right for the bot. Until both are there, new conversations start in private-chat mode and
// the group gets a warning in General, at most once an hour.
//
// The state lives in this process only: after a restart the check runs again at startup, and
// the hourly warning may come sooner than an hour after the previous one.
import { GrammyError, type Api } from 'grammy'
import { eq } from 'drizzle-orm'
import type { Config, DeliveryMode } from '../config.js'
import type { Db } from '../db/client.js'
import { workspaces } from '../db/schema.js'
import { texts } from './texts.js'

export const WARNING_INTERVAL_MS = 60 * 60 * 1000
/** While topics are unavailable, a new conversation checks again at most this often. */
export const RECHECK_INTERVAL_MS = 60 * 1000

export type TopicsTrigger = 'startup' | 'setup' | 'refused' | 'bot_rights' | 'group_migrated' | 'new_conversation'

/** Why topics mode cannot be used right now. */
export type TopicsProblem =
  | 'no_group' // /setup has not been done yet
  | 'bot_not_in_group'
  | 'topics_off' // topics are not turned on in the group
  | 'no_manage_topics' // the bot is not an admin with the "Manage topics" right
  | 'check_failed' // Telegram could not be asked (outage, network)

/** A log line: the reason and ids only, never names or the group title (spec: "Data privacy"). */
export interface TopicsLogEntry {
  level: 30 | 40
  msg: 'topics mode available' | 'topics mode unavailable'
  trigger: TopicsTrigger
  reason?: TopicsProblem
}

export interface TopicsCheckOptions {
  api: Api
  db: Db
  config: Config
  workspaceId: string
  /** The bot's own Telegram user id; read when checking, since it is known only after getMe. */
  botId: () => number
  now?: () => number
  log?: (entry: TopicsLogEntry) => void
}

const defaultLog = (entry: TopicsLogEntry) => console.log(JSON.stringify(entry))

export class TopicsCheck {
  private ok = false
  private lastWarningAt: number | undefined
  private lastRecheckAt: number | undefined
  private running: Promise<boolean> | undefined
  private readonly now: () => number
  private readonly log: (entry: TopicsLogEntry) => void

  constructor(private readonly options: TopicsCheckOptions) {
    this.now = options.now ?? Date.now
    this.log = options.log ?? defaultLog
  }

  /** Whether new conversations start in topics mode right now. */
  get available(): boolean {
    return this.ok
  }

  /**
   * FR-36, FR-37: the mode a conversation starts in. In topics mode while topics are unavailable,
   * this starts a check in the background (at most once a minute), so a fix is noticed without a
   * restart; the conversation being created stays in private-chat mode.
   */
  modeForNewConversation(): DeliveryMode {
    if (this.options.config.telegram.mode !== 'topics') return 'dm'
    if (this.ok) return 'topics'
    const now = this.now()
    if (this.lastRecheckAt === undefined || now - this.lastRecheckAt >= RECHECK_INTERVAL_MS) {
      this.lastRecheckAt = now
      void this.check('new_conversation')
    }
    return 'dm'
  }

  /** Telegram refused a topic call (task 27): topics may have been turned off or the right taken away. */
  refused(): Promise<boolean> {
    return this.check('refused')
  }

  /** The bot left or was removed from the group: nothing can be posted there, so no warning either. */
  botLeft(): void {
    if (this.options.config.telegram.mode !== 'topics') return
    this.ok = false
    this.log({ level: 40, msg: 'topics mode unavailable', trigger: 'bot_rights', reason: 'bot_not_in_group' })
  }

  /** Waits for a check running in the background; used by tests. */
  async idle(): Promise<void> {
    await this.running
  }

  /** Asks Telegram whether topics mode can work; concurrent calls share one check. Never throws. */
  check(trigger: TopicsTrigger): Promise<boolean> {
    if (this.options.config.telegram.mode !== 'topics') return Promise.resolve(false)
    this.running ??= this.run(trigger).finally(() => (this.running = undefined))
    return this.running
  }

  private async run(trigger: TopicsTrigger): Promise<boolean> {
    const { db, workspaceId } = this.options
    let groupId: number | null = null
    let problem: TopicsProblem | undefined
    try {
      const [ws] = await db
        .select({ groupId: workspaces.tgGroupId, botInGroup: workspaces.botInGroup })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
      groupId = ws?.groupId ?? null
      if (groupId === null) problem = 'no_group'
      else if (!ws!.botInGroup) problem = 'bot_not_in_group'
      else problem = await this.problemIn(groupId)
    } catch {
      problem = 'check_failed'
    }

    if (!problem) {
      if (!this.ok) this.log({ level: 30, msg: 'topics mode available', trigger })
      this.ok = true
      return true
    }
    // An outage says nothing about the group: keep what we knew, and do not warn about it.
    if (problem !== 'check_failed') this.ok = false
    this.log({ level: 40, msg: 'topics mode unavailable', trigger, reason: problem })
    if ((problem === 'topics_off' || problem === 'no_manage_topics') && groupId !== null) await this.warn(groupId)
    return this.ok
  }

  private async problemIn(groupId: number): Promise<TopicsProblem | undefined> {
    const { api, botId } = this.options
    try {
      const chat = await api.getChat(groupId)
      if (!('is_forum' in chat) || chat.is_forum !== true) return 'topics_off'
      const me = await api.getChatMember(groupId, botId())
      if (me.status !== 'administrator' || me.can_manage_topics !== true) return 'no_manage_topics'
      return undefined
    } catch (e) {
      // 400/403: the group is gone or the bot is no longer in it; anything else is an outage.
      if (e instanceof GrammyError && (e.error_code === 400 || e.error_code === 403)) return 'bot_not_in_group'
      return 'check_failed'
    }
  }

  /** The warning from "Topics mode" in General, at most once an hour. */
  private async warn(groupId: number): Promise<void> {
    const now = this.now()
    if (this.lastWarningAt !== undefined && now - this.lastWarningAt < WARNING_INTERVAL_MS) return
    this.lastWarningAt = now
    // No message_thread_id: General. A failed warning is not retried before the next hour.
    await this.options.api.sendMessage(groupId, texts.topicsUnavailable).catch(() => undefined)
  }
}
