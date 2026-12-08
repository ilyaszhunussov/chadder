// Queue worker that keeps conversation cards in sync (FR-9, FR-11, FR-12, FR-21).
import type { PgBoss } from 'pg-boss'
import { CARD_SYNC, type CardSyncJob } from '../queue.js'
import { syncCard, type CardSyncDeps } from './card-sync.js'

export async function startCardWorker(boss: PgBoss, deps: CardSyncDeps): Promise<string> {
  return boss.work<CardSyncJob>(CARD_SYNC, { pollingIntervalSeconds: 0.5, batchSize: 1 }, async ([job]) => {
    // A thrown error marks the job failed and pg-boss retries it with backoff.
    return syncCard(deps, job!.data.conversationId)
  })
}
