// Send queue on pg-boss, in the same PostgreSQL database (no Redis). Outgoing Telegram
// calls go through it so they survive Telegram outages and rate limits (FR-21).
import { sql, type SQL } from 'drizzle-orm'
import { PgBoss } from 'pg-boss'
import type { Db } from './db/client.js'
import type { TakenJob } from './bot/taken-delivery.js'

/** A transaction of ours, so a job can be saved together with the data it is about. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export const CARD_SYNC = 'card-sync'
export const DM_RELAY = 'dm-relay'

export interface CardSyncJob {
  conversationId: string
}

/** A visitor message to relay, a short notice for an operator, or the "You took chat" message (FR-32). */
export type DmRelayJob =
  | { messageId: string }
  | { notice: { chatId: number; text: string; chatButtonsOf?: string; conversationId?: string } }
  | { taken: TakenJob }

export const RETRY = { retryLimit: 20, retryDelay: 2, retryBackoff: true, retryDelayMax: 300 } as const

export async function startQueue(
  databaseUrl: string,
  retry: typeof RETRY | Record<string, unknown> = RETRY,
): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: databaseUrl })
  // Never print connection details or job data; just a short technical line.
  boss.on('error', (e: Error) => console.error(`queue error: ${e.name}`))
  await boss.start()
  // stately: per conversation at most one card job waiting and one running. A burst of
  // messages collapses into one edit, and two workers never post the same card twice.
  await boss.createQueue(CARD_SYNC, { policy: 'stately', ...retry })
  // key_strict_fifo: messages of one conversation reach the operator in the order they were
  // written; a message stuck in retry holds back only its own conversation.
  await boss.createQueue(DM_RELAY, { policy: 'key_strict_fifo', ...retry })
  return boss
}

/** Jobs saved inside the caller's transaction: they exist exactly when the transaction commits. */
export interface TxOutbox {
  card(conversationId: string): Promise<void>
  relay(conversationId: string, messageId: string): Promise<void>
  /** Call after the commit (the inline outbox in tests runs its work then). */
  afterCommit(): Promise<void>
}

/** Everything Chadder sends to Telegram goes through here. */
export interface Outbox {
  /**
   * FR-21: card and relay jobs saved in the same transaction as the visitor message, so a
   * message the widget got 201 for always reaches Telegram.
   */
  inTransaction(tx: Tx): TxOutbox
  /** Post or update the conversation card in the team group (FR-9, FR-11, FR-12). */
  card(conversationId: string): Promise<void>
  /** Deliver a visitor message to the assigned operator's private chat (FR-15). */
  relay(conversationId: string, messageId: string): Promise<void>
  /**
   * Tell an operator something about a conversation (e.g. "Jane ended chat #142"). Goes
   * through the same per-conversation FIFO, so it arrives after the messages before it.
   */
  notify(conversationId: string, chatId: number, text: string, chatButtonsOf?: string): Promise<void>
  /**
   * FR-32: the private message with the start of the conversation for the operator who took or
   * was given it. Same per-conversation FIFO, so it arrives before the messages after it.
   */
  taken(job: Omit<TakenJob, 'since'>): Promise<void>
}

/**
 * pg-boss runs its INSERT through this, inside our transaction. Its SQL uses $1…$n; drizzle
 * gets the same text with the values bound as parameters.
 */
export function txExecutor(tx: Tx) {
  return {
    async executeSql(text: string, values: unknown[] = []) {
      const parts = text.split(/\$(\d+)/)
      const chunks: SQL[] = parts.map((part, i) => (i % 2 === 0 ? sql.raw(part) : sql`${values[Number(part) - 1]}`))
      const result = await tx.execute(sql.join(chunks))
      return { rows: result.rows as unknown[] }
    },
  }
}

export function outbox(boss: PgBoss): Outbox {
  return {
    inTransaction(tx) {
      const db = txExecutor(tx)
      return {
        async card(conversationId) {
          await boss.send(CARD_SYNC, { conversationId } satisfies CardSyncJob, { singletonKey: conversationId, db })
        },
        async relay(conversationId, messageId) {
          await boss.send(DM_RELAY, { messageId } satisfies DmRelayJob, { singletonKey: conversationId, db })
        },
        async afterCommit() {},
      }
    },
    async card(conversationId) {
      // A send refused by the stately policy means a job for this conversation is already
      // waiting and will render the latest state.
      await boss.send(CARD_SYNC, { conversationId } satisfies CardSyncJob, { singletonKey: conversationId })
    },
    async relay(conversationId, messageId) {
      await boss.send(DM_RELAY, { messageId } satisfies DmRelayJob, { singletonKey: conversationId })
    },
    async notify(conversationId, chatId, text, chatButtonsOf) {
      await boss.send(DM_RELAY, { notice: { chatId, text, chatButtonsOf, conversationId } } satisfies DmRelayJob, {
        singletonKey: conversationId,
      })
    },
    async taken(job) {
      await boss.send(DM_RELAY, { taken: { ...job, since: new Date().toISOString() } } satisfies DmRelayJob, {
        singletonKey: job.conversationId,
      })
    },
  }
}
