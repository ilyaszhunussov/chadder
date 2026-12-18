import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createDb, runMigrations } from '../src/db/client.js'
import { conversations, messages, operators, visitors, watchers, workspaces } from '../src/db/schema.js'

describe('migrations and data model', () => {
  const { db, pool } = createDb(inject('databaseUrl'))

  beforeAll(async () => {
    await runMigrations(db)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('create the entities from the spec', async () => {
    const res = await db.execute<{ table_name: string }>(sql`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`)
    expect(res.rows.map((r) => r.table_name)).toEqual([
      'attachments',
      'conversations',
      'dm_messages',
      'messages',
      'operators',
      'pending_dms',
      'telegram_updates',
      'visitors',
      'watchers',
      'workspaces',
    ])
  })

  it('are idempotent when run again on startup', async () => {
    await expect(runMigrations(db)).resolves.toBeUndefined()
  })

  describe('constraints', () => {
    let workspaceId: string
    let visitorId: string
    let operatorId: string
    let conversationId: string

    beforeAll(async () => {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: 'Acme', publicKey: `pk_${Date.now()}`, sessionSecret: 'test' })
        .returning()
      workspaceId = ws!.id
      const [v] = await db.insert(visitors).values({ workspaceId, externalId: '1001' }).returning()
      visitorId = v!.id
      const [op] = await db
        .insert(operators)
        .values({ workspaceId, tgUserId: 555_000_111, displayName: 'Jane' })
        .returning()
      operatorId = op!.id
      const [c] = await db
        .insert(conversations)
        .values({ workspaceId, visitorId, number: 1 })
        .returning()
      conversationId = c!.id
    })

    it('a new conversation starts with status "new"', async () => {
      const [c] = await db.select().from(conversations).where(sql`id = ${conversationId}`)
      expect(c!.status).toBe('new')
    })

    it('conversations, visitors and messages from before release 0.3 stay in private-chat mode and public (FR-36, FR-41)', async () => {
      const [c] = await db.select().from(conversations).where(sql`id = ${conversationId}`)
      expect(c!.deliveryMode).toBe('dm')
      const [v] = await db.select().from(visitors).where(sql`id = ${visitorId}`)
      expect(v!.tgTopicId).toBeNull()
      const [m] = await db.insert(messages).values({ conversationId, authorType: 'visitor', text: 'Hi' }).returning()
      expect(m!.visibility).toBe('public')
    })

    it('one visitor per external id within a workspace (SC-7)', async () => {
      await expect(
        db.insert(visitors).values({ workspaceId, externalId: '1001' }),
      ).rejects.toThrow()
    })

    it('conversation numbers are unique within a workspace', async () => {
      await expect(
        db.insert(conversations).values({ workspaceId, visitorId, number: 1 }),
      ).rejects.toThrow()
    })

    it('one operator record per Telegram user within a workspace', async () => {
      await expect(
        db.insert(operators).values({ workspaceId, tgUserId: 555_000_111, displayName: 'Jane' }),
      ).rejects.toThrow()
    })

    it('an operator watches a conversation at most once (FR-25)', async () => {
      await db.insert(watchers).values({ conversationId, operatorId })
      await expect(db.insert(watchers).values({ conversationId, operatorId })).rejects.toThrow()
    })
  })
})
