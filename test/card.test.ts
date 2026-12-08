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

  it('has Take chat and Assign buttons for the conversation (FR-10)', () => {
    expect(renderCard(base).reply_markup.inline_keyboard).toEqual([
      [
        { text: '✋ Take chat', callback_data: 'take:142' },
        { text: '👥 Assign', callback_data: 'assign:142' },
      ],
    ])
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
