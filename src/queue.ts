// Send queue on pg-boss, in the same PostgreSQL database (no Redis). Outgoing Telegram
// calls go through it so they survive Telegram outages and rate limits (FR-21).
import { PgBoss } from 'pg-boss'

export const CARD_SYNC = 'card-sync'
export const DM_RELAY = 'dm-relay'

export interface CardSyncJob {
  conversationId: string
}

export interface DmRelayJob {
  messageId: string
}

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

/** Everything Chadder sends to Telegram goes through here. */
export interface Outbox {
  /** Post or update the conversation card in the team group (FR-9, FR-11, FR-12). */
  card(conversationId: string): Promise<void>
  /** Deliver a visitor message to the assigned operator's private chat (FR-15). */
  relay(conversationId: string, messageId: string): Promise<void>
}

export function outbox(boss: PgBoss): Outbox {
  return {
    async card(conversationId) {
      // A send refused by the stately policy means a job for this conversation is already
      // waiting and will render the latest state.
      await boss.send(CARD_SYNC, { conversationId } satisfies CardSyncJob, { singletonKey: conversationId })
    },
    async relay(conversationId, messageId) {
      await boss.send(DM_RELAY, { messageId } satisfies DmRelayJob, { singletonKey: conversationId })
    },
  }
}
