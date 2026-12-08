import { PassThrough } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { identityToken, testConfig, testDb } from './helpers.js'

describe('request logging (spec: Data privacy)', () => {
  afterAll(async () => {
    await (await testDb()).close()
  })

  it('logs method and path only: no IP address, query string or headers', async () => {
    const stream = new PassThrough()
    let output = ''
    stream.on('data', (chunk) => (output += chunk.toString()))

    const { db, workspace } = await testDb()
    const app = await buildApp({ db, config: testConfig(), workspace, logger: true, logStream: stream })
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

  it('never logs identity claims, tokens or message texts', async () => {
    const stream = new PassThrough()
    let output = ''
    stream.on('data', (chunk) => (output += chunk.toString()))
    const { db, workspace } = await testDb()
    const app = await buildApp({ db, config: testConfig(), workspace, logger: true, logStream: stream })

    const token = await identityToken({ sub: 'log-check-1', name: 'Jane Doe', email: 'jane@acme.example' })
    const session = await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey, identityToken: token },
    })
    await app.inject({
      method: 'POST',
      url: '/api/widget/messages',
      headers: { authorization: `Bearer ${session.json().visitorToken}` },
      payload: { text: 'My card number is 4111' },
    })
    await app.inject({
      method: 'POST',
      url: '/api/widget/session',
      payload: { siteKey: workspace.publicKey, identityToken: token + 'x' },
    })
    await app.close()

    expect(output).toContain('visitor message stored')
    expect(output).toContain('identity token rejected')
    for (const secret of ['Jane', 'jane@acme.example', '4111', token, session.json().visitorToken]) {
      expect(output).not.toContain(secret)
    }
  })
})
