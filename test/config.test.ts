import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config.js'

const SECRET = 'a'.repeat(32)
const baseEnv = {
  DATABASE_URL: 'postgres://chadder:chadder@localhost:5432/chadder',
  CHADDER_IDENTITY_SECRET: SECRET,
}

function writeConfig(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'chadder-config-'))
  const path = join(dir, 'chadder.config.yaml')
  writeFileSync(path, yaml)
  return path
}

const minimal = `
identity:
  mode: token
card:
  fields:
    - { claim: name, label: Name }
widget:
  allowedOrigins: [https://example.com]
`

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn()
  } catch (e) {
    if (e instanceof ConfigError) return e
    throw e
  }
  throw new Error('expected ConfigError')
}

describe('config loading', () => {
  it('loads the example config shipped in the repository', () => {
    const config = loadConfig({ path: 'chadder.config.example.yaml', env: baseEnv })
    expect(config.identity.mode).toBe('token')
    expect(config.card.fields.map((f) => f.claim)).toContain('meta.companyName')
    expect(config.widget.allowedOrigins).toEqual(['https://example.com'])
  })

  it('fills in defaults for optional settings', () => {
    const config = loadConfig({ path: writeConfig(minimal), env: baseEnv })
    expect(config.identity.anonymousForm).toEqual([])
    expect(config.widget).toMatchObject({ defaultLocale: 'en', position: 'right', color: '#2563eb' })
    expect(config.storage.files).toBe('postgres')
    expect(config.env.port).toBe(3000)
  })

  it('refuses to start when the config file is missing, naming the path', () => {
    const err = errorOf(() => loadConfig({ path: '/nope/chadder.config.yaml', env: baseEnv }))
    expect(err.message).toContain('/nope/chadder.config.yaml')
  })

  it('refuses invalid YAML', () => {
    const err = errorOf(() => loadConfig({ path: writeConfig('identity: [unclosed'), env: baseEnv }))
    expect(err.message).toMatch(/YAML/i)
  })

  it('says exactly which setting is wrong', () => {
    const bad = minimal
      .replace('mode: token', 'mode: magic')
      .replace('widget:', 'widget:\n  position: middle')
    const err = errorOf(() => loadConfig({ path: writeConfig(bad), env: baseEnv }))
    expect(err.issues.some((i) => i.startsWith('identity.mode'))).toBe(true)
    expect(err.issues.some((i) => i.startsWith('widget.position'))).toBe(true)
  })

  it('rejects a colour that is not a hex code and an origin that is not a URL', () => {
    const bad = minimal.replace(
      'allowedOrigins: [https://example.com]',
      'allowedOrigins: [example.com]\n  color: blue',
    )
    const err = errorOf(() => loadConfig({ path: writeConfig(bad), env: baseEnv }))
    expect(err.issues.some((i) => i.startsWith('widget.color'))).toBe(true)
    expect(err.issues.some((i) => i.startsWith('widget.allowedOrigins'))).toBe(true)
  })

  it('requires DATABASE_URL', () => {
    const err = errorOf(() =>
      loadConfig({ path: writeConfig(minimal), env: { CHADDER_IDENTITY_SECRET: SECRET } }),
    )
    expect(err.issues.some((i) => i.startsWith('DATABASE_URL'))).toBe(true)
  })

  it('requires a long enough CHADDER_IDENTITY_SECRET in token mode, without echoing it', () => {
    const err = errorOf(() =>
      loadConfig({
        path: writeConfig(minimal),
        env: { ...baseEnv, CHADDER_IDENTITY_SECRET: 'short-secret' },
      }),
    )
    expect(err.issues.some((i) => i.startsWith('CHADDER_IDENTITY_SECRET'))).toBe(true)
    expect(err.message).not.toContain('short-secret')
  })

  it('does not need the identity secret in anonymous mode', () => {
    const anon = minimal.replace('mode: token', 'mode: anonymous')
    const config = loadConfig({
      path: writeConfig(anon),
      env: { DATABASE_URL: baseEnv.DATABASE_URL },
    })
    expect(config.identity.mode).toBe('anonymous')
  })

  it('treats an empty line in .env (VAR=) as not set', () => {
    const anon = minimal.replace('mode: token', 'mode: anonymous')
    const config = loadConfig({
      path: writeConfig(anon),
      env: { DATABASE_URL: baseEnv.DATABASE_URL, CHADDER_IDENTITY_SECRET: '', TELEGRAM_BOT_TOKEN: '', PORT: '', TZ: '' },
    })
    expect(config.env.identitySecret).toBeUndefined()
    expect(config.env.port).toBe(3000)
    const missing = errorOf(() =>
      loadConfig({ path: writeConfig(minimal), env: { DATABASE_URL: baseEnv.DATABASE_URL, CHADDER_IDENTITY_SECRET: '' } }),
    )
    expect(missing.issues).toContain('CHADDER_IDENTITY_SECRET: is required when identity.mode is token')
  })

  it('requires the S3 variables when files are stored in S3', () => {
    const s3 = minimal + 'storage:\n  files: s3\n'
    const err = errorOf(() => loadConfig({ path: writeConfig(s3), env: baseEnv }))
    expect(err.issues.some((i) => i.startsWith('S3_BUCKET'))).toBe(true)
    expect(err.issues).toContain('storage.files: s3 is not supported yet; use postgres')
  })

  it('needs at least one card field', () => {
    const noFields = minimal.replace('    - { claim: name, label: Name }\n', '').replace('fields:', 'fields: []')
    const err = errorOf(() => loadConfig({ path: writeConfig(noFields), env: baseEnv }))
    expect(err.issues.some((i) => i.startsWith('card.fields'))).toBe(true)
  })

  it('requires SETUP_CODE of at least 6 characters when the bot token is set', () => {
    const path = writeConfig(minimal)
    const missing = errorOf(() => loadConfig({ path, env: { ...baseEnv, TELEGRAM_BOT_TOKEN: '1:x' } }))
    expect(missing.issues.some((i) => i.startsWith('SETUP_CODE'))).toBe(true)
    const short = errorOf(() =>
      loadConfig({ path, env: { ...baseEnv, TELEGRAM_BOT_TOKEN: '1:x', SETUP_CODE: '123' } }),
    )
    expect(short.issues.some((i) => i.startsWith('SETUP_CODE'))).toBe(true)
  })

  it('accepts PUBLIC_URL only as an https URL without a trailing slash', () => {
    const path = writeConfig(minimal)
    expect(loadConfig({ path, env: { ...baseEnv, PUBLIC_URL: 'https://chat.example.com' } }).env.publicUrl).toBe(
      'https://chat.example.com',
    )
    for (const bad of ['http://chat.example.com', 'https://chat.example.com/']) {
      const err = errorOf(() => loadConfig({ path, env: { ...baseEnv, PUBLIC_URL: bad } }))
      expect(err.issues.some((i) => i.startsWith('PUBLIC_URL'))).toBe(true)
    }
  })
  describe('telegram.mode (FR-36)', () => {
    it('defaults to private-chat mode, also for configs from before release 0.3 without a telegram block', () => {
      expect(loadConfig({ path: writeConfig(minimal), env: baseEnv }).telegram).toEqual({ mode: 'dm' })
      expect(loadConfig({ path: writeConfig(minimal + 'telegram: {}\n'), env: baseEnv }).telegram.mode).toBe('dm')
    })

    it('accepts topics mode', () => {
      const config = loadConfig({ path: writeConfig(minimal + 'telegram:\n  mode: topics\n'), env: baseEnv })
      expect(config.telegram.mode).toBe('topics')
    })

    it('refuses an unknown mode, naming the setting', () => {
      const err = errorOf(() => loadConfig({ path: writeConfig(minimal + 'telegram:\n  mode: anyone\n'), env: baseEnv }))
      expect(err.issues.some((i) => i.startsWith('telegram.mode:'))).toBe(true)
    })

    it('is set in the example and dev configs', () => {
      expect(loadConfig({ path: 'chadder.config.example.yaml', env: baseEnv }).telegram.mode).toBe('dm')
      expect(loadConfig({ path: 'chadder.config.dev.yaml', env: baseEnv }).telegram.mode).toBe('dm')
    })
  })
})
