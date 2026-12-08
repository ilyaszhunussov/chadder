// Send queue on pg-boss, in the same PostgreSQL database (no Redis). Outgoing Telegram
// calls go through it so they survive Telegram outages and rate limits (FR-21).
import { PgBoss } from 'pg-boss'

export const CARD_SYNC = 'card-sync'

export interface CardSyncJob {
  conversationId: string
}

export const RETRY = { retryLimit: 20, retryDelay: 2, retryBackoff: true, retryDelayMax: 300 } as const

export async function startQueue(databaseUrl: string, retry: typeof RETRY | Record<string, unknown> = RETRY): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: databaseUrl })
  // Never print connection details or job data; just a short technical line.
  boss.on('error', (e: Error) => console.error(`queue error: ${e.name}`))
  await boss.start()
  // stately: per conversation at most one job waiting and one running. A burst of
  // messages collapses into one edit, and two workers never post the same card twice.
  await boss.createQueue(CARD_SYNC, { policy: 'stately', ...retry })
  return boss
}

export interface CardQueue {
  enqueue(conversationId: string): Promise<void>
}

export function cardQueue(boss: PgBoss): CardQueue {
  return {
    async enqueue(conversationId) {
      // Retry settings come from the queue; a send refused by the stately policy means a
      // job for this conversation is already waiting and will render the latest state.
      await boss.send(CARD_SYNC, { conversationId } satisfies CardSyncJob, { singletonKey: conversationId })
    },
  }
}
