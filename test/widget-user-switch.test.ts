// @vitest-environment happy-dom
// Release 0.2, task 24: the widget never shows one user's conversation to another (FR-35).
// The real widget renders here; the Chadder server is a stand-in that knows two users.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

type User = 'jane' | 'marco'
let loggedIn: User | null = 'jane'
const SITE = 'pk_test'
const BASE = 'https://chat.example'

const conversationOf = (user: User) => ({
  id: `c-${user}`,
  number: user === 'jane' ? 1 : 2,
  status: 'taken',
  operatorName: 'Anna',
  createdAt: new Date().toISOString(),
  messages: [
    {
      id: `m-${user}`,
      authorType: 'visitor',
      operatorName: null,
      systemEvent: null,
      text: user === 'jane' ? 'Jane: my contract number is 4711' : 'Marco: how do I bid?',
      attachments: [],
      createdAt: new Date().toISOString(),
    },
  ],
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  const auth = new Headers(init?.headers).get('authorization') ?? ''
  if (url.pathname === '/api/widget/session') {
    const token = JSON.parse(String(init?.body)).identityToken as string | undefined
    if (!token) return json({ error: { code: 'invalid_identity_token' } }, 401)
    const user = token.replace('token-', '') as User
    return json({
      visitorToken: `vt-${user}`,
      visitorId: `visitor-${user}`,
      locale: 'en',
      formNeeded: false,
      widget: { color: '#2563eb', position: 'right', greeting: null, defaultLocale: 'en', privacyPolicyUrl: null, anonymousForm: [] },
      conversation: conversationOf(user),
    })
  }
  if (url.pathname === '/api/widget/conversation') return json({ conversation: conversationOf(auth.replace('Bearer vt-', '') as User) })
  return json({})
}) as typeof fetch

class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  close() {}
}
;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket

type Chadder = {
  init(o: { siteKey: string; baseUrl: string; getIdentityToken: () => Promise<string | null> }): void
  logout(): void
}
let Chadder: Chadder

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10))
}
const shadow = () => document.querySelector('#chadder-widget')?.shadowRoot ?? null
const shown = () => shadow()?.textContent ?? ''
async function openChat() {
  ;(shadow()!.querySelector('.launcher') as HTMLButtonElement).click()
  await settle()
}
function start() {
  Chadder.init({ siteKey: SITE, baseUrl: BASE, getIdentityToken: async () => (loggedIn ? `token-${loggedIn}` : null) })
}

beforeAll(async () => {
  // @ts-expect-error the widget is type-checked with its own tsconfig (JSX for Preact)
  await import('../widget/src/index.tsx')
  Chadder = (window as unknown as { Chadder: Chadder }).Chadder
})

beforeEach(async () => {
  Chadder.logout()
  loggedIn = 'jane'
  localStorage.clear()
})

describe('FR-35: switching users on the website', () => {
  it('Chadder.logout() removes the widget and forgets what this browser kept', async () => {
    start()
    await settle()
    await openChat()
    expect(shown()).toContain('my contract number is 4711')
    localStorage.setItem(`chadder:${SITE}:seen`, 'm-jane')

    Chadder.logout()
    expect(document.querySelector('#chadder-widget')).toBeNull()
    expect(localStorage.getItem(`chadder:${SITE}:seen`)).toBeNull()
  })

  it('logout and init for the next user: only the next user\'s conversation is shown', async () => {
    start()
    await settle()
    Chadder.logout()
    loggedIn = 'marco'
    start()
    await settle()
    await openChat()
    expect(shown()).toContain('how do I bid?')
    expect(shown()).not.toContain('4711')
  })

  it('init() again without logout() replaces the widget (one widget on the page)', async () => {
    start()
    await settle()
    loggedIn = 'marco'
    start()
    await settle()
    expect(document.querySelectorAll('#chadder-widget')).toHaveLength(1)
    await openChat()
    expect(shown()).not.toContain('4711')
  })

  it('another user logged in without telling the widget: opening the chat starts over for them', async () => {
    start()
    await settle()
    loggedIn = 'marco' // the website switched users without a reload and without logout()
    await openChat()
    // Jane's conversation is never shown to Marco: the widget started over.
    expect(shown()).not.toContain('4711')
    await openChat()
    expect(shown()).toContain('how do I bid?')
  })

  it('nobody logged in any more: opening shows nothing of the previous user', async () => {
    start()
    await settle()
    loggedIn = null
    await openChat()
    expect(shown()).not.toContain('4711')
  })
})
