// Development helper: sends a message as a fictional website visitor, so the card can be
// seen in Telegram before the widget exists. Usage (inside docker compose):
//   docker compose exec chadder node dist/dev/send-test-message.js "Hello!" [visitor-id] [--file]
// With --file, a small fictional invoice.pdf is attached.
// With --name "Marco Rossi", the visitor has that name (default: Jane Doe).
// With --end, the visitor presses "End chat" instead of sending a message:
//   docker compose exec chadder node dist/dev/send-test-message.js --end [visitor-id]
import { SignJWT } from 'jose'
import { loadConfig } from '../config.js'
import { createDb } from '../db/client.js'
import { ensureWorkspace } from '../workspace.js'

const args = process.argv.slice(2)
const withFile = args.includes('--file')
const endChat = args.includes('--end')
const nameAt = args.indexOf('--name')
const visitorName = nameAt >= 0 && args[nameAt + 1] ? args[nameAt + 1]! : 'Jane Doe'
const positional = args.filter((a, i) => !a.startsWith('--') && !(nameAt >= 0 && i === nameAt + 1))
const [text = 'Hi! I cannot upload my invoice. The Upload button does nothing.', visitorId = 'demo-visitor-1'] =
  endChat ? ['', positional[0] ?? 'demo-visitor-1'] : positional

const config = loadConfig()
if (!config.env.identitySecret) throw new Error('CHADDER_IDENTITY_SECRET is not set')
const { db, pool } = createDb(config.env.databaseUrl)
const { workspace } = await ensureWorkspace(db)
await pool.end()

const identityToken = await new SignJWT({
  sub: visitorId,
  name: visitorName,
  preferred_username: visitorName.split(' ')[0]!.toLowerCase(),
  email: `${visitorName.split(' ')[0]!.toLowerCase()}@acme.example`,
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

const auth = { authorization: `Bearer ${session.visitorToken}` }

if (endChat) {
  const res = await fetch(`${base}/api/widget/conversation/end`, { method: 'POST', headers: auth })
  console.log(res.ok ? 'Chat ended by the visitor.' : `Nothing to end (${res.status}).`)
  process.exit(0)
}
const attachmentIds: string[] = []
if (withFile) {
  const form = new FormData()
  form.append('file', new Blob(['%PDF-1.4 fictional invoice from Acme Inc.'], { type: 'application/pdf' }), 'invoice.pdf')
  const uploaded = await fetch(`${base}/api/widget/attachments`, { method: 'POST', headers: auth, body: form }).then(
    (r) => r.json() as Promise<{ attachmentId: string }>,
  )
  attachmentIds.push(uploaded.attachmentId)
}

const sent = await fetch(`${base}/api/widget/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...auth },
  body: JSON.stringify({ text, attachmentIds }),
}).then(
  (r) =>
    r.json() as Promise<{
      conversation: {
        number: number
        status: string
        messages: {
          authorType: string
          operatorName: string | null
          text: string | null
          attachments: { filename: string }[]
        }[]
      }
    }>,
)

// Print the conversation as the visitor sees it, so operator replies are visible too.
console.log(`Conversation #${sent.conversation.number} (${sent.conversation.status}):`)
for (const m of sent.conversation.messages) {
  const who = m.authorType === 'visitor' ? visitorName.split(' ')[0] : m.authorType === 'operator' ? (m.operatorName ?? 'Operator') : 'System'
  const files = m.attachments.map((a) => `📎 ${a.filename}`)
  console.log(`  ${who}: ${[m.text ?? '', ...files].filter(Boolean).join(' ')}`)
}
