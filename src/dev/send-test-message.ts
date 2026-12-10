// Development helper: sends a message as a fictional website visitor, so the card can be
// seen in Telegram before the widget exists. Usage (inside docker compose):
//   docker compose exec chadder node dist/dev/send-test-message.js "Hello!" [visitor-id]
import { SignJWT } from 'jose'
import { loadConfig } from '../config.js'
import { createDb } from '../db/client.js'
import { ensureWorkspace } from '../workspace.js'

const text = process.argv[2] ?? 'Hi! I cannot upload my invoice. The Upload button does nothing.'
const visitorId = process.argv[3] ?? 'demo-visitor-1'

const config = loadConfig()
if (!config.env.identitySecret) throw new Error('CHADDER_IDENTITY_SECRET is not set')
const { db, pool } = createDb(config.env.databaseUrl)
const { workspace } = await ensureWorkspace(db)
await pool.end()

const identityToken = await new SignJWT({
  sub: visitorId,
  name: 'Jane Doe',
  preferred_username: 'jane',
  email: 'jane@acme.example',
  phone_number: '+15550100',
  locale: 'en',
  meta: { companyName: 'Acme Inc.', companyId: 42 },
})
  .setProtectedHeader({ alg: 'HS256' })
  .setAudience('chadder')
  .setIssuedAt()
  .setExpirationTime('5m')
  .sign(new TextEncoder().encode(config.env.identitySecret))

const base = `http://127.0.0.1:${config.env.port}`
const session = await fetch(`${base}/api/widget/session`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ siteKey: workspace.publicKey, identityToken, pageUrl: 'https://acme.example/pricing' }),
}).then((r) => r.json() as Promise<{ visitorToken: string }>)

const sent = await fetch(`${base}/api/widget/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${session.visitorToken}` },
  body: JSON.stringify({ text }),
}).then(
  (r) =>
    r.json() as Promise<{
      conversation: {
        number: number
        status: string
        messages: { authorType: string; operatorName: string | null; text: string | null }[]
      }
    }>,
)

// Print the conversation as the visitor sees it, so operator replies are visible too.
console.log(`Conversation #${sent.conversation.number} (${sent.conversation.status}):`)
for (const m of sent.conversation.messages) {
  const who = m.authorType === 'visitor' ? 'Jane' : m.authorType === 'operator' ? (m.operatorName ?? 'Operator') : 'System'
  console.log(`  ${who}: ${m.text ?? ''}`)
}
