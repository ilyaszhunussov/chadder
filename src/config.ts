// Loads and validates chadder.config.yaml and environment variables
// (spec: "Configuration"). An invalid config stops the service with a list of problems.
import { readFileSync } from 'node:fs'
import { parse, YAMLParseError } from 'yaml'
import { z } from 'zod'

export const LOCALES = ['en', 'de', 'fr', 'it'] as const
export type Locale = (typeof LOCALES)[number]

/** FR-36: `dm` is the private chat with the bot, `topics` a topic per visitor in the team group. */
export const DELIVERY_MODES = ['dm', 'topics'] as const
export type DeliveryMode = (typeof DELIVERY_MODES)[number]

const MIN_SECRET_LENGTH = 32

const origin = z
  .string()
  .regex(/^https?:\/\/[^/\s]+$/, 'expected an origin like https://example.com (scheme and host, no path)')

const fileSchema = z.object({
  identity: z.object({
    mode: z.enum(['token', 'anonymous']),
    anonymousForm: z
      .array(
        z.object({
          key: z.string().min(1),
          label: z.string().min(1),
          required: z.boolean().default(false),
        }),
      )
      .default([]),
  }),
  // In anonymous mode the card shows the form fields instead (FR-6), so this may stay empty.
  card: z
    .object({
      fields: z.array(z.object({ claim: z.string().min(1), label: z.string().min(1) })).default([]),
      // FR-34: query parameters of the page address that the team may see; all others are dropped.
      pageQueryParams: z.array(z.string().min(1)).default([]),
    })
    .default({ fields: [], pageQueryParams: [] }),
  widget: z.object({
    defaultLocale: z.enum(LOCALES).default('en'),
    position: z.enum(['right', 'left']).default('right'),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'expected a hex colour like #2563eb')
      .default('#2563eb'),
    // Left out: the widget greets in the visitor's language (FR-26).
    greeting: z.string().min(1).optional(),
    privacyPolicyUrl: z.url().optional(),
    allowedOrigins: z.array(origin).min(1, 'list at least one website origin'),
  }),
  storage: z.object({ files: z.enum(['postgres', 's3']).default('postgres') }).default({ files: 'postgres' }),
  // FR-36: where operators talk to visitors. Configs from before release 0.3 have no telegram block.
  telegram: z.object({ mode: z.enum(DELIVERY_MODES).default('dm') }).default({ mode: 'dm' }),
})

const optional = z.string().min(1).optional()

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'is required'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  CHADDER_IDENTITY_SECRET: optional,
  TELEGRAM_BOT_TOKEN: optional,
  SETUP_CODE: optional,
  PUBLIC_URL: z
    .string()
    .regex(/^https:\/\/[^\s]+[^/\s]$/, 'expected an https URL without a trailing slash, like https://chat.example.com')
    .optional(),
  S3_ENDPOINT: optional,
  S3_BUCKET: optional,
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  S3_REGION: optional,
})

type FileConfig = z.infer<typeof fileSchema>
type EnvConfig = z.infer<typeof envSchema>

export interface Config extends FileConfig {
  env: {
    databaseUrl: string
    port: number
    host: string
    identitySecret?: string
    telegramBotToken?: string
    setupCode?: string
    publicUrl?: string
    s3?: { endpoint?: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string }
  }
}

export class ConfigError extends Error {
  constructor(
    readonly source: string,
    readonly issues: string[],
  ) {
    super(`Invalid configuration (${source}):\n${issues.map((i) => `  - ${i}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

function formatIssues(error: z.ZodError): string[] {
  // Messages only; zod issues never contain the rejected value itself.
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
}

export interface LoadConfigOptions {
  path?: string
  env?: Record<string, string | undefined>
}

export function loadConfig({
  path = process.env.CHADDER_CONFIG ?? 'chadder.config.yaml',
  env = process.env,
}: LoadConfigOptions = {}): Config {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new ConfigError(path, [
      `config file not found at ${path}; copy chadder.config.example.yaml or set CHADDER_CONFIG`,
    ])
  }

  let data: unknown
  try {
    data = parse(raw)
  } catch (e) {
    const detail = e instanceof YAMLParseError ? e.message.split('\n')[0] : 'cannot be parsed'
    throw new ConfigError(path, [`invalid YAML: ${detail}`])
  }

  const file = fileSchema.safeParse(data ?? {})
  // An empty line in .env (VAR=) arrives as an empty string; it means "not set".
  const setVars = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''))
  const vars = envSchema.safeParse(setVars)
  const issues = [
    ...(file.success ? [] : formatIssues(file.error)),
    ...(vars.success ? [] : formatIssues(vars.error)),
  ]
  if (!file.success || !vars.success) throw new ConfigError(path, issues)

  const crossIssues = checkCrossRules(file.data, vars.data)
  if (crossIssues.length > 0) throw new ConfigError(path, crossIssues)

  const e = vars.data
  return {
    ...file.data,
    env: {
      databaseUrl: e.DATABASE_URL,
      port: e.PORT,
      host: e.HOST,
      identitySecret: e.CHADDER_IDENTITY_SECRET,
      telegramBotToken: e.TELEGRAM_BOT_TOKEN,
      setupCode: e.SETUP_CODE,
      publicUrl: e.PUBLIC_URL,
      s3:
        file.data.storage.files === 's3'
          ? {
              endpoint: e.S3_ENDPOINT,
              bucket: e.S3_BUCKET!,
              accessKeyId: e.S3_ACCESS_KEY_ID!,
              secretAccessKey: e.S3_SECRET_ACCESS_KEY!,
              region: e.S3_REGION,
            }
          : undefined,
    },
  }
}

function checkCrossRules(file: FileConfig, env: EnvConfig): string[] {
  const issues: string[] = []
  if (file.identity.mode === 'token' && file.card.fields.length === 0) {
    issues.push('card.fields: list at least one field to show on the card')
  }
  if (file.identity.mode === 'token') {
    const secret = env.CHADDER_IDENTITY_SECRET
    if (!secret) {
      issues.push('CHADDER_IDENTITY_SECRET: is required when identity.mode is token')
    } else if (secret.length < MIN_SECRET_LENGTH) {
      issues.push(`CHADDER_IDENTITY_SECRET: must be at least ${MIN_SECRET_LENGTH} characters`)
    }
  }
  if (env.TELEGRAM_BOT_TOKEN) {
    if (!env.SETUP_CODE) issues.push('SETUP_CODE: is required when TELEGRAM_BOT_TOKEN is set')
    else if (env.SETUP_CODE.length < 6) issues.push('SETUP_CODE: must be at least 6 characters')
  }
  if (file.storage.files === 's3') {
    issues.push('storage.files: s3 is not supported yet; use postgres')
  }
  if (file.storage.files === 's3') {
    for (const name of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (!env[name]) issues.push(`${name}: is required when storage.files is s3`)
    }
  }
  return issues
}
