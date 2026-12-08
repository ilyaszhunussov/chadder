// visitorToken: the widget's session token (contracts: POST /api/widget/session).
// Signed with the workspace's own session secret, never with CHADDER_IDENTITY_SECRET,
// so the website cannot mint widget sessions.
import { jwtVerify, SignJWT } from 'jose'

const AUDIENCE = 'chadder-widget'
export const VISITOR_TOKEN_TTL_SECONDS = 24 * 60 * 60

export interface VisitorSession {
  visitorId: string
  workspaceId: string
  pageUrl?: string
}

const keyOf = (secret: string) => new TextEncoder().encode(secret)

export async function issueVisitorToken(session: VisitorSession, secret: string): Promise<string> {
  return new SignJWT({ wid: session.workspaceId, ...(session.pageUrl ? { page: session.pageUrl } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(session.visitorId)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${VISITOR_TOKEN_TTL_SECONDS}s`)
    .sign(keyOf(secret))
}

export async function verifyVisitorToken(token: string, secret: string): Promise<VisitorSession | null> {
  try {
    const { payload } = await jwtVerify(token, keyOf(secret), {
      algorithms: ['HS256'],
      audience: AUDIENCE,
      requiredClaims: ['sub', 'exp'],
    })
    if (typeof payload.wid !== 'string' || !payload.sub) return null
    return {
      visitorId: payload.sub,
      workspaceId: payload.wid,
      pageUrl: typeof payload.page === 'string' ? payload.page : undefined,
    }
  } catch {
    return null
  }
}
