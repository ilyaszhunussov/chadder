# Chadder: contracts

Contracts define how the parts of the system exchange data. Implement them exactly as written; change them only together with this file. Requirement and scenario numbers (FR-x, SC-x) refer to [spec.md](spec.md).

Errors are always returned as:

```json
{ "error": { "code": "string", "message": "string" } }
```

## Widget → backend (REST)

| Method and path | Input | Result |
| --- | --- | --- |
| `POST /api/widget/session` | siteKey, pageUrl and identityToken (or anonymous form fields) | visitorToken (24 h) and the open conversation with its messages, if any |
| `GET /api/widget/conversation` | visitorToken | Current conversation and its messages (for reconnecting) |
| `POST /api/widget/messages` | text, attachmentIds | Message and conversation. If there is no open conversation, a new one is created |
| `POST /api/widget/attachments` | File up to 20 MB (multipart) | attachmentId |
| `POST /api/widget/conversation/end` | visitorToken | Conversation ended by the visitor |

## Backend → widget (WebSocket `/api/widget/ws`)

| Event | Data |
| --- | --- |
| `message.created` | Operator or system message |
| `conversation.assigned` | Operator name (first name only, FR-28) |
| `conversation.finished` | Who ended it: operator or visitor |

## Telegram → backend

- Webhook: `POST /api/telegram/webhook`. The secret comes in the `X-Telegram-Bot-Api-Secret-Token` header; requests without the right secret are rejected.
- Required update types: `message`, `callback_query`, `chat_member`, `my_chat_member`.
- Button data (`callback_data`):

| Value | Button |
| --- | --- |
| `take:<id>` | Take chat |
| `assign:<id>` | Assign (opens the operator list) |
| `assign_to:<id>:<operatorId>` | Operator picked in the Assign list |
| `check:<id>` | Check chat |
| `finish:<id>` | Finish conversation |
| `release:<id>` | Release |
| `unwatch:<id>` | Stop watching |
| `history:<today\|7d\|30d\|all>:<page>` | History period and page |
| `history_open:<id>` | Open a transcript from History |

`<id>` is the conversation id. Telegram limits `callback_data` to 64 bytes.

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
