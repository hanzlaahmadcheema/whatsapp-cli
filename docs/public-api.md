# Public API — expose the wa daemon over HTTPS with an API key

By default the wa daemon is local-first: it listens on `127.0.0.1` with a
random port and an auto-generated token, and only the local `wa` CLI and MCP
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
wa daemon --host 0.0.0.0 --port 3000

# 3. Call it from anywhere.
curl -X POST https://your-host:3000/send \
  -H "x-wa-token: $WA_API_KEY" \
  -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Hello from the API"}'
```

Base URL format: `http(s)://<host>:<port>`. Every request must carry the
key, either as the `x-wa-token` header or as `Authorization: Bearer <key>`.
Without it (or with a wrong one) the daemon answers `401 UNAUTHORIZED`.

No flags and no env vars means the old behaviour: loopback only, random
port, auto-generated token.

---

## Configuration

| Setting | Flag | Env var | Default |
| --- | --- | --- | --- |
| Listen host | `--host` | `WA_HOST` | `127.0.0.1` |
| Listen port | `--port` | `WA_PORT` | random (`0`) |
| API key | — | `WA_API_KEY` | auto-generated, stored in `.data/daemon.json` |
| TLS cert (PEM) | `--tls-cert` | `WA_TLS_CERT` | — |
| TLS key (PEM) | `--tls-key` | `WA_TLS_KEY` | — |
| Rate limit (req/min per IP+key) | — | `WA_RATE_LIMIT_PER_MIN` | `60` |
| JSON body cap | — | `WA_BODY_LIMIT` | `1mb` (`512kb`, `1024`, `2gb` also work) |
| CORS origins (comma-separated) | — | `WA_CORS_ORIGINS` | none (CORS denied) |

Flags beat env vars, env vars beat defaults.

### API keys

```bash
wa token show     # print the current key and the daemon base URL
wa token rotate   # generate a new key (restart the daemon to apply it)
```

- `WA_API_KEY`, when set, overrides the stored key. Rotate only takes effect
  once that variable is unset (the command warns you).
- `wa token show` prints the key in full — treat its output as a secret.
- The key is the *only* credential. There are no users, roles, or scopes:
  anyone with the key can send, read, and manage the account.

### TLS

Serve HTTPS directly from the daemon:

```bash
wa daemon --host 0.0.0.0 --port 3000 \
  --tls-cert /etc/ssl/certs/wa.crt --tls-key /etc/ssl/private/wa.key
# or: WA_TLS_CERT=... WA_TLS_KEY=... wa daemon --host 0.0.0.0 --port 3000
```

Setting only one of cert/key fails loudly at startup. The daemon reads the
files at startup; if they cannot be read it refuses to start with a clear
error. For a self-signed certificate, clients must opt out of verification
(e.g. `curl -k`); see the Caddy section for the recommended setup instead.

### Reverse proxy (recommended public path)

Keep the daemon on loopback and let Caddy terminate TLS with automatic
HTTPS. A ready-made `Caddyfile.example` ships in the repo root:

```bash
# Terminal 1: daemon stays local-only (the default).
wa daemon --port 3000

# Terminal 2: point your domain's DNS at this machine, then:
caddy run --config Caddyfile.example --adapter caddyfile
# API is now at https://wa.example.com
```

Firewall the daemon port so it is only reachable through Caddy.

### Docker

```bash
WA_API_KEY="$(openssl rand -hex 32)" docker compose up -d
docker compose exec wa node bin/wa.js login   # link the account once
```

The compose file builds the image (`Dockerfile`), persists the session in
named volumes (`wa-auth`, `wa-data`), and refuses to start without
`WA_API_KEY`. The image reproduces a local install: `npm ci` runs the
postinstall step that applies the whatsapp-web.js compatibility patch, and
Puppeteer's Chromium is downloaded at build time.

---

## API reference

All responses are JSON in the daemon's standard shape:
success `{ "ok": true, ... }`, failure `{ "ok": false, "error": { "code", "message" } }`.
Rate-limit breaches return `429` with code `RATE_LIMITED` and a
`Retry-After` header. Oversized JSON bodies return `413` with code
`BODY_TOO_LARGE`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Liveness probe (`{ ok, state }`) |
| GET | `/status` | Daemon state, linked account, versions |
| GET | `/login` | SSE stream of QR / login events |
| POST | `/send` | Send a text message (optional `quotedMessageId` for a quote-reply) |
| POST | `/send-media` | Send an image/document (base64 payload; not subject to the 1 MB JSON cap) |
| POST | `/messages/:id/react` | React to a message (`{emoji}`; empty string removes it) |
| DELETE | `/messages/:id/react` | Remove the reaction from a message |
| POST | `/messages/:id/edit` | Edit one of your own sent messages (`{text}`, 1–65,000 chars) |
| DELETE | `/messages/:id` | Delete a message (`forEveryone` in body or query, default true) |
| POST | `/messages/:id/seen` | Mark one message seen — NOT SUPPORTED (see below) |
| GET | `/messages?since=&chatId=&limit=50&offset=0` | Replay stored messages in timestamp order (Phase 2) |
| GET | `/messages/:id` | One stored message, `404` when absent (Phase 2) |
| GET | `/messages/:id/status` | Delivery state for a message sent through this daemon (Phase 2) |
| GET | `/chats?limit=50` | Recent chats |
| GET | `/contacts?name=` | Address book, optionally filtered |
| GET | `/history?chatId=&limit=50` | Message history for a chat |
| GET | `/receive` | SSE stream of incoming messages |
| GET | `/search?query=&scope=&limit=20&offset=0` | Search messages, media, contacts, chats |
| GET | `/media/info?messageId=` | Metadata for a received attachment |
| POST | `/media/download` | Download a received attachment |
| GET | `/media/recent?chatId=&type=&limit=20` | Recently received media |
| GET | `/media/stats` | Media storage statistics |
| POST | `/media/clean` | Prune stored media |
| POST | `/chat/seen` | Mark a chat read |
| POST | `/chat/archive` | Archive / unarchive a chat |
| POST | `/logout` | Log out and unlink the device |
| POST | `/reconnect` | Controlled session recovery |
| POST | `/suspend` / `/resume` | Pause / resume the session (sleep handling) |
| * | `/webhooks/*` | Outbound webhook management (see `docs/webhooks.md`) |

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
```

### Message actions — error codes and limits

| Error code | HTTP | When |
| --- | --- | --- |
| `INVALID_QUOTED_MESSAGE` | 400 | `quotedMessageId` is malformed or does not resolve to a message. Nothing is sent — the daemon never falls back to a plain message. |
| `INVALID_REACTION` | 400 | `emoji` is not a single emoji (plain text, two emoji, trailing space). |
| `BAD_REQUEST` | 400 | Missing `to`/`message`, missing `emoji`, or `text` empty / over 65,000 chars. |
| `NOT_FOUND` | 404 | The `:id` in `/messages/:id/...` does not resolve to a message. |
| `NOT_SUPPORTED` | 409 | The action is not possible: editing a message that is not your own editable text (or outside WhatsApp's edit window), or `POST /messages/:id/seen`. |
| `NOT_READY` | 409 | The daemon is not `ready` yet. |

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

### Hardening behaviour

- **Rate limiting:** 60 requests/minute per IP + API key by default
  (`WA_RATE_LIMIT_PER_MIN`). Unauthenticated requests share one bucket per
  IP, so a flood without a key cannot starve keyed clients.
- **Body cap:** JSON bodies are capped at 1 MB by default (`WA_BODY_LIMIT`).
  `/send-media` is exempt because it carries base64 payloads (images up to
  16 MB, documents up to 100 MB, as documented for `wa send-image` /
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
- **Rotate keys** with `wa token rotate` if one ever leaks, and restart the
  daemon afterwards. The old key stops working on restart.
- **Firewall the port.** Only the reverse proxy (or your own IPs) should
  reach the daemon. If you bind `0.0.0.0` without a proxy, the daemon warns
  you on startup.
- **The key is full access.** There is no read-only key. Do not put it in
  client-side code, public repos, or URLs.
- **WhatsApp's side is unchanged.** The API drives WhatsApp Web, which is
  unofficial automation. Bulk or spammy sending can still get the number
  flagged or banned, key or no key.
- **Local CLI and MCP are untouched.** `wa status`, `wa send`, and `wa mcp`
  keep speaking plain HTTP to the loopback daemon exactly as before; they do
  not use the public mode. If you enable TLS on the daemon, use the HTTPS
  API directly (e.g. `curl`) instead of the local CLI.
