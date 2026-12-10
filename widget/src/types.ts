// Shapes from specs/contracts.md ("Widget → backend", "Backend → widget").

export interface Attachment {
  id: string
  filename: string
  mimeType: string
  size: number
}

export interface Message {
  id: string
  authorType: 'visitor' | 'operator' | 'system'
  operatorName: string | null
  text: string | null
  attachments: Attachment[]
  createdAt: string
}

export interface Conversation {
  id: string
  number: number
  status: 'new' | 'taken' | 'finished'
  operatorName: string | null
  createdAt: string
  messages: Message[]
}

export interface WidgetSettings {
  color: string
  position: 'right' | 'left'
  greeting: string
  defaultLocale: string
  privacyPolicyUrl: string | null
}

export type LiveEvent =
  | { type: 'message.created'; data: Message }
  | { type: 'conversation.assigned'; data: { conversationId: string; operatorName: string | null } }
  | { type: 'conversation.finished'; data: { conversationId: string; by: 'operator' | 'visitor' } }

export interface InitOptions {
  /** The siteKey Chadder printed on first start (pk_…). */
  siteKey: string
  /** Returns a fresh identity token from the website's backend (FR-1). */
  getIdentityToken: () => string | Promise<string>
  /** Where Chadder runs; defaults to the origin the widget script was loaded from. */
  baseUrl?: string
}
