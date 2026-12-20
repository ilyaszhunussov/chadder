import { describe, expect, it } from 'vitest'
import { afterSend, applyEvent, canEnd, emptyChat, fromConversation, pendingFor, statusLine, systemText, unreadCount, uuid } from '../widget/src/state.js'
import { textsFor } from '../widget/src/texts.js'
import type { Conversation, Message } from '../widget/src/types.js'

const t = { idle: 'Ask us anything', waiting: 'Waiting for an operator…', chattingWith: (n: string) => `You're chatting with ${n}` }
const msg = (id: string, authorType: Message['authorType'] = 'visitor', text = id): Message => ({
  id,
  authorType,
  operatorName: authorType === 'operator' ? 'Anna' : null,
  systemEvent: null,
  text,
  attachments: [],
  createdAt: '2026-12-10T10:00:00Z',
  editedAt: null,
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

describe('unread badge (FR-27)', () => {
  const m = [msg('v1'), msg('o1', 'operator'), msg('o2', 'operator'), msg('v2'), msg('o3', 'operator')]

  it('nothing seen yet: every operator reply after the visitor last wrote counts', () => {
    expect(unreadCount(m, null)).toBe(1)
    expect(unreadCount(m.slice(0, 3), null)).toBe(2)
  })

  it('counts operator replies after the last message the visitor saw', () => {
    expect(unreadCount(m, 'o3')).toBe(0)
    expect(unreadCount(m.slice(0, 3), 'o1')).toBe(1)
    expect(unreadCount(m.slice(0, 3), 'v1')).toBe(2)
  })

  it('the visitor writing again means they saw what came before', () => {
    expect(unreadCount(m, 'o1')).toBe(1)
  })

  it('a seen id from an older conversation does not hide new replies', () => {
    expect(unreadCount(m.slice(0, 3), 'gone')).toBe(2)
  })

  it('visitor and system messages are never unread', () => {
    expect(unreadCount([msg('v1'), msg('s1', 'system')], null)).toBe(0)
  })
})

describe('closing message in the visitor language (FR-26)', () => {
  const closing = (systemEvent: Message['systemEvent'], operatorName: string | null): Message => ({
    ...msg('s', 'system', 'English text'),
    operatorName,
    systemEvent,
  })

  it('finished by the operator names them', () => {
    expect(systemText(closing('finished_by_operator', 'Anna'), textsFor('de'))).toBe(textsFor('de').finishedByOperator('Anna'))
    expect(systemText(closing('finished_by_operator', 'Anna'), textsFor('it'))).toContain('Anna')
  })

  it('finished by the visitor', () => {
    expect(systemText(closing('finished_by_visitor', null), textsFor('fr'))).toBe(textsFor('fr').finishedByVisitor)
  })

  it('an unknown system message keeps the text from the server', () => {
    expect(systemText(closing(null, null), textsFor('fr'))).toBe('English text')
  })
})

describe('FR-31: the same draft keeps its clientMessageId', () => {
  let n = 0
  const newId = () => `id-${++n}`

  it('a retry of the same text reuses the id; a changed draft gets a new one', () => {
    const first = pendingFor(null, 'Hello', null, newId)
    expect(pendingFor(first, 'Hello', null, newId).clientMessageId).toBe(first.clientMessageId)
    expect(pendingFor(first, 'Hello!', null, newId).clientMessageId).not.toBe(first.clientMessageId)
    expect(pendingFor(first, 'Hello', 'a.png:10:1', newId).clientMessageId).not.toBe(first.clientMessageId)
  })

  it('uuid() gives a v4 UUID', () => {
    expect(uuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('edited messages (FR-43)', () => {
  it('message.updated replaces the message in place; unknown ids and the unread count are left alone', () => {
    let s = fromConversation(conv('c1', 'taken', [msg('m1'), msg('m2', 'operator', 'Hi Jnae'), msg('m3')], 'Anna'))
    s = applyEvent(s, { type: 'message.updated', data: { ...msg('m2', 'operator', 'Hi Jane'), editedAt: '2026-12-10T10:01:00Z' } })
    expect(s.messages.map((m) => m.text)).toEqual(['m1', 'Hi Jane', 'm3'])
    expect(s.messages[1]!.editedAt).toBe('2026-12-10T10:01:00Z')
    const same = applyEvent(s, { type: 'message.updated', data: msg('unknown', 'operator') })
    expect(same).toBe(s)
  })

  it('"edited" is translated in every widget language', () => {
    expect(['en', 'de', 'fr', 'it'].map((l) => textsFor(l as never).edited)).toEqual(['edited', 'bearbeitet', 'modifié', 'modificato'])
  })
})
