// Anonymous mode (FR-3, FR-29): no login on the website. The visitor is bound to the
// browser by an unguessable id the widget keeps in localStorage; an optional form
// collects contact fields before the first message.
import { randomBytes } from 'node:crypto'
import type { Config } from '../config.js'

const ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/
const FIELD_MAX = 200
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Keeps a well-formed id; anything else means a new visitor (never an error). */
export function anonymousIdFrom(given: string | undefined): string {
  return given && ID_PATTERN.test(given) ? given : randomBytes(24).toString('base64url')
}

export const externalIdOf = (anonymousId: string) => `anon:${anonymousId}`

export type FormResult = { ok: true; attributes: Record<string, string> } | { ok: false; problems: string[] }

/** Only the configured keys are kept; values are trimmed and limited to 200 characters. */
export function validateForm(config: Config, form: Record<string, unknown>): FormResult {
  const attributes: Record<string, string> = {}
  const problems: string[] = []
  for (const field of config.identity.anonymousForm) {
    const raw = form[field.key]
    const value = typeof raw === 'string' ? raw.trim().slice(0, FIELD_MAX) : ''
    if (!value) {
      if (field.required) problems.push(`${field.key}: required`)
      continue
    }
    if (field.key.toLowerCase().includes('email') && !EMAIL.test(value)) {
      problems.push(`${field.key}: not an email address`)
      continue
    }
    attributes[field.key] = value
  }
  return problems.length ? { ok: false, problems } : { ok: true, attributes }
}

/** True while a required field is still missing (the widget shows the form, messages are refused). */
export function formNeeded(config: Config, attributes: Record<string, unknown>): boolean {
  if (config.identity.mode !== 'anonymous') return false
  return config.identity.anonymousForm.some((f) => f.required && !attributes[f.key])
}
