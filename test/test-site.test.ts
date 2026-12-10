import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error plain JavaScript example without type declarations
import { createTestSite, signIdentityToken, USERS } from '../examples/test-site/server.mjs'
import { loadConfig } from '../src/config.js'
import { resolveCardFields } from '../src/identity/card-fields.js'
import { verifyIdentityToken } from '../src/identity/token.js'
import { IDENTITY_SECRET, testApp, testDb } from './helpers.js'

let server: Server
let base: string

beforeAll(async () => {
  server = createTestSite({ chadderUrl: 'http://localhost:3000', siteKey: 'pk_test', secret: IDENTITY_SECRET })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  server.close()
  await (await testDb()).close()
})

async function loginAs(user: string): Promise<string> {
  const res = await fetch(`${base}/login/${user}`, { method: 'POST', redirect: 'manual' })
  return res.headers.get('set-cookie')!.split(';')[0]!
}

describe('test website (task 12)', () => {
  it('without login there is no widget and no token', async () => {
    const html = await (await fetch(base)).text()
    expect(html).toContain('Log in as Jane Doe')
    expect(html).not.toContain('widget.js')
    expect((await fetch(`${base}/chadder/identity-token`, { method: 'POST' })).status).toBe(401)
  })

  it('a logged-in user gets the widget script and an identity token Chadder accepts (FR-1)', async () => {
    const cookie = await loginAs('lea')
    const html = await (await fetch(base, { headers: { cookie } })).text()
    expect(html).toContain('<script src="http://localhost:3000/widget.js"></script>')
    expect(html).toContain('siteKey: "pk_test"')

    const res = await fetch(`${base}/chadder/identity-token`, { method: 'POST', headers: { cookie } })
    const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: string }
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now())
    const verified = await verifyIdentityToken(token, IDENTITY_SECRET)
    expect(verified).toEqual({ ok: true, claims: { ...USERS.lea } })
  })

  it('/anonymous embeds the widget without an identity token', async () => {
    const html = await (await fetch(`${base}/anonymous`)).text()
    expect(html).toContain('Chadder.init({ siteKey: "pk_test" })')
    expect(html).not.toContain('getIdentityToken')
  })

  it('the hand-made HS256 signature is rejected with another secret', async () => {
    const token = signIdentityToken(USERS.jane, 'another-secret-that-is-at-least-32-chars')
    expect(await verifyIdentityToken(token, IDENTITY_SECRET)).toEqual({ ok: false, reason: 'invalid_signature' })
  })

  it("the card shows the token's fields with the dev config (acceptance: SC-2)", async () => {
    const config = loadConfig({
      path: 'chadder.config.dev.yaml',
      env: { DATABASE_URL: 'postgres://x', CHADDER_IDENTITY_SECRET: IDENTITY_SECRET },
    })
    const { sub: _sub, ...attributes } = USERS.jane as Record<string, unknown>
    expect(resolveCardFields(attributes, config.card.fields)).toEqual([
      { label: 'Name', value: 'Jane Doe' },
      { label: 'Username', value: 'jane' },
      { label: 'Company', value: 'Acme Inc.' },
      { label: 'Company ID', value: '42' },
      { label: 'Email', value: 'jane@acme.example' },
      { label: 'Phone', value: '+15550100' },
    ])
  })

  it('Chadder starts a widget session with the test site token', async () => {
    const { app, workspace } = await testApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey, identityToken: signIdentityToken(USERS.marco, IDENTITY_SECRET) },
    })
    expect(res.statusCode).toBe(200)
    await app.close()
  })
})
