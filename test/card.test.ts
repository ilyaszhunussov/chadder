import { describe, expect, it } from 'vitest'
import { renderCard, type CardData } from '../src/bot/card.js'

const base: CardData = {
  number: 142,
  status: 'new',
  fields: [
    { label: 'Name', value: 'Jane Doe' },
    { label: 'Company', value: 'Acme Inc.' },
  ],
  pageUrl: 'https://acme.example/pricing?plan=pro',
  firstMessage: 'Hi! I cannot upload my invoice.',
  messageCount: 1,
}

describe('conversation card (FR-9)', () => {
  it('shows the header, the configured fields, the page and the first message', () => {
    const { text } = renderCard(base)
    expect(text).toBe(
      [
        '<b>🆕 New chat! · #142</b>',
        '',
        'Name: Jane Doe',
        'Company: Acme Inc.',
        '🌐 Page: /pricing?plan=pro',
        '',
        '💬 “Hi! I cannot upload my invoice.”',
      ].join('\n'),
    )
  })

  it('has Take chat and Assign buttons, and View chat while nobody has it (FR-10, FR-12)', () => {
    expect(renderCard(base).reply_markup.inline_keyboard).toEqual([
      [
        { text: '✋ Take chat', callback_data: 'take:142' },
        { text: '👥 Assign', callback_data: 'assign:142' },
      ],
      [{ text: '👁 View chat', callback_data: 'view:142' }],
    ])
    const taken = renderCard({ ...base, status: 'taken', assignee: '@ilyas' }).reply_markup.inline_keyboard
    expect(taken.flat().map((b) => b.text)).toEqual(['👀 Check chat', '👥 Assign'])
  })

  it('a new card shows every visitor message as it comes in (FR-12)', () => {
    const card = renderCard({ ...base, messageCount: 3, latestMessages: ['Hi!', 'I cannot upload', 'my invoice'] })
    expect(card.text.split('\n').slice(-3)).toEqual(['💬 “Hi!”', '💬 “I cannot upload”', '💬 “my invoice”'])
  })

  it('with many messages the card shows the last five and how many came before', () => {
    const latest = ['m4', 'm5', 'm6', 'm7', 'm8']
    const card = renderCard({ ...base, messageCount: 8, latestMessages: latest })
    expect(card.text.split('\n').slice(-6)).toEqual(['… 3 earlier messages', ...latest.map((m) => `💬 “${m}”`)])
  })

  it('long messages on a new card are cut at 300 characters each', () => {
    const card = renderCard({ ...base, messageCount: 2, latestMessages: ['a'.repeat(400), 'short'] })
    expect(card.text).toContain(`💬 “${'a'.repeat(299)}…”`)
  })

  it('a taken card keeps only the first message', () => {
    const card = renderCard({ ...base, status: 'taken', assignee: '@ilyas', messageCount: 3, latestMessages: ['b', 'c'] })
    expect(card.text.split('\n').at(-1)).toBe('💬 “Hi! I cannot upload my invoice.”')
    expect(card.text).not.toContain('“c”')
  })

  it('shows a message counter once there is more than one message (FR-12)', () => {
    expect(renderCard(base).text).not.toContain('messages')
    expect(renderCard({ ...base, messageCount: 3 }).text.split('\n')[1]).toBe('💬 3 messages')
  })

  it('cuts the first message at 500 characters', () => {
    const { text } = renderCard({ ...base, firstMessage: 'a'.repeat(800) })
    const quoted = /“(a+)…”/.exec(text)
    expect(quoted?.[1]).toHaveLength(499)
  })

  it('escapes visitor input so it cannot inject Telegram formatting', () => {
    const { text } = renderCard({
      ...base,
      fields: [{ label: 'Name', value: '<b>Boss</b> & co' }],
      firstMessage: '<a href="https://evil.example">click</a>',
    })
    expect(text).toContain('Name: &lt;b&gt;Boss&lt;/b&gt; &amp; co')
    expect(text).toContain('&lt;a href="https://evil.example"&gt;click&lt;/a&gt;')
    expect(text).not.toContain('<a ')
  })

  it('leaves out the page and the quote when they are unknown', () => {
    const { text } = renderCard({ ...base, pageUrl: null, firstMessage: null, fields: [] })
    expect(text).toBe('<b>🆕 New chat! · #142</b>\n')
  })
})

describe('finished cards and links (FR-17, FR-18)', () => {
  it('finished by an operator: who and how long, no buttons', () => {
    const card = renderCard({ ...base, status: 'finished', finishedBy: 'operator', assignee: '@ilyas', durationMinutes: 14.2 })
    expect(card.text.split('\n')[0]).toBe('<b>✅ Chat #142 · Finished by @ilyas · 14 min</b>')
    expect(card.reply_markup).toEqual({ inline_keyboard: [] })
  })

  it('finished by the visitor', () => {
    const card = renderCard({ ...base, status: 'finished', finishedBy: 'visitor', messageCount: 3 })
    expect(card.text.split('\n')[0]).toBe('<b>🔚 Chat #142 · Finished by visitor</b>')
    expect(card.text).not.toContain('3 messages')
  })

  it('long conversations show hours', async () => {
    const { formatDuration } = await import('../src/bot/card.js')
    expect(formatDuration(0.2)).toBe('1 min')
    expect(formatDuration(60)).toBe('1 h')
    expect(formatDuration(125)).toBe('2 h 5 min')
  })

  it('a new conversation links to the previous one (FR-18)', () => {
    expect(renderCard({ ...base, previousNumber: 141 }).text.split('\n')[1]).toBe('↩️ Previous chat: #141')
  })
})

describe('how a taken chat was assigned', () => {
  it('shows the note under the header while taken', () => {
    const card = renderCard({ ...base, status: 'taken', assignee: '@owner', assignmentNote: 'Handed over from @anna (left the group)' })
    expect(card.text.split('\n').slice(0, 2)).toEqual([
      '<b>💬 Chat #142 · Already taken by @owner</b>',
      '↪️ Handed over from @anna (left the group)',
    ])
    expect(renderCard({ ...base, status: 'new', assignmentNote: 'Assigned by @x' }).text).not.toContain('↪️')
  })
})
