// How operators are shown to the team: "@username", or the first name without one.
import type { operators } from '../db/schema.js'

type Operator = Pick<typeof operators.$inferSelect, 'tgUsername' | 'displayName'>

export function operatorHandle(op: Operator): string {
  return op.tgUsername ? `@${op.tgUsername}` : (op.displayName.split(/\s+/)[0] ?? op.displayName)
}
