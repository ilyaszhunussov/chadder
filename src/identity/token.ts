// Verifies the signed identity token issued by the website (spec: "Visitor identification",
// contracts: "Website → Chadder"). HS256 only, audience "chadder", exp required.
import { errors, jwtVerify } from 'jose'
import { z } from 'zod'
import { LOCALES, type Locale } from '../config.js'

export const IDENTITY_AUDIENCE = 'chadder'

export interface IdentityClaims {
  sub: string
  name?: string
  preferred_username?: string
  email?: string
  phone_number?: string
  locale?: Locale
  meta?: Record<string, unknown>
}

export type IdentityFailure =
  | 'malformed'
  | 'invalid_signature'
  | 'expired'
  | 'invalid_audience'
  | 'invalid_claims'

export type VerifyResult = { ok: true; claims: IdentityClaims } | { ok: false; reason: IdentityFailure }

const optionalText = z.string().min(1).optional()

const claimsSchema = z.object({
  sub: z.string().min(1),
  name: optionalText,
  preferred_username: optionalText,
  email: optionalText,
  phone_number: optionalText,
  // An unsupported locale falls back to widget.defaultLocale (FR-26) rather than rejecting the visitor.
  locale: z.unknown().optional().transform((v) => (LOCALES.includes(v as Locale) ? (v as Locale) : undefined)),
  meta: z.record(z.string(), z.unknown()).optional(),
})

export async function verifyIdentityToken(token: string, secret: string): Promise<VerifyResult> {
  let payload: Record<string, unknown>
  try {
    const result = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      audience: IDENTITY_AUDIENCE,
      requiredClaims: ['exp', 'iat'],
    })
    payload = result.payload
  } catch (e) {
    return { ok: false, reason: failureReason(e) }
  }

  const parsed = claimsSchema.safeParse(payload)
  if (!parsed.success) return { ok: false, reason: 'invalid_claims' }

  // Keep only the claims Chadder knows; drop undefined keys so stored attributes stay clean.
  const claims = Object.fromEntries(
    Object.entries(parsed.data).filter(([, value]) => value !== undefined),
  ) as unknown as IdentityClaims
  return { ok: true, claims }
}

function failureReason(e: unknown): IdentityFailure {
  if (e instanceof errors.JWTExpired) return 'expired'
  if (e instanceof errors.JWTClaimValidationFailed) {
    return e.claim === 'aud' ? 'invalid_audience' : 'invalid_claims'
  }
  if (e instanceof errors.JWSSignatureVerificationFailed || e instanceof errors.JOSEAlgNotAllowed) {
    return 'invalid_signature'
  }
  if (e instanceof errors.JWSInvalid || e instanceof errors.JWTInvalid) {
    // An unsigned "alg: none" token is structurally a JWS without a signature.
    return looksLikeJwt(e) ? 'invalid_signature' : 'malformed'
  }
  return 'malformed'
}

function looksLikeJwt(e: Error): boolean {
  return !/Invalid Compact JWS|JWS Protected Header is invalid|JWT Claims Set must be/.test(e.message)
}
