// Picks the card lines configured in card.fields from a visitor's stored attributes
// (FR-6). A claim missing from the token is simply not shown (FR-7).

export interface CardFieldConfig {
  claim: string
  label: string
}

export interface CardLine {
  label: string
  value: string
}

function lookup(attributes: Record<string, unknown>, path: string): unknown {
  let current: unknown = attributes
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function display(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  return undefined
}

export function resolveCardFields(
  attributes: Record<string, unknown>,
  fields: readonly CardFieldConfig[],
): CardLine[] {
  const lines: CardLine[] = []
  for (const field of fields) {
    const value = display(lookup(attributes, field.claim))
    if (value !== undefined) lines.push({ label: field.label, value })
  }
  return lines
}
