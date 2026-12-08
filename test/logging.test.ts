import { PassThrough } from 'node:stream'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb } from '../src/db/client.js'

describe('request logging (spec: Data privacy)', () => {
  const { db, pool } = createDb(inject('databaseUrl'))
  afterAll(async () => {
    await pool.end()
  })

  it('logs method and path only: no IP address, query string or headers', async () => {
    const stream = new PassThrough()
    let output = ''
    stream.on('data', (chunk) => (output += chunk.toString()))

    const app = buildApp({ db, logger: true, logStream: stream })
    await app.inject({
      method: 'GET',
      url: '/health?email=jane%40acme.example',
      remoteAddress: '203.0.113.7',
      headers: { 'user-agent': 'secret-agent' },
    })
    await app.close()

    expect(output).toContain('"path":"/health"')
    expect(output).not.toContain('203.0.113.7')
    expect(output).not.toContain('jane')
    expect(output).not.toContain('secret-agent')
  })
})
