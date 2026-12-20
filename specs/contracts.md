# Chadder: contracts

Contracts define how the parts of the system exchange data. Implement them exactly as written; change them only together with this file. Requirement and scenario numbers (FR-x, SC-x) refer to [spec.md](spec.md).

Errors are always returned as:

```json
{ "error": { "code": "string", "message": "string" } }
```

## Widget → backend (REST)

All widget requests come from the website's origins listed in `widget.allowedOrigins`; other origins get `403 origin_not_allowed`. Every endpoint except `/session` needs the header `Authorization: Bearer <visitorToken>`.

The `visitorToken` is a JWT that Chadder signs with its own session secret (not `CHADDER_IDENTITY_SECRET`); it lives 24 hours. When it expires, the widget calls `/session` again.

| Method and path | Input | Result |
| --- | --- | --- |
| `POST /api/widget/session` | siteKey, pageUrl (stored without query string and fragment, except `card.pageQueryParams`, FR-34) and identityToken (the response also has `visitorId`, so the widget can tell when a session belongs to someone else, FR-35); in anonymous mode instead `anonymousId` (if this browser has one) and `form` (when submitting the form) | visitorToken (24 h), the widget settings, `formNeeded` and the open conversation with its messages, if any; in anonymous mode also `anonymousId` to keep in localStorage |
| `GET /api/widget/conversation` | visitorToken | Current conversation and its messages (for reconnecting) |
| `POST /api/widget/messages` | clientMessageId (a UUID the widget generates per message, FR-31), text (up to 4000 characters) and/or attachmentIds (up to 10 own, unused uploads) | `201` with message and conversation. If there is no open conversation, a new one is created. If this visitor already sent a message with this clientMessageId, `200` with that message and the conversation it belongs to, and nothing new is saved or sent to Telegram. Without clientMessageId (an older widget) every send is new |
| `POST /api/widget/attachments` | One file up to 20 MB as `multipart/form-data` | `201` with `{ attachmentId, filename, mimeType, size }`; send it with `POST /messages` |
| `GET /api/widget/attachments/:id` | visitorToken | The file, for the visitor who uploaded it or whose conversation it is in. JPEG, PNG, GIF and WebP are served inline; everything else as `application/octet-stream` download with `nosniff` |
| `POST /api/widget/conversation/end` | visitorToken | `200 { conversation: null }`: the open conversation is finished by the visitor (SC-6); `404 no_open_conversation` if there is none |

### Shapes

```ts
type Conversation = {
  id: string
  number: number                 // #142 on the card
  status: 'new' | 'taken' | 'finished'
  operatorName: string | null    // first name of the assignee; null while waiting
  createdAt: string              // ISO 8601
  messages: Message[]            // oldest first
}

type Message = {
  id: string
  authorType: 'visitor' | 'operator' | 'system'
  operatorName: string | null    // operator's first name only (FR-28): the author, or who finished the chat
  systemEvent: 'finished_by_operator' | 'finished_by_visitor' | null   // system messages only
  text: string | null            // system messages: the English text; the widget shows its own translation (FR-26)
  attachments: Attachment[]
  createdAt: string
  editedAt: string | null         // FR-43: when the operator last edited the text; null if never
}

type Attachment = {
  id: string                     // download with GET /api/widget/attachments/:id
  filename: string
  mimeType: string
  size: number                   // bytes
}
```

`POST /session` returns `{ visitorToken, anonymousId?, locale, formNeeded, widget: WidgetSettings, conversation: Conversation | null }`, where `locale` is the widget language (the token's `locale` if Chadder speaks it, otherwise `widget.defaultLocale`; always the default in anonymous mode) and `WidgetSettings` is `{ color, position, greeting, defaultLocale, privacyPolicyUrl, anonymousForm }` from the config (`greeting` is `null` when the config has none: the widget greets in the visitor's language; `anonymousForm` is `[]` in token mode); `GET /conversation` returns `{ conversation: Conversation | null }`; `POST /messages` returns `{ message, conversation }`.

Internal notes (`visibility: internal`, FR-41) are never part of these shapes: no endpoint returns them and no WebSocket event carries them, so `Message` has no visibility field.

When a conversation ends, Chadder adds a `system` message with the closing text from "Card and bot messages" in the spec. It is stored in English; the widget translates it in task 15 (FR-26).

### Error codes

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_message` | Body does not match the contract |
| 400 | `invalid_attachment` | An attachmentId is unknown, someone else's or already sent |
| 400 | `invalid_form` | Anonymous mode: a required form field is empty, or an email field is not an email |
| 400 | `form_required` | Anonymous mode: a message before the required form fields were given |
| 401 | `invalid_identity_token` | Identity token missing or rejected (FR-7) |
| 401 | `invalid_visitor_token` | visitorToken missing, invalid or expired |
| 403 | `origin_not_allowed` | Request from an origin not in `widget.allowedOrigins` |
| 404 | `unknown_site` | siteKey does not match this instance |
| 404 | `not_found` | File does not exist or is not the visitor's |
| 404 | `no_open_conversation` | End chat without an open conversation |
| 413 | `file_too_large` | Upload over 20 MB |
| 429 | `rate_limited` | More than 20 messages or 10 uploads per minute from one visitor |

## Backend → widget (WebSocket `/api/widget/ws`)

Connect to `/api/widget/ws?token=<visitorToken>` (browsers cannot set headers on a WebSocket; request logs never include the query). A bad or expired token closes the socket with code `4401`; the widget then starts a new session. Every frame is `{ "type", "data" }` and goes to all open tabs of that visitor only.

| Event | Data |
| --- | --- |
| `message.created` | A `Message`: an operator reply or a system message (the closing text) |
| `conversation.assigned` | `{ conversationId, operatorName }` (first name only, FR-28) on take, assign and handover; `operatorName: null` after Release (waiting again) |
| `message.updated` | A `Message` the operator edited, with its new text and `editedAt` (FR-43); replaces the message with the same `id` |
| `conversation.finished` | `{ conversationId, by: 'operator' \| 'visitor' }` |

## Embedding the widget

```html
<script src="https://chat.example.com/widget.js"></script>
<script>
  Chadder.init({
    siteKey: 'pk_…',                                  // printed by Chadder on first start
    getIdentityToken: () => fetch('/chadder/identity-token', { method: 'POST' })
      .then((r) => r.json()).then((r) => r.token),   // your backend issues it
  })
</script>
```

`GET /widget.js` serves the bundle; the widget talks to the origin it was loaded from (or `baseUrl` in `init`). If no session can be started (no valid identity token), the widget stays hidden.

For websites that switch users without a page reload (FR-35):

| Call | What it does |
| --- | --- |
| `Chadder.logout()` | Closes the WebSocket, forgets the visitorToken, the messages and the unread count (including what the widget keeps in localStorage), and hides the widget. Call it when the user logs out |
| `Chadder.init({ … })` again | Starts the widget for the next user. Calling it while a session is open first does what `logout()` does |

The widget also compares every new session with the current one (by `visitorId`), and asks for a fresh identity token each time the chat is opened: if it belongs to another user, or `getIdentityToken` returns `null`, it drops the previous user's session before showing anything.

## Telegram → backend

- Webhook: `POST /api/telegram/webhook`. The secret comes in the `X-Telegram-Bot-Api-Secret-Token` header; requests without the right secret get `401`. The update is saved by `update_id` and the webhook answers `200` only after that; an update already saved is answered `200` and ignored; if it cannot be saved, `500`, so Telegram retries (FR-30). The secret is derived from the bot token and the workspace's session secret, so there is nothing to configure; Chadder registers the webhook with it on startup when `PUBLIC_URL` is set.
- Required update types: `message`, `callback_query`, `chat_member`, `my_chat_member`.
- Button data (`callback_data`):

| Value | Button |
| --- | --- |
| `take:<id>` | Take chat |
| `view:<id>` | View chat: the conversation so far, sent privately, without taking it (new cards only) |
| `assign:<id>` | Assign: the bot sends the admin the operator list in a private chat |
| `assign_to:<id>:<operatorId>` | Operator picked in the Assign list |
| `check:<id>` | Check chat |
| `finish:<id>` | Finish conversation; in topics mode also "Finish chat" on the card |
| `release:<id>` | Release; in topics mode also on the card |
| `unwatch:<id>` | Stop watching |
| `switch:<id>` | Pick the conversation plain messages go to (from the /switch list, or "Switch to #142" in an assignment notice) |
| `send:<pendingId>:<id>` | "Which chat is this for?": send the waiting message to chat #id (FR-15). `<pendingId>` is the PendingDm id |
| `history:<today\|7d\|30d\|all>:<page>` | History period and page |
| `history_open:<id>` | Open a transcript from History |

`<id>` is the conversation **number** (the #142 shown on the card), not its UUID: Telegram limits `callback_data` to 64 bytes, and `assign_to` with two UUIDs would not fit. `<operatorId>` is the operator's Telegram user id.

Bot commands:

| Command | Where | What it does |
| --- | --- | --- |
| `/setup <code>` | Team group | Binds the group to this instance when `<code>` equals `SETUP_CODE`; replies with the siteKey and deletes the message with the code. Another group cannot take over a bound instance |
| `/start` | Private chat | Registers a team member as an operator; non-members are refused (FR-24). A member who presses a button before starting the bot is sent to `t.me/<bot>?start=team` instead of an error. `/start chat_<n>` comes from "Take chat" or "Check chat" on the card of one's own conversation (`t.me/<bot>?start=chat_<n>`); the bot has already switched to #n and sends nothing more |
| `/history` | Private chat | Period picker for History (FR-22); also in the bot's menu |
| `/finish [n]` | Private chat | Finishes chat #n, or the active one (or the only one) when no number is given; assignee only (FR-17) |
| `/switch [n]` | Private chat | Without a number: lists the operator's open chats as buttons. With a number: makes chat #n the active one (FR-15) |
| Menu buttons | Private chat | Not commands: texts of the persistent reply keyboard, never relayed to a visitor (FR-15). `#<n> · <name>` or `✅ #<n> · <name>`: make #n active. `🏁 Finish chat #<n>`: ask to confirm. `✔️ Yes, finish chat #<n>` / `✖️ Keep chat #<n>`: confirm or cancel. `↩️ Release chat #<n>`: release. `⬅️ All chats (<count>)`: show the list. A button for a chat that is no longer the operator's is answered with "not assigned to you" |

Watchers (Check chat, FR-25) get copies as `👀 #142 · Jane: <text>` and `👀 #142 · @anna: <text>`; replying to them is refused. History pages edit the message in place; a transcript is plain text, split into up to five messages of 4096 characters, otherwise sent as `chat-<n>.txt`.

Relayed visitor messages arrive in the operator's private chat as `#142 · Jane: <text>`, a text over one Telegram message in parts `#142 · Jane (1/2): <text>`; files arrive as photos (JPEG, PNG, WebP up to 10 MB) or documents with that label as the caption, and a text that does not fit into the caption follows as its own messages (FR-33). Photos and documents the operator sends go to the visitor, with the caption as the text; other media (voice, video, stickers) get a note. Where an operator's message goes is set by FR-15: a reply goes to the conversation of the replied message (looked up in DmMessage, never parsed from the text); a plain message goes to the active conversation; otherwise the bot asks "Which chat is this for?".

### Topics mode (release 0.3)

With `telegram.mode: topics` (FR-36) the rules above for the private chat apply only to conversations that started in private-chat mode. For conversations in topics mode:

- **Topics.** The bot creates the visitor topic with `createForumTopic` in the team group and stores its `message_thread_id` as `Visitor.tg_topic_id`; it uses `editForumTopic` to rename it, `closeForumTopic` when a conversation finishes and `reopenForumTopic` when the next one starts (FR-38). Every message for the conversation is sent with that `message_thread_id`. If Telegram answers that the thread does not exist, the bot creates a new topic, stores the new id and posts the card of the open conversation there.
- **Card.** Posted in the visitor topic. New: `take:<id>`, `assign:<id>`. Taken: `finish:<id>`, `release:<id>`, `assign:<id>`. No `view:<id>` and no `check:<id>` (FR-39).
- **Visitor messages.** Posted in the topic as `Jane: <text>`, long texts as `Jane (1/2): <text>`; files as photos or documents with that label as the caption, as in the private chat (FR-33). They go through the send queue in the conversation's order; the queue honours `retry_after` from Telegram.
- **Team messages.** A `message` update in the team group with a `message_thread_id` equal to a visitor's `tg_topic_id` belongs to that visitor's open conversation (FR-40). It is sent to the visitor when the conversation is in topics mode and taken, the author is the assignee, and the text does not start with `//`. Text, photos and documents are sent; other media get a note. Everything else from a member is saved as an internal note and marked with the `✍` reaction (`setMessageReaction`), or with a reply when the group does not allow that reaction (FR-41). Commands, messages from bots and service messages (topic created, closed, reopened, renamed) are never sent or saved as notes. Messages in General or in other topics are ignored.
- **Commands.** `/finish` in a visitor topic finishes that visitor's open conversation, with the same rights as the "Finish chat" button.
- **Edits (both modes, FR-43).** The bot also receives `edited_message`. An edit of an operator message that reached the visitor (found by the chat, the author and `tg_message_id`; in topics mode the visitor topic too) updates its text and `editedAt` while the conversation is open and sends `message.updated`; an internal note gets the new text for History only. Anything else is ignored.
- **Checks.** At startup, after `/setup`, when a topic call is refused, on `my_chat_member` and `migrate_to_chat_id` for the team group, and on a new conversation while topics mode is unavailable (at most once a minute), Chadder calls `getChat` (`is_forum` must be true) and `getChatMember` for the bot (`can_manage_topics` must be true). Otherwise it uses private-chat mode for new conversations and posts the warning from "Topics mode" in the spec in General, at most once an hour (FR-37).

## Website → Chadder (identity token)

A JWT signed with HS256 and the shared secret `CHADDER_IDENTITY_SECRET`. It reaches Chadder through the widget in `POST /api/widget/session`; Chadder never calls the website.

| Claim | Required | Meaning |
| --- | --- | --- |
| `sub` | yes | User ID on the website |
| `aud` | yes | always `"chadder"` |
| `iat`, `exp` | yes | lifetime, 5 minutes recommended |
| `name` | no | full name |
| `preferred_username` | no | login on the website |
| `email` | no | email |
| `phone_number` | no | phone in E.164 format |
| `locale` | no | `en`, `de`, `fr` or `it` |
| `meta` | no | object with site-specific fields |

Example payload (fictional data):

```json
{
  "sub": "1001",
  "name": "Jane Doe",
  "preferred_username": "jane",
  "email": "jane@acme.example",
  "phone_number": "+15550100",
  "locale": "en",
  "meta": { "companyId": 42, "companyName": "Acme Inc.", "plan": "pro" },
  "aud": "chadder",
  "iat": 1764572400,
  "exp": 1764572700
}
```
