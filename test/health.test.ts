import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb, runMigrations } from '../src/db/client.js'

describe('GET /health', () => {
  const { db, pool } = createDb(inject('databaseUrl'))

  beforeAll(async () => {
    await runMigrations(db)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('returns 200 when the database is reachable', async () => {
    const app = buildApp({ db })
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
    await app.close()
  })

  it('returns 503 when the database is unreachable', async () => {
    const broken = createDb('postgres://nobody:nothing@127.0.0.1:1/none')
    const app = buildApp({ db: broken.db })
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ status: 'error', database: 'unavailable' })
    await app.close()
    await broken.pool.end()
  })
})
