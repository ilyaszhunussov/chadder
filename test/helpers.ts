import { SignJWT } from 'jose'
import { inject } from 'vitest'
import type { Api } from 'grammy'
import { buildApp } from '../src/app.js'
import { syncCard } from '../src/bot/card-sync.js'
import { sendNotice } from '../src/bot/chat-keyboard.js'
import { relayVisitorMessage } from '../src/bot/relay.js'
import { deliverTaken } from '../src/bot/taken-delivery.js'
import type { Config } from '../src/config.js'
import { createDb, runMigrations, type Db } from '../src/db/client.js'
import type { Outbox } from '../src/queue.js'
import { ensureWorkspace, type Workspace } from '../src/workspace.js'

export const IDENTITY_SECRET = 'test-identity-secret-at-least-32-chars'
export const SITE_ORIGIN = 'https://acme.example'

export function testConfig(overrides: Partial<Config['identity']> = {}): Config {
  return {
    identity: { mode: 'token', anonymousForm: [], ...overrides },
    card: { fields: [{ claim: 'name', label: 'Name' }], pageQueryParams: [] },
    widget: {
      defaultLocale: 'en',
      position: 'right',
      color: '#2563eb',
      greeting: 'Hi! How can we help?',
      allowedOrigins: [SITE_ORIGIN],
    },
    storage: { files: 'postgres' },
    telegram: { mode: 'dm' },
    env: {
      databaseUrl: inject('databaseUrl'),
      port: 3000,
      host: '127.0.0.1',
      identitySecret: IDENTITY_SECRET,
    },
  }
}

let shared: Promise<{ db: Db; workspace: Workspace; close: () => Promise<void> }> | undefined

/** One migrated database and workspace per test file. */
export function testDb() {
  shared ??= (async () => {
    const { db, pool } = createDb(inject('databaseUrl'))
    await runMigrations(db)
    const { workspace } = await ensureWorkspace(db)
    return { db, workspace, close: () => pool.end() }
  })()
  return shared
}

export async function testApp(config: Config = testConfig()) {
  const { db, workspace } = await testDb()
  const app = await buildApp({ db, config, workspace })
  return { app, db, workspace }
}

/** An identity token as the website's backend would issue it. */
export function identityToken(claims: Record<string, unknown> & { sub: string }, secret = IDENTITY_SECRET) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('chadder')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(secret))
}

/** Runs Telegram work right away instead of through the queue, so tests are deterministic. */
export function inlineOutbox(
  db: Db,
  api: () => Api,
  config: Config,
  topicsCheck?: () => { refused(): Promise<unknown> } | undefined,
): Outbox {
  const outbox: Outbox = {
    // Tests run Telegram work synchronously, so jobs saved "in the transaction" run after the commit.
    inTransaction: () => {
      const jobs: (() => Promise<void>)[] = []
      return {
        card: async (id) => void jobs.push(() => outbox.card(id)),
        relay: async (conversationId, messageId) => void jobs.push(() => outbox.relay(conversationId, messageId)),
        afterCommit: async () => {
          for (const job of jobs.splice(0)) await job()
        },
      }
    },
    card: async (id) => void (await syncCard({ db, api: api(), config, topicsCheck }, id)),
    relay: async (_conversationId, messageId) =>
      void (await relayVisitorMessage({ db, api: api(), config, topicsCheck }, messageId)),
    taken: async (job) => void (await deliverTaken({ db, api: api(), config }, { ...job, since: new Date().toISOString() })),
    notify: async (conversationId, chatId, text, chatButtonsOf) =>
      void (await sendNotice(db, api(), { chatId, text, chatButtonsOf, conversationId })),
  }
  return outbox
}
