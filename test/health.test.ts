import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb } from '../src/db/client.js'
import { testApp, testConfig, testDb } from './helpers.js'

describe('GET /health', () => {
  afterAll(async () => {
    await (await testDb()).close()
  })

  it('returns 200 when the database is reachable', async () => {
    const { app } = await testApp()
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
    await app.close()
  })

  it('returns 503 when the database is unreachable', async () => {
    const { workspace } = await testDb()
    const broken = createDb('postgres://nobody:nothing@127.0.0.1:1/none')
    const app = await buildApp({ db: broken.db, config: testConfig(), workspace })
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ status: 'error', database: 'unavailable' })
    await app.close()
    await broken.pool.end()
  })
})
