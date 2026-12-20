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
  /** First name of the operator who wrote it, or who finished the chat (system message). */
  operatorName: string | null
  /** What a system message says, so it can be shown in the visitor's language (FR-26). */
  systemEvent: 'finished_by_operator' | 'finished_by_visitor' | null
  text: string | null
  attachments: Attachment[]
  createdAt: string
  /** FR-43: when the operator last edited the text; null if never. */
  editedAt: string | null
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
  /** null: greet in the visitor's language. */
  greeting: string | null
  defaultLocale: string
  privacyPolicyUrl: string | null
  /** Anonymous mode: fields to ask before the first message (FR-29); empty means no form. */
  anonymousForm: FormField[]
}

export interface FormField {
  key: string
  label: string
  required: boolean
}

export type LiveEvent =
  | { type: 'message.created'; data: Message }
  | { type: 'message.updated'; data: Message }
  | { type: 'conversation.assigned'; data: { conversationId: string; operatorName: string | null } }
  | { type: 'conversation.finished'; data: { conversationId: string; by: 'operator' | 'visitor' } }

export interface InitOptions {
  /** The siteKey Chadder printed on first start (pk_…). */
  siteKey: string
  /** Returns a fresh identity token from the website's backend (FR-1); null when nobody is logged in (FR-35). Not needed in anonymous mode. */
  getIdentityToken?: () => string | null | Promise<string | null>
  /** Where Chadder runs; defaults to the origin the widget script was loaded from. */
  baseUrl?: string
}
