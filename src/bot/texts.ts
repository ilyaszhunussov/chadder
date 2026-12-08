// Bot texts. The team-facing bot speaks English (FR-26).
export const texts = {
  setupDone: (siteKey: string) =>
    [
      '✅ Chadder is connected to this group.',
      'New website chats will appear here as cards.',
      '',
      `Website key (siteKey): ${siteKey}`,
      'Team members: open a private chat with me and press Start, so I can send you chats.',
    ].join('\n'),
  setupAlreadyHere: '✅ Chadder is already connected to this group.',
  setupWrongCode: '❌ That setup code is not right. Check SETUP_CODE in your .env.',
  setupMissingCode: 'Send /setup <code>, where <code> is SETUP_CODE from your .env.',
  setupOtherGroup: '❌ Chadder is already connected to another group. One instance serves one group.',
  setupInPrivate: 'Send /setup <code> in your team group, not here.',
  notSetUp: "I'm not connected to a team group yet. Add me to your group and send /setup <code> there.",
  notMember: 'Sorry, this bot only works for members of the team group.',
  welcome: (firstName: string) =>
    `Hi, ${firstName}! New website chats appear in the team group. When you take one, the conversation continues here.`,
  nothingToReply: 'Nothing to reply to yet. New chats appear in the team group.',
} as const
