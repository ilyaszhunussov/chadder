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

Exact commands are added here as soon as they exist (task 1).

## Hard rules

- **Language.** Everything in the repository is in English: code, comments, docs, commit messages, UI texts. The widget is localized (en, de, fr, it); the bot speaks English.
- **Privacy.** Never log names, emails, phone numbers, message texts or tokens; log only IDs and technical events. No analytics, telemetry or external error trackers. The only outbound network calls are to Telegram (and S3 when enabled).
- **No customer data.** Nothing specific to any real customer goes into this repository: no names, domains, field mappings or configs. Examples use fictional companies (Acme, example.com).
- **Secrets.** Never commit `.env` or real tokens. Update `.env.example` when adding a variable.
- **Integration boundary.** Chadder never calls the website's API. The only inputs from a website are the `<script>` tag and the signed identity token.

## Repository layout

To be filled in as code appears. Planned: `src/` (server, bot, db), `widget/` (Preact widget), `examples/test-site/` (task 12), `specs/`.
