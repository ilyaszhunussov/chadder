import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Workspace } from '../src/workspace.js'
import { identityToken, testApp, testConfig, testDb } from './helpers.js'
import { textsFor, LOCALES as WIDGET_LOCALES } from '../widget/src/texts.js'
import { LOCALES } from '../src/config.js'

let app: FastifyInstance
let workspace: Workspace
let seq = 0

beforeAll(async () => {
  const config = testConfig()
  config.widget.defaultLocale = 'de'
  delete config.widget.greeting
  ;({ app, workspace } = await testApp(config))
})

afterAll(async () => {
  await app.close()
  await (await testDb()).close()
})

const session = async (claims: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/widget/session',
    payload: { siteKey: workspace.publicKey, identityToken: await identityToken({ sub: `loc-${Date.now()}-${++seq}`, ...claims }) },
  })

describe('widget language (FR-26)', () => {
  it('the session tells the widget the language from the token', async () => {
    expect((await session({ name: 'Marco Rossi', locale: 'it' })).json().locale).toBe('it')
    expect((await session({ name: 'Chloé Martin', locale: 'fr' })).json().locale).toBe('fr')
  })

  it('without a locale, or with one Chadder does not speak, it is widget.defaultLocale', async () => {
    expect((await session({ name: 'Jane Doe' })).json().locale).toBe('de')
    expect((await session({ name: 'Jane Doe', locale: 'es' })).json().locale).toBe('de')
  })

  it('the widget has every text in every supported language', () => {
    expect([...WIDGET_LOCALES].sort()).toEqual([...LOCALES].sort())
    const keys = Object.keys(textsFor('en')).sort()
    for (const locale of LOCALES) {
      const texts = textsFor(locale)
      expect(Object.keys(texts).sort()).toEqual(keys)
      for (const [key, value] of Object.entries(texts)) {
        const sample = typeof value === 'function' ? value('Anna') : value
        expect(sample, `${locale}.${key}`).toMatch(/\S/)
        if (typeof value === 'function') expect(sample, `${locale}.${key}`).toContain('Anna')
      }
    }
  })

  it('an unknown language falls back to English', () => {
    expect(textsFor('es')).toBe(textsFor('en'))
  })

  it('no greeting in the config: the widget uses its own greeting in the visitor language', async () => {
    expect((await session({ name: 'Jane Doe' })).json().widget.greeting).toBeNull()
    expect(textsFor('it').greeting).not.toBe(textsFor('en').greeting)
  })
})
