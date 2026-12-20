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

  // Take chat, Release, Assign (FR-10, FR-13, FR-14, FR-17)
  chatNotFound: 'This chat no longer exists.',
  chatFinished: 'This chat is already finished.',
  alreadyTaken: (handle: string) => `Already taken by ${handle}`,
  alreadyYours: 'This chat is already yours. Check your private chat with me.',
  startBotFirst: 'Open a private chat with me and press Start first, then try again.',
  // Topics mode (FR-39): the conversation stays in the visitor topic
  tookTopic: (n: number) => `You took chat #${n}. Reply right in this topic.`,
  releasedTopic: (n: number) => `You released chat #${n}.`,
  finishedTopic: (n: number) => `Chat #${n} finished.`,
  // FR-40: a message in a visitor topic that does not reach the visitor
  assignedInTopic: (admin: string, n: number, to: string) => `${admin} assigned chat #${n} to ${to}.`,
  visitorEnded: (visitor: string, n: number) => `🔚 ${visitor} ended chat #${n}.`,
  internalNote: '📝 Internal note: not sent to the visitor.',
  notSentTakeFirst: '📝 Not sent: take the chat first.',
  notSentFinished: (n: number) => `Not sent: chat #${n} is finished. The visitor's next message reopens this topic.`,
  notSentInDm: (n: number, who?: string) =>
    who ? `Not sent: chat #${n} is handled in private chat by ${who}.` : `Not sent: chat #${n} is handled in private chat.`,
  tookToast: (n: number) => `You took chat #${n}. Continue in your private chat with me.`,
  tookDmIntro: (n: number) => `You took chat #${n}. Just reply here — the visitor sees your messages in the widget.`,
  assignedDmIntro: (admin: string, n: number) =>
    `${admin} assigned chat #${n} to you. Just reply here — the visitor sees your messages in the widget.`,
  reassignedAway: (n: number, to: string) => `Chat #${n} was reassigned to ${to}.`,
  onlyAdminsAssign: 'Only chat admins can assign chats',
  assignPick: (n: number) => `Assign chat #${n} to:`,
  assignListSent: 'I sent you the list of operators in our private chat.',
  noOperators:
    'Nobody has started the bot yet. Team members need to open a private chat with me and press Start.',
  assignDone: (n: number, to: string) => `✅ Chat #${n} assigned to ${to}.`,
  alreadyAssignedTo: (to: string) => `Already assigned to ${to}`,
  operatorGone: 'This person is no longer in the team group.',
  notYours: 'This chat is not assigned to you.',
  released: (n: number) => `↩️ You released chat #${n}. It is back in the team group for anyone to take.`,
  releasedToast: 'Released',
  messagesSoFar: 'Messages so far:',

  // Messaging in the private chat (FR-15)
  noActiveChat:
    'You have several open chats. Reply to a message from the chat you mean, or pick one with /switch.',
  whichChat: 'Which chat is this for?',
  sentTo: (n: number, visitor: string) => `✅ Sent to chat #${n} · ${visitor}.`,
  pendingGone: 'This message is no longer waiting. Please send it again.',
  messageNotHandled: '⚠️ This message was not sent. Please send it again.',
  assigneeUnreachable: (who: string, n: number) => `⚠️ Couldn't reach ${who} in private chat. Chat #${n} is free again.`,
  reassignedNotSent: (n: number, to: string) => `Not sent: chat #${n} was reassigned to ${to}.`,
  assignedKeepActive: (n: number, active: number) =>
    `Chat #${n} is in your list. Your messages still go to chat #${active}; press “Switch to #${n}” to answer there.`,
  assignedPick: (n: number) => `Chat #${n} is in your list. Press “Switch to #${n}” or pick a chat below to reply.`,
  noOpenChats: 'You have no open chats. Take one in the team group.',
  notYourChatToReply: (n: number) => `Chat #${n} is not yours any more, so this message was not sent.`,
  pickChat: 'Choose the chat your messages go to:',
  switched: (n: number, visitor: string) => `Now replying to chat #${n} · ${visitor}.`,
  you: 'You',
  sentPrivately: 'Sent to your private chat with me.',
  messageTo: (visitor: string, n: number) => `Message to ${visitor} (#${n})`,
  finishAsk: (n: number, visitor: string) => `Finish chat #${n} with ${visitor}? They will see that the chat has ended.`,
  kept: (n: number) => `Chat #${n} stays open.`,
  // Finishing (FR-17)
  finishedDm: (n: number) => `✅ Chat #${n} finished.`,
  chatAlreadyFinished: (n: number) => `Chat #${n} is already finished, so this message was not sent.`,
  finishWhich: 'You have several open chats. Use /finish <number>, or the Finish button under the chat.',
  // History (FR-22) and Check chat (FR-25)
  historyFileCaption: (n: number) => `📜 Chat #${n}: the full transcript is long, so here it is as a file.`,
  watchStarted: (n: number, assignee: string) =>
    `👀 You're watching chat #${n} (taken by ${assignee}). New messages will appear here.`,
  alreadyWatching: (n: number) => `You are already watching chat #${n}.`,
  notTakenYet: 'Nobody has taken this chat yet. Take it instead.',
  watchCopy: (n: number, author: string, body: string) => `👀 #${n} · ${author}: ${body}`,
  onlyWatching: (n: number, assignee: string) => `You're only watching #${n} — only ${assignee} can reply.`,
  watchStopped: (n: number) => `Stopped watching chat #${n}.`,
  watchEndedByFinish: (n: number) => `✅ Chat #${n} finished. Watching stopped.`,
  notWatching: 'You are not watching this chat.',
  // Shown on a taken card: how the assignee got the chat
  assignedByNote: (admin: string) => `Assigned by ${admin}`,
  handedOverNote: (from: string) => `Handed over from ${from} (left the group)`,

  // Edge cases (FR-19, FR-20)
  leftReassigned: (who: string, count: number, to: string) =>
    `${who} left the group. ${count} open ${count === 1 ? 'chat was' : 'chats were'} reassigned to ${to}.`,
  leftReleased: (who: string, count: number) =>
    `${who} left the group. ${count} open ${count === 1 ? 'chat is' : 'chats are'} back in the pool for anyone to take.`,
  inheritedDmIntro: (who: string, n: number) =>
    `${who} left the group, so chat #${n} is yours now. Just reply here — the visitor sees your messages in the widget.`,
  botBack: (open: number) =>
    open === 0
      ? "I'm back! There are no open chats. Full history: /history in our private chat."
      : `I'm back! ${open} ${open === 1 ? 'chat is' : 'chats are'} still open — reposting ${open === 1 ? 'its card' : 'their cards'} below. Full history: /history in our private chat.`,
  // Topics mode (FR-37), posted in General
  topicsUnavailable:
    '⚠️ Topics mode needs topics turned on in this group and the "Manage topics" admin right for me. Until then, new chats are handled in private chat.',
  addedNotSetUp: 'Hi! To connect me to this group, send /setup <code> with SETUP_CODE from your .env.',
  unsupportedMedia: 'I can pass on text, photos and files. Please send it as one of those.',
  fileTooLarge: 'Files can be up to 20 MB. Please send a smaller file.',
  fileFailed: 'I could not get this file from Telegram. Please try sending it again.',
} as const
