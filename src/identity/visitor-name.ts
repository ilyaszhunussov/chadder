/** The visitor's first name from the identity claims, or "Visitor". */
export function visitorFirstName(attributes: Record<string, unknown>): string {
  const name = typeof attributes.name === 'string' ? attributes.name.trim() : ''
  return name.split(/\s+/)[0] || 'Visitor'
}
