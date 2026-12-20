// Widget texts in the four supported languages (FR-26). German and French address the
// visitor formally (Sie, vous); Italian informally (tu), as is usual in chat widgets.
const en = {
  title: 'Support',
  idle: 'Ask us anything — the team replies here',
  waiting: 'Waiting for an operator…',
  chattingWith: (name: string) => `You're chatting with ${name}`,
  joined: (name: string) => `${name} joined the chat`,
  greetingAuthor: 'Support',
  greeting: 'Hi! How can we help?',
  placeholder: 'Type a message…',
  send: 'Send',
  attach: 'Attach a file',
  endChat: 'End chat',
  endTitle: 'End this chat?',
  endBody: 'You can always start a new one.',
  cancel: 'Cancel',
  close: 'Close',
  open: 'Chat with us',
  newMessages: 'New messages',
  privacy: 'Privacy policy',
  edited: 'edited',
  tooFast: "You're sending messages too fast. Please wait a moment.",
  tooLarge: 'Files can be up to 20 MB.',
  failed: 'Could not send. Please try again.',
  formIntro: 'Before we start, tell us how to reach you.',
  startChat: 'Start chat',
  formInvalid: 'Please check the fields marked above.',
  finishedByOperator: (name: string) =>
    `${name} finished the chat. Thanks for reaching out! If you need anything else, just write — we'll start a new chat.`,
  finishedByVisitor: 'Chat ended. Thanks! Need anything else? Just send a new message.',
}

export type Texts = typeof en

const de: Texts = {
  title: 'Support',
  idle: 'Fragen Sie uns gern – das Team antwortet hier',
  waiting: 'Gleich ist jemand für Sie da…',
  chattingWith: (name) => `Sie chatten mit ${name}`,
  joined: (name) => `${name} ist dem Chat beigetreten`,
  greetingAuthor: 'Support',
  greeting: 'Hallo! Wie können wir helfen?',
  placeholder: 'Nachricht schreiben…',
  send: 'Senden',
  attach: 'Datei anhängen',
  endChat: 'Chat beenden',
  endTitle: 'Diesen Chat beenden?',
  endBody: 'Sie können jederzeit einen neuen beginnen.',
  cancel: 'Abbrechen',
  close: 'Schließen',
  open: 'Chatten Sie mit uns',
  newMessages: 'Neue Nachrichten',
  privacy: 'Datenschutzerklärung',
  edited: 'bearbeitet',
  tooFast: 'Sie senden zu schnell. Bitte warten Sie einen Moment.',
  tooLarge: 'Dateien dürfen höchstens 20 MB groß sein.',
  failed: 'Senden fehlgeschlagen. Bitte versuchen Sie es erneut.',
  formIntro: 'Bevor wir starten: Wie können wir Sie erreichen?',
  startChat: 'Chat starten',
  formInvalid: 'Bitte prüfen Sie die markierten Felder.',
  finishedByOperator: (name) =>
    `${name} hat den Chat beendet. Danke für Ihre Nachricht! Wenn Sie noch etwas brauchen, schreiben Sie einfach – wir starten einen neuen Chat.`,
  finishedByVisitor: 'Chat beendet. Danke! Brauchen Sie noch etwas? Senden Sie einfach eine neue Nachricht.',
}

// French puts a no-break space before ? ! and :
const fr: Texts = {
  title: 'Support',
  idle: 'Posez-nous vos questions, l’équipe vous répond ici',
  waiting: 'Un conseiller va vous répondre…',
  chattingWith: (name) => `Vous discutez avec ${name}`,
  joined: (name) => `${name} a rejoint la conversation`,
  greetingAuthor: 'Support',
  greeting: 'Bonjour ! Comment pouvons-nous vous aider ?',
  placeholder: 'Écrivez un message…',
  send: 'Envoyer',
  attach: 'Joindre un fichier',
  endChat: 'Terminer le chat',
  endTitle: 'Terminer cette conversation ?',
  endBody: 'Vous pourrez toujours en commencer une nouvelle.',
  cancel: 'Annuler',
  close: 'Fermer',
  open: 'Discuter avec nous',
  newMessages: 'Nouveaux messages',
  privacy: 'Politique de confidentialité',
  edited: 'modifié',
  tooFast: 'Vous envoyez des messages trop vite. Merci de patienter un instant.',
  tooLarge: 'Les fichiers ne doivent pas dépasser 20 Mo.',
  failed: 'Échec de l’envoi. Veuillez réessayer.',
  formIntro: 'Avant de commencer, dites-nous comment vous joindre.',
  startChat: 'Démarrer la conversation',
  formInvalid: 'Veuillez vérifier les champs indiqués.',
  finishedByOperator: (name) =>
    `${name} a terminé la conversation. Merci de nous avoir contactés ! Si vous avez besoin d’autre chose, écrivez-nous simplement : une nouvelle conversation commencera.`,
  finishedByVisitor: 'Conversation terminée. Merci ! Besoin d’autre chose ? Envoyez simplement un nouveau message.',
}

const it: Texts = {
  title: 'Assistenza',
  idle: 'Chiedici pure: il team risponde qui',
  waiting: 'A breve qualcuno ti risponderà…',
  chattingWith: (name) => `Stai chattando con ${name}`,
  joined: (name) => `${name} è ora in chat`,
  greetingAuthor: 'Assistenza',
  greeting: 'Ciao! Come possiamo aiutarti?',
  placeholder: 'Scrivi un messaggio…',
  send: 'Invia',
  attach: 'Allega un file',
  endChat: 'Termina chat',
  endTitle: 'Terminare questa chat?',
  endBody: 'Puoi sempre iniziarne una nuova.',
  cancel: 'Annulla',
  close: 'Chiudi',
  open: 'Scrivici',
  newMessages: 'Nuovi messaggi',
  privacy: 'Informativa sulla privacy',
  edited: 'modificato',
  tooFast: 'Stai inviando messaggi troppo velocemente. Attendi un momento.',
  tooLarge: 'I file possono pesare al massimo 20 MB.',
  failed: 'Invio non riuscito. Riprova.',
  formIntro: 'Prima di iniziare, dicci come contattarti.',
  startChat: 'Inizia la chat',
  formInvalid: 'Controlla i campi indicati.',
  finishedByOperator: (name) =>
    `${name} ha chiuso la chat. Grazie per averci scritto! Se ti serve altro, scrivi pure: inizieremo una nuova chat.`,
  finishedByVisitor: 'Chat terminata. Grazie! Ti serve altro? Invia semplicemente un nuovo messaggio.',
}

const all = { en, de, fr, it }

export const LOCALES = Object.keys(all) as (keyof typeof all)[]

/** Texts for a language; anything Chadder does not speak falls back to English. */
export function textsFor(locale: string): Texts {
  return all[locale as keyof typeof all] ?? en
}
