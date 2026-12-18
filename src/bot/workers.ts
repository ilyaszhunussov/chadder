// Queue workers for everything the bot sends (FR-9, FR-11, FR-12, FR-15, FR-21).
import type { PgBoss } from 'pg-boss'
import { CARD_SYNC, DM_RELAY, type CardSyncJob, type DmRelayJob } from '../queue.js'
import { syncCard, type CardSyncDeps } from './card-sync.js'
import { relayVisitorMessage } from './relay.js'
import { sendNotice } from './chat-keyboard.js'
import { deliverTaken, type DeliveryDeps } from './taken-delivery.js'

const FAST = { pollingIntervalSeconds: 0.5, batchSize: 1 }

export async function startWorkers(boss: PgBoss, deps: CardSyncDeps & DeliveryDeps): Promise<void> {
  // deps.topicsCheck (FR-37) is told about refused topic calls in both workers.
  // A thrown error marks the job failed and pg-boss retries it with backoff.
  await boss.work<CardSyncJob>(CARD_SYNC, FAST, async ([job]) => syncCard(deps, job!.data.conversationId))
  await boss.work<DmRelayJob>(DM_RELAY, FAST, async ([job]) => {
    const data = job!.data
    if ('notice' in data) {
      await sendNotice(deps.db, deps.api, data.notice)
      return 'sent'
    }
    if ('taken' in data) return deliverTaken(deps, data.taken)
    return relayVisitorMessage(deps, data.messageId)
  })
}
