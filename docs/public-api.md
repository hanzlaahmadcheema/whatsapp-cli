# Public API — expose the wa daemon over HTTPS with an API key

By default the wa daemon is local-first: it listens on `127.0.0.1:47310`
with an auto-generated token, and only the local `wa` CLI and MCP
server talk to it. Public API mode turns the same daemon into a key-guarded
HTTP(S) API that anyone can call from anywhere — the universal way to use
`wa` from another machine, a server, or someone else's app.

The WhatsApp session itself never leaves the host: you link the account once
(QR scan), the session lives in `.wwebjs_auth/` on the server, and the API
just sends and reads as that account.

> **Warning:** this exposes an automation endpoint for a WhatsApp account to
> the internet. Read the [Security notes](#security-notes) before you do it.
> Never expose plain HTTP with a key, and never share a key you would not
> want sending messages as you.

---

## Quick start

```bash
# 1. Pick a strong key (or let the daemon generate one — see below).
export WA_API_KEY="$(openssl rand -hex 32)"

# 2. Start the daemon on all interfaces, fixed port.
wa daemon --host 0.0.0.0 --port 47310 --tls-cert /etc/ssl/certs/wa.crt --tls-key /etc/ssl/private/wa.key

# 3. Call it from anywhere.
curl -X POST https://your-host:47310/send \
  -H "x-wa-token: $WA_API_KEY" \
  -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Hello from the API"}'
```

Base URL format: `http(s)://<host>:<port>`. Every request must carry the
key, either as the `x-wa-token` header or as `Authorization: Bearer <key>`.
Without it (or with a wrong one) the daemon answers `401 UNAUTHORIZED`.

No flags and no env vars means loopback only on reserved port `47310`, with
an auto-generated token. The default `session` cannot move to another port.
A named session may use its own free port from `1024`–`65535`; do not use
`3000`, `3001`, or the CRM's `47311`. Keep the default session on `47310`.

---

## Configuration

| Setting | Flag | Env var | Default |
| --- | --- | --- | --- |
| Listen host | `--host` | `WA_HOST` | `127.0.0.1` |
| Listen port | `--port` | `WA_PORT` | `47310` for default session; named sessions may choose another free port |
| API key | — | `WA_API_KEY` | auto-generated, stored in `.data/daemon.json` |
| TLS cert (PEM) | `--tls-cert` | `WA_TLS_CERT` | — |
| TLS key (PEM) | `--tls-key` | `WA_TLS_KEY` | — |
| Rate limit (req/min per IP+key, plus per key) | — | `WA_RATE_LIMIT_PER_MIN` | `60` |
| Scoped API keys (read/send/admin) | — | — | `.data/api-keys.json` (mode `0600`) |
| JSON body cap | — | `WA_BODY_LIMIT` | `1mb` (`512kb`, `1024`, `2gb` also work) |
| CORS origins (comma-separated) | — | `WA_CORS_ORIGINS` | none (CORS denied) |
| Send queue | `--queue` | `WA_QUEUE_ENABLED` | off (`0`) — `POST /send` stays synchronous |
| Delay between queued sends | `--send-delay-ms` | `WA_SEND_DELAY_MS` | `2000` |
| Extra random delay (0–jitter) | `--send-jitter-ms` | `WA_SEND_JITTER_MS` | `1000` |
| Per-contact cooldown | `--per-contact-cooldown-ms` | `WA_PER_CONTACT_COOLDOWN_MS` | `30000` |
| Daily send cap (0 = unlimited) | `--daily-cap` | `WA_DAILY_CAP` | `0` |
| Interactive option window | — | `WA_INTERACTIVE_TIMEOUT_MS` | `600000` (10 min) |

Flags beat env vars, env vars beat defaults. The queue settings are
explained in the Phase 3 section below.

### API keys

```bash
wa token show     # print the current key and the daemon base URL
wa token rotate   # generate a new key (restart the daemon to apply it)
```

- `WA_API_KEY`, when set, overrides the stored key. Rotate only takes effect
  once that variable is unset (the command warns you).
- `wa token show` prints the key in full — treat its output as a secret.
- The default key is the *admin* key: anyone with it can send, read, and
  manage the account. For anything less than full access, hand out a
  **scoped key** instead — see the Phase 4 section below (`wa keys create
  --name <name> --scope read|send|admin`). Scoped keys are checked on
  every route: a wrong scope answers `403 FORBIDDEN_SCOPE`, a missing or
  invalid key answers `401 UNAUTHORIZED` as before.

### TLS

Serve HTTPS directly from the daemon:

```bash
wa daemon --host 0.0.0.0 --port 47310 \
  --tls-cert /etc/ssl/certs/wa.crt --tls-key /etc/ssl/private/wa.key
# or: WA_TLS_CERT=... WA_TLS_KEY=... wa daemon --host 0.0.0.0 --port 47310
```

Binding to `0.0.0.0` without both TLS files fails at startup. The daemon
reads the files at startup; if they cannot be read it refuses to start with
a clear error. For a self-signed certificate, clients must opt out of verification
(e.g. `curl -k`); see the Caddy section for the recommended setup instead.

### Reverse proxy (recommended public path)

Keep the daemon on loopback and let Caddy terminate TLS with automatic
HTTPS. A ready-made `Caddyfile.example` ships in the repo root:

```bash
# Terminal 1: daemon stays local-only (the default).
wa daemon --host 127.0.0.1 --port 47310

# Terminal 2: point your domain's DNS at this machine, then:
caddy run --config Caddyfile.example --adapter caddyfile
# API is now at https://wa.example.com
```

Firewall the daemon port so it is only reachable through Caddy.

### Docker

```bash
WA_API_KEY="$(openssl rand -hex 32)" \
WA_TLS_CERT_FILE=/path/to/wa.crt WA_TLS_KEY_FILE=/path/to/wa.key \
  docker compose up -d
docker compose exec wa node bin/wa.js login   # link the account once
```

The compose file builds the image (`Dockerfile`), persists the session in
named volumes (`wa-auth`, `wa-data`), and refuses to start without
`WA_API_KEY`, `WA_TLS_CERT_FILE`, and `WA_TLS_KEY_FILE`. The certificate and
key files are mounted read-only; the container binds `0.0.0.0:47310` with
TLS. The image reproduces a local install: `npm ci` runs the
postinstall step that applies the whatsapp-web.js compatibility patch, and
Puppeteer's Chromium is downloaded at build time.

---

## API reference

All responses are JSON in the daemon's standard shape:
success `{ "ok": true, ... }`, failure `{ "ok": false, "error": { "code", "message" } }`.
Rate-limit breaches return `429` with code `RATE_LIMITED` and a
`Retry-After` header. Oversized JSON bodies return `413` with code
`BODY_TOO_LARGE`.

| Method | Path | Scope | Description |
| --- | --- | --- | --- |
| GET | `/health` | read | Liveness probe (`{ ok, state }`) |
| GET | `/status` | read | Daemon state, linked account, versions |
| POST | `/chats/:id/open` | admin | Open the exact chat JID in the linked WhatsApp Web session (best-effort; no message is sent) |
| GET | `/login` | admin | SSE stream of QR / login events |
| POST | `/send` | send | Send a text message (optional `quotedMessageId` for a quote-reply; optional `options` for emulated buttons/lists, Phase 7) |
| POST | `/send-poll` | send | Send a native poll (`{to, question, options: [2–12], allowMultiple?}`) (Phase 7) |
| GET | `/profile` | read | The linked account's profile (`{number, name, about}`) (Phase 7) |
| POST | `/profile` | send | Update the display name and/or about text (`{name?, about?}`) (Phase 7) |
| POST | `/chat/:id/typing` | send | Show / clear typing in a chat (`{typing: true\|false}`) (Phase 7) |
| POST | `/chat/:id/recording` | send | Show recording (voice-note) state in a chat (Phase 7) |
| POST | `/send-media` | send | Send an image/document (base64 payload; not subject to the 1 MB JSON cap) |
| POST | `/send-audio` | send | Send an audio file as audio (base64 payload; audio ≤ 16 MB) (Phase 6) |
| POST | `/send-voice-note` | send | Send an audio file as a voice note, opus/ogg preferred (Phase 6) |
| GET | `/groups?limit=50` | read | List groups (`{id, name, participantsCount, timestamp, lastMessage}`) (Phase 6) |
| GET | `/groups/:id` | read | Group detail (Phase 6) |
| GET | `/groups/:id/participants` | read | Group participants (`{id, name, number, isAdmin}`) (Phase 6) |
| POST | `/groups/:id/add` | send | Add participants (`{numbers: []}`) (Phase 6) |
| POST | `/groups/:id/remove` | send | Remove participants (`{numbers: []}`) (Phase 6) |
| POST | `/groups/:id/promote` | send | Promote participants to admin (`{numbers: []}`) (Phase 6) |
| POST | `/groups/:id/demote` | send | Demote participants from admin (`{numbers: []}`) (Phase 6) |
| POST | `/messages/:id/react` | send | React to a message (`{emoji}`; empty string removes it) |
| DELETE | `/messages/:id/react` | send | Remove the reaction from a message |
| POST | `/messages/:id/edit` | send | Edit one of your own sent messages (`{text}`, 1–65,000 chars) |
| DELETE | `/messages/:id` | send | Delete a message (`forEveryone` in body or query, default true) |
| POST | `/messages/:id/seen` | send | Mark one message seen — NOT SUPPORTED (see below) |
| GET | `/messages?since=&chatId=&limit=50&offset=0` | read | Replay stored messages in timestamp order (Phase 2) |
| GET | `/messages/:id` | read | One stored message, `404` when absent (Phase 2) |
| GET | `/messages/:id/status` | read | Delivery state for a message sent through this daemon (Phase 2) |
| GET | `/queue?status=pending\|failed\|all` | read | Queued / processing items (Phase 3; `enabled: false` when queue mode is off) |
| GET | `/queue/:id` | read | One queued item, `404` when absent (Phase 3) |
| POST | `/queue/:id/cancel` | send | Cancel a queued item (Phase 3) |
| POST | `/queue/retry-failed` | send | Re-queue every failed item (Phase 3) |
| GET | `/chats?limit=50` | read | Recent chats |
| GET | `/contacts?name=` | read | Address book, optionally filtered |
| GET | `/history?chatId=&limit=50` | read | Message history for a chat |
| GET | `/receive` | read | SSE stream of incoming messages |
| GET | `/search?query=&scope=&limit=20&offset=0` | read | Search messages, media, contacts, chats |
| GET | `/media/info?messageId=` | read | Metadata for a received attachment |
| POST | `/media/download` | read | Download a received attachment |
| GET | `/media/content?messageId=<id>` | read | Stream downloaded attachment bytes with MIME type, filename, size and Range support; existing POST metadata response is unchanged |
| GET | `/polls/votes?messageId=<id>` | read | Return current poll votes using whatsapp-web.js `Message.getPollVotes()` |
| GET | `/media/recent?chatId=&type=&limit=20` | read | Recently received media |
| GET | `/media/stats` | read | Media storage statistics |
| POST | `/media/clean` | admin | Prune stored media |
| POST | `/chat/seen` | send | Mark a chat read |
| POST | `/chat/archive` | send | Archive / unarchive a chat |
| POST | `/logout` | admin | Log out and unlink the device |
| POST | `/reconnect` | admin | Controlled session recovery |
| POST | `/suspend` / `/resume` | admin | Pause / resume the session (sleep handling) |
| * | `/webhooks/*` | admin | Outbound webhook management (see `docs/webhooks.md`) |
| GET | `/keys` | admin | List scoped API keys — never shows key values (Phase 4) |
| POST | `/keys` | admin | Create a scoped key; plaintext returned once (Phase 4) |
| POST | `/keys/:id/revoke` | admin | Revoke a key immediately (Phase 4) |
| POST | `/keys/:id/rotate` | admin | Replace a key; old one stops working at once (Phase 4) |

`Scope` is the minimum key scope for the route (Phase 4): a `read` key
may use only `read` routes, a `send` key may use `read` and `send` routes,
and an `admin` key (including the default `WA_API_KEY` / stored token)
may use everything. A key with too little scope gets `403
FORBIDDEN_SCOPE`.

Setup integrations can use `POST /webhooks/setup` with a UUID `operationId` and `expectedUpdatedAt`:
`null` creates the URL only if it is still absent; an ISO timestamp updates
only the existing matching URL at that exact version. The response includes
`created`, the current endpoint and, for updates, the previous configuration
with its secret masked. Existing routing, privacy, and profile settings are
preserved unless supplied; requested events are added to the existing
subscriptions. Repeating the same operation ID and request returns the same
applied endpoint version, including when the first response was lost. After
the caller has durably saved its local profile, it must call
`POST /webhooks/setup/commit` with `{operationId, endpointId}`. If local saving
fails, it may call `POST /webhooks/setup/rollback` with the same fields;
rollback is version-checked and refuses to overwrite a concurrent admin edit.
Commit and rollback acknowledgements are idempotent. These admin-only
endpoints support safe recovery without reading a signing secret.
`PATCH /webhooks/:id` and `DELETE /webhooks/:id` accept an optional standard
`If-Match` header containing the endpoint's quoted `updatedAt`; a stale version
returns `409 WEBHOOK_CONFLICT` and leaves the endpoint unchanged. Legacy
`POST /webhooks` behavior is unchanged.

**Sessions (Phase 5).** Every route also accepts an optional
`X-WA-Session: <name>` header naming the session to address. Omit it and
the request targets the default session (`session`). A malformed name
answers `400 INVALID_SESSION`; a well-formed name the daemon does not
serve — including a key bound to a different session — answers `404
SESSION_NOT_FOUND`. Each session runs its own daemon on its own port, so
in practice you point at that session's daemon and send its name (the
`wa` CLI does this automatically); see the Phase 5 section below.

### Examples

```bash
BASE=https://wa.example.com
KEY="your-api-key"

# Health (every route requires the key, including this one)
curl $BASE/health -H "x-wa-token: $KEY"

# Status
curl $BASE/status -H "x-wa-token: $KEY"

# Send (phone in international format, no "+"; groups use the @g.us id)
curl -X POST $BASE/send \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Hello from the API"}'

# Quote-reply to a specific message (use its serialized id from /history or /receive).
# The quoted id must resolve to a real message; an unknown or malformed id
# returns 400 INVALID_QUOTED_MESSAGE and nothing is sent.
curl -X POST $BASE/send \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Agreed!", "quotedMessageId": "false_15551234567@c.us_3EB0..."}'

# React to a message (single emoji only; empty string removes the reaction)
curl -X POST $BASE/messages/false_15551234567@c.us_3EB0.../react \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"emoji": "👍"}'

# Remove a reaction
curl -X DELETE $BASE/messages/false_15551234567@c.us_3EB0.../react \
  -H "x-wa-token: $KEY"

# Edit one of your own sent messages (own text messages only, within WhatsApp's edit window)
curl -X POST $BASE/messages/true_15551234567@c.us_3EB0.../edit \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"text": "Corrected text"}'

# Delete a message. forEveryone defaults to true and is honored for your own
# messages; deleting someone else's message always deletes for you only.
# forEveryone can also be passed as ?forEveryone=false.
curl -X DELETE $BASE/messages/true_15551234567@c.us_3EB0... \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"forEveryone": true}'

# Mark ONE message seen — not supported by whatsapp-web.js 1.34.7 (see below);
# this returns 409 NOT_SUPPORTED. Use POST /chat/seen for chat-level seen.

# Replay stored messages (Phase 2) — everything received since a unix
# timestamp, oldest first, so a restarted CRM can catch up on the outage
# window. limit is 1–100 (default 50); offset pages through the results.
curl "$BASE/messages?since=1765000000&limit=50" -H "x-wa-token: $KEY"
curl "$BASE/messages?chatId=15551234567@c.us&limit=20" -H "x-wa-token: $KEY"

# One stored message (404 NOT_FOUND when the id is not in the store)
curl "$BASE/messages/false_15551234567@c.us_3EB0..." -H "x-wa-token: $KEY"

# Delivery status for a message sent through this daemon (404 when the id
# was never sent here)
curl "$BASE/messages/true_15551234567@c.us_3EB0.../status" -H "x-wa-token: $KEY"
# {"ok":true,"messageId":"...","to":"15551234567@c.us","status":"delivered",
#  "sentAt":1765000000,"deliveredAt":1765000005,"readAt":null,
#  "failedAt":null,"failedReason":null}

# Live incoming messages (SSE)
curl -N $BASE/receive -H "x-wa-token: $KEY"

# Send a photo (base64 data URI)
curl -X POST $BASE/send-media \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "data": "data:image/jpeg;base64,/9j/...", "caption": "Hi"}'

# Send an audio file as audio (base64 or a server-side file path; audio
# is capped at 16 MB; a non-audio mimetype is 400 INVALID_MEDIA).
# `caption` is optional; the file is sent as audio, not as a document.
curl -X POST $BASE/send-audio \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "data": "T2dnUwACAAAAAAAAAAA...", "mimetype": "audio/ogg", "filename": "note.ogg", "caption": "Listen to this"}'
# {"ok":true,"to":"...","messageId":"...","timestamp":...,"kind":"audio",...}

# Send the same audio as a voice note (no caption). The native format
# is opus in an ogg container (audio/ogg); other audio/* types are
# handed to WhatsApp Web's media prep, which transcodes when it can.
curl -X POST $BASE/send-voice-note \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "data": "T2dnUwACAAAAAAAAAAA...", "mimetype": "audio/ogg", "filename": "note.ogg"}'
# {"ok":true,"to":"...","messageId":"...","timestamp":...,"kind":"voice-note",...}

# Groups: list, detail, participants, membership changes. The :id is
# the group JID (...@g.us, URL-encoded). `numbers` are international
# phone numbers (no "+") or @c.us JIDs; the result is the per-participant
# outcome from whatsapp-web.js, keyed by JID.
curl "$BASE/groups?limit=50" -H "x-wa-token: $KEY"
# {"ok":true,"count":2,"groups":[{"id":"1203630...@g.us","name":"Team","participantsCount":4,"timestamp":1765000000,"lastMessage":{...}}]}
curl "$BASE/groups/1203630...%40g.us" -H "x-wa-token: $KEY"
curl "$BASE/groups/1203630...%40g.us/participants" -H "x-wa-token: $KEY"
# {"ok":true,"groupId":"...","count":4,"participants":[{"id":"15551234567@c.us","name":"Alice","number":"15551234567","isAdmin":true}]}
curl -X POST "$BASE/groups/1203630...%40g.us/add" \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"numbers": ["15550001111"]}'
curl -X POST "$BASE/groups/1203630...%40g.us/remove" \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"numbers": ["15550001111"]}'
curl -X POST "$BASE/groups/1203630...%40g.us/promote" \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"numbers": ["15550001111"]}'
# demote works the same way.

# Sending to a group JID via POST /send keeps working unchanged.
curl -X POST $BASE/send \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "1203630...@g.us", "message": "Hello group"}'

# Search over REST (see the Phase 6 section below for the full query).
curl "$BASE/search?query=invoice&scope=messages&limit=20&offset=0" -H "x-wa-token: $KEY"
curl "$BASE/search?query=Alice&scope=contacts" -H "x-wa-token: $KEY"
curl "$BASE/contacts?name=Ali" -H "x-wa-token: $KEY"
curl "$BASE/chats?limit=20" -H "x-wa-token: $KEY"

# Emulated buttons (Phase 7): the daemon sends a numbered text message;
# a reply of "1", "2" or "3" (or the label text) in that chat within the
# option window arrives as an interactive_reply event (see the Phase 7
# section below). 1–3 buttons, or a list of 1–10 rows instead.
curl -X POST $BASE/send \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "When works for you?", "options": {"title": "Pick a time", "buttons": [{"id": "morning", "label": "Morning"}, {"id": "afternoon", "label": "Afternoon"}, {"id": "evening", "label": "Evening"}]}}'
# {"ok":true,"to":"...","messageId":"...","timestamp":...,"interactive":true,
#  "options":{"kind":"buttons","title":"Pick a time","items":[{"id":"morning","label":"Morning"}, ...]}}
curl -X POST $BASE/send \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Pick one:", "options": {"title": "Choose a plan", "list": [{"id": "basic", "title": "Basic", "description": "Free forever"}, {"id": "pro", "title": "Pro", "description": "$9 a month"}]}}'

# Send a native poll (Phase 7): 2–12 options, optional allowMultiple.
curl -X POST $BASE/send-poll \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "question": "Lunch?", "options": ["Pizza", "Sushi"], "allowMultiple": false}'
# {"ok":true,"to":"...","messageId":"...","timestamp":...,"question":"Lunch?","options":["Pizza","Sushi"],"allowMultiple":false}

# Profile (Phase 7): read the linked account, update name and/or about.
curl "$BASE/profile" -H "x-wa-token: $KEY"
# {"ok":true,"number":"15551234567","name":"Hanzla","about":"Available for work"}
curl -X POST $BASE/profile \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"about": "Out for lunch"}'

# Typing / recording state (Phase 7): :id is the URL-encoded chat JID.
# Typing lasts ~25 s on WhatsApp's side unless cleared sooner.
curl -X POST "$BASE/chat/15551234567%40c.us/typing" \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"typing": true}'
curl -X POST "$BASE/chat/15551234567%40c.us/typing" \
  -H "x-wa-token: $KEY" -H "content-type: application/json" \
  -d '{"typing": false}'
curl -X POST "$BASE/chat/15551234567%40c.us/recording" -H "x-wa-token: $KEY"
```

### Message actions — error codes and limits

| Error code | HTTP | When |
| --- | --- | --- |
| `INVALID_QUOTED_MESSAGE` | 400 | `quotedMessageId` is malformed or does not resolve to a message. Nothing is sent — the daemon never falls back to a plain message. |
| `INVALID_OPTIONS` | 400 | `options` on `POST /send` is malformed: both `buttons` and `list`, neither, wrong count (buttons 1–3, list rows 1–10), missing/duplicate/over-long id, or missing/over-long label/title/description. Nothing is sent. |
| `INVALID_REACTION` | 400 | `emoji` is not a single emoji (plain text, two emoji, trailing space). |
| `BAD_REQUEST` | 400 | Missing `to`/`message`, missing `emoji`, or `text` empty / over 65,000 chars. |
| `NOT_FOUND` | 404 | The `:id` in `/messages/:id/...` does not resolve to a message. |
| `NOT_SUPPORTED` | 409 | The action is not possible: editing a message that is not your own editable text (or outside WhatsApp's edit window), or `POST /messages/:id/seen`. |
| `NOT_READY` | 409 | The daemon is not `ready` yet. |
| `DAILY_CAP_REACHED` | 429 | Queue mode: the daily send cap (`WA_DAILY_CAP`) is reached. Nothing is queued; try again tomorrow (UTC). |
| `QUEUE_DISABLED` | 409 | A queue endpoint was called while queue mode is off. Start the daemon with `--queue` / `WA_QUEUE_ENABLED=1`. |
| `NOT_CANCELLABLE` | 409 | The queue item is already processing, sent, failed or cancelled. |

Response shapes: quote-reply returns the usual `/send` shape
`{ok, to, messageId, timestamp, quotedMessageId}`; react returns
`{ok, messageId, emoji, removed}`; edit returns
`{ok, messageId, text, editedMessageId, timestamp}`; delete returns
`{ok, messageId, deletedForEveryone}`.

#### What whatsapp-web.js 1.34.7 cannot do here

- **Per-message seen is not possible.** The library only exposes
  chat-level `Client.sendSeen(chatId)` — there is no per-message seen API
  anywhere in 1.34.7 (its injected `sendSeen` calls
  `WAWebUpdateUnreadChatAction.sendSeen` with no message parameter).
  `POST /messages/:id/seen` therefore always answers `409 NOT_SUPPORTED`
  rather than faking it by marking the whole chat seen. Chat-level seen is
  `POST /chat/seen` (unchanged).
- **Quote-reply validation is done by the daemon, not the library.** The
  library's injected `sendMessage` silently sends a plain message when the
  quoted id is not found, so the daemon resolves the id with
  `getMessageById` first and refuses with `INVALID_QUOTED_MESSAGE`. The id
  must resolve in the local message store — a very old message that
  WhatsApp Web has unloaded may fail validation even though it exists.
- **Edit only works for your own text messages**, within WhatsApp's edit
  window (about 15 minutes). Anything else returns `409 NOT_SUPPORTED`.
- **Delete-for-everyone is only attempted for your own messages.**
  `deletedForEveryone` reports what the daemon actually attempted, never a
  guess. Group-admin revoke of someone else's message is not attempted.

#### Inbound quoted messages (verified, unchanged in this phase)

Incoming messages already carry the quoted context in both the SSE
(`/receive`) stream and the webhook `message.received` / `media.received`
events, from `messageSummary` / `enrichMessageSummary`
(`src/conversation/context.js`). Exact shape:

```json
{
  "hasQuotedMsg": true,
  "quotedMsg": {
    "id": "false_15551234567@c.us_3EB0...",
    "from": "15551234567@c.us",
    "fromMe": false,
    "senderName": "Alice",
    "body": "Can you review this?",
    "type": "chat",
    "hasMedia": false,
    "mimetype": null,
    "filename": null
  }
}
```

`hasQuotedMsg` is `false` and `quotedMsg` is `null` when the message is not
a reply. `from` is `"me"` (and `senderName` `"You"`) when the quoted message
is your own. `type` is `"chat"` for text, otherwise the message type
(`"media"` for attachments, `"document"` etc.); `hasMedia` is `true` for
quoted attachments, with `mimetype`/`filename` filled when known. When the
quoted data is not hydrated, the fallback shape keeps the same fields with
`body: ""`, `type: "chat"`, `hasMedia: false`. Webhook privacy settings can
null out `quotedMsg.body` (`includeContent: false`), `quotedMsg.senderName`
(`includeSenderName: false`), or `quotedMsg.mimetype`/`filename`
(`includeMediaMetadata: false`).

### Phase 2 — persistent inbound + delivery tracking

The volatile in-memory ring buffer is no longer the source of truth. Every
message event on the daemon event bus — the same stream that feeds SSE
(`/receive`) and the webhooks — is appended to a durable store, so a CRM
that restarts (or a daemon that restarts) can replay what it missed.

**Store location and retention.** Inbound messages live in
`.data/messages.jsonl` (one JSON object per line, one line per event,
fsync'd on every write, deduped by WhatsApp serialized `messageId`).
Outbound delivery state lives in `.data/delivery.json` (keyed by
`messageId`, rewritten atomically on each transition). On daemon start an
existing store is loaded as-is — never deleted; on first run with no store
it starts empty. Retention defaults to 30 days / 500 MB, the same defaults
as the media store, configurable with `WA_MESSAGES_RETENTION_DAYS` /
`WA_MESSAGES_MAX_STORAGE_MB` (each falls back to the `WA_MEDIA_*`
variable when unset). Records older than the retention window, and the
oldest records when over the size budget, are pruned on load.

**Replay.** `GET /messages` returns stored messages in timestamp order
(oldest first) with the same enriched shape as the SSE/webhook event:
`messageId, chatId, chatName, from, senderName, author, body, timestamp,
isGroup, fromMe, hasMedia, type, quotedMsg, ack` (plus the legacy `id`
field, equal to `messageId`). `since` is a unix timestamp in seconds
(milliseconds are also accepted); `chatId` filters to one chat; `limit`
is 1–100 (default 50), `offset` pages forward. A non-numeric `since`
returns `400 BAD_REQUEST`. `GET /messages/:id` returns one stored
message, or `404 NOT_FOUND`. The store mirrors the SSE stream, so it
includes your own messages (flagged `fromMe: true`) as well as inbound
ones; the webhook path's stricter filtering (no outgoing, no unmentioned
group messages) does not apply here.

**Delivery tracking.** `POST /send` and `POST /send-media` record a
`sent` entry keyed by the returned `messageId`. Transitions come from the
whatsapp-web.js `message_ack` event — the same event the webhook bridge
receives as `message.ack` (the bridge excludes it from webhook delivery,
so it is consumed here instead): ack 1 = `sent`, 2 = `delivered`,
3 = `read`, 4 = `read` (played implies read; the status shape has no
`playedAt`), -1 = `failed` with `failedReason` describing the ack error.
Acks never regress a state (a late `delivered` after `read` is a no-op),
and acks for ids never sent through this daemon are ignored.
`GET /messages/:id/status` returns `{messageId, to, status, sentAt,
deliveredAt, readAt, failedAt, failedReason}` (unset timestamps/reason are
`null`), or `404 NOT_FOUND` when the id was never sent through this
daemon. Limitation: a send that fails *before* WhatsApp assigns an id
(e.g. `NOT_READY`, a number not on WhatsApp) has no `messageId` to key a
status record on — its failure is reported by `POST /send` itself, with
the reason in the error response.

### Phase 3 — send queue with pacing / anti-ban + session health alerts

Bulk sending that looks like spam gets the number flagged. Queue mode
paces outbound traffic so a CRM can send in bulk without looking like a
bot — and tells the CRM immediately when the session drops, instead of
making it poll `/status`.

**Enabling it.** Queue mode is OFF by default: with no flag and no env
var, `POST /send` and `POST /send-media` stay synchronous exactly as
before. Start the daemon with `--queue` (or `WA_QUEUE_ENABLED=1`) to turn
it on. When it is on, both endpoints enqueue instead of sending and answer
with the queued acknowledgement (HTTP 200):

```json
{"ok": true, "queued": true, "queueId": "q-m7x...", "to": "15551234567@c.us", "status": "queued", "position": 3}
```

`position` is 1-based among pending items. A single worker drains the
queue in FIFO order, one recipient at a time — never parallel sends to
different contacts faster than the delay. The worker only sends while the
session is `ready`; items queued while the session is down wait (no
attempts are burned) and drain once it is back. The queue is in-memory
only: queued items do not survive a daemon restart. Delivery tracking
(Phase 2) still applies to every message the worker actually sends,
because it calls the same direct send path — check
`GET /messages/:id/status` with the `messageId` from the queue item once
it is `sent`.

**Pacing config.** All four knobs are env vars or daemon flags (flags win):

| Setting | Default | Meaning |
| --- | --- | --- |
| `WA_SEND_DELAY_MS` / `--send-delay-ms` | `2000` | Minimum gap between two sends |
| `WA_SEND_JITTER_MS` / `--send-jitter-ms` | `1000` | Extra random 0–jitter added to each gap, so spacing is not metronomic |
| `WA_PER_CONTACT_COOLDOWN_MS` / `--per-contact-cooldown-ms` | `30000` | Never send two messages to the same contact faster than this |
| `WA_DAILY_CAP` / `--daily-cap` | `0` (unlimited) | Max successful sends per UTC day |

When the cap is set, the worker stops after N successful sends in a day
(remaining items stay queued until the next UTC day) and any further
enqueue answers `429 DAILY_CAP_REACHED`.

**Queue endpoints.**

```bash
# List pending/processing items (queueId, to, status, queuedAt, attempts).
# ?status=failed lists failed items; ?status=all lists everything.
curl "$BASE/queue" -H "x-wa-token: $KEY"
curl "$BASE/queue?status=failed" -H "x-wa-token: $KEY"

# One item (404 NOT_FOUND when absent; 409 QUEUE_DISABLED when queue mode is off)
curl "$BASE/queue/q-m7x..." -H "x-wa-token: $KEY"

# Cancel a queued item (409 NOT_CANCELLABLE when it is already processing,
# sent, failed or cancelled)
curl -X POST "$BASE/queue/q-m7x.../cancel" -H "x-wa-token: $KEY"

# Re-queue every failed item (attempts reset to 0)
curl -X POST "$BASE/queue/retry-failed" -H "x-wa-token: $KEY"
# {"ok":true,"retried":2,"queueIds":["q-...","q-..."]}
```

**Retries.** A failed send retries with exponential backoff (base = send
delay: delay after attempt 1, 2× delay after attempt 2), up to 3 attempts,
then the item is `failed` with the reason kept in `lastError` (e.g. the
number is not on WhatsApp, or the session went down mid-send). A quoted
`quotedMessageId` is still validated up front when the session is ready,
so a bad quote fails fast with `400 INVALID_QUOTED_MESSAGE` instead of
burning retries; when the session is down the worker validates at drain
time.

**Session health alerts.** The daemon emits these events on the SSE
streams (`/receive`, `/login`) and as webhook events (subscribe an
endpoint to them, e.g. `session.disconnected`) — no polling `/status` is
needed to learn a disconnect. Every event carries
`{state, lastError, timestamp, account}` (`timestamp` is epoch
milliseconds on SSE; webhook payloads wrap the same fields in `data` with
the envelope timestamp in seconds):

| Event | When |
| --- | --- |
| `session.disconnected` | The WhatsApp Web session dropped (not a logout). The daemon starts reconnecting. |
| `session.qr_required` | A QR code is waiting — the session needs re-linking. |
| `session.reconnected` | The session came back after a disconnect (a first-ever `ready` does not emit this). |
| `session.auth_failure` | WhatsApp rejected the session credentials (also still broadcast as the legacy `auth_failure` event). |

A logout is not a `session.disconnected` — it keeps its existing
`logged_out` event. `GET /status` keeps its shape and gains
`lastDisconnectAt` and `lastQrAt` (epoch milliseconds, `null` when never)
plus `queueEnabled` (whether queue mode is on).
The QR value is intentionally excluded from `/status`; linking credentials
are available only from the admin-scoped `GET /login` SSE stream.
Each distinct rotation sends a `qr` event with `qr`, `expiresAt` (Unix ms)
and `remainingMs`. Replace the previous image immediately. Hide it on expiry,
loss of connection, or departure from linking. The 20-second display limit
is conservative. WhatsApp controls validity. While a login stream is open,
the daemon requests a new code from an idle unpaired page if rotations stall.
A heartbeat comment every five seconds keeps the stream active. Never log
the stream or persist QR values. Read-only `/receive` carries the session
health notification without the code.

**Anti-ban operating rules.** The queue is pacing, not permission —
WhatsApp still bans accounts that behave like spam. Operate the number
like a human would:

- **Dedicated number.** Send from a number used only for this business,
  never a personal number, and never mix bulk traffic with personal chats.
- **Opt-in only.** Message only people who asked to be contacted, and
  honour opt-outs immediately. Cold bulk messaging is what gets numbers
  banned.
- **Warm-up.** A new or newly linked number starts slow — a handful of
  sends a day, growing over weeks — before any bulk volume. Do not point
  a fresh number at a full queue on day one.
- **Human-like pacing.** Keep the defaults (2 s + up to 1 s jitter, 30 s
  per-contact cooldown) as a floor, not a target to beat. Identical
  messages sent back-to-back to many contacts look automated even when
  spaced — vary the text, and keep the daily cap on for any bulk run.
- **Watch the health events.** A `session.disconnected` or
  `session.auth_failure` is a stop signal: pause queueing, check the
  session, and only resume once `session.reconnected` arrives. Repeated
  disconnects mean the number is being throttled — back off, do not push
  through it.

### Phase 4 — scoped API keys

The default key (`WA_API_KEY` / the stored daemon token) is full admin.
Scoped keys let a CRM hand out less than that: a read-only key for a
dashboard, a send key for a bot, an admin key for an operator — and revoke
one without breaking the others or rotating the master key.

**Scopes.** Enforced in middleware on every route; the minimum scope per
route is in the API reference table above.

| Scope | May do |
| --- | --- |
| `read` | `GET /health`, `/status`, `/chats`, `/contacts`, `/history`, `/messages` (list, one, status), `/media/info`, `/media/content`, `/media/recent`, `/media/stats`, `/polls/votes`, `/search`, `/queue` (list, one), `GET /receive` (SSE), `POST /media/download`, `GET /groups`, `/groups/:id`, `/groups/:id/participants` (Phase 6), `GET /profile` (Phase 7) |
| `send` | Everything `read` can do, plus `POST /send`, `/send-media`, `/send-audio`, `/send-voice-note` (Phase 6), `/send-poll` (Phase 7), `/chat/seen`, `/chat/archive`, `/chat/:id/typing`, `/chat/:id/recording` (Phase 7), `/messages/:id/react` (POST/DELETE), `/messages/:id/edit`, `/messages/:id/seen`, `DELETE /messages/:id`, `POST /queue/:id/cancel`, `/queue/retry-failed`, `POST /groups/:id/add`, `/remove`, `/promote`, `/demote` (Phase 6), `POST /profile` (Phase 7) |
| `admin` | Everything, plus key management (`/keys/*`), `POST /chats/:id/open`, `/logout`, `/reconnect`, `/suspend`, `/resume`, `/webhooks/*`, `POST /media/clean`, `GET /login` (SSE QR stream) |

A key with too little scope gets `403 FORBIDDEN_SCOPE`; a missing or
invalid key still gets `401 UNAUTHORIZED`. Note the two judgement calls:
`POST /media/download` is `read` because it only reads a stored
attachment, and `GET /login` is `admin` because its QR stream can link a
new device.

**Storage.** Keys live only on the server, in `.data/api-keys.json`
(mode `0600`). Each record is `{id, name, scope, keyHash, createdAt,
lastUsedAt, revoked}` — `keyHash` is the SHA-256 of the key; the plaintext
is never stored, never logged, and never appears in browser code. If no
keys file exists, the default key is the only key, so existing setups
keep working unchanged. The daemon reads the file on every request, so
keys created, revoked, or rotated with the CLI below take effect
immediately — no daemon restart needed. `lastUsedAt` updates at most
once a minute per key, so a busy key does not rewrite the file on every
request.

**CLI.**

```bash
# Create a read-only key for a dashboard (plaintext printed ONCE — copy it now)
wa keys create --name crm-dashboard --scope read
# API key: wa_9f2c...
# Key id: key_3fa91c...

# List keys (id, name, scope, created, last used, revoked — never the key)
wa keys list

# Revoke a key: it stops working immediately, nothing else is affected
wa keys revoke key_3fa91c...

# Rotate a key: new plaintext printed once, old one stops working at once
wa keys rotate key_3fa91c...
```

`wa token show|rotate` keep working exactly as before for the default
admin key.

**Key management over REST** (admin only):

```bash
# Create (201; plaintext returned once, never again)
curl -X POST "$BASE/keys" -H "x-wa-token: $KEY" \
  -H "content-type: application/json" \
  -d '{"name": "crm-dashboard", "scope": "read"}'
# {"ok":true,"key":{"id":"key_...","name":"crm-dashboard","scope":"read",
#   "createdAt":"...","lastUsedAt":null,"revoked":false},"plaintext":"wa_..."}

# List (never includes key values or hashes)
curl "$BASE/keys" -H "x-wa-token: $KEY"

# Revoke / rotate
curl -X POST "$BASE/keys/key_.../revoke" -H "x-wa-token: $KEY"
curl -X POST "$BASE/keys/key_.../rotate" -H "x-wa-token: $KEY"
# {"ok":true,"key":{...},"plaintext":"wa_..."} — old key dead immediately
```

Bad scope is `400 INVALID_SCOPE`; unknown id is `404 NOT_FOUND`;
rotating a revoked key is `409 KEY_REVOKED`.

**Rotation / revocation procedure.**

- *Suspected leak:* revoke the key at once (`wa keys revoke <id>` or
  `POST /keys/:id/revoke`). The leak is contained to that key's scope;
  other keys keep working. Then create a fresh key for the affected
  client.
- *Routine rotation:* rotate (`wa keys rotate <id>`), hand the new
  plaintext to the client, and confirm the client is using it before
  deleting anything — rotation itself already killed the old key, so
  there is no separate "old key" to clean up.
- *Leaked default key:* rotate it with `wa token rotate` and restart the
  daemon (the stored-token path still needs the restart); unset
  `WA_API_KEY` first if it is set, or the env var keeps overriding the
  rotated value.

**Rate limiting per key.** The existing 60/min limit stays as a floor
(per IP + key); on top of it, `WA_RATE_LIMIT_PER_MIN` (default 60) is
also applied per key id, shared across IPs — so one key hammering the
API from many addresses is still capped at 60/min total. Breaches answer
`429 RATE_LIMITED` with a `Retry-After` header, in the usual shape.

**Warning: keys are bearer credentials.** Anyone holding a key can use
it — there is no second factor and no per-client identity beyond the
key id. In public mode never serve the API over plain HTTP: use TLS
(`--tls-cert`/`--tls-key`) or, preferably, the Caddy reverse proxy with
automatic HTTPS, and firewall the daemon port so only the proxy can
reach it. Never put a key in client-side (browser) code, a public repo,
a URL, or a log line.

### Phase 5 — multi-number sessions

One host can serve several WhatsApp numbers, each with its own session —
its own daemon process, its own port, its own QR scan, its own token and
keys, its own message store. The default session is `session`, and
running it exactly as before (no `--session`, no `WA_SESSION`) changes
nothing: same commands, same paths, same token.

**Session names.** `--session <name>` on any `wa` command, or
`WA_SESSION=<name>` in the environment. Names must match
`^[a-z0-9][a-z0-9_-]{0,31}$` (lowercase start, lowercase/digits/`_`/`-`,
max 32 chars); anything else is refused with `400 INVALID_SESSION` —
on the CLI (exit 2, before any command runs) and on the API. The
pattern also guarantees a name can never escape its own directories.

**Layout (isolation).** A named session never reads another session's
auth or token file — each daemon only ever opens its own paths:

| | Default session (`session`) | Named session (`<name>`) |
| --- | --- | --- |
| Auth dir | `.wwebjs_auth/` | `.wwebjs_auth/<name>/` |
| Web-build cache | `.wwebjs_cache/` | `.wwebjs_cache/<name>/` |
| Data dir | `.data/` | `.data/<name>/` |
| Daemon file / token / keys | `.data/daemon.json`, `.data/api-keys.json` | `.data/<name>/daemon.json`, `.data/<name>/api-keys.json` |
| Messages / delivery / media / queue / webhooks | `.data/messages.jsonl`, … | `.data/<name>/messages.jsonl`, … |

**Separate ports for simultaneous sessions.** The default `session` remains
fixed to port `47310`. A named session can run at the same time on its own
free high port. Keep `47311` reserved for the CRM; ports `3000` and `3001` are
not allowed. For example:

```bash
# Keep the default number on 47310 and run a second number on 47312
wa daemon --session sales --host 127.0.0.1 --port 47312

# Every command accepts --session (or WA_SESSION)
wa login --session sales        # QR for the sales number
wa status --session sales
wa send --session sales 15551234567@c.us "Hello from sales"
wa token show --session sales   # this session's own API key
```

**QR, one scan per number.** `wa login --session <name>` prints that
session's QR code; scan it with the phone that owns that number
(WhatsApp → **Settings → Linked Devices → Link a device**). Each phone
links its own number — one scan per number, one daemon per number.
Stopping one session never affects the others.

**Management.**

```bash
# List sessions: name, state, number, port, startedAt
wa sessions list

# Stop one session's daemon (other sessions keep running)
wa sessions stop sales

# Remove a session: only when it is logged out, and only with --confirm.
# Deletes the session's auth dir, web-build cache and data dir, and
# reports every path deleted. The default session cannot be removed
# this way — unlink it with `wa logout` instead.
wa sessions remove sales --confirm
```

Without `--confirm`, `wa sessions remove` prints what would be deleted
and deletes nothing. Removing a still-linked session (or one whose
daemon is still running) is refused — run
`wa logout --session <name>` first.

**API.** Every endpoint accepts an optional `X-WA-Session: <name>`
header; omit it and the request targets the default session. A
well-formed name the daemon does not serve answers `404
SESSION_NOT_FOUND` (the error names the session that daemon does
serve); a malformed name answers `400 INVALID_SESSION`. `GET /status`
also reports the session in its `session` field. The `wa` CLI sends
the header automatically, so `wa --session sales …` just works.

```bash
# Sales session active on its own port 47312, sales key
curl http://host:47312/status -H "x-wa-token: $SALES_KEY" -H "X-WA-Session: sales"
curl -X POST http://host:47312/send -H "x-wa-token: $SALES_KEY" -H "X-WA-Session: sales" \
  -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Hello"}'
# Wrong session for this daemon -> 404 SESSION_NOT_FOUND
curl http://host:47310/status -H "x-wa-token: $SALES_KEY" -H "X-WA-Session: support"
```

To restart the named daemon from the CLI, use `wa restart --session sales`.
The CLI reuses the daemon's recorded host and port, so it restarts on `47312`.

**Session-scoped keys (Phase 4 records, extended).** A key record may
carry an optional `session`: `wa keys create --name crm-sales --scope
send --session sales` binds the new key to `sales` (shown in `wa keys
list`), and `POST /keys` accepts the same `session` field — but only
for the session that daemon serves; creating a key for another session
on this daemon is `400 INVALID_SESSION`. A bound key used against any
other session answers `404 SESSION_NOT_FOUND`. A key with no `session`
behaves as before (it lives in that session's keys file, so it can only
ever authenticate on that session's daemon). A key from one session
never authenticates on another session's daemon — the tokens and keys
files are separate, so token A is simply `401 UNAUTHORIZED` there.

**Limits.** This is still one phone number per daemon process — there
is no shared multi-number daemon. A session's QR, messages, media,
queue and webhooks are all separate, and there is no cross-session
send: to message as another number, call that session's daemon.

### Phase 6 — media/voice, groups, REST search

The CRM can now do over REST everything it could do over MCP, plus
voice notes and group management.

**Voice / audio sends.** `POST /send-audio` and `POST /send-voice-note`
take the same body shape as `/send-media` — `{to, filePath|data+base64,
mimetype, filename?}` plus an optional `caption` for `/send-audio`
only — and answer the same shape as `/send-media`, with an extra
`kind: "audio"` / `kind: "voice-note"` field. Both are `send`-scoped,
exempt from the 1 MB JSON body cap like `/send-media`, and honour queue
mode (Phase 3): when the queue is on they enqueue and answer the queued
acknowledgement instead of sending immediately. Delivery tracking
(Phase 2) applies to both, keyed by the returned `messageId`.

- **Limits.** Audio is capped at **16 MB** (the same as images;
  documents stay at 100 MB). The cap is enforced when the media is
  loaded — a file or base64 payload over it is `400 INVALID_MEDIA`
  before anything is sent. A body whose `mimetype` is not `audio/*`
  is also `400 INVALID_MEDIA`.
- **Voice notes are natively supported** by whatsapp-web.js 1.34.7:
  `sendMessage` with `sendAudioAsVoice: true` sets `isPtt` in the
  injected media prep, which generates the waveform and sends the
  audio as a voice message. No `409 NOT_SUPPORTED` path is needed.
  The native format is opus in an ogg container (`audio/ogg`); other
  `audio/*` types (mp3, m4a, wav) are handed to WhatsApp Web's media
  prep, which transcodes when it can — if it cannot, the send fails
  with `SEND_MEDIA_FAILED` (409) and nothing is sent as a document.
  Voice notes never fall back to a document send.
- **Errors.** Missing `to` or media is `400 BAD_REQUEST`; non-audio
  or oversized media is `400 INVALID_MEDIA`; a daemon that is not
  `ready` is `409 NOT_READY` (same as `/send-media`).

**Groups.** `GET /groups?limit=` (default 50, clamped 1–200) lists
only group chats, each `{id, name, participantsCount, timestamp,
lastMessage}` — the same `lastMessage` shape as `GET /chats`. A successful
empty result is HTTP 200 with `count: 0`; a daemon that is not ready or has
no client returns its normal `409 NOT_READY` / `409 NO_CLIENT` error. A
failed chat lookup returns `503 GROUPS_UNAVAILABLE`, and a malformed
WhatsApp response returns `502 INVALID_GROUPS_RESPONSE`; these failures are
never reported as an empty group list.
`GET /groups/:id` returns the detail (the list shape plus
`description`, `owner`, `createdAt` (unix seconds), `isGroup: true`).
`GET /groups/:id/participants` returns `{groupId, count,
participants: [{id, name, number, isAdmin}]}`; `name` comes from the
contact cache and falls back to the number when the participant is not
a known contact. If WhatsApp has not hydrated the participant list, this
endpoint returns `503 GROUP_PARTICIPANTS_UNAVAILABLE`; it does not claim the
group is empty. An exception while looking up a group returns
`503 GROUPS_UNAVAILABLE`; only a successful null lookup returns
`404 NOT_FOUND`. `POST /groups/:id/add|remove|promote|demote` take
`{numbers: [...]}` (international numbers, no `+`, or `@c.us` JIDs)
and return `{groupId, action, results}` where `results` is the
whatsapp-web.js per-participant outcome keyed by JID (for `add`:
`{code, message, isInviteV4Sent}` — code 200 added, 403 invite-only,
404 not on WhatsApp, 408 recently left, 409 already a member, 419
group full). Reads are `read`-scoped; the four mutations are
`send`-scoped. Errors: unknown group `404 NOT_FOUND`; a `:id` that is
a 1:1 chat `400 INVALID_GROUP`; empty/malformed `numbers`
`400 BAD_REQUEST`. Sending to a group JID (`...@g.us`) via the existing
`POST /send` is unchanged.

**REST search.** `GET /search` was already wired in the daemon; this
phase verifies it and documents the full query string:

```text
GET /search?query=&scope=all|messages|media|contacts|chats&chatId=&sender=&type=&since=&until=&limit=&offset=
```

`query` (or `q`) is the free-text query; `scope` defaults to `all`;
`chatId` narrows to one chat; `sender` filters by sender JID, number
or name; `type` filters message/media types (`all`, `chat`, `image`,
`document`, `video`, `audio`); `since`/`until` accept unix timestamps
or dates (`2026-12-01`, `yesterday`, `last week` — see
`src/search/date-parser.js`); `limit` defaults to 20 (max 100),
`offset` pages forward. The response is `{ok, query, scope,
totalMatches, count, offset, limit, results: [...]}` with each result
`{resultType, id, chatId, chatName, senderId, senderName, timestamp,
content, filename, caption, relevanceScore, matchedFields,
scoreDetails, metadata}`. An unknown `scope` matches nothing and
returns an empty result set (it is not an error). Search is
`read`-scoped. `GET /contacts?name=` and `GET /chats?limit=` return
the same shapes as the MCP tools: contacts are `{id, name, number}`
(filtered case-insensitively by name when `name` is given); chats are
`{id, name, isGroup, timestamp, unreadCount, archived, pinned,
isMuted, lastMessage}`.

**Media endpoints, verified under scoped keys.** All six pre-existing
media endpoints work over the public API with the scopes in the
reference table: `/send-media` (`send`), `/media/info`, `/media/recent`,
`/media/stats` (`read`), `POST /media/download` (`read` — it only reads
a stored attachment), and `/media/clean` (`admin` only — a `read` or
`send` key gets `403 FORBIDDEN_SCOPE`).

### Phase 7 — buttons/lists emulation, polls, profile, typing

The last interactive gaps, covered by emulation where WhatsApp Web has
no native equivalent — and natively where it does.

**Buttons/lists emulation.** WhatsApp removed interactive messages
from WhatsApp Web for regular accounts, so there are no native buttons
to send. (Verified against whatsapp-web.js 1.34.7: the library still
ships `Buttons` and `List` structures and `sendMessage` accepts them,
but it logs "Buttons are now deprecated" / "Lists are now deprecated"
on every send — they are not delivered as tappable buttons.) The daemon
therefore emulates them with numbered text. `POST /send` accepts an
optional `options`:

```json
{"to": "15551234567@c.us", "message": "When works for you?",
 "options": {"title": "Pick a time", "buttons": [
   {"id": "morning", "label": "Morning"},
   {"id": "afternoon", "label": "Afternoon"},
   {"id": "evening", "label": "Evening"}]}}
```

or a list instead of buttons (never both):

```json
{"options": {"title": "Choose a plan", "list": [
  {"id": "basic", "title": "Basic", "description": "Free forever"},
  {"id": "pro", "title": "Pro", "description": "$9 a month"}]}}
```

Rules: `buttons` 1–3 entries, `list` 1–10 rows; `title` is optional
(max 200 chars); every entry needs a unique non-empty `id` (max 64
chars); button `label` / list `title` max 100 chars, list
`description` optional, max 200 chars. A malformed `options` is `400
INVALID_OPTIONS` and nothing is sent. The daemon sends one text
message — title, prompt, then `1. Morning`, `2. Afternoon`, … plus a
`Reply with a number (1–3).` hint — and answers the usual `/send`
shape with `interactive: true` and the normalised `options`
(`{kind, title, items}`). It works with `quotedMessageId`, and in
queue mode (Phase 3) the options travel on the queue item and are
formatted and registered when the worker drains it.

**The reply.** An inbound reply of `1`, `2`, … (or the label text,
case-insensitive, e.g. `Morning`) in that chat within the option
window is normalised to an `interactive_reply` event:

```json
{"event": "interactive_reply", "messageId": "false_15551234567@c.us_3EB0...",
 "chatId": "15551234567@c.us", "chatName": "Alice", "from": "15551234567@c.us",
 "senderName": "Alice", "body": "2", "timestamp": 1765000000,
 "optionId": "afternoon", "label": "Afternoon",
 "originalMessageId": "true_15551234567@c.us_3EB0..."}
```

The event carries the full message summary fields plus `optionId`,
`label` and `originalMessageId` (the sent options message's id). It is
broadcast on the SSE streams (`/receive`, `/login`) and, for endpoints
subscribed to `interactive_reply` (or `*`), as a webhook event of the
same name, subject to the same incoming-message eligibility as
`message.received` (outgoing never matches; group replies need the
account to be mentioned, as for any group message). A 1:1 reply may
arrive in the sender's `@lid` chat even when the options were sent to
a phone number — the pending entry is registered under both the
`@c.us` and `@lid` forms (including the remote JID in the sent
message id), so the reply still matches. The raw reply is
still a message: it is also broadcast and stored as a `message` /
`message.received` event, and its stored record (replayable via
`GET /messages`) carries `interactiveReply: {optionId, label,
originalMessageId}` alongside the raw body.

**Option window.** Pending options live in memory, one entry per chat:
a newer options message in the same chat replaces the older one, and a
match consumes the entry (one-shot — the window closes once the user
has picked). The window is 10 minutes by default, configurable with
`WA_INTERACTIVE_TIMEOUT_MS` (milliseconds). Free text, `0`, and numbers
past the last option are not option replies — the message stays an
ordinary message and the entry stays live. Own messages never match.
Pending options do not survive a daemon restart (like the send queue):
after a restart the user replying `2` to an old options message gets
no `interactive_reply` event.

**Limits (read before promising buttons to a CRM user).** These are not
native buttons: the user sees numbered text and must type a number or
the label — there is nothing to tap, and the user can always type free
text instead (which arrives as an ordinary message). The daemon cannot
stop the user replying outside the window, replying twice (only the
first pick matches), or answering an older options message after a
newer one replaced it. If WhatsApp ever restores native interactive
messages to WhatsApp Web, the emulation stays the default — native
delivery would need re-verification first.

**Polls (native).** `POST /send-poll {to, question, options: [2–12
strings], allowMultiple?}` sends a real WhatsApp poll via
whatsapp-web.js 1.34.7's native `Poll` (`sendMessage` with a `Poll`
object) — no `409 NOT_SUPPORTED` path is needed for the pinned
library. Question max 255 chars, each option max 100 chars,
`allowMultiple` defaults to `false`. Answers the usual send shape plus
`question`, `options` and `allowMultiple`, and delivery tracking
(Phase 2) applies. `GET /polls/votes?messageId=<id>` returns current votes
through whatsapp-web.js `Message.getPollVotes()`. The `/receive` SSE stream
also emits `poll_vote` when whatsapp-web.js raises `vote_update`; this is a
live event and is not replayed after disconnect, so query current results
after reconnect. Subscribed webhook endpoints also receive this event through
the signed, durable webhook queue. Webhook privacy settings can redact the
voter identity (`includeSenderName: false`) or selected option labels and
IDs (`includeContent: false`). Each event contains the exact poll message ID,
voter, selected options, and vote timestamp. Events observed while connected
can be retained by the CRM; a vote missed during disconnect may remain
unavailable if the local vote snapshot is empty. Validation failures are `400
BAD_REQUEST`; a daemon that is not `ready` is `409 NOT_READY`.

**Profile.** `GET /profile` returns `{number, name, about}` for the
linked account — number and display name (pushname) from the session,
`about` (status text) from the account's own contact; when WhatsApp
does not return the about text it is `null`, not an error. `POST
/profile {name?, about?}` updates the display name
(`Client.setDisplayName`) and/or the about text (`Client.setStatus`),
both natively supported by whatsapp-web.js 1.34.7, and returns the
fresh profile. At least one field is required (`400 BAD_REQUEST`
otherwise); `name` max 100 chars, `about` max 139 chars (WhatsApp's
status limit). Name and about are attempted independently and reported
per-field in `results` — a refused name does not short-circuit the
about update. If WhatsApp refuses the name change for the session,
that field is `409 NOT_SUPPORTED` (a linked-device session cannot
change the pushname; change it on the phone itself). The about text
is `409 NOT_SUPPORTED` in the current web build: WhatsApp Web no
longer exposes `setMyStatus`, so the daemon reports it honestly
instead of a generic failure — change the about text on the phone
itself. `GET
/profile` is `read`-scoped; `POST /profile` is `send`-scoped.

**Typing / recording.** `POST /chat/:id/typing {typing: true|false}`
and `POST /chat/:id/recording` drive the chat state via the native
`Chat.sendStateTyping` / `sendStateRecording` / `clearState` methods
of whatsapp-web.js 1.34.7 (`:id` is the URL-encoded chat JID). Each
state lasts ~25 seconds on WhatsApp's side unless cleared sooner;
`typing: false` clears it immediately. Both are `send`-scoped. An
unknown chat is `404 NOT_FOUND`; a non-boolean `typing` is `400
BAD_REQUEST`. If the chat object does not expose the state method
(older client), the call is a no-op that still answers `200` with the
state `false` (`{ok, typing: false, supported: false}`) — never a
409 — per the Phase 7 spec.

### Hardening behaviour

- **Rate limiting:** 60 requests/minute per IP + API key by default
  (`WA_RATE_LIMIT_PER_MIN`), plus the same limit per key id across IPs
  (Phase 4). Unauthenticated requests share one bucket per IP, so a
  flood without a key cannot starve keyed clients.
- **Body cap:** JSON bodies are capped at 1 MB by default (`WA_BODY_LIMIT`).
  `/send-media`, `/send-audio` and `/send-voice-note` are exempt because
  they carry base64 payloads (images up to 16 MB, audio up to 16 MB,
  documents up to 100 MB, as documented for `wa send-image` /
  `wa send-file`).
- **CORS:** denied by default — no CORS headers are emitted at all. Set
  `WA_CORS_ORIGINS=https://app.example.com,https://other.example.com` to
  allow exactly those origins (preflight included). Any other origin gets no
  CORS headers and the browser blocks the call.

---

## Security notes

- **Never expose plain HTTP with a key.** A key sent over HTTP can be
  sniffed and then used to send messages as the account. Use TLS (daemon
  `--tls-cert`/`--tls-key`) or, preferably, a reverse proxy with automatic
  HTTPS.
- **Rotate keys** with `wa token rotate` (default key) or `wa keys
  rotate <id>` (scoped key) if one ever leaks. A scoped key stops
  working immediately on revoke/rotate, no restart needed; the default
  key stops working on restart.
- **Firewall the port.** Only the reverse proxy (or your own IPs) should
  reach the daemon. If you bind `0.0.0.0` without a proxy, the daemon warns
  you on startup.
- **Hand out the least scope that works.** A dashboard gets a `read` key,
  a sender gets a `send` key; only operators get `admin`. A leaked
  read-only key cannot send messages or manage the account.
- **Keys are bearer credentials.** Treat every key like a password: never
  put one in client-side code, public repos, URLs, or logs, and never
  serve the API over plain HTTP in public mode — use TLS or the Caddy
  reverse proxy.
- **WhatsApp's side is unchanged.** The API drives WhatsApp Web, which is
  unofficial automation. Bulk or spammy sending can still get the number
  flagged or banned, key or no key.
- **Local CLI and MCP are untouched.** `wa status`, `wa send`, and `wa mcp`
  keep speaking plain HTTP to the loopback daemon exactly as before; they do
  not use the public mode. If you enable TLS on the daemon, use the HTTPS
  API directly (e.g. `curl`) instead of the local CLI.

## Schedule a text message

Scheduled messages use the same session and send permission as ordinary
messages. All four routes require a send-capable API key.

| Method and path | What it does |
| --- | --- |
| `POST /schedule` | Create a schedule with `to` (WhatsApp chat ID or `me`), `message`, and a future `scheduledAt` (Unix milliseconds). Returns the saved item and its ID. |
| `GET /schedule` | List pending schedules. Add `?all=true` for past outcomes. |
| `GET /schedule/:id` | Read one schedule and its known delivery result. |
| `POST /schedule/:id/cancel` | Cancel an item that has not started sending. |

The worker uses the same queue and pacing as regular sends when queue mode is
enabled. Future schedules survive a daemon restart. When a restart interrupts
delivery, the schedule is marked `uncertain` so it can't be sent twice
automatically. Check the WhatsApp chat before creating a replacement schedule.
