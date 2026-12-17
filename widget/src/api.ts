// Talks to Chadder: REST for actions, WebSocket for live updates (contracts.md).
import type { Attachment, Conversation, InitOptions, LiveEvent, Message, WidgetSettings } from './types.js'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

export interface Session {
  widget: WidgetSettings
  conversation: Conversation | null
  /** Anonymous mode: the form must be filled in before the first message (FR-29). */
  formNeeded: boolean
  /** The language for the widget texts (FR-26). */
  locale: string
}

/** localStorage can be blocked (private mode, some embeds); then the visitor is new on each visit. */
const storage = {
  get(key: string): string | undefined {
    try {
      return localStorage.getItem(key) ?? undefined
    } catch {
      return undefined
    }
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(key, value)
    } catch {
      // ignore
    }
  },
  remove(key: string): void {
    try {
      localStorage.removeItem(key)
    } catch {
      // ignore
    }
  },
}

/** FR-35: the session now belongs to someone else (or nobody); the widget must start over. */
export class UserChangedError extends Error {
  constructor() {
    super('user_changed')
  }
}

export class ChadderClient {
  private visitorToken: string | null = null
  private visitorId: string | null = null
  /** FR-35: called when a fresh session belongs to another user; index.tsx starts the widget over. */
  onUserChanged: (() => void) | null = null
  private socket: WebSocket | null = null
  private retryMs = 1000
  private connectedBefore = false
  private stopped = false

  constructor(
    private options: InitOptions,
    private baseUrl: string,
  ) {}

  /**
   * FR-35: before showing the chat, check that the website's user is still the same one. Only
   * websites with a login; throws UserChangedError when it is someone else.
   */
  async verifyUser(): Promise<void> {
    if (!this.options.getIdentityToken || !this.visitorId) return
    await this.start()
  }

  /** FR-35: forget everything this browser keeps for the widget (logout). */
  forget(): void {
    storage.remove(`chadder:${this.options.siteKey}:seen`)
    storage.remove(`chadder:${this.options.siteKey}:anonymousId`)
  }

  /** FR-27: the last message the visitor saw, kept in this browser. */
  lastSeen(): string | null {
    return storage.get(`chadder:${this.options.siteKey}:seen`) ?? null
  }

  markSeen(messageId: string): void {
    storage.set(`chadder:${this.options.siteKey}:seen`, messageId)
  }

  /**
   * POST /api/widget/session. With a login: a fresh identity token. Without one (anonymous
   * mode): the id this browser got before, kept in localStorage (FR-3), and the form if given.
   */
  async start(form?: Record<string, string>): Promise<Session> {
    let identityToken: string | null | undefined
    try {
      identityToken = this.options.getIdentityToken ? await this.options.getIdentityToken() : undefined
    } catch {
      identityToken = null
    }
    // FR-35: a website with a login that now has nobody logged in: drop the previous session.
    if (this.options.getIdentityToken && !identityToken && this.visitorId) {
      this.onUserChanged?.()
      throw new UserChangedError()
    }
    const idKey = `chadder:${this.options.siteKey}:anonymousId`
    const res = await this.request<{
      visitorToken: string
      visitorId: string
      anonymousId?: string
      formNeeded: boolean
      locale: string
      widget: WidgetSettings
      conversation: Conversation | null
    }>(
      'POST',
      '/api/widget/session',
      { siteKey: this.options.siteKey, pageUrl: location.href, identityToken, anonymousId: storage.get(idKey), form },
      false,
    )
    // FR-35: someone else is logged in now. Nothing of theirs is shown by this instance.
    if (this.visitorId && res.visitorId !== this.visitorId) {
      this.onUserChanged?.()
      throw new UserChangedError()
    }
    this.visitorToken = res.visitorToken
    this.visitorId = res.visitorId
    if (res.anonymousId) storage.set(idKey, res.anonymousId)
    return { widget: res.widget, conversation: res.conversation, formNeeded: res.formNeeded, locale: res.locale }
  }

  async current(): Promise<Conversation | null> {
    return (await this.request<{ conversation: Conversation | null }>('GET', '/api/widget/conversation')).conversation
  }

  /** FR-31: clientMessageId stays the same when the same message is sent again after a failure. */
  async send(
    text: string,
    attachmentIds: string[] = [],
    clientMessageId?: string,
  ): Promise<{ message: Message; conversation: Conversation }> {
    return this.request('POST', '/api/widget/messages', { clientMessageId, text: text || undefined, attachmentIds })
  }

  async upload(file: File): Promise<Attachment & { attachmentId: string }> {
    const form = new FormData()
    form.append('file', file, file.name)
    return this.request('POST', '/api/widget/attachments', form)
  }

  async end(): Promise<void> {
    await this.request('POST', '/api/widget/conversation/end')
  }

  /** A file as an object URL; downloads need the visitorToken, so plain links would not work. */
  async fileUrl(attachmentId: string): Promise<string> {
    const res = await this.fetchWithSession('GET', `/api/widget/attachments/${attachmentId}`)
    return URL.createObjectURL(await res.blob())
  }

  /** Live updates; reconnects with backoff (1 s doubling up to 30 s) and calls onReconnect to catch up. */
  connect(onEvent: (e: LiveEvent) => void, onReconnect: () => void): void {
    if (!this.visitorToken || this.stopped) return
    const url = new URL('/api/widget/ws', this.baseUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('token', this.visitorToken)
    const socket = new WebSocket(url)
    this.socket = socket
    socket.onopen = () => {
      if (this.connectedBefore) onReconnect()
      this.connectedBefore = true
      this.retryMs = 1000
    }
    socket.onmessage = (e) => {
      try {
        onEvent(JSON.parse(String(e.data)) as LiveEvent)
      } catch {
        // ignore malformed frames
      }
    }
    socket.onclose = async (e) => {
      if (this.stopped) return
      // 4401: the session expired; start a new one before reconnecting.
      if (e.code === 4401) await this.start().catch(() => undefined)
      const wait = this.retryMs
      this.retryMs = Math.min(this.retryMs * 2, 30_000)
      setTimeout(() => this.connect(onEvent, onReconnect), wait)
    }
  }

  stop(): void {
    this.stopped = true
    this.socket?.close()
  }

  private async request<T>(method: string, path: string, body?: unknown, withSession = true): Promise<T> {
    const res = await this.fetchWithSession(method, path, body, withSession)
    return (await res.json()) as T
  }

  private async fetchWithSession(method: string, path: string, body?: unknown, withSession = true, retried = false): Promise<Response> {
    const headers: Record<string, string> = {}
    if (withSession && this.visitorToken) headers.authorization = `Bearer ${this.visitorToken}`
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData
    if (body !== undefined && !isForm) headers['content-type'] = 'application/json'
    const res = await fetch(new URL(path, this.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
    })
    if (res.ok) return res
    const error = (await res.json().catch(() => ({}))) as { error?: { code?: string } }
    const code = error.error?.code ?? 'unknown'
    // The 24-hour session ran out: get a new one with a fresh identity token and try once more.
    if (code === 'invalid_visitor_token' && withSession && !retried) {
      await this.start()
      return this.fetchWithSession(method, path, body, withSession, true)
    }
    throw new ApiError(res.status, code)
  }
}
