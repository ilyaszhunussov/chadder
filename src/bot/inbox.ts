// FR-30: updates from Telegram are saved before the webhook answers and handled from the
// database, so nothing is lost and nothing is handled twice:
// - receive(): saves the update by (bot, update_id); a repeat is recognised and ignored;
//   when it cannot be saved the webhook answers 500 and Telegram sends it again;
// - process(): claims the update (a row lock with a lease), runs the bot on it, marks it handled;
//   a failure schedules a retry with backoff; after the last attempt the operator is told;
// - processDue(): the sweeper that retries what failed or was cut off (a restart mid-way).
// The webhook waits for the handling only up to a budget, then answers anyway: Telegram resends
// an update it got no answer to within its timeout, which used to duplicate slow ones.
import { and, asc, eq, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Api } from 'grammy'
import type { Update } from 'grammy/types'
import type { Db } from '../db/client.js'
import { telegramUpdates } from '../db/schema.js'
import { texts } from './texts.js'

export interface InboxOptions {
  db: Db
  botId: number
  /** Runs the bot on one update; throws when the handling should be retried. */
  handle: (update: Update) => Promise<void>
  /** To tell an operator their message was not handled. */
  api: () => Api
  /** How long the webhook waits for the handling before answering Telegram. */
  budgetMs?: number
  maxAttempts?: number
}

const LEASE_MS = 2 * 60_000
const KEEP_DAYS = 7

/** 5 s, 10 s, 20 s … up to 2 minutes: 8 attempts take about 6 minutes. */
export function retryDelayMs(attempt: number) {
  return Math.min(5_000 * 2 ** (attempt - 1), 120_000)
}

export class TelegramInbox {
  readonly budgetMs: number
  readonly maxAttempts: number
  private readonly inFlight = new Set<Promise<void>>()

  constructor(private readonly options: InboxOptions) {
    this.budgetMs = options.budgetMs ?? 8_000
    this.maxAttempts = options.maxAttempts ?? 8
  }

  /** Saves an update; false when it was already saved (a repeat). Throws when it cannot be saved. */
  async receive(update: Update): Promise<boolean> {
    const saved = await this.options.db
      .insert(telegramUpdates)
      .values({ botId: this.options.botId, updateId: update.update_id, payload: update })
      .onConflictDoNothing()
      .returning({ updateId: telegramUpdates.updateId })
    return saved.length > 0
  }

  /** Handles a saved update unless it is handled already or being handled right now. */
  process(updateId: number): Promise<void> {
    const run = this.run(updateId).finally(() => this.inFlight.delete(run))
    this.inFlight.add(run)
    return run
  }

  /** Waits for the handling, but no longer than the budget. */
  async processWithin(updateId: number) {
    let timer: NodeJS.Timeout | undefined
    const budget = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.budgetMs)))
    await Promise.race([this.process(updateId).catch(() => undefined), budget])
    clearTimeout(timer)
  }

  /** Retries everything that is due, oldest first; returns how many were tried. */
  async processDue(): Promise<number> {
    const due = await this.options.db
      .select({ updateId: telegramUpdates.updateId })
      .from(telegramUpdates)
      .where(
        and(
          eq(telegramUpdates.botId, this.options.botId),
          isNull(telegramUpdates.handledAt),
          lte(telegramUpdates.nextAttemptAt, sql`now()`),
          or(isNull(telegramUpdates.lockedUntil), lt(telegramUpdates.lockedUntil, sql`now()`)),
        ),
      )
      .orderBy(asc(telegramUpdates.updateId))
      .limit(100)
    for (const { updateId } of due) await this.process(updateId)
    return due.length
  }

  /** Forgets handled updates after 7 days. */
  async cleanup() {
    await this.options.db
      .delete(telegramUpdates)
      .where(lt(telegramUpdates.receivedAt, sql`now() - make_interval(days => ${KEEP_DAYS})`))
  }

  /** Waits for handlings still running (shutdown, tests). */
  async idle() {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight])
  }

  /** Retries due updates every few seconds until stopped. */
  start(everyMs = 5_000): () => void {
    let running = false
    let ticks = 0
    const timer = setInterval(async () => {
      if (running) return
      running = true
      try {
        await this.processDue()
        if (++ticks % 720 === 0) await this.cleanup() // about once an hour
      } catch {
        // The database may be down; the next tick tries again.
      } finally {
        running = false
      }
    }, everyMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  private async run(updateId: number) {
    const { db, botId } = this.options
    const [claimed] = await db
      .update(telegramUpdates)
      .set({
        attempts: sql`${telegramUpdates.attempts} + 1`,
        lockedUntil: sql`now() + make_interval(secs => ${LEASE_MS / 1000})`,
      })
      .where(
        and(
          eq(telegramUpdates.botId, botId),
          eq(telegramUpdates.updateId, updateId),
          isNull(telegramUpdates.handledAt),
          or(isNull(telegramUpdates.lockedUntil), lt(telegramUpdates.lockedUntil, sql`now()`)),
        ),
      )
      .returning({ payload: telegramUpdates.payload, attempts: telegramUpdates.attempts })
    if (!claimed) return

    const update = claimed.payload as Update
    const key = and(eq(telegramUpdates.botId, botId), eq(telegramUpdates.updateId, updateId))
    try {
      await this.options.handle(update)
      await db
        .update(telegramUpdates)
        .set({ handledAt: sql`now()`, payload: null, lockedUntil: null })
        .where(key)
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError'
      console.error(
        JSON.stringify({ level: 50, msg: 'telegram update failed', err: name, updateId, attempt: claimed.attempts }),
      )
      if (claimed.attempts < this.maxAttempts) {
        // If the database itself is down this fails too; the lease then runs out and the sweeper retries.
        await db
          .update(telegramUpdates)
          .set({
            lockedUntil: null,
            nextAttemptAt: sql`now() + make_interval(secs => ${retryDelayMs(claimed.attempts) / 1000})`,
          })
          .where(key)
          .catch(() => undefined)
        return
      }
      await db
        .update(telegramUpdates)
        .set({ handledAt: sql`now()`, failed: true, payload: null, lockedUntil: null })
        .where(key)
        .catch(() => undefined)
      await this.giveUp(update)
    }
  }

  /** The last attempt failed: an operator who wrote in the private chat is told to send it again. */
  private async giveUp(update: Update) {
    const message = update.message
    if (message?.chat.type !== 'private') return
    await this.options
      .api()
      .sendMessage(message.chat.id, texts.messageNotHandled, { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } })
      .catch(() => undefined)
  }
}
