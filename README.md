# Chadder

Open source helpdesk for small teams that live in Telegram.

A visitor writes in a widget on your website. A card appears in your team's Telegram group. Anyone in the group presses **Take chat** and replies to the visitor from a private chat with the bot. No CRM, no web admin panel.

> **Status:** early development. Nothing to install yet. The full quick start arrives with the first release.

## How it works

1. You add one `<script>` tag to your site.
2. A new conversation shows up in your Telegram group as a card with the visitor's details and first message.
3. An operator takes it and talks to the visitor through the bot. Others can watch, admins can reassign.
4. The whole history stays in your own PostgreSQL database and is searchable by period from the bot.

## Principles

- **Self-hosted.** One Docker container plus PostgreSQL, on your server, with your own bot.
- **Private by default.** No analytics, no telemetry. Visitor data lives only in your database; the only external service is Telegram.
- **Simple integration.** Logged-in visitors are identified with a short-lived signed token (JWT, HS256) issued by your backend. Sites without a login use anonymous mode.

## Documentation

- [Specification](specs/spec.md)
- [Contracts](specs/contracts.md)

## License

[MIT](LICENSE)
