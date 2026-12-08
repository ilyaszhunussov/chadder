// FR-24: only members of the team chat can use the bot. Checked with getChatMember
// on every action, cached for 5 minutes.
import type { Api } from 'grammy'

export const MEMBERSHIP_TTL_MS = 5 * 60 * 1000

export class MembershipChecker {
  private cache = new Map<string, { member: boolean; expiresAt: number }>()

  constructor(
    private api: Api,
    private now: () => number = Date.now,
  ) {}

  async isMember(groupId: number, userId: number): Promise<boolean> {
    const key = `${groupId}:${userId}`
    const cached = this.cache.get(key)
    if (cached && cached.expiresAt > this.now()) return cached.member

    let member = false
    try {
      const m = await this.api.getChatMember(groupId, userId)
      member =
        m.status === 'creator' ||
        m.status === 'administrator' ||
        m.status === 'member' ||
        (m.status === 'restricted' && m.is_member)
    } catch {
      // Telegram answers 400 for users it has never seen in the chat.
      member = false
    }
    this.cache.set(key, { member, expiresAt: this.now() + MEMBERSHIP_TTL_MS })
    return member
  }

  forget(groupId: number, userId: number): void {
    this.cache.delete(`${groupId}:${userId}`)
  }
}
