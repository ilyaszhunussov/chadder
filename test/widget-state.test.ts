import { describe, expect, it } from 'vitest'
import { afterSend, applyEvent, canEnd, emptyChat, fromConversation, statusLine } from '../widget/src/state.js'
import type { Conversation, Message } from '../widget/src/types.js'

const t = { idle: 'Ask us anything', waiting: 'Waiting for an operator…', chattingWith: (n: string) => `You're chatting with ${n}` }
const msg = (id: string, authorType: Message['authorType'] = 'visitor', text = id): Message => ({
  id,
  authorType,
  operatorName: authorType === 'operator' ? 'Anna' : null,
  text,
  attachments: [],
  createdAt: '2026-12-10T10:00:00Z',
})
const conv = (id: string, status: Conversation['status'], messages: Message[], operatorName: string | null = null): Conversation => ({
  id,
  number: 1,
  status,
  operatorName,
  createdAt: '2026-12-10T10:00:00Z',
  messages,
})

describe('widget state (FR-2, FR-4, FR-5, FR-18)', () => {
  it('status line: idle, waiting, chatting with the operator', () => {
    expect(statusLine(emptyChat, t)).toBe('Ask us anything')
    const waiting = fromConversation(conv('c1', 'new', [msg('m1')]))
    expect(statusLine(waiting, t)).toBe('Waiting for an operator…')
    expect(statusLine(fromConversation(conv('c1', 'taken', [], 'Anna')), t)).toBe("You're chatting with Anna")
  })

  it('a taken conversation shows "joined" once, after the last message', () => {
    let s = fromConversation(conv('c1', 'new', [msg('m1')]))
    s = applyEvent(s, { type: 'conversation.assigned', data: { conversationId: 'c1', operatorName: 'Anna' } })
    s = applyEvent(s, { type: 'conversation.assigned', data: { conversationId: 'c1', operatorName: 'Anna' } })
    expect(s.status).toBe('taken')
    expect(s.notes).toEqual([{ id: 'joined-0', kind: 'joined', name: 'Anna', afterMessageId: 'm1' }])
  })

  it('release puts it back to waiting', () => {
    let s = fromConversation(conv('c1', 'taken', [msg('m1')], 'Anna'))
    s = applyEvent(s, { type: 'conversation.assigned', data: { conversationId: 'c1', operatorName: null } })
    expect(s.status).toBe('new')
    expect(statusLine(s, t)).toBe('Waiting for an operator…')
  })

  it('live messages are added once, even if they also came with a reload', () => {
    let s = fromConversation(conv('c1', 'taken', [msg('m1')], 'Anna'))
    s = applyEvent(s, { type: 'message.created', data: msg('m2', 'operator') })
    s = applyEvent(s, { type: 'message.created', data: msg('m2', 'operator') })
    expect(s.messages.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('finished: End chat disappears; the next message starts a new conversation', () => {
    let s = fromConversation(conv('c1', 'taken', [msg('m1')], 'Anna'))
    expect(canEnd(s)).toBe(true)
    s = applyEvent(s, { type: 'conversation.finished', data: { conversationId: 'c1', by: 'operator' } })
    expect(canEnd(s)).toBe(false)
    s = afterSend(s, conv('c2', 'new', [msg('m9')]))
    expect(s).toMatchObject({ conversationId: 'c2', status: 'new', notes: [] })
    expect(s.messages.map((m) => m.id)).toEqual(['m9'])
  })

  it('events for another conversation are ignored', () => {
    const s = fromConversation(conv('c1', 'new', [msg('m1')]))
    expect(applyEvent(s, { type: 'conversation.finished', data: { conversationId: 'other', by: 'visitor' } })).toBe(s)
  })
})
