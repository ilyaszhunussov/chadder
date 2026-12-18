// Task 27: the send queue respects Telegram's limit of about 20 messages a minute per group
// and honours retry_after (FR-39, contracts: "Topics mode").
import { Bot } from 'grammy'
import { describe, expect, it } from 'vitest'
import { groupSendLimit } from '../src/bot/group-limit.js'
import { BOT_INFO, BOT_TOKEN, FakeTelegram } from './fake-telegram.js'

const GROUP = -101_271

function setup() {
  let clock = 0
  const sentAt: number[] = []
  const tg = new FakeTelegram()
  const bot = new Bot(BOT_TOKEN, { botInfo: BOT_INFO })
  tg.attach(bot)
  // The last transformer installed runs first: the limiter waits, then the call is recorded.
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === 'sendMessage') sentAt.push(clock)
    return prev(method, payload, signal)
  })
  bot.api.config.use(
    groupSendLimit({
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    }),
  )
  return { tg, bot, sentAt, now: () => clock }
}

describe('group send limit', () => {
  it('30 messages in a minute arrive in order, at most 20 in any minute (SC-10)', async () => {
    const { tg, bot, sentAt } = setup()

    await Promise.all(
      Array.from({ length: 30 }, (_, i) => bot.api.sendMessage(GROUP, `Jane: message ${i + 1}`)),
    )

    expect(tg.sent(GROUP)).toEqual(Array.from({ length: 30 }, (_, i) => `Jane: message ${i + 1}`))
    for (const t of sentAt) expect(sentAt.filter((s) => s >= t && s < t + 60_000).length).toBeLessThanOrEqual(20)
    expect(sentAt.at(-1)).toBeGreaterThanOrEqual(60_000)
  })

  it('private chats are not held back', async () => {
    const { bot, now } = setup()
    for (let i = 0; i < 30; i++) await bot.api.sendMessage(2701, `#142 · Jane: ${i}`)
    expect(now()).toBe(0)
  })

  it('waits retry_after when Telegram answers 429, then sends', async () => {
    const { tg, bot, now } = setup()
    tg.refusals.set('sendMessage', { count: 1, error_code: 429, description: 'Too Many Requests: retry after 3', retry_after: 3 })

    await bot.api.sendMessage(GROUP, 'Jane: hello')

    expect(now()).toBe(3000)
    expect(tg.sent(GROUP)).toEqual(['Jane: hello', 'Jane: hello'])
    expect(tg.messages.size).toBe(1)
  })

  it('leaves a long retry_after to the queue retries', async () => {
    const { tg, bot } = setup()
    tg.refusals.set('sendMessage', { count: 1, error_code: 429, description: 'Too Many Requests: retry after 300', retry_after: 300 })

    await expect(bot.api.sendMessage(GROUP, 'Jane: hello')).rejects.toMatchObject({ error_code: 429 })
  })
})
