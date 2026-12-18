// Telegram lets a bot post about 20 messages a minute in one group. In topics mode every
// visitor message goes to the team group (FR-39), so a busy minute would hit that limit.
// This API transformer waits for a free slot before each message to a group, in the order
// the messages were sent, and when Telegram still answers 429 it waits `retry_after` and
// tries again. Private chats are not limited here.
import type { Transformer } from 'grammy'

export const GROUP_MESSAGES_PER_MINUTE = 20
const WINDOW_MS = 60 * 1000
/** A longer wait is left to the send queue's retries, so a worker is not held for minutes. */
const MAX_RETRY_AFTER_S = 60
const MAX_RETRIES = 3

const SENDS = new Set([
  'sendMessage',
  'sendPhoto',
  'sendDocument',
  'sendMediaGroup',
  'sendVideo',
  'sendAudio',
  'sendVoice',
  'sendAnimation',
  'sendSticker',
  'copyMessage',
  'forwardMessage',
])

export interface GroupLimitOptions {
  perMinute?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export function groupSendLimit({
  perMinute = GROUP_MESSAGES_PER_MINUTE,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: GroupLimitOptions = {}): Transformer {
  const sentAt = new Map<number, number[]>()
  const turn = new Map<number, Promise<void>>()

  /** Waits until the group has a free slot; callers get their slots in the order they asked. */
  const slot = (chatId: number): Promise<void> => {
    const previous = turn.get(chatId) ?? Promise.resolve()
    const mine = previous.then(async () => {
      const times = sentAt.get(chatId) ?? []
      for (;;) {
        const recent = times.filter((t) => now() - t < WINDOW_MS)
        times.splice(0, times.length, ...recent)
        if (times.length < perMinute) break
        await sleep(times[0]! + WINDOW_MS - now())
      }
      times.push(now())
      sentAt.set(chatId, times)
    })
    turn.set(chatId, mine)
    return mine
  }

  return async (prev, method, payload, signal) => {
    const chatId = (payload as { chat_id?: unknown } | undefined)?.chat_id
    if (SENDS.has(method) && typeof chatId === 'number' && chatId < 0) await slot(chatId)
    for (let attempt = 0; ; attempt++) {
      const res = await prev(method, payload, signal)
      const retryAfter = !res.ok && res.error_code === 429 ? res.parameters?.retry_after : undefined
      if (retryAfter === undefined || retryAfter > MAX_RETRY_AFTER_S || attempt >= MAX_RETRIES) return res
      await sleep(retryAfter * 1000)
    }
  }
}
