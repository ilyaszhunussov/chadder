// The widget's state and how events change it. Pure functions, tested without a browser.
import type { Conversation, LiveEvent, Message } from './types.js'

/** A short line in the chat that is not a message, e.g. "Anna joined the chat". */
export interface Note {
  id: string
  kind: 'joined'
  name: string
  afterMessageId: string | null
}

export interface ChatState {
  conversationId: string | null
  status: 'none' | 'new' | 'taken' | 'finished'
  operatorName: string | null
  messages: Message[]
  notes: Note[]
}

export const emptyChat: ChatState = { conversationId: null, status: 'none', operatorName: null, messages: [], notes: [] }

export function fromConversation(c: Conversation | null): ChatState {
  if (!c) return emptyChat
  return { conversationId: c.id, status: c.status, operatorName: c.operatorName, messages: c.messages, notes: [] }
}

/** After the visitor sends a message: a new conversation replaces a finished one (FR-18). */
export function afterSend(state: ChatState, conversation: Conversation): ChatState {
  if (state.conversationId !== conversation.id) return fromConversation(conversation)
  return { ...state, status: conversation.status, operatorName: conversation.operatorName, messages: conversation.messages }
}

export function applyEvent(state: ChatState, event: LiveEvent): ChatState {
  switch (event.type) {
    case 'message.created': {
      if (state.messages.some((m) => m.id === event.data.id)) return state
      return { ...state, messages: [...state.messages, event.data] }
    }
    case 'conversation.assigned': {
      if (event.data.conversationId !== state.conversationId) return state
      const name = event.data.operatorName
      const notes =
        name && name !== state.operatorName
          ? [
              ...state.notes,
              { id: `joined-${state.notes.length}`, kind: 'joined' as const, name, afterMessageId: state.messages.at(-1)?.id ?? null },
            ]
          : state.notes
      return { ...state, status: name ? 'taken' : 'new', operatorName: name, notes }
    }
    case 'conversation.finished': {
      if (event.data.conversationId !== state.conversationId) return state
      return { ...state, status: 'finished' }
    }
  }
}

/** FR-4: the status line under the title. */
export function statusLine(state: ChatState, t: { idle: string; waiting: string; chattingWith: (n: string) => string }): string {
  if (state.status === 'taken' && state.operatorName) return t.chattingWith(state.operatorName)
  if (state.status === 'new') return t.waiting
  return t.idle
}

/** End chat is offered only while a conversation is open (FR-5). */
export function canEnd(state: ChatState): boolean {
  return state.status === 'new' || state.status === 'taken'
}
