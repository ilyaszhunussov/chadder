# Chadder

Open source helpdesk for small teams that live in Telegram.

A visitor writes in a widget on your website. A card appears in your team's Telegram group. Anyone in the group presses **Take chat** and replies to the visitor from a private chat with the bot. No CRM, no web admin panel.

- **Self-hosted.** One Docker container plus PostgreSQL, on your server, with your own bot.
- **Private by default.** No analytics, no telemetry. Conversations live in your database; the only outside service is Telegram (see [Data and Telegram](#data-and-telegram)).
- **Simple integration.** One `<script>` tag. Logged-in visitors are identified by a short-lived token your backend signs; sites without a login use anonymous mode. Chadder never calls your website's API.
- **Widget** in English, German, French and Italian, under 15 KB gzipped, isolated from your page's CSS.

## How it works

1. A visitor writes in the widget. A card with their details and first message appears in your team group.
2. An operator presses **Take chat**. The bot sends them the conversation in a private chat, and they reply there. The visitor sees the operator's first name and their answers in the widget.
3. Others can press **Check chat** to follow along without replying. Group admins can reassign a chat with **Assign**.
4. The operator or the visitor ends the chat. The whole history stays in your database; **/history** in the bot finds any conversation by period.

Everyone in the group can take chats. Whoever leaves the group stops being an operator, and their open chats go to the group owner.

## Quick start

You need a server with Docker and a domain (or subdomain) pointing to it, for example `chat.example.com`. Telegram only talks to bots over HTTPS; the setup below gets the certificate automatically.

### 1. Create the bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the steps.
2. Copy the token it gives you (`123456:ABC…`). Keep it secret.

### 2. Create the team group

1. Create a Telegram group for your support team (or use an existing one) and add the bot.
2. Make the bot an **admin** of the group. It needs no special rights; admin status is what lets it notice when someone leaves the group, so their chats can be handed over.

### 3. Start Chadder on your server

Make a folder and copy four files into it from this repository:

```sh
mkdir chadder && cd chadder
base=https://raw.githubusercontent.com/ilyaszhunussov/chadder/main
curl -fsSLO $base/examples/deploy/docker-compose.yml
curl -fsSLO $base/examples/deploy/Caddyfile
curl -fsSL $base/examples/deploy/.env.example -o .env
curl -fsSL $base/chadder.config.example.yaml -o chadder.config.yaml
```

Then edit them:

- **`Caddyfile`**: replace `chat.example.com` with your domain.
- **`.env`**: the bot token, a setup code of your choice, your `PUBLIC_URL`, and two random secrets (`openssl rand -hex 32` makes one).
- **`chadder.config.yaml`**: put your website's address in `widget.allowedOrigins` (for example `https://www.example.com`), and choose which visitor details the card shows. The comments in the file explain each option.

Start it:

```sh
docker compose up -d
docker compose logs chadder | grep siteKey
```

The log line shows your **siteKey** (`pk_…`). You will put it in the widget's script tag; it is not a secret.

### 4. Connect the bot to the group

In the team group, send:

```
/setup <your SETUP_CODE>
```

The bot confirms and shows the siteKey again. From now on it only works with this group.

Each team member then opens a private chat with the bot and presses **Start** once. The bot cannot write to someone who has never started it.

### 5. Add the widget to your website

```html
<script src="https://chat.example.com/widget.js" defer></script>
<script>
  window.addEventListener('DOMContentLoaded', () => {
    Chadder.init({
      siteKey: 'pk_…',
      // Your backend signs a fresh token for the logged-in user (next section).
      getIdentityToken: () =>
        fetch('/chadder/identity-token', { method: 'POST' }).then((r) => r.json()).then((r) => r.token),
    })
  })
</script>
```

Put it only on pages where the user is logged in. Without a valid token the widget stays hidden. For a website without a login, see [Anonymous mode](#anonymous-mode).

**Single-page apps.** If users log out or switch accounts without a page reload, tell the widget, so the next user never sees the previous user's chat:

```js
Chadder.logout()           // on logout: closes the chat and forgets it in this browser
Chadder.init({ … })        // after the next login, as above
```

As a safety net, the widget asks `getIdentityToken` again whenever the chat is opened, and starts over if the token belongs to someone else. Return `null` from `getIdentityToken` when nobody is logged in.

Write in the widget: the card appears in your group within seconds.

## Identity token

Your backend tells Chadder who the visitor is by signing a short-lived JWT with `CHADDER_IDENTITY_SECRET` (HS256). Chadder checks the signature and stores the details, so they appear on the card. It never sees your sessions or passwords.

| Claim | Required | Meaning |
| --- | --- | --- |
| `sub` | yes | The user's ID on your website. The same ID gets back their open conversation on any device |
| `aud` | yes | Always `chadder` |
| `iat`, `exp` | yes | Issued and expiry time; 5 minutes is plenty |
| `name` | no | Full name |
| `preferred_username` | no | Login on your website |
| `email` | no | Email |
| `phone_number` | no | Phone, E.164 format (`+41…`) |
| `locale` | no | Widget language: `en`, `de`, `fr` or `it` |
| `meta` | no | An object with anything else: company, plan, internal IDs |

Which of these the card shows is set in `card.fields` in `chadder.config.yaml`, for example `email` or `meta.companyName`.

### Node.js

With [`jsonwebtoken`](https://www.npmjs.com/package/jsonwebtoken), in an Express app:

```js
import jwt from 'jsonwebtoken'

app.post('/chadder/identity-token', requireLogin, (req, res) => {
  const user = req.user
  const token = jwt.sign(
    {
      sub: String(user.id),
      name: user.fullName,
      email: user.email,
      locale: user.locale, // en, de, fr or it
      meta: { companyName: user.company.name, plan: user.plan },
    },
    process.env.CHADDER_IDENTITY_SECRET,
    { algorithm: 'HS256', audience: 'chadder', expiresIn: '5m' },
  )
  res.json({ token })
})
```

A version without any library, using only `node:crypto`, is in [`examples/test-site/server.mjs`](examples/test-site/server.mjs).

### PHP

With [`firebase/php-jwt`](https://github.com/firebase/php-jwt) (`composer require firebase/php-jwt`):

```php
<?php
use Firebase\JWT\JWT;

// Only for a logged-in user; $user comes from your session.
$now = time();
$token = JWT::encode([
    'sub'    => (string) $user->id,
    'aud'    => 'chadder',
    'iat'    => $now,
    'exp'    => $now + 300,
    'name'   => $user->fullName,
    'email'  => $user->email,
    'locale' => $user->locale, // en, de, fr or it
    'meta'   => ['companyName' => $user->companyName, 'plan' => $user->plan],
], getenv('CHADDER_IDENTITY_SECRET'), 'HS256');

header('Content-Type: application/json');
echo json_encode(['token' => $token]);
```

## Anonymous mode

For websites without a login. In `chadder.config.yaml`:

```yaml
identity:
  mode: anonymous
  anonymousForm:            # asked before the first message; [] for no form
    - { key: name, label: Name, required: true }
    - { key: email, label: Email, required: true }
```

The widget needs only the siteKey:

```html
<script src="https://chat.example.com/widget.js" defer></script>
<script>
  window.addEventListener('DOMContentLoaded', () => Chadder.init({ siteKey: 'pk_…' }))
</script>
```

The card shows the form fields. The browser remembers the visitor, so their conversation survives reloads; after clearing the browser or on another device they start as a new visitor. `CHADDER_IDENTITY_SECRET` is not needed in this mode.

## Working in Telegram

**In the team group**, every conversation is one card that the bot keeps up to date:

- **Take chat**: the conversation is yours; the bot sends it to your private chat.
- **Check chat**: follow a chat someone else took, without replying.
- **Assign** (group admins only): hand the chat to a specific team member.

**In your private chat with the bot:**

- Just write: the visitor gets your message. Photos and files work too.
- With several chats open, the buttons under the input field switch between them; the input field shows who the message goes to. Replying (swipe or **Reply**) to a visitor's message also sends the answer to that chat.
- **Finish** ends the chat; **Release** gives it back to the team.
- **/history** finds past conversations by period and sends a transcript.

### Topics mode

Instead of private chats, each visitor can get their own topic in the team group: the card, the visitor's messages and the team's answers all live there, and the whole team sees every conversation. Turn it on with

```yaml
telegram:
  mode: topics             # dm (private chat with the bot, the default) | topics
```

and two settings in Telegram: turn on **Topics** in the group settings, and give the bot the **Manage topics** admin right. Until both are in place, the bot says so in General (at most once an hour) and new chats go to private chats as before.

In a visitor topic:

- **Take chat**, then just write in the topic: the visitor gets the messages of whoever took the chat. Photos and files work too.
- Messages from everyone else, and any message starting with `//`, are internal notes: the bot marks them with ✍, the visitor never sees them, and History keeps them with 📝.
- **Finish chat** (or `/finish` in the topic) ends the chat and closes the topic; the visitor's next message opens it again with a new card. **Release** gives the chat back to the team.

Switching the mode is a config change and a restart. Chats that are open keep going where they started; new ones use the new mode.

## Configuration

Settings are in `chadder.config.yaml` ([example with every option](chadder.config.example.yaml)), secrets in `.env`. Chadder checks both when it starts and, if something is wrong, refuses to start and says what.

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `SETUP_CODE` | Code for `/setup` in the group, at least 6 characters |
| `PUBLIC_URL` | Public HTTPS address of Chadder; the bot's webhook is registered there on start |
| `CHADDER_IDENTITY_SECRET` | Shared with your backend for signing identity tokens; at least 32 characters |
| `DATABASE_URL` | PostgreSQL connection (set by the deploy `docker-compose.yml`) |
| `TZ` | Time zone for History and transcripts, e.g. `Europe/Zurich`; UTC by default |

The widget's colour, corner, greeting, default language and privacy policy link are under `widget` in the config.

## Data and Telegram

- **Your database is the record.** Conversations, visitor details from the token or form, and files are stored in your PostgreSQL. Nothing is sent to us or to any analytics or error-tracking service.
- **Topics are named after the visitor** in topics mode (the first two card lines, e.g. name and company), so everyone in the group sees those in the topic list.
- **Telegram sees what the team sees.** Cards and messages pass through Telegram's servers, and group and bot chats are not end-to-end encrypted. This is the trade-off for answering from Telegram. Show on the card only the details the team really needs (`card.fields`).
- **Logs** contain IDs and technical events only: no names, emails, phone numbers, message texts or tokens.
- **Transcripts are kept** until you delete them from the database. Link your privacy policy in the widget with `widget.privacyPolicyUrl`.
- **Backups:** `docker compose exec postgres pg_dump -U chadder chadder > chadder-backup.sql`.

## Upgrading

```sh
docker compose pull && docker compose up -d
```

Database migrations run automatically when Chadder starts. To control upgrades, pin the image to a version in `docker-compose.yml` (for example `ghcr.io/ilyaszhunussov/chadder:0.1.0`) and change it when you are ready.

## Development

```sh
git clone https://github.com/ilyaszhunussov/chadder && cd chadder
npm install
docker compose up -d postgres
npm test
```

`docker compose up` runs Chadder with a test website at http://localhost:4000 for trying the widget end to end. [`CLAUDE.md`](CLAUDE.md) lists all commands and the code layout; [`specs/spec.md`](specs/spec.md) and [`specs/contracts.md`](specs/contracts.md) are the specification.

## License

[MIT](LICENSE)
