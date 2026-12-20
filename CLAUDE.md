# CLAUDE.md

Guidance for AI coding agents working in this repository.

## What this is

Chadder is an open source, self-hosted helpdesk: a website widget plus a Telegram bot. A visitor writes in the widget, a card appears in the team's Telegram group, an operator takes it and replies through a private chat with the bot.

## Source of truth

- [`specs/spec.md`](specs/spec.md) is the specification: scenarios (SC-x), functional requirements (FR-x), data model, acceptance criteria and the work plan.
- [`specs/contracts.md`](specs/contracts.md) defines the APIs, WebSocket events, Telegram callback data and the identity token format.
- Code follows the spec. If the spec is ambiguous, contradicts itself or something is missing, stop and ask; do not guess. If a change to the spec is needed, propose it and update the spec in the same commit once agreed.
- FR-8 is intentionally missing; do not renumber requirements.

## How we work

- One task from the "Work plan" table in `specs/spec.md` per session, in order. Do not start the next task until the current one is reviewed and committed.
- For every task: read the referenced FR and SC, write tests first from the scenarios and acceptance criteria, then implement, then run the full test suite.
- Reference FR/SC numbers in test names and commit messages, e.g. `feat(bot): take chat atomically (FR-13, SC-3)`.
- Keep changes small and focused on the current task. No speculative features from the "Out of scope" list.

## Stack

- TypeScript (strict) everywhere, Node.js LTS.
- Backend: Fastify. Database: PostgreSQL via Drizzle ORM, migrations committed to the repo and applied on startup.
- Bot: grammY in webhook mode, same process. Queue: pg-boss in the same database (no Redis).
- Widget: Preact, bundled into one JS file, rendered inside Shadow DOM.
- Config: `chadder.config.yaml` + environment variables, validated with a schema at startup.
- Tests: Vitest. Integration tests run against a real PostgreSQL from Docker Compose.
- Local run: `docker compose up`.

## Commands

| Command | What it does |
| --- | --- |
| `docker compose up` | Run PostgreSQL, Chadder (dev config `chadder.config.dev.yaml`, dev-only secret) and the test website; http://localhost:3000/health, http://localhost:4000 |
| `docker compose up -d postgres` | Run only PostgreSQL, for local dev and tests |
| `npm run dev` | Run the server with reload (needs `DATABASE_URL`) |
| `npm test` | Run all tests; each run creates a fresh `chadder_test` database next to `DATABASE_URL` (default `postgres://chadder:chadder@localhost:5432/chadder`) |
| `npm run typecheck` | TypeScript check of `src/`, `test/` and `widget/` |
| `npm run build:widget` | Bundle the widget into `widget/dist/chadder.js` (served at `/widget.js`); fails over 50 KB gzipped |
| `npm run db:generate` | Generate a migration in `drizzle/` after changing `src/db/schema.ts` |
| `docker compose exec chadder node dist/dev/send-test-message.js "Hello" [visitor-id] [--file]` | Send a message as a fictional visitor (needs the bot set up); `--file` attaches a sample PDF; `--end [visitor-id]` presses End chat |

To try the bot locally: create a test bot with @BotFather, put `TELEGRAM_BOT_TOKEN`, `SETUP_CODE` and `PUBLIC_URL` in `.env`, run `cloudflared tunnel --url http://localhost:3000` and use the https address it prints as `PUBLIC_URL`, then `docker compose up`.

Releasing: set `version` in `package.json`, commit, then push a tag `vX.Y.Z`. `.github/workflows/release.yml` runs the checks and publishes `ghcr.io/<owner>/chadder:X.Y.Z`, `:X.Y` and `:latest` (amd64 and arm64). `.github/workflows/ci.yml` runs the checks on every push and pull request.

Migrations are applied automatically on startup. Never edit a migration that is already committed; generate a new one.

## Hard rules

- **Language.** Everything in the repository is in English: code, comments, docs, commit messages, UI texts. The widget is localized (en, de, fr, it); the bot speaks English.
- **Privacy.** Never log names, emails, phone numbers, message texts or tokens; log only IDs and technical events. No analytics, telemetry or external error trackers. The only outbound network calls are to Telegram (and S3 when enabled).
- **No customer data.** Nothing specific to any real customer goes into this repository: no names, domains, field mappings or configs. Examples use fictional companies (Acme, example.com).
- **Secrets.** Never commit `.env` or real tokens. Update `.env.example` when adding a variable.
- **Integration boundary.** Chadder never calls the website's API. The only inputs from a website are the `<script>` tag and the signed identity token.

## Repository layout

- `src/index.ts`: entry point; runs migrations, then starts the server.
- `src/app.ts`: Fastify app factory (`buildApp`), used by tests via `app.inject`.
- `src/config.ts`: loads and validates `chadder.config.yaml` + env (`loadConfig`); throws `ConfigError` with a list of problems.
- `src/identity/token.ts`: verifies identity tokens (HS256, `aud: chadder`); `src/identity/card-fields.ts`: picks card lines from `card.fields`.
- `src/workspace.ts`: creates the single workspace (siteKey, session secret) on first start.
- `src/finish.ts`: finishing a conversation by the operator or the visitor (atomic, adds the closing system message, clears watchers and active chats).
- `src/identity/visitor-name.ts`: the visitor's first name for labels.
- `src/visibility.ts`: the one filter that keeps internal notes (FR-41) out of the widget API, the WebSocket and file downloads.
- `src/attachments.ts`: files (FR-16): storage in PostgreSQL, ownership checks, safe download rules (only common images inline).
- `src/widget/`: widget REST API and WebSocket (`routes.ts`), conversation rules (`conversations.ts`), visitorToken (`visitor-token.ts`), live updates to open widgets (`live.ts`, `LiveHub`), per-visitor rate limits (`rate-limit.ts`), anonymous mode: browser id and form validation (`anonymous.ts`).
- `widget/src/`: the website widget (Preact in Shadow DOM): `index.tsx` (`Chadder.init`, `Chadder.logout`, FR-35), `App.tsx` (UI), `api.ts` (REST + WebSocket client), `state.ts` (pure state logic: events, unread badge, translated system messages; tested in `test/widget-state.test.ts`; the rendered widget is tested with happy-dom in `test/widget-user-switch.test.ts`), `texts.ts` (en, de, fr, it), `styles.ts`. Built by `scripts/build-widget.mjs`.
- `src/bot/`: Telegram bot (`bot.ts`: handlers and `/setup`; `membership.ts`: FR-24 check with a 5-minute cache; `webhook.ts`: webhook route; `inbox.ts`: Telegram updates saved before answering, handled once, retried by a sweeper (FR-30), so handlers must be safe to run again after a failure; `texts.ts`: all bot texts; `card.ts`: card rendering; `card-sync.ts`: post or edit the card from database state; `assignment.ts`: atomic take, release and assign; `taken-message.ts`: the operator's private message with the start of the conversation; `relay.ts`: visitor → operator, or into the visitor topic in topics mode (FR-39); `taken-delivery.ts`: the queued "You took chat" message and the unreachable assignee (FR-32); `operator-messages.ts`: operator → visitor (FR-15): the message map (`rememberDm`, every bot message in a private chat that belongs to a conversation must be recorded), reply routing, the check when saved, waiting messages for "Which chat is this for?", internal notes (FR-41) and operator edits (FR-43, `applyOperatorEdit`: the text changes, never where the message went); `chat-keyboard.ts`: the menu under the input field (chat actions, chat list, finish confirmation); `history.ts`: /history periods, pages and transcripts (split or .txt); `watchers.ts`: Check chat watchers and their copies; `group-events.ts`: an operator leaves (FR-19), the bot is removed or returns (FR-20); `topic-messages.ts`: what a member writes in a visitor topic (FR-40): which conversation it belongs to, commands, service messages, the `//` prefix; the handler is in `bot.ts` (reaches the visitor only from the assignee of a taken topics conversation, checked when saved); `topics.ts`: visitor topics (FR-38): create, rename, reopen, close, create again when deleted, all under a per-visitor lock so the card comes before the messages; `group-limit.ts`: about 20 messages a minute per group and `retry_after` on 429, installed on the bot API in `index.ts`; `topics-check.ts`: whether topics mode can work (FR-37): the group has topics and the bot the "Manage topics" right; the warning in General at most once an hour; the mode a new conversation starts in (`modeForNewConversation`, FR-36); state in memory only; `workers.ts`: queue workers).
- `src/queue.ts`: pg-boss send queue behind the `Outbox` interface. Card jobs use the `stately` policy keyed by conversation, so bursts collapse and a card is never posted twice; relayed messages use `key_strict_fifo`, so a conversation's messages keep their order. Failures retry with backoff (FR-21). Tests pass an inline `Outbox` to run Telegram work synchronously.
- `src/dev/send-test-message.ts`: sends a message as a fictional visitor, for trying the bot before the widget exists.
- `src/db/schema.ts`: Drizzle schema for the entities in the spec's data model; `src/db/client.ts`: pool and migrator.
- `drizzle/`: generated SQL migrations (committed).
- `test/`: Vitest tests against a real PostgreSQL; `test/helpers.ts` builds a test app, config, identity tokens and an inline `Outbox`; `test/fake-telegram.ts` stands in for the Telegram Bot API (records calls, delivers updates through the webhook, serves files for downloads).
- `specs/`: specification and contracts.

- `examples/test-site/server.mjs`: a fictional website without dependencies: log in as a test user (one per widget language), the widget loads, and `POST /chadder/identity-token` signs tokens with plain `node:crypto` (task 12). Needs `CHADDER_SITE_KEY` in `.env`.
- `examples/deploy/`: production `docker-compose.yml` (GHCR image, PostgreSQL, Caddy for HTTPS), `Caddyfile` and `.env.example`, used by the README quick start.
- `chadder.config.dev.yaml`: config for docker compose (allows the test website's origin); `chadder.config.anonymous.yaml`: the same in anonymous mode (`CHADDER_DEV_CONFIG=./chadder.config.anonymous.yaml docker compose up`, page http://localhost:4000/anonymous); `chadder.config.example.yaml` is the documented example.
