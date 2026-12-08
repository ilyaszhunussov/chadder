import { SignJWT, type JWTPayload } from 'jose'
import { describe, expect, it } from 'vitest'
import { verifyIdentityToken } from '../src/identity/token.js'

const SECRET = 'test-secret-that-is-at-least-32-chars!!'
const key = new TextEncoder().encode(SECRET)

async function sign(
  claims: JWTPayload,
  opts: { secret?: string; aud?: string | null; expiresIn?: string | number; alg?: string } = {},
) {
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? 'HS256' })
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? '5m')
  if (opts.aud !== null) jwt = jwt.setAudience(opts.aud ?? 'chadder')
  return jwt.sign(opts.secret ? new TextEncoder().encode(opts.secret) : key)
}

const fullClaims = {
  sub: '1001',
  name: 'Jane Doe',
  preferred_username: 'jane',
  email: 'jane@acme.example',
  phone_number: '+15550100',
  locale: 'de',
  meta: { companyId: 42, companyName: 'Acme Inc.' },
}

describe('identity token verification (FR-6, FR-7)', () => {
  it('accepts a valid token and returns its claims', async () => {
    const result = await verifyIdentityToken(await sign(fullClaims), SECRET)
    expect(result).toEqual({ ok: true, claims: fullClaims })
  })

  it('accepts a token without meta', async () => {
    const result = await verifyIdentityToken(await sign({ sub: '1001', name: 'Jane Doe' }), SECRET)
    expect(result).toEqual({ ok: true, claims: { sub: '1001', name: 'Jane Doe' } })
  })

  it('rejects a token signed with another secret', async () => {
    const token = await sign(fullClaims, { secret: 'another-secret-that-is-at-least-32-chars' })
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_signature' })
  })

  it('rejects an expired token', async () => {
    const token = await sign(fullClaims, { expiresIn: Math.floor(Date.now() / 1000) - 60 })
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'expired' })
  })

  it('rejects a token for another audience', async () => {
    const token = await sign(fullClaims, { aud: 'someone-else' })
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_audience' })
  })

  it('rejects a token without an audience', async () => {
    const token = await sign(fullClaims, { aud: null })
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_audience' })
  })

  it('accepts HS256 only', async () => {
    const token = await sign(fullClaims, { alg: 'HS512' })
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_signature' })
  })

  it('rejects an unsigned token (alg: none)', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    const token = `${b64({ alg: 'none' })}.${b64({ ...fullClaims, aud: 'chadder', iat: now, exp: now + 300 })}.`
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_signature' })
  })

  it('rejects a token without sub', async () => {
    const { sub: _sub, ...rest } = fullClaims
    expect(await verifyIdentityToken(await sign(rest), SECRET)).toEqual({
      ok: false,
      reason: 'invalid_claims',
    })
  })

  it('rejects a token without exp', async () => {
    const token = await new SignJWT({ sub: '1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setAudience('chadder')
      .sign(key)
    expect(await verifyIdentityToken(token, SECRET)).toEqual({ ok: false, reason: 'invalid_claims' })
  })

  it('rejects garbage', async () => {
    expect(await verifyIdentityToken('not-a-jwt', SECRET)).toEqual({ ok: false, reason: 'malformed' })
  })

  it('drops an unsupported locale instead of rejecting the visitor (FR-26)', async () => {
    const result = await verifyIdentityToken(await sign({ sub: '1', locale: 'ru' }), SECRET)
    expect(result).toEqual({ ok: true, claims: { sub: '1' } })
  })

  it('rejects meta that is not an object', async () => {
    const result = await verifyIdentityToken(await sign({ sub: '1', meta: 'acme' }), SECRET)
    expect(result).toEqual({ ok: false, reason: 'invalid_claims' })
  })

  it('ignores unknown top-level claims', async () => {
    const result = await verifyIdentityToken(await sign({ sub: '1', role: 'admin' }), SECRET)
    expect(result).toEqual({ ok: true, claims: { sub: '1' } })
  })
})
