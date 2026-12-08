import { describe, expect, it } from 'vitest'
import { resolveCardFields } from '../src/identity/card-fields.js'

const fields = [
  { claim: 'name', label: 'Name' },
  { claim: 'preferred_username', label: 'Username' },
  { claim: 'meta.companyName', label: 'Company' },
  { claim: 'meta.companyId', label: 'Company ID' },
  { claim: 'email', label: 'Email' },
]

describe('card fields (FR-6, FR-7, SC-2)', () => {
  it('returns the configured fields in config order', () => {
    const attributes = {
      email: 'jane@acme.example',
      name: 'Jane Doe',
      preferred_username: 'jane',
      meta: { companyName: 'Acme Inc.', companyId: 42 },
    }
    expect(resolveCardFields(attributes, fields)).toEqual([
      { label: 'Name', value: 'Jane Doe' },
      { label: 'Username', value: 'jane' },
      { label: 'Company', value: 'Acme Inc.' },
      { label: 'Company ID', value: '42' },
      { label: 'Email', value: 'jane@acme.example' },
    ])
  })

  it('skips fields that are missing from the token (FR-7)', () => {
    expect(resolveCardFields({ name: 'Jane Doe' }, fields)).toEqual([{ label: 'Name', value: 'Jane Doe' }])
  })

  it('skips empty, null and non-scalar values', () => {
    const attributes = { name: '', email: null, meta: { companyName: { nested: true }, companyId: 0 } }
    expect(resolveCardFields(attributes, fields)).toEqual([{ label: 'Company ID', value: '0' }])
  })

  it('shows booleans as yes/no', () => {
    expect(resolveCardFields({ meta: { vip: true } }, [{ claim: 'meta.vip', label: 'VIP' }])).toEqual([
      { label: 'VIP', value: 'yes' },
    ])
  })
})
