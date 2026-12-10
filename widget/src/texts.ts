// Widget texts. English for now; de, fr and it arrive in task 15 (FR-26).
export const en = {
  title: 'Support',
  idle: 'Ask us anything — the team replies here',
  waiting: 'Waiting for an operator…',
  chattingWith: (name: string) => `You're chatting with ${name}`,
  joined: (name: string) => `${name} joined the chat`,
  greetingAuthor: 'Support',
  placeholder: 'Type a message…',
  send: 'Send',
  attach: 'Attach a file',
  endChat: 'End chat',
  endTitle: 'End this chat?',
  endBody: 'You can always start a new one.',
  cancel: 'Cancel',
  close: 'Close',
  open: 'Chat with us',
  privacy: 'Privacy policy',
  tooFast: "You're sending messages too fast. Please wait a moment.",
  tooLarge: 'Files can be up to 20 MB.',
  failed: 'Could not send. Please try again.',
  formIntro: 'Before we start, tell us how to reach you.',
  startChat: 'Start chat',
  formInvalid: 'Please check the fields marked above.',
}

export type Texts = typeof en
