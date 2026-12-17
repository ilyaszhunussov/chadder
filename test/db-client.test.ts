// FR-30: the database going away for a moment must not stop Chadder.
import { describe, expect, it } from 'vitest'
import { createDb } from '../src/db/client.js'

describe('database pool', () => {
  it('a dropped idle connection is logged, not fatal', async () => {
    const { pool } = createDb('postgres://chadder:chadder@localhost:5432/chadder')
    expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow()
    await pool.end()
  })
})
