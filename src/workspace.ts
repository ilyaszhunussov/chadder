// One Chadder instance serves one website (spec: "Configuration"). The workspace row is
// created on first start with a random public siteKey and a private session secret.
import { randomBytes } from 'node:crypto'
import { asc } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { workspaces } from './db/schema.js'

export type Workspace = typeof workspaces.$inferSelect

export async function ensureWorkspace(db: Db): Promise<{ workspace: Workspace; created: boolean }> {
  const [existing] = await db.select().from(workspaces).orderBy(asc(workspaces.createdAt)).limit(1)
  if (existing) return { workspace: existing, created: false }

  const [workspace] = await db
    .insert(workspaces)
    .values({
      name: 'Chadder',
      publicKey: `pk_${randomBytes(12).toString('hex')}`,
      sessionSecret: randomBytes(32).toString('hex'),
    })
    .returning()
  return { workspace: workspace!, created: true }
}
