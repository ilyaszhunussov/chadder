// Per-visitor rate limits for the widget (NFR: visitor messages are rate-limited).
// Sliding window in memory: one Chadder instance serves one website.

export interface RateLimit {
  /** True if the action is allowed now (and counts it). */
  hit(key: string): boolean
}

export function slidingWindow(limit: number, windowMs: number, now: () => number = Date.now): RateLimit {
  const hits = new Map<string, number[]>()
  return {
    hit(key) {
      const t = now()
      const recent = (hits.get(key) ?? []).filter((at) => t - at < windowMs)
      if (recent.length >= limit) {
        hits.set(key, recent)
        return false
      }
      recent.push(t)
      hits.set(key, recent)
      return true
    },
  }
}

export const MESSAGES_PER_MINUTE = 20
export const UPLOADS_PER_MINUTE = 10
