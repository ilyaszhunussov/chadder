// A small test website for trying Chadder end to end (work plan, task 12).
//
// It plays the part of *your* website: people "log in" as fictional users, and the site's
// backend issues identity tokens at POST /chadder/identity-token, the way a real backend
// would (contracts: "Website → Chadder"). The token is signed with plain node:crypto to show
// that any language can do it: HS256 over base64url(header).base64url(payload).
//
// No dependencies. Settings come from environment variables:
//   CHADDER_URL              where the browser loads Chadder from (default http://localhost:3000)
//   CHADDER_SITE_KEY         the siteKey Chadder printed on first start (pk_…)
//   CHADDER_IDENTITY_SECRET  the same secret Chadder uses
//   PORT                     default 4000
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'

/** Fictional users. Fields follow the token contract: standard claims plus `meta`. */
export const USERS = {
  jane: {
    sub: 'test-1001',
    name: 'Jane Doe',
    preferred_username: 'jane',
    email: 'jane@acme.example',
    phone_number: '+15550100',
    locale: 'en',
    meta: { companyName: 'Acme Inc.', companyId: 42, plan: 'pro' },
  },
  marco: {
    sub: 'test-1002',
    name: 'Marco Rossi',
    preferred_username: 'marco',
    email: 'marco@globex.example',
    locale: 'it',
    meta: { companyName: 'Globex', companyId: 7 },
  },
  lea: {
    sub: 'test-1003',
    name: 'Lea Müller',
    preferred_username: 'lea',
    email: 'lea@initech.example',
    phone_number: '+41000000000',
    locale: 'de',
    meta: { companyName: 'Initech AG', companyId: 108 },
  },
  chloe: {
    sub: 'test-1004',
    name: 'Chloé Martin',
    preferred_username: 'chloe',
    email: 'chloe@umbrella.example',
    locale: 'fr',
    meta: { companyName: 'Umbrella SA', companyId: 64 },
  },
}

const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

/** HS256 JWT for Chadder: audience "chadder", valid for 5 minutes. */
export function signIdentityToken(user, secret, now = Math.floor(Date.now() / 1000)) {
  const header = b64url({ alg: 'HS256', typ: 'JWT' })
  const payload = b64url({ ...user, aud: 'chadder', iat: now, exp: now + 5 * 60 })
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${signature}`
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function userFromCookie(req) {
  const match = /(?:^|;\s*)testsite_user=([a-z]+)/.exec(req.headers.cookie ?? '')
  return match && USERS[match[1]] ? match[1] : null
}

function page({ userKey, chadderUrl, siteKey }) {
  const user = userKey ? USERS[userKey] : null
  const logins = Object.entries(USERS)
    .map(
      ([key, u]) =>
        `<form method="post" action="/login/${key}"><button>Log in as ${escape(u.name)} · ${escape(u.meta.companyName)} · ${escape(u.locale)}</button></form>`,
    )
    .join('')
  const widget =
    user && siteKey
      ? `<script src="${escape(chadderUrl)}/widget.js"></script>
<script>
  Chadder.init({
    siteKey: ${JSON.stringify(siteKey)},
    // Your backend issues the token for the logged-in user; Chadder never calls your API.
    getIdentityToken: () =>
      fetch('/chadder/identity-token', { method: 'POST' }).then((r) => r.json()).then((r) => r.token),
  })
</script>`
      : ''
  const warning = siteKey
    ? ''
    : `<p class="warn">CHADDER_SITE_KEY is not set, so the widget is not loaded. Copy the siteKey (pk_…) from Chadder's log into .env and restart.</p>`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Acme Inc. — test website for Chadder</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1f2937; }
  header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e5e7eb; padding-bottom: 12px; }
  .logo { font-weight: 700; font-size: 20px; } form { display: inline; } button { font: inherit; padding: 8px 12px; margin: 4px 0; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; cursor: pointer; }
  .warn { background: #fef3c7; padding: 10px 14px; border-radius: 8px; } .muted { color: #6b7280; font-size: 14px; }
</style></head>
<body>
<header><span class="logo">Acme Inc.</span>${
    user ? `<span>${escape(user.name)} · <form method="post" action="/logout"><button>Log out</button></form></span>` : ''
  }</header>
<h1>Pricing</h1>
<p>This is a test website for trying Chadder. Every user below is fictional.</p>
${warning}
${
  user
    ? `<p>You are logged in as <b>${escape(user.name)}</b> from ${escape(user.meta.companyName)}. Open the chat in the corner and write to the team; the card appears in your Telegram group with this user's fields.</p>`
    : `<p>Log in as one of the test users to see the chat widget:</p>${logins}`
}
<p class="muted">Chadder: ${escape(chadderUrl)}</p>
${widget}
</body></html>`
}

function anonymousPage({ chadderUrl, siteKey }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Globex — anonymous mode</title>
<style>body { font: 16px/1.5 system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1f2937; }</style></head>
<body><h1>Globex — a website without a login</h1>
<p>For Chadder in anonymous mode (<code>identity.mode: anonymous</code>). The widget asks for the form fields, then remembers this browser.</p>
${siteKey ? `<script src="${escape(chadderUrl)}/widget.js"></script>
<script>Chadder.init({ siteKey: ${JSON.stringify(siteKey)} })</script>` : '<p>CHADDER_SITE_KEY is not set.</p>'}
</body></html>`
}

export function createTestSite({ chadderUrl, siteKey, secret }) {
  return createServer((req, res) => {
    const userKey = userFromCookie(req)
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, { 'content-type': type, ...headers })
      res.end(body)
    }

    // Pages are matched by path only: a real website's pages carry query strings too (FR-34).
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (req.method === 'GET' && path === '/') {
      return send(200, 'text/html; charset=utf-8', page({ userKey, chadderUrl, siteKey }))
    }
    // A page for anonymous mode (identity.mode: anonymous): no login, no identity token.
    if (req.method === 'GET' && path === '/anonymous') {
      return send(200, 'text/html; charset=utf-8', anonymousPage({ chadderUrl, siteKey }))
    }
    const login = req.method === 'POST' && /^\/login\/([a-z]+)$/.exec(req.url ?? '')
    if (login && USERS[login[1]]) {
      return send(303, 'text/plain', '', { location: '/', 'set-cookie': `testsite_user=${login[1]}; Path=/; HttpOnly; SameSite=Lax` })
    }
    if (req.method === 'POST' && req.url === '/logout') {
      return send(303, 'text/plain', '', { location: '/', 'set-cookie': 'testsite_user=; Path=/; Max-Age=0' })
    }
    // The endpoint a real website builds: a token for the logged-in user, 401 otherwise.
    if (req.method === 'POST' && req.url === '/chadder/identity-token') {
      if (!userKey) return send(401, 'application/json', JSON.stringify({ error: 'not logged in' }))
      const now = Math.floor(Date.now() / 1000)
      return send(
        200,
        'application/json',
        JSON.stringify({ token: signIdentityToken(USERS[userKey], secret, now), expiresAt: new Date((now + 300) * 1000).toISOString() }),
      )
    }
    send(404, 'text/plain', 'Not found')
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const secret = process.env.CHADDER_IDENTITY_SECRET
  if (!secret) {
    console.error('Set CHADDER_IDENTITY_SECRET (the same value Chadder uses)')
    process.exit(1)
  }
  const port = Number(process.env.PORT ?? 4000)
  createTestSite({
    chadderUrl: (process.env.CHADDER_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
    siteKey: process.env.CHADDER_SITE_KEY ?? '',
    secret,
  }).listen(port, () => console.log(`Test website: http://localhost:${port}`))
}
