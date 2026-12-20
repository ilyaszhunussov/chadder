# Chadder: specification

This is the source of truth for what Chadder does. Contracts between components live in [contracts.md](contracts.md).

## Overview

Chadder is an open source helpdesk: a visitor writes in a widget on a website, and a small team replies straight from Telegram, with no separate CRM or web admin panel.

- **Problem.** Small B2B teams need to handle website enquiries quickly and together. A full helpdesk is overkill for them, and the whole team already lives in Telegram.
- **Solution.** A website widget plus a Telegram bot. A new conversation arrives as a card in the team group chat. Any member can take it and talk to the visitor through a private chat with the bot or, in topics mode, in the visitor's own topic in the group.
- **Audience.** Teams of 2–15 people who handle website visitor enquiries.
- **Distribution.** Self-hosted, MIT license. Each team deploys its own instance with one command, on its own server and with its own bot. One instance serves one website and one Telegram group.

## Terms and roles

| Term | Meaning |
| --- | --- |
| Visitor | A person who writes in the widget on the website |
| Operator | A member of the team Telegram group who can take conversations |
| Admin | An administrator or the owner of the team group in Telegram (status administrator or creator). Only admins can assign conversations |
| Team chat | The Telegram group where the bot posts cards for new conversations |
| Conversation (session) | One exchange between a visitor and the team, from the first message to the end. One conversation has one card, however many messages it contains |
| Conversation card | The bot's message in the team chat: visitor data, first message, status and buttons |
| Identity mode | How Chadder learns who the visitor is: a signed identity token or anonymous mode (see "Visitor identification") |
| Delivery mode | Where operators talk to visitors: in a private chat with the bot (`dm`, the default) or in a topic per visitor in the team group (`topics`), see "Topics mode" |
| Visitor topic | In topics mode, the topic of the team group that belongs to one visitor: their cards, their messages and the team's replies |
| Internal note | A message from the team in a visitor topic that the visitor never sees (FR-41) |

## User scenarios

Nine scenarios cover the first version: five main ones and four edge cases. The Given / When / Then format turns them directly into automated tests.

**SC-1. New conversation and notification**

- **Given:** the widget is installed on the website, the bot is in the team chat, the visitor has no open conversation.
- **When:** the visitor sends a message in the widget.
- **Then:** a conversation with status "New" is created and one "New chat!" card appears in the team chat. Telegram notifies all members.
- **And if** the visitor keeps writing while the conversation is open, no new cards are created: the message counter on the existing card is updated.

**SC-2. Viewing visitor data**

- **Given:** the team chat has a card for a new conversation.
- **When:** an operator looks at the card.
- **Then:** they see the fields configured in `card.fields` (for example name, username, company, company ID, account manager, contacts) and the first message. Fields missing from the token are not shown.

**SC-3. Taking a conversation**

- **Given:** a conversation with status "New".
- **When:** an operator presses "Take chat".
- **Then:** the conversation is assigned to them. The card header shows "Already taken by @username" and the "Take chat" button becomes "Check chat". The operator receives the start of the conversation in a DM with a "Finish conversation" button.
- **And if** two operators press "Take chat" almost simultaneously, only the first one gets it. The second sees an alert "Already taken by @username".
- **And if** another member presses "Check chat", they start watching the conversation in their DM without being able to reply.
- **And also:** a taken conversation cannot be grabbed by another operator. Only an admin can hand it over, with the "Assign" button.

**SC-4. Talking to the visitor**

- **Given:** an operator has taken the conversation and it is open in their DM with the bot.
- **When:** the operator writes a reply to the bot.
- **Then:** the visitor sees it in the widget, and the visitor's replies arrive in the same DM, labelled with the conversation number.
- **And when** the operator presses "Finish conversation", the conversation ends. The visitor sees a closing message and the card changes to "Finished".

**SC-5. History**

- **Given:** the database contains conversations.
- **When:** a team member opens History in their DM with the bot and picks a period.
- **Then:** the bot lists the conversations for that period. Tapping one sends the full transcript with authors and timestamps, even if another operator handled it.

**SC-6. The visitor ends the conversation**

- **Given:** a conversation is open.
- **When:** the visitor presses "End chat" in the widget.
- **Then:** the conversation ends, the operator gets "🔚 Visitor ended chat #142" in their DM, and the card changes to "Finished by visitor".
- **And if** the visitor writes again later, a new conversation with a new card starts. The card links to the previous conversation.

**SC-7. The visitor cleared the browser or switched devices**

- **Given:** a logged-in visitor has an open conversation.
- **When:** they open the widget after clearing the browser or on another device.
- **Then:** the widget finds the conversation by the user ID from the identity token and shows the transcript. No new card is created.

**SC-8. An operator left the group**

- **Given:** an operator has unfinished conversations.
- **When:** they leave the team chat or are removed.
- **Then:** all their conversations go to an admin: the chat owner, or, if the owner is not a person, the first admin in the list. The admin receives them in a DM, the cards are updated, and the team chat gets a handover message.

**SC-9. The bot was removed from the group**

- **Given:** the database contains conversation history.
- **When:** the bot is removed from the team chat and later added back.
- **Then:** while the bot is gone, visitor messages are stored in the database and the widget shows "Waiting for an operator". When the bot returns, it posts a summary and reposts the cards of all unfinished conversations. The full history, including old conversations, is available in History.

Topics mode (release 0.3) adds three scenarios.

**SC-10. Topics mode: a conversation in the visitor's topic**

- **Given:** `telegram.mode: topics`, topics are turned on in the team group, and the bot is an admin with the "Manage topics" right.
- **When:** a visitor writes for the first time.
- **Then:** the bot creates a topic named after the visitor and posts the card there. The visitor's messages appear in that topic. An operator presses "Take chat" and writes in the topic; the visitor sees the reply in the widget. Nobody needs the private chat with the bot.
- **And when** the conversation ends, the topic is closed. The same visitor's next message reopens it with a new card.

**SC-11. Topics mode: another member writes in the topic**

- **Given:** topics mode, and @ilyas has taken the conversation.
- **When:** @anna writes in the visitor's topic.
- **Then:** the visitor does not see it. It is kept as an internal note, marked in the topic and shown in History. Only @ilyas's messages reach the visitor, and a message from anyone, @ilyas included, that starts with `//` is a note too.
- **And if** the conversation is still New, nobody's message reaches the visitor: the bot asks to take the chat first.

**SC-12. Switching the delivery mode**

- **Given:** operators have open conversations in their private chats with the bot.
- **When:** the config is changed to `telegram.mode: topics` and Chadder is restarted.
- **Then:** the open conversations continue and finish in the private chats; new conversations go to topics. Nothing is lost or sent twice.
- **And if** the mode is switched back, it works the same way the other round. The topics stay in the group as an archive and are reused when topics mode returns.

## Conversation flow

```mermaid
flowchart TD
    subgraph Visitor
        start((start)) --> writes[Writes in the widget]
        sees[Sees replies in the widget]
    end
    subgraph System
        create[Creates conversation, collects data]
        free{Free?}
    end
    subgraph Team["Team (group chat)"]
        card[Card in the chat, visible to all]
        claim[Operator presses Take chat]
        taken[Alert: Already taken]
        assign[Admin presses Assign]
    end
    subgraph Operator["Operator (DM)"]
        chat[Messaging in the bot DM]
        finish[Finish conversation]
        stop((end))
    end
    writes --> create --> card --> claim --> free
    free -- no --> taken
    free -- yes --> chat
    sees <--> chat
    chat --> finish --> stop
    assign -. reassigns .-> chat
```

The dashed line is an assignment: an admin hands the conversation to another operator. The visitor can also end the conversation (SC-6); their next message starts a new one. Any group member can open the history of any conversation.

## Card and bot messages

Each conversation gets one card, which the bot edits when the status changes. Bot and widget texts are in English. The data in the example is fictional.

```text
🆕 New chat! · #142
💬 3 messages              ← only after the second message

Name: Jane Doe
Username: jane
Company: Acme GmbH
Company ID: 42
Email: jane@acme.example
Phone: +1 555 0100
🌐 Page: /pricing

💬 "Hi! I can't upload my invoice — the Upload button does nothing."

[ ✋ Take chat ]  [ 👥 Assign ]
```

Each field line is `<label>: <value>` from `card.fields`, in config order. Visitor input is escaped, so it cannot inject Telegram formatting. If someone deletes the card, the next update posts a new one.

| State | Card header | Buttons |
| --- | --- | --- |
| New | 🆕 New chat! · #142 (after more messages: "💬 3 messages" and the last five messages) | Take chat, Assign, View chat |
| Taken | 💬 Chat #142 · Already taken by @ilyas, and under it "↪️ Assigned by @admin" or "↪️ Handed over from @anna (left the group)" when the chat was not taken directly | Check chat, Assign |
| Finished by operator | ✅ Chat #142 · Finished by @ilyas · 14 min | — |
| Finished by visitor | 🔚 Chat #142 · Finished by visitor | — |

Telegram cannot show a button to only some members of a group. So everyone sees "Assign", but a non-admin who presses it is refused.

| Event | Recipient | Text |
| --- | --- | --- |
| Operator took the conversation | Operator's DM | You took chat #142 with Jane Doe (Acme GmbH). Just reply here — the visitor sees your messages in the widget. [✅ Finish conversation] [↩️ Release] |
| Operator switched chats (button under the input field, /switch, or their own card) | Operator's DM | Now replying to chat #142 · Jane. and the last three messages of the chat |
| Visitor message | Operator's DM | #142 · Jane: \<text>; a long one in parts: #142 · Jane (1/2): \<text> |
| Attempt to take a taken conversation | Alert | Already taken by @ilyas |
| Non-admin pressed "Assign" | Alert | Only chat admins can assign chats |
| Admin assigned the conversation | New and previous operator | @admin assigned chat #142 to you. [💬 Switch to #142] / Chat #142 was reassigned to @anna. |
| Operator's message has no clear target (FR-15) | Operator's DM | Which chat is this for? [#142 · Jane] [#143 · Marco] |
| Operator wrote to a chat that is no longer theirs | Operator's DM | Not sent: chat #142 was reassigned to @anna. (or: chat #142 is finished.) |
| Operator's message could not be handled (FR-30) | Operator's DM, as a reply to that message | ⚠️ This message was not sent. Please send it again. |
| Assignee cannot be reached (FR-32) | Team chat | ⚠️ Couldn't reach @ilyas in private chat. Chat #142 is free again. |
| Operator finished the conversation | Visitor, in the widget | Ilyas finished the chat. Thanks for reaching out! If you need anything else, just write — we'll start a new chat. |
| Visitor pressed "End chat" | Visitor, in the widget (confirmation) | End this chat? You can always start a new one. [End chat] [Cancel] |
| Visitor ended the conversation | Visitor, in the widget | Chat ended. Thanks! Need anything else? Just send a new message. |
| Visitor ended the conversation | Operator's DM | 🔚 Jane ended chat #142. |
| Operator left the group | Team chat | @ilyas left the group. 2 open chats were reassigned to @owner. |
| Bot added back to the group | Team chat | I'm back! 3 chats are still open — reposting their cards below. Full history: /history |
| Nobody has taken the conversation yet | Visitor, in the widget (status) | Waiting for an operator… |

### Check chat: watching a taken conversation

On a taken conversation the "Take chat" button becomes "Check chat". Whoever presses it gets the transcript in their DM and then sees new messages from both sides, but cannot reply to the visitor. Watching stops with the "Stop watching" button or automatically when the conversation ends.

| Event | Text in the watcher's DM |
| --- | --- |
| Pressed "Check chat" | 👀 You're watching chat #142 (taken by @ilyas). New messages will appear here. [Stop watching] — followed by the transcript so far |
| New message in the conversation | 👀 #142 · Jane: \<text> or 👀 #142 · @ilyas: \<text> |
| Tried to reply to a conversation message | You're only watching #142 — only @ilyas can reply. |
| Conversation finished | ✅ Chat #142 finished. Watching stopped. |

### History in the bot

History is a section of the bot's DM; it does not exist in the team chat. It opens from the bot menu button or with the /history command.

1. The bot offers a period: [Today] [7 days] [30 days] [All time].
2. It lists the conversations for that period, newest first, 10 per page, with [← Prev] [Next →] buttons.
3. Tapping a conversation sends its transcript.

```text
📜 History · Last 7 days · 23 chats

[ #142 · 27 Nov · Jane · ✅ ]
[ #141 · 27 Nov · Anna M. · 💬 ]
[ #140 · 26 Nov · Marco R. · 🔚 ]
…
[ ← Prev ]  [ Next → ]
```

```text
📜 Chat #142 · Jane Doe (Acme GmbH)
Started 27 Nov 14:02 · Finished by @ilyas · 14 min

14:02 Jane: Hi! I can't upload my invoice…
14:05 @ilyas: Hi! Which file format are you uploading?
14:06 Jane: 📎 invoice.pdf
14:16 ✅ @ilyas finished the chat
```

A Telegram message holds up to 4096 characters. A long transcript is split into several messages; if there would be more than five, the bot sends a chat-142.txt file instead.

## Topics mode

Release 0.3 adds a second delivery mode (FR-36). In private-chat mode (`telegram.mode: dm`, the default, everything above) an operator talks to all their visitors in one private chat with the bot, and FR-15 decides where each message goes. In topics mode (`telegram.mode: topics`) each visitor has a topic in the team group, and the card, the visitor's messages and the team's replies all live there. A message goes to the visitor whose topic it is written in, so it cannot reach the wrong visitor, and the whole team sees every conversation as it happens. The trade-offs: there is no private conversation between one operator and a visitor, and all messages share the group's Telegram rate limit.

```text
Team group with topics
├─ General
├─ Jane Doe · Acme GmbH                    ← one topic per visitor
│    🆕 New chat! · #142 …  [Take chat] [Assign]
│    Jane: Are you there?
│    @ilyas: Hi Jane! Which file format?   → reaches the visitor
│    @anna: She's on the pro plan  ✍       → internal note
└─ Marco Rossi · Example AG  (closed)      ← finished; reopens with Marco's next message
```

| Event | Where | Text |
| --- | --- | --- |
| Visitor's first conversation in topics mode | Team group | A new topic "Jane Doe · Acme GmbH" with the card in it |
| Visitor message | Visitor topic | Jane: \<text>; a long one in parts: Jane (1/2): \<text> |
| Conversation taken | Visitor topic | The card is edited: 💬 Chat #142 · Already taken by @ilyas, buttons Finish chat, Release, Assign |
| Admin assigned the conversation | Visitor topic | @admin assigned chat #142 to @anna. |
| Internal note (FR-41) | Visitor topic | ✍ reaction on the note; if the group does not allow it, a reply: 📝 Internal note: not sent to the visitor. |
| Message in a New conversation | Visitor topic, as a reply | 📝 Not sent: take the chat first. [✋ Take chat] |
| Message in the topic of a finished conversation | Visitor topic, as a reply | Not sent: chat #142 is finished. The visitor's next message reopens this topic. |
| Message in a topic whose open conversation is handled in private chat (FR-42) | Visitor topic, as a reply | Not sent: chat #142 is handled in private chat by @ilyas. |
| Operator finished the conversation | Visitor topic | The card is edited to "Finished", then the topic is closed |
| Visitor ended the conversation | Visitor topic | 🔚 Jane ended chat #142. Then the topic is closed |
| Topics mode cannot work (FR-37) | General | ⚠️ Topics mode needs topics turned on in this group and the "Manage topics" admin right for me. Until then, new chats are handled in private chat. |

## Functional requirements

### Widget

- **FR-1.** The widget is added with a single `<script>` tag with the site's public key and shows a chat button in a corner of the screen. In identity-token mode the site's frontend passes it a signed token for the logged-in user (see "Visitor identification").
- **FR-2.** The visitor writes text and gets replies in real time over WebSocket.
- **FR-3.** In identity-token mode a conversation is bound to the user ID (`sub`), not to the browser. After clearing the browser or on another device, the widget shows the open conversation with its transcript (SC-7). In anonymous mode it is bound to the browser through a token in localStorage.
- **FR-4.** The visitor sees a status: "Waiting for an operator…" or "You're chatting with \<name>".
- **FR-5.** The widget has an "End chat" button with a confirmation. It ends the conversation from the visitor's side (SC-6).
- **FR-35.** The widget never shows one user's conversation to another, also on websites that switch users without reloading the page. `Chadder.logout()` closes the connection, forgets the session, the messages and the unread count, and hides the widget; `Chadder.init()` can then be called again for the next user. If a fresh identity token belongs to a different user (`sub`) than the current session, or `getIdentityToken` returns nothing, the widget drops the previous user's session the same way before showing anything. The widget asks for a fresh token every time the chat is opened, so a user switch is noticed before the chat is shown.
- **FR-26.** Widget texts use the language from `locale` in the token (en, de, fr, it), or `widget.defaultLocale` if it is missing or not one of these (always the default in anonymous mode). This includes the closing messages and, when `widget.greeting` is not set in the config, the greeting; a greeting set in the config is shown as written. The team-facing bot speaks English.
- **FR-27.** If an operator replied while the visitor was away, the widget button shows an unread badge with the number of replies. A reply counts as read once the visitor has had the widget open while it was there, or wrote after it; the browser remembers the last message seen (localStorage), so the badge survives reloads. No emails are sent.
- **FR-28.** The visitor sees the operator by first name only (from Telegram), without last name or username. The widget links to the site's privacy policy. Colour, screen corner and greeting are set in the config.

### Visitor data

How the visitor is identified is described in "Visitor identification"; what the card shows is set in "Configuration". FR-8 was removed; the gap in numbering is intentional.

- **FR-6.** Card fields are set in `card.fields`: token claim, label and order. In anonymous mode the card shows the form fields.
- **FR-7.** If the token lacks a claim listed in `card.fields`, that line is not shown on the card. On an invalid or expired token the widget requests a new one via `getIdentityToken`. If that one also fails verification, no conversation is created and an error without personal data is logged.
- **FR-34.** The page address is stored and shown without its query string and fragment (`/cars/123`, not `/cars/123?session=…#top`), because they can hold data the team should not see. Query parameters listed in `card.pageQueryParams` are kept; the list is empty by default.
- **FR-29.** In anonymous mode, before the first message the widget shows the form from `identity.anonymousForm`. Required fields are validated, by the widget and by Chadder, which refuses messages until they are given; values are trimmed to 200 characters, fields whose key contains "email" must be an email address. An empty field list means no form. The browser is remembered by a random `anonymousId` that Chadder issues and the widget keeps in localStorage, so the conversation survives reloads and the 24-hour session; a cleared browser starts as a new visitor. `card.fields` is not used in this mode: the card shows the form fields (FR-6).

### Notifications and the card

- **FR-9.** One card is created per conversation, not per message: on the first message of a new conversation. The format is in "Card and bot messages": the "New chat!" header, the fields from FR-6, the first message (up to 500 characters) and the website page (FR-34).
- **FR-10.** A new conversation's card has "Take chat" and "Assign" buttons. Once taken, the header shows "Already taken by @username" and "Take chat" becomes "Check chat" (FR-25). "Assign" works for admins only: the role is checked with `getChatMember` on press, others get an alert refusal.
- **FR-11.** When the status changes, the bot edits the card instead of posting a new message, to keep the chat clean.
- **FR-12.** New visitor messages in a conversation without an assignee do not create cards; they update the existing card: the counter and the visitor's last five messages (each cut at 300 characters, with "… 3 earlier messages" above them when there are more), so the team sees what it is about before taking it. "👁 View chat" on a new card sends the whole conversation so far to the presser's private chat without taking it. Once taken, the card shows only the first message again.

### Conversations and messaging

- **FR-13.** Any member of the team chat can take a conversation. Assignment is atomic: the first request wins. Another operator cannot grab a taken conversation.
- **FR-14.** An admin presses "Assign" and the bot sends them the list of operators in their private chat; the admin picks one there. The current assignee's consent is not needed; both get a DM notification. Being assigned a conversation does not change where the new assignee's messages go (FR-15): the notification has a button to switch to it. Telegram does not give bots the full member list, so the list contains team members who have started the bot at least once (/start). A member who has not started the bot cannot take chats either: the bot asks them to press Start first, because it cannot write to them otherwise.
- **FR-15.** The assignee talks to the visitor in a private chat with the bot. A message from the operator must never reach the wrong visitor, so where it goes follows these rules:
  - **Reply.** A reply (swipe or Reply) goes to the conversation of the message replied to, whatever that message is: text, photo, file, the "You took chat" message, a notice, or the operator's own earlier message. The bot remembers which conversation each message in the private chat belongs to; it does not read the number from the text.
  - **Plain message.** A message that is not a reply goes to the active conversation.
  - **Active conversation.** Only the operator's own action makes a conversation active: taking it, switching to it (the list, /switch, their own card, "Switch to #142"), picking it for a waiting message (below), or finishing or releasing the active one when exactly one other is left. An assignment by an admin, a handover (FR-19) or a visitor message never changes it. When the active conversation stops being the operator's through someone else (the visitor ended it, an admin reassigned it, a handover), there is no active conversation until the operator picks one.
  - **When the target is unclear, nothing is sent.** If a plain message has no active conversation, or the replied message belongs to no conversation, the bot does not send it and asks "Which chat is this for?" with a button per open conversation. Pressing one sends that very message (text, photo or file) there and makes that conversation active, so nothing has to be typed again; the message waits for 24 hours. Only the operator who wrote it can send it. With no open conversations the bot says so. If the replied message belongs to a conversation that is no longer the operator's, the bot says why (finished, reassigned to @anna) and does not offer to send it elsewhere.
  - **Checked when saved.** A message, or a file that has finished downloading, is saved only if at that moment the conversation is still taken by this operator; otherwise it is not sent and the bot says why. After a release, an assignment or the end of a conversation, the previous assignee cannot send anything to it.

  Buttons under the input field of the private chat form a small menu, and their texts are never sent to a visitor. For the active conversation they show its actions: "🏁 Finish chat #142" (asks "Yes, finish" / "Keep" first), "↩️ Release chat #142" and, only with several open conversations, "⬅️ All chats (3)". The list shows one button per open conversation ("✅ #142 · Jane", the mark on the active one); picking one makes it active and shows its actions. A conversation the operator takes opens with its actions; an assigned one is added to the list without becoming active. When the operator finishes or releases the active one, the one left becomes active, or the list is shown if several are left; when it stops being theirs through someone else, the list is shown. The menu disappears when no conversation is open. The input field names who the message goes to ("Message to Jane (#142)"). /switch does the same as the list. Switching shows the last three messages of that conversation. Pressing "Take chat" or "Check chat" on the card of one's own conversation switches to it and opens the private chat with the bot. Visitor messages reach the operator in the order they were written, in full (FR-33).
- **FR-16.** Text, photos and files up to 20 MB are supported both ways. Files a visitor sends before the conversation is taken show as "📎" on the card and reach the operator when they take it. Files are stored in PostgreSQL; S3 storage is planned but not available yet (`storage.files: s3` is refused at startup).
- **FR-17.** The assignee ends the conversation with "Finish conversation" (or /finish) or returns it to the shared pool with "Release". Finishing removes all watchers (FR-25) and the card loses its buttons.
- **FR-18.** A finished conversation is never reopened. The visitor's next message creates a new conversation and a new card that links to the previous one.
- **FR-43.** When an operator edits the text or caption of their message in Telegram (in the private chat or in a visitor topic) and that message reached the visitor, the widget shows the new text, marked "edited" in the visitor's language. This works only while the conversation is open; after it is finished an edit changes nothing. An edit never changes where a message went: a sent message stays sent, also when its new text starts with `//`, and a message that was not sent (an internal note, or a message the bot said was not sent) is not sent by editing it; a note's new text is kept for History. Replacing a photo or file is not followed, and neither are deletions: Telegram does not tell bots about them.

### Edge cases

- **FR-19.** If an operator leaves or is removed from the group, their unfinished conversations go to the chat owner (or, if the owner is not a person, to the first admin from `getChatAdministrators`). The bot learns about it from the `chat_member` update, which requires the bot to be a group admin (SC-8). If there is no human admin at all, the conversations go back to the shared pool. The person who left stops watching; if they rejoin, they can take chats again.
- **FR-20.** All conversations and messages are stored in Chadder's database; Telegram only displays them. If the bot is removed from the group (`my_chat_member` update), the widget keeps accepting messages and no cards are attempted. When the bot returns, it posts a summary and reposts the cards of unfinished conversations as new cards below it (SC-9).
- **FR-21.** Nothing is lost silently. A visitor message and the job that delivers it to Telegram (the card or the relay to the assignee) are saved in one transaction: a message the widget got `201` for always reaches Telegram once Telegram and the database are available, also after a restart. If Telegram is temporarily unavailable, messages wait in the send queue and are retried.
- **FR-30.** Every update from Telegram is saved by its `update_id` before the webhook answers, and handled from there. If it cannot be saved (the database is unavailable), the webhook answers with an error and Telegram sends it again. A failed handling is retried (8 attempts over about 6 minutes); an update that arrives twice is handled once, so the visitor never gets a message twice. The webhook waits for the handling at most 8 seconds and then answers anyway, so a slow update (a big file) is not resent by Telegram. If an operator's message still cannot be handled after the retries, the bot tells the operator, as a reply to that message, that it was not sent.
- **FR-31.** The widget gives every message an ID it generates (`clientMessageId`). Sending a message with an ID that is already saved returns the saved message instead of creating a second one, so resending after a lost connection makes no duplicate.
- **FR-32.** The private message an operator gets on taking, being assigned or inheriting a conversation (SC-3, FR-19) goes through the send queue with retries, like visitor messages, and in the same order. If the assignee cannot be reached (they blocked the bot or never started it, a visitor message to them is refused for that reason, or messages to them still fail after 10 minutes of retries), the conversation goes back to "New", the card shows it, and the group gets "⚠️ Couldn't reach @ilyas in private chat. Chat #142 is free again." Whoever takes it next gets everything the visitor wrote.
- **FR-33.** The operator always gets the visitor's full text. A relayed message longer than one Telegram message is split into parts labelled "#142 · Jane (1/2):"; when a file's text does not fit into its caption, the text follows in its own messages. The "You took chat" message never drops the start of the conversation: when the conversation so far does not fit into it, the conversation is sent before it as a transcript, split as in FR-23, and the message says the conversation is above. The card keeps its short previews (FR-9, FR-12).

### History and watching

- **FR-22.** History is a section of the bot's DM (menu button and /history command); it does not exist in the team chat. The period is chosen with Today, 7 days, 30 days and All time buttons; there are no other filters. Periods are calendar days in the server's time zone (`TZ`, UTC by default): Today starts at midnight, 7 days are today and the six days before. Conversations are listed 10 per page, newest first, including those from before the bot was removed. Tapping a conversation sends its transcript.
- **FR-23.** A transcript longer than 4096 characters is split into several messages. If there would be more than five, the bot sends a .txt file.
- **FR-24.** Only members of the team chat can use the bot. Membership is checked with `getChatMember` on every action (cached for 5 minutes).
- **FR-25.** "Check chat" on a taken conversation starts watching: the bot sends the presser the transcript and then copies of every new message in the conversation. The watcher cannot reply to the visitor. Watching ends with "Stop watching" or when the conversation ends. The assignee does not see the watchers.

### Topics mode

Release 0.3 (see "Topics mode"). The requirements above describe private-chat mode; these say what changes in topics mode.

- **FR-36.** `telegram.mode` sets where operators talk to visitors: `dm` (the private chat with the bot, the default) or `topics` (a topic per visitor in the team group). Each conversation records the mode it started in (`Conversation.delivery_mode`) and keeps it until it is finished, whatever the config says later (FR-42). For a conversation in topics mode these do not apply: the private-chat parts of SC-3, SC-4 and FR-14 (the "You took chat" message, "Switch to #142", having to start the bot before taking a chat), the previews and "View chat" of FR-12, FR-15, Check chat (FR-25: the whole group sees the topic), FR-32 and the "You took chat" part of FR-33. History (FR-22) works the same in both modes.
- **FR-37.** Topics mode needs topics turned on in the team group and the bot to be an admin with the "Manage topics" right. The bot then receives every message in the group (it is already an admin for FR-19). Chadder checks this at startup, after /setup and whenever Telegram refuses a topic call, and again without a restart: when the bot's status or rights in the group change (`my_chat_member`), after the group gets a new id, and on a new conversation while topics mode is unavailable (at most once a minute; that conversation still starts in private-chat mode). The result is kept in memory only, so after a restart the check runs again and the hourly warning may come sooner than an hour after the last one. If something is missing, it logs that, posts the warning from "Topics mode" in General (at most once an hour) and starts new conversations in private-chat mode until it is fixed, so no visitor is left without an answer. Turning topics on in a basic group makes it a supergroup with a new chat id; Chadder follows the `migrate_to_chat_id` update.
- **FR-38.** Each visitor has one topic (`Visitor.tg_topic_id`), created with their first conversation in topics mode. Its title is the values of the first two card lines (FR-6) joined by " · ", for example "Jane Doe · Acme GmbH", cut to 128 characters, or "Visitor #142" when both are empty; the bot renames the topic when they change. Later conversations of the visitor use the same topic: it is closed when a conversation finishes and reopened with the next one, and a closed topic accepts messages from admins only. If the topic was deleted, the bot creates a new one for the visitor and posts the card of the open conversation there.
- **FR-39.** In topics mode the card (FR-9) is posted in the visitor topic, one per conversation, and edited when the status changes (FR-11). Buttons: New — "Take chat" and "Assign"; Taken — "Finish chat", "Release" and "Assign". Every visitor message is posted in the topic as it arrives (`Jane: <text>`, long texts in parts as in FR-33, files as in FR-16), so the card keeps only the first message. Taking a conversation only edits the card. An assignment is announced in the topic, which notifies the new assignee. The assignee never needs the private chat with the bot, so the Assign list (FR-14) also includes members who have pressed a button or written in the group.
- **FR-40.** A message written in a visitor topic goes to that visitor's open conversation; there is nothing to pick and no active conversation. Only the assignee's messages reach the visitor, as in private-chat mode, so the team always knows who is answering:
  - Messages from other members are internal notes (FR-41), and so is any message that starts with `//`, the assignee's included.
  - While the conversation is New, no message is sent: it is kept as a note, and the bot replies "Not sent: take the chat first" with a "Take chat" button. Only the assignee can finish or release the conversation (FR-17).
  - Commands, bot messages and Telegram service messages are never sent. Messages in General or in a topic that belongs to no visitor are ignored. A message in the topic of a finished conversation, or of a visitor whose open conversation is in private-chat mode, is not sent, and the bot says why.
  - As in FR-15, a message, or a file that has finished downloading, is saved only if at that moment the conversation is still open and its author is still the assignee; otherwise it stays a note.
- **FR-41.** Internal notes are saved with the conversation (`Message.visibility: internal`), so History has them, marked "📝" in transcripts. They are never returned by the widget API or sent over the WebSocket; this is filtered in one place and covered by a test. The bot marks each note in the topic with the ✍ reaction; if the group does not allow that reaction, it replies to the note with "📝 Internal note: not sent to the visitor."
- **FR-42.** A change of `telegram.mode` applies to conversations created after the restart. Open conversations finish in the mode they started in; nothing is moved, copied or sent twice. After a switch to `dm` the topics stay in the group as an archive and are used again if topics mode returns. After a switch to `topics` earlier conversations are not copied into topics: the first card in a visitor's new topic links to their previous conversation as usual (FR-18), and History has the full transcripts.

## Data model and statuses

The model has ten entities and is stored in PostgreSQL. Chadder's database is the single source of truth: history does not depend on what is left in Telegram. `workspace_id` is there from the start so that a multi-tenant mode can be added later.

| Entity | Key fields |
| --- | --- |
| Workspace | id, name, public_key (the widget's siteKey), session_secret (signs visitorTokens), last_conversation_number, tg_group_id, bot_in_group (yes/no) |
| Visitor | id, workspace_id, external_id (`sub` from the identity token or an anonymous visitor ID, unique per workspace), attributes (JSON with the collected fields), attributes_updated_at, tg_topic_id (the visitor topic in topics mode, FR-38), tg_topic_title (its current title, so it is renamed only when the card lines change) |
| Operator | id, workspace_id, tg_user_id, tg_username, display_name, active_conversation_id, left_group_at |
| Conversation | id, number, workspace_id, visitor_id, status, assignee_id, assignment_note (how the assignee got it, shown on the card), finished_by (operator / visitor), previous_conversation_id, tg_card_message_id, page_url, delivery_mode (dm / topics, the mode it started in, FR-36; dm for conversations from before release 0.3), created_at, finished_at |
| Message | id, conversation_id, author_type (visitor / operator / system), author_id, visibility (public / internal: an internal note, FR-41; public by default), text, edited_at (when the operator last edited the text, FR-43), client_message_id (visitor messages, unique per visitor, FR-31), tg_message_id, delivered_to_tg_at, created_at. Attachments are linked through Attachment.message_id |
| Watcher | id, conversation_id, operator_id, created_at (watchers from Check chat; deleted on Stop watching and when the conversation ends) |
| Attachment | id, message_id (empty until the message is sent), filename, mime_type, size, data (bytea when `storage.files: postgres`) or s3_key (when s3) |
| DmMessage | tg_chat_id, tg_message_id, conversation_id: which conversation each message in an operator's private chat belongs to (relayed messages and files, notices, the "You took chat" message, the operator's own messages); used for replies (FR-15). Telegram message ids are unique per chat, but start over with a new bot, so the latest record wins |
| PendingDm | id, operator_id, text, tg_file_id, file_kind (photo / document), created_at: a message waiting for "Which chat is this for?" (FR-15); deleted when sent or after 24 hours |
| TelegramUpdate | update_id, payload, received_at, handled_at: updates saved before the webhook answers (FR-30); the payload is deleted once handled, the id is kept for 7 days to drop repeats |

**Conversation statuses:**

1. **New.** Created, no assignee, card in the chat with a "Take chat" button.
2. **Taken.** Has an assignee. "Release" returns it to "New", "Assign" changes the assignee.
3. **Finished.** Ended by the operator or the visitor. Final status: a new message creates a new conversation.

## Architecture and stack

Chadder is a standalone Fastify service in its own public repository under the MIT license. It connects to a website only through the widget and the identity token. Inside the service, the widget API, token verification and the Telegram bot share one PostgreSQL database.

```mermaid
flowchart LR
    widget["Website widget<br/>JS, Shadow DOM"]
    site["Website backend<br/>issues the identity token"]
    subgraph chadder["Chadder · Fastify"]
        api["Widget API<br/>REST + WebSocket"]
        data["Visitor data<br/>token verification · card fields"]
        bot["Telegram bot<br/>grammY, webhook, send queue"]
    end
    team["Team chat<br/>conversation cards"]
    dm["Operator's DM<br/>messaging, history"]
    pg[(PostgreSQL)]
    site --> widget
    widget <--> api
    bot <--> team
    bot <--> dm
    chadder --> pg
```

The stack was chosen for two criteria: one person can build it with an AI agent, and it is easy to connect to any website. Specific libraries can be swapped; the spec does not depend on them.

- **One language everywhere:** TypeScript on both the backend and the widget. Popular libraries that AI agents know well.
- **Backend:** Node.js + Fastify.
- **Database:** PostgreSQL via Drizzle. Locally everything starts with one Docker Compose command.
- **Bot:** grammY in webhook mode in the same process. Send queue: pg-boss in the same database, no Redis.
- **Widget:** TypeScript + Preact, bundled into a single JS file and isolated with Shadow DOM.
- **Integration with a website:** just two touch points — the `<script>` tag and the signed identity token. Chadder never calls the website's API and does not depend on its code.
- **Settings:** `chadder.config.yaml` and secrets in environment variables, validated against a schema at startup.
- **For vibe coding:** this spec lives in `specs/`, with `CLAUDE.md` in the root. The agent works through the tasks in "Work plan" one at a time and writes a test for each from the acceptance criteria.
- **Deployment:** one Docker container plus PostgreSQL. The Telegram webhook needs HTTPS. A ready image is published to GitHub Container Registry on every release (`ghcr.io/<owner>/chadder:<version>`), so nobody has to build it. Database migrations run automatically when the container starts, before the service accepts requests, so upgrading means changing the image version.

## Visitor identification

Chadder identifies the visitor in one of two ways; the mode is set in the config (`identity.mode`).

### Signed identity token

For websites with a login. The website's backend issues a short-lived JWT signed with the shared secret `CHADDER_IDENTITY_SECRET` (HS256 only). The frontend passes it to the widget: `Chadder.init({ siteKey, getIdentityToken })`. A function rather than a value, so the widget can fetch a fresh token. Chadder verifies the signature, expiry and `aud` and stores the claims in Visitor.attributes. The token itself is not stored, and Chadder never calls the website's API.

| Claim | Required | Meaning |
| --- | --- | --- |
| `sub` | yes | User ID on the website; used to restore the conversation (SC-7) |
| `aud` | yes | always "chadder" |
| `iat`, `exp` | yes | lifetime, 5 minutes recommended |
| `name` | no | full name |
| `preferred_username` | no | login on the website |
| `email` | no | email |
| `phone_number` | no | phone in E.164 format |
| `locale` | no | widget language: en, de, fr, it |
| `meta` | no | object with any site-specific fields (company, plan, internal IDs) |

Common fields use the standard OpenID Connect claim names; everything else goes into `meta`. The card shows the claims listed in `card.fields`, for example `email` or `meta.companyName`.

Issuing a token in Node.js (the README will also have a PHP example):

```js
import jwt from 'jsonwebtoken'

const token = jwt.sign(
  {
    sub: String(user.id),
    name: user.fullName,
    email: user.email,
    locale: user.locale,
    meta: { companyName: user.company.name, plan: user.plan },
  },
  process.env.CHADDER_IDENTITY_SECRET,
  { algorithm: 'HS256', audience: 'chadder', expiresIn: '5m' }
)
```

### Anonymous mode

For websites without a login. Before the first message the widget can show a form with fields from the config (for example name and email); the form can be turned off. The conversation is bound to the browser through a visitor token in localStorage: after clearing the browser a new conversation starts.

## Configuration

One Chadder instance serves one website and one Telegram group. Settings live in `chadder.config.yaml`, secrets in `.env`. The config is validated against a schema at startup: if it is invalid, the service refuses to start and says what is wrong.

On first start Chadder creates its workspace and generates two values, both stored in its database:

- **siteKey** (`pk_…`): the public key the website passes to `Chadder.init`. It is not secret, since it ends up in the website's HTML. Chadder prints it in the startup log, and the bot shows it after `/setup` (task 4).
- **Session secret**: signs the widget's `visitorToken`. It never leaves the server and is separate from `CHADDER_IDENTITY_SECRET`, so the website cannot create widget sessions on its own. See [`chadder.config.example.yaml`](../chadder.config.example.yaml) and [`.env.example`](../.env.example).

| Variable in .env | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `CHADDER_IDENTITY_SECRET` | Shared secret for signing identity tokens |
| `SETUP_CODE` | Code for binding the bot to the team group with /setup (at least 6 characters) |
| `TZ` | Time zone for History periods and transcript times, e.g. `Europe/Zurich` (default UTC) |
| `PUBLIC_URL` | Public HTTPS address of the instance; the Telegram webhook is registered at `PUBLIC_URL/api/telegram/webhook` on startup |
| `DATABASE_URL` | PostgreSQL connection |
| `S3_*` | Only when `storage.files: s3` |

Where operators talk to visitors is set in the `telegram` block of the config (release 0.3, see "Topics mode"). Switching the mode is a config change and a restart (FR-42).

```yaml
telegram:
  mode: dm                 # dm | topics: private chat with the bot, or a topic per visitor in the group
```

Topics mode also needs two settings in Telegram: topics turned on in the group settings, and the "Manage topics" right for the bot as a group admin (FR-37). The README describes both.

## Data privacy

Visitor data is stored only in the database on the server of the team that deployed Chadder.

- The only external place is Telegram. Cards and messages pass through its servers, and group chats are not end-to-end encrypted. This is a deliberate trade-off and is documented in the README.
- In topics mode every group member sees every conversation and every internal note as it happens. In private-chat mode the messages are in the assignee's private chat (and with watchers), though History is open to all members.
- No analytics, no telemetry, no external error trackers such as Sentry.
- Logs contain only conversation IDs and technical events: no names, emails, phone numbers or message texts.
- Transcripts are kept indefinitely; the widget links to the site's privacy policy (`widget.privacyPolicyUrl`).
- Only the service code goes into the public repository: no data or settings of specific customers. The repository contains an example config with a fictional company.

## Non-functional requirements and scope

**Requirements:**

- A card appears in Telegram within 5 s of the first message.
- Messages between the widget and Telegram are delivered in under 2 s.
- Widget size up to 50 KB gzipped. The widget does not block page load and is isolated from the page's CSS (Shadow DOM).
- The Telegram API rate-limits requests, so outgoing messages go through a queue with retries.
- In topics mode all messages go to one group, which Telegram limits to about 20 messages a minute. The queue waits as long as Telegram asks (`retry_after`), so under load a message can take longer than 2 s to appear in the group, but none is lost and a conversation's messages keep their order.
- Security: visitor data is verified by the identity token signature (HS256); Chadder never receives the website's sessions or passwords; the widget accepts requests only from allowed origins (CORS / Origin); visitor messages are rate-limited (20 messages and 10 uploads per minute per visitor).
- Where and how visitor data is stored is covered in "Data privacy".

**Out of scope for the first version:**

- Analytics, reports, SLA metrics, satisfaction ratings.
- A web admin panel: configuration is done through the config file and bot commands.
- Other channels: email, WhatsApp, social networks.
- Chatbots, AI auto-replies, reply templates.
- Auto-assignment and skill-based queues.
- Topics in the private chat with the bot (Bot API 9.3 and later). Each operator would get a topic per conversation in their own private chat, but the feature is still unstable and keeps the conversation away from the rest of the team; topics in the group (release 0.3) cover the same need.
- Working hours, auto-replies, email notifications and reminders about idle conversations. Also no SaaS mode (one instance for many teams), no custom widget themes or CSS, and no asymmetric token signing (RS256, JWKS).

## Acceptance criteria

The first version is done when every item passes on a test website with the widget and in a test Telegram group.

- [ ] A message from the widget creates a card in the team chat within 5 s (SC-1).
- [ ] The card shows all fields from `card.fields` for a visitor with an identity token (SC-2).
- [ ] Switching the mode (token → anonymous) is a config change, with no code changes.
- [ ] When two operators press "Take chat" at the same time, exactly one gets the conversation (SC-3).
- [ ] Text, a photo and a file arrive both ways in under 2 s (SC-4).
- [ ] An operator with two open conversations replies to the right one via reply and /switch.
- [ ] Any group member sees the full history of a conversation handled by someone else; a person outside the group is refused (SC-5, FR-24). A taken conversation cannot be taken by another operator; only a group admin can reassign it.
- [ ] A message after a conversation ends creates a new conversation and a new card linking to the previous one (FR-18).
- [ ] Three messages in a row in one conversation produce one card with a counter (FR-9, FR-12).
- [ ] A non-admin pressing "Assign" is refused; an admin hands the conversation to another operator (FR-14).
- [ ] "Finish conversation" and "End chat" end the conversation, and both sides see the texts from "Card and bot messages" (SC-4, SC-6).
- [ ] After clearing the browser the visitor sees their open conversation (SC-7).
- [ ] The conversations of an operator who left go to the chat owner (SC-8).
- [ ] After the bot is removed and added back, the history is intact and the cards of open conversations are reposted (SC-9).
- [ ] On a taken conversation the card shows "Already taken by @username" and a "Check chat" button. A watcher receives new messages but cannot reply (FR-25).
- [ ] History exists only in the bot DM and shows conversations for the chosen period (FR-22).
- [ ] A new person following the README deploys Chadder from the GHCR image from scratch and gets the first card in their group.
- [ ] Anonymous mode works with and without the form (FR-29).
- [ ] The widget shows texts in the language from `locale` and an unread badge (FR-26, FR-27).
- [ ] Logs contain no names, emails, phone numbers or message texts, and the service makes no requests anywhere except Telegram and its own database (and S3, if enabled).

### Release 0.2: reliability

- [ ] A reply to a visitor's photo or file in the private chat goes to that visitor's conversation, whatever conversation is active (FR-15).
- [ ] Being assigned a conversation while typing to another one does not change where the message goes. A message with no clear target is not sent; the bot asks which chat it is for and sends that same message to the chosen one (FR-14, FR-15).
- [ ] After a release, an assignment or the end of a conversation, nothing the previous assignee sends reaches the visitor, including a file that was still downloading (FR-15).
- [ ] A message the widget got `201` for reaches Telegram, also when Chadder restarts right after accepting it (FR-21).
- [ ] An operator message sent while the database is unavailable reaches the visitor once it is back, or the operator is told it was not sent. The same update delivered twice gives one message (FR-30).
- [ ] Sending the same message twice from the widget (same `clientMessageId`) saves one message (FR-31).
- [ ] If the assignee has blocked the bot, the conversation goes back to "New" and the group is told (FR-32).
- [ ] A 4,000-character first message and a photo with a 4,000-character text reach the operator in full, also in the "You took chat" message (FR-33).
- [ ] The card shows the page without query string and fragment (FR-34).
- [ ] After `Chadder.logout()` and a login as another user without a reload, the widget shows nothing of the first user (FR-35).
- [ ] All of the above, checked end to end with a real bot, two operators and two visitors, in Telegram on desktop and on a phone.

### Release 0.3: topics mode

- [ ] With `telegram.mode: topics`, a visitor's first message creates a topic with the card; the visitor's messages appear in it, and the assignee's messages in it reach the visitor (SC-10, FR-38, FR-39, FR-40).
- [ ] A visitor has one topic: finishing a conversation closes it, the next conversation reopens it, and a deleted topic is created again with the card of the open conversation (FR-38).
- [ ] Messages from members other than the assignee, messages in a New conversation and messages starting with `//` never reach the visitor and are marked as notes (SC-11, FR-40, FR-41).
- [ ] Internal notes never appear in the widget API or over the WebSocket; History shows them marked "📝" (FR-41).
- [ ] Without topics turned on or without the "Manage topics" right, Chadder says so in the log and in the group, and new conversations work in private-chat mode (FR-37).
- [ ] Switching `telegram.mode` both ways keeps open conversations in the mode they started in, with nothing lost or sent twice (SC-12, FR-42).
- [ ] 30 visitor messages within one minute across three conversations all appear in the group, in order within each conversation.
- [ ] An operator's edit of a sent message shows in the widget as edited, in both modes; notes and unsent messages are never sent by an edit (FR-43).
- [ ] All of the above, checked end to end with a real bot, two operators and two visitors, in Telegram on desktop and on a phone.

## Work plan

The agent works through the tasks in order, one per session: task → tests → review → commit. Tasks 2–10 are verified without the widget, using HTTP requests and a test bot in a test group. The whole product is built and tested on mock data: the test website from task 12 issues identity tokens for fictional users.

| # | Task | Covers | How to verify |
| --- | --- | --- | --- |
| 1 | Skeleton: Fastify + TypeScript, Docker Compose with PostgreSQL, migrations for the seven entities, `/health` | — | `docker compose up` starts the service, `/health` returns 200 |
| 2 | Config (`chadder.config.yaml` and `.env` with a schema) and identity token verification | FR-6, FR-7 | Tests: valid token, wrong signature, expired token, token without `meta` |
| 3 | Widget API: session, messages, conversation, the "one open conversation per visitor" rule | FR-3, FR-18 | Integration tests for SC-1 and SC-7 |
| 4 | Bot: webhook, binding the group with /setup, membership check | FR-24 | The bot replies in the group; a non-member is refused |
| 5 | Card: posting, editing, counter, send queue | FR-9, FR-11, FR-12, FR-21 | Three messages produce one card |
| 6 | Take, Release and Assign with the admin check | FR-10, FR-13, FR-14 | SC-3: two simultaneous presses; a non-admin is refused |
| 7 | DM messaging: relay both ways, reply and /switch, attachments | FR-15, FR-16 | SC-4 |
| 8 | Ending: Finish conversation, End chat, a new conversation after the end | FR-5, FR-17, FR-18 | SC-4, SC-6 |
| 9 | History in the bot (period, list, transcript) and Check chat | FR-22, FR-23, FR-25 | SC-3, SC-5 |
| 10 | Edge cases: operator leaving, bot removed and added back | FR-19, FR-20 | SC-8, SC-9 |
| 11 | Widget: Preact, Shadow DOM, WebSocket, statuses, End chat | FR-1, FR-2, FR-4, FR-5 | A test HTML page with the widget; walk through SC-1…SC-6 by hand |
| 12 | Integration example: a test website in the repository that issues identity tokens and embeds the widget | FR-1 | On the test website the card arrives with the token's fields |
| 13 | Deployment: Docker image, HTTPS, environment variables, webhook setup | — | All acceptance criteria pass on a staging instance |
| 14 | Anonymous mode: form from the config, conversation bound to the browser | FR-3, FR-29 | SC-1 in anonymous mode, with and without the form |
| 15 | Widget localization (en, de, fr, it), unread badge, operator name, privacy policy, colour and position | FR-26, FR-27, FR-28 | Test website with tokens in different locales |
| 16 | README: quick start (BotFather → group → docker compose up → /setup → script on the site), token examples in Node.js and PHP, a section on data and Telegram, example config | — | Someone with no context follows the README, deploys an instance and gets the first card |
| 17 | Releases: build the Docker image in GitHub Actions and publish it to GHCR on a version tag | — | Tag v0.1.0 publishes ghcr.io/\<owner>/chadder:0.1.0 |

### Release 0.2: reliability

The same way of working: one task per session, tests first. The order puts what can send a message to the wrong visitor first, and removes duplicates (task 19) before adding retries anywhere else.

| # | Task | Covers | How to verify |
| --- | --- | --- | --- |
| 18 | Reply routing: DmMessage for every message in the private chat; no switching on assignment or handover; "Which chat is this for?" with PendingDm; the check when saved | FR-14, FR-15 | Tests: reply to a photo, a file and a notice; assignment while typing; a file finishing its download after a reassignment |
| 19 | Telegram updates: save before answering, handle from the queue, drop repeats, retry, tell the operator on final failure | FR-30 | Tests: the same update twice gives one message; a database failure during handling is recovered |
| 20 | Visitor message and its delivery job in one transaction; `clientMessageId` in the widget and the API | FR-21, FR-31 | Tests: no accepted message without a job; a resend with the same ID gives one message |
| 21 | Unreachable assignee: the "You took chat" message through the queue; back to "New" and a notice in the group | FR-32 | Tests: blocked bot, failures for 10 minutes |
| 22 | Full texts: long relays in parts, text after a file, the conversation so far before "You took chat" | FR-33 | Tests: a 4,000-character message, a photo with a long text, a long first message |
| 23 | Page address without query string and fragment; `card.pageQueryParams` | FR-34 | Tests: the card and the database keep only the path and the allowed parameters |
| 24 | Switching users on the website: `Chadder.logout()`, `init()` again, reset on a token for another user | FR-35 | Logout and a login as another user without a reload show nothing of the first |
| 25 | Release 0.2.0 and the end-to-end check | Release 0.2 criteria | Every item of "Release 0.2: reliability" passes with a real bot |

### Release 0.3: topics mode

Starts after release 0.2 is out. The same way of working: one task per session, tests first.

| # | Task | Covers | How to verify |
| --- | --- | --- | --- |
| 26 | `telegram.mode` in the config; `Conversation.delivery_mode`, `Visitor.tg_topic_id`, `Message.visibility`; the topics check at startup and after /setup, the warning and private-chat mode as the fallback | FR-36, FR-37, FR-42 | Tests: a missing right gives the warning and a conversation in private-chat mode; a mode switch keeps open conversations where they started |
| 27 | Visitor topics: create, reuse, close, reopen, rename, create again when deleted; the card in the topic with its buttons; visitor messages posted in the topic; the group rate limit in the send queue | FR-38, FR-39 | SC-10; 30 messages in a minute arrive in order |
| 28 | Operator messages in topics: only the assignee reaches the visitor, the check when saved, files both ways | FR-40 | SC-10, SC-11: messages from the assignee, another member, in a New conversation and in a closed topic |
| 29 | Internal notes: `visibility`, the ✍ reaction or the reply, `//`, the filter in the widget API and WebSocket, notes in History | FR-41 | SC-11; the widget API never returns a note |
| 30 | Topics mode edge cases: the Assign announcement, an operator leaving, the bot removed and added back, End chat from the widget | FR-19, FR-20, FR-39 | SC-6, SC-8 and SC-9 in topics mode |
| 31 | Edited messages: `edited_message` in both modes, `Message.edited_at`, the `message.updated` event and "edited" in the widget | FR-43 | Tests: an edit in the private chat and in a topic reaches the widget; a note, an unsent message and a finished conversation stay as they are |
| 32 | Release 0.3.0 and the end-to-end check | Release 0.3 criteria | Every item of "Release 0.3: topics mode" passes with a real bot |

Planned next, each with its spec written before it starts: **0.4**, the widget (sending, sent and failed states with retry, End chat errors, a full resync after reconnecting), the last finished conversation in the widget, and files for the next assignee; **0.5**, the conversation's context from the website, the conversation queue in Telegram, reminders and working hours.

## Open questions

- [ ] Repository and package name: check that "chadder" is free on GitHub, npm and GHCR. A messenger with the same name existed in 2014.
