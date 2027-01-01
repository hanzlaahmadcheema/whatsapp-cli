# 💬 wa — WhatsApp CLI & MCP Server

[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-46%20Tools-purple.svg)](https://modelcontextprotocol.io/)
[![Platform Support](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey.svg)](./docs/cross-platform.md)
[![Tests Passing](https://img.shields.io/badge/tests-103%20passed-success.svg)](./test/)

A robust, scriptable WhatsApp automation suite for the terminal and AI agents:
- **Fast CLI & TUI:** Lightweight frontend command line and zero-dependency ANSI dashboard (`wa tui`).
- **Background Daemon:** Long-lived HTTP service (`127.0.0.1`) backed by Puppeteer and [`whatsapp-web.js`](https://github.com/pedroslopez/whatsapp-web.js).
- **Model Context Protocol (MCP) Server:** Built-in stdio server exposing 47 tools for AI agents (OpenBot, Claude Code, Codex, Cursor, Copilot, Antigravity).
- **Portable Agent Skill:** Turnkey skill package in [`skills/whatsapp/`](./skills/whatsapp/) with schemas, workflows, and parameter bounds.
- **Bidirectional Media Support:** Send and receive photos/images (up to 16 MB) and documents/files (up to 100 MB). Inspect metadata and download attachments locally to disk.
- **Local Speech Recognition:** [Telegram TinyASR](./docs/tinyasr.md) by default, with Whisper available as an explicit option.
- **Linux Tray Manager & Sleep Recovery:** Native StatusNotifierItem system-tray indicator with automated laptop sleep/wake recovery.
- **Universal Webhook Engine:** Outbound HTTP POST notifications with HMAC-SHA256 signatures, SSRF protection, exponential backoff, crash recovery, and granular privacy controls. See [Webhook Guide](./docs/webhooks.md).
- **Cross-Platform:** Full support for Linux, macOS, and Windows 10/11.

---

## Architecture

```
┌─────────────────┐      ┌─────────────────────────┐
│  AI Agent (MCP) │      │  wa CLI / wa tui (ANSI) │
└────────┬────────┘      └────────────┬────────────┘
         │ stdio                      │ loopback HTTP (x-wa-token)
         ▼                            ▼
┌──────────────────────────────────────────────────┐
│           WhatsApp Background Daemon             │
│   Token Auth  •  Readiness Probe  •  Event Bus   │
└────────────────────────┬─────────────────────────┘
                         │ Puppeteer CDP
                         ▼
┌──────────────────────────────────────────────────┐
│       Chromium Headless (WhatsApp Web)           │
│   LocalAuth (.wwebjs_auth)  •  Websocket Sync    │
└──────────────────────────────────────────────────┘
```

```mermaid
flowchart TD
    subgraph Clients["User & Agent Interfaces"]
        CLI["wa CLI Commands"]
        TUI["wa tui (Terminal UI)"]
        AGENT["AI Agent (Claude / Cursor / OpenBot)"]
        TRAY["wa tray (Linux StatusNotifierItem)"]
    end

    subgraph Daemon["Local Background Daemon (127.0.0.1)"]
        MCP["wa mcp (stdio JSON-RPC)"]
        HTTP["REST API & SSE (/receive)"]
        AUTH["Bearer Token Auth (x-wa-token)"]
        PROBE["Readiness Probe & Sleep Monitor"]
    end

    subgraph Browser["Headless Browser Automation"]
        PUP["Puppeteer & whatsapp-web.js"]
        SESSION[".wwebjs_auth (Chromium LocalAuth)"]
        WEB["web.whatsapp.com"]
    end

    AGENT -->|stdio JSON-RPC| MCP
    MCP -->|HTTP + Bearer Token| HTTP
    CLI -->|HTTP + Bearer Token| HTTP
    TUI -->|HTTP + Bearer Token| HTTP
    TRAY -->|SSE Stream & REST| HTTP

    HTTP --> AUTH
    AUTH --> PROBE
    PROBE --> PUP
    PUP --> SESSION
    PUP --> WEB
```

---

## Platform Support Matrix

| Feature | Linux | macOS | Windows 10 / 11 |
| :--- | :---: | :---: | :---: |
| **CLI Commands (`wa send`, `wa chats`, etc.)** | Full | Full | Full (PowerShell / CMD) |
| **Interactive Terminal UI (`wa tui`)** | Full | Full | Full (Windows Terminal) |
| **Background Daemon (`wa daemon`)** | Full | Full | Full |
| **Model Context Protocol Server (`wa mcp`)** | Full | Full | Full |
| **Photo & Document Sending** | Full | Full | Full |
| **StatusNotifierItem Tray Manager (`wa tray`)** | Full | N/A (Linux-only) | N/A (Linux-only) |
| **Suspend/Resume DBus Recovery** | Full | Fallback Heartbeat | Fallback Heartbeat |
| **Autostart Service** | Systemd User Unit | launchd plist | Task Scheduler |

For detailed operating system prerequisites and installation instructions, see the [Cross-Platform Guide](./docs/cross-platform.md).

---

## Quick start

Install Git and Node.js 18 or later, and have your phone with WhatsApp nearby.
Open Windows Terminal, PowerShell or a Linux terminal. Paste each line and press Enter.

```text
git clone https://github.com/hanzlaahmadcheema/whatsapp-cli.git
cd whatsapp-cli
npm install
node bin/wa.js setup login
```

On your phone, open **WhatsApp → Linked devices → Link a device**, then scan the square in the terminal. If it expires, wait for a new one. When the terminal says the number is linked, try:

```text
node bin/wa.js status
node bin/wa.js chats
node bin/wa.js setup webhook
```

The webhook wizard asks for the receiving service, its HTTPS address and signing secret. For ordinary webhooks, it also asks whose messages to forward. Paste the secret at the hidden prompt and press Enter. The wizard sends a test without sharing any WhatsApp messages. Read the [webhook walkthrough](./docs/webhooks.md#guided-webhook-setup) for details.

### Talk to your OpenBot agent in your own WhatsApp chat

After linking your number, run:

```text
node bin/wa.js setup webhook
```

Press Enter for **Self-chat agent (OpenBot)**. Paste your OpenBot webhook address and signing secret. Once the test succeeds, open **Message yourself** in WhatsApp and type a message. Your OpenBot agent should reply into that same chat using its WhatsApp CLI connection. [Self-chat setup and troubleshooting](./docs/webhooks.md#self-chat-agent-openbot)

If you installed the `wa` shortcut with `npm link`, you can use it in place of `node bin/wa.js`. These commands open numbered lists:

```text
node bin/wa.js transcribe show
node bin/wa.js download-media
```

---

## Schedule a WhatsApp message

These commands work in PowerShell, Command Prompt, and Linux terminals. Replace
the example number and message with your own. The daemon must be running and
linked to your account to send at the chosen time.

```text
wa schedule 15551234567 "See you tomorrow" --in 30m
wa schedule list
```

For a specific time, use `--at "2027-02-05 18:00"` in the computer's local time
or add an explicit offset, for example `--at "2027-02-05T18:00+05:00"`. Use
`wa schedule show <ID>` to check one message and `wa schedule cancel <ID>`
to cancel it before it starts sending. `wa schedule list --all` includes past
results.

Schedules are saved for the linked account and session. Overdue messages wait
for the original account to reconnect. The existing send queue can delay
delivery to respect its pacing rules. If the daemon stops during delivery,
check the WhatsApp chat before scheduling the message again.

## CLI Command Reference

| Command | Description |
| :--- | :--- |
| `wa setup login` / `wa setup webhook` | Link your number or connect a service by answering prompts |
| `wa login` | Display QR code to link device; skips if already authenticated |
| `wa status` | Show daemon state (`ready`, `linking`, `recovering`), linked account, port, and PID |
| `wa chats [--limit N]` | List recent conversations with unread badges and snippets |
| `wa contacts [--name ...]` | Search address book contacts, optionally filtered by name |
| `wa history <contact> [--limit N]` | Show message history for a contact or group |
| `wa chat <contact>` | Stream incoming and outgoing messages live for a contact |
| `wa send <contact\|group> <message>` | Send a plain text message (multiple words join automatically) |
| `wa send-image <contact> <file> [caption]` | Send an image/photo (JPEG, PNG, WebP, GIF, SVG) up to 16 MB with optional caption |
| `wa send-file <contact> <file> [caption]` | Send a document/binary file up to 100 MB with original filename |
| `wa media [--chat <contact>] [--type all\|image\|document] [--limit N]` | List recently received media attachments (images & documents) |
| `wa download-media <messageId> [--out <dir-or-file>]` | Download an incoming attachment by message ID to local disk |
| `wa webhook <command>` | Manage outgoing webhook endpoints, subscriptions, deliveries, and queue |
| `wa receive [--once]` | Stream all incoming messages live via Server-Sent Events (SSE) |
| `wa tui` | Open full-screen ANSI interactive terminal dashboard |
| `wa mcp` | Launch Model Context Protocol stdio server for AI agents |
| `wa tray [--foreground]` | Start native Linux StatusNotifierItem system-tray manager |
| `wa reconnect` | Trigger a controlled session recovery and browser re-probe |
| `wa autostart [enable\|disable\|status]` | Manage systemd user services for background startup on login |
| `wa daemon [--session <name>] [--host <ip>] [--port <port>]` | Start a daemon (default session is fixed to 47310; named sessions may use a separate high port) |
| `wa daemon --queue [--send-delay-ms <n>] [--daily-cap <n>]` | Start the daemon with the Phase 3 send queue (paced, anti-ban bulk sending) |
| `wa token <show\|rotate>` | Show the daemon API key, or rotate it (restart the daemon to apply) |
| `wa keys <create\|list\|revoke\|rotate>` | Manage scoped API keys — `read`, `send`, or `admin` (Phase 4); plaintext printed once |
| `wa sessions <list\|stop\|remove>` | Manage named sessions — one WhatsApp number each (Phase 5); every command also accepts `--session <name>` / `WA_SESSION=<name>` |
| `wa stop` | Gracefully shut down the running background daemon |
| `wa restart [--session <name>]` | Restart the daemon on its recorded session, host, and port |
| `wa logout` | Force logout and unlink local session credentials |

---

## Public API

The daemon can also run as a key-guarded public API that anyone can call
from anywhere — no SSH, no tunnel. See the full reference in
[`docs/public-api.md`](./docs/public-api.md).

```bash
WA_API_KEY="$(openssl rand -hex 32)" wa daemon --host 0.0.0.0 --port 47310 --tls-cert /etc/ssl/certs/wa.crt --tls-key /etc/ssl/private/wa.key

curl -X POST https://your-host:47310/send \
  -H "x-wa-token: $WA_API_KEY" \
  -H "content-type: application/json" \
  -d '{"to": "15551234567@c.us", "message": "Hello from the API"}'
```

Public mode adds: `--host` / `--port` (or `WA_HOST` / `WA_PORT`), API key
management (`wa token show` / `wa token rotate`, or `WA_API_KEY`), TLS
(`--tls-cert` / `--tls-key` or `WA_TLS_CERT` / `WA_TLS_KEY`), per-IP+key
rate limiting (60/min, `WA_RATE_LIMIT_PER_MIN`), a JSON body cap (1 MB,
`WA_BODY_LIMIT`), and a CORS allowlist (`WA_CORS_ORIGINS`, denied by
default). A `Dockerfile`, `docker-compose.yml`, and `Caddyfile.example`
(reverse proxy with automatic HTTPS — the recommended public path) ship in
the repo root. With no flags and no env vars the daemon stays loopback-only,
exactly as before. Messages are durably stored under `.data/messages.jsonl`,
so a restarted client can replay missed messages with
`GET /messages?since=<unix-seconds>` and check outbound delivery with
`GET /messages/:id/status`.\n\nPhase 3 adds an opt-in send queue (`wa daemon --queue`, or\n`WA_QUEUE_ENABLED=1`): `POST /send` / `POST /send-media` enqueue and\nanswer `{ok, queued: true, queueId, to, status: "queued", position}`, and\na worker drains the queue one message at a time with a configurable delay\n+ jitter (`WA_SEND_DELAY_MS` 2000, `WA_SEND_JITTER_MS` 1000), a\nper-contact cooldown (`WA_PER_CONTACT_COOLDOWN_MS` 30000) and an optional\ndaily cap (`WA_DAILY_CAP`, 0 = unlimited, 429 `DAILY_CAP_REACHED` past\nit). Queue endpoints: `GET /queue`, `GET /queue/:id`,\n`POST /queue/:id/cancel`, `POST /queue/retry-failed` (failed sends retry\nwith exponential backoff, max 3 attempts). Session health is pushed, not\npolled: `session.disconnected`, `session.qr_required`,\n`session.reconnected` and `session.auth_failure` events go to SSE and to\nsubscribed webhook endpoints, each with `{state, lastError, timestamp,\naccount}`; `GET /status` also gains `lastDisconnectAt`, `lastQrAt` and\n`queueEnabled`.
Phase 4 adds scoped API keys (`wa keys create --name <name> --scope read|send|admin`, or `POST /keys`): a `read` key can only read, a `send` key can read and send, an `admin` key can do everything (the default `WA_API_KEY` / stored token stays full admin). Keys are stored server-side in `.data/api-keys.json` (mode `0600`) as SHA-256 hashes only — the plaintext is printed once at creation or rotation and never again. Wrong scope answers `403 FORBIDDEN_SCOPE`; a revoked key answers `401`. `WA_RATE_LIMIT_PER_MIN` (60) is also applied per key id, shared across IPs, on top of the per-IP+key floor. Keys are bearer credentials: use HTTPS (TLS or Caddy) in public mode, never plain HTTP.
The default `session` daemon remains fixed to port `47310`. Named sessions can run at the same time on their own free high ports. Keep port `47311` for the CRM; ports `3000` and `3001` are not allowed. Phase 5 adds multi-number sessions: `--session <name>` / `WA_SESSION=<name>` (default `session`, unchanged) runs a named session with its own auth dir (`.wwebjs_auth/<name>/`), cache (`.wwebjs_cache/<name>/`) and data dir (`.data/<name>/` — daemon file, token, keys, messages, media, queue). To keep the default number online, start a second session on a different port, for example `wa daemon --session sales --host 127.0.0.1 --port 47312`, then `wa login --session sales` (one QR scan per number). `wa sessions list|stop|remove` reports and manages each process (remove needs the session logged out first plus `--confirm`, and reports what was deleted). Every REST endpoint accepts an optional `X-WA-Session: <name>` header (omit it for the default session); a wrong session answers `404 SESSION_NOT_FOUND`, a malformed name `400 INVALID_SESSION`. A key may be bound to a session (`wa keys create … --session sales` or `POST /keys` with a `session` field) and then only works on that session. Still one phone number per daemon process.
Phase 6 adds audio/voice notes, groups and REST search: `POST /send-audio` (`{to, filePath|data+base64, mimetype, filename?, caption?}`, audio ≤ 16 MB) and `POST /send-voice-note` (`{to, filePath|data+base64}`, opus/ogg preferred, sent via whatsapp-web.js `sendAudioAsVoice` — natively supported, never silently a document); `GET /groups?limit=`, `GET /groups/:id`, `GET /groups/:id/participants` (`{id, name, number, isAdmin}`) and `POST /groups/:id/add|remove|promote|demote` (`{numbers: []}`), with group-JID sending via `POST /send` unchanged; `GET /search?query=&scope=all|messages|media|contacts|chats&chatId=&sender=&type=&since=&until=&limit=&offset=` over REST, plus `GET /contacts?name=` and `GET /chats?limit=` in the same shapes as the MCP tools. Media endpoints are verified under scoped keys (`/send-media` send, `/media/info|recent|stats` and `POST /media/download` read, `/media/clean` admin-only).
Phase 7 adds buttons/lists emulation, polls, profile and typing: `POST /send` accepts optional `options` (`{title?, buttons: [{id, label}]}` 1–3, or `{title?, list: [{id, title, description?}]}` 1–10) and sends a numbered text message; an inbound reply of `1`, `2`, … (or the label text) in that chat within the option window (10 min, `WA_INTERACTIVE_TIMEOUT_MS`) arrives as an `interactive_reply` event (`{optionId, label, originalMessageId}` plus the message fields) on SSE and webhooks, and is stored in `.data/messages.jsonl` with `interactiveReply` attached. Native buttons/lists are NOT used: whatsapp-web.js still ships the `Buttons`/`List` structures but marks them deprecated — WhatsApp removed interactive messages from WhatsApp Web for regular accounts — so the emulation is text the user answers by typing, with no tappable buttons and free text always possible. Polls ARE native: `POST /send-poll` (`{to, question, options: [2–12 strings], allowMultiple?}`) sends a real poll; `GET /profile` (`{number, name, about}`) and `POST /profile` (`{name?, about?}`) read/update the linked account via `setDisplayName`/`setStatus`; `POST /chat/:id/typing` (`{typing}`) and `POST /chat/:id/recording` drive the native chat state (no-op `200` when the client lacks the method). The daemon exposes `GET /polls/votes?messageId=<id>` and emits `poll_vote` events when whatsapp-web.js supplies vote updates; if the library returns no votes, the endpoint reports an empty result rather than inventing one.

---

## Model Context Protocol (MCP) Server

`wa` includes a built-in MCP stdio server conforming to the [Model Context Protocol](https://modelcontextprotocol.io/) specification.

Launch the server with:
```bash
wa mcp
# Or directly via Node.js:
node src/mcp/index.js
```

### MCP Tool Coverage

The MCP server exposes the established tools plus public-API wrappers for message actions, media bytes/statistics, groups, search/replay, delivery status, queue, sessions, scoped keys, polls, profile, typing, and interactive messaging. Exact input schemas and output examples for all 47 tools are documented in [MCP Tools Reference](./skills/whatsapp/references/mcp-tools.md).

Per-message seen, profile name/about updates, and poll-vote results are passed through honestly: when the linked WhatsApp Web library returns `NOT_SUPPORTED` or no vote data, the MCP tool does not simulate success or fabricate votes. `whatsapp_download_media` retains its local-file behavior; `whatsapp_get_media_content` returns attachment bytes as MCP image/audio/resource content for browser-capable clients.

### Recipient Target Resolution
All message and history tools accept:
- `"me"` or `"self"`: Resolves to the authenticated user's own phone number.
- International numbers without `+` (e.g. `15551234567` or `923001234567`).
- Contact JIDs: `15551234567@c.us`.
- Group JIDs: `120363000000000000@g.us`.

For complete tool schemas, input constraints, and return formats, see [MCP Tools Reference](./skills/whatsapp/references/mcp-tools.md).

---

## Connecting AI Agents

### 🤖 Autonomous Setup Prompt for AI Agents

You can have your AI assistant (Cursor, Claude Code, OpenBot, Google Antigravity, Windsurf, Roo Code) configure this integration end-to-end. Copy and paste this prompt into your agent:

```text
Please set up the WhatsApp CLI and Model Context Protocol (MCP) server for our environment:
1. Clone https://github.com/hanzlaahmadcheema/whatsapp-cli.git if not already present.
2. In the repository directory, run `npm install` (which automatically runs the wwebjs patch) and `npm link` so `wa` is globally available.
3. Add the WhatsApp MCP server to our agent MCP configuration:
   - command: "wa" (or "node <path-to-whatsapp-cli>/src/mcp/index.js")
   - args: ["mcp"]
4. If this agent supports skills, copy `skills/whatsapp/` to our skills directory (or import `skills/whatsapp/SKILL.md` into workspace instructions).
5. Guide me to run `wa login` in a visible terminal so I can scan the QR code with WhatsApp on my phone.
6. Once I confirm linking, verify the connection safely by calling the `whatsapp_get_status` tool (confirm state is "ready"). Do NOT send any test messages.
7. Confirm that all 47 WhatsApp tools are registered and ready for use.
```

---

### Manual Configuration Snippets

### Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "wa",
      "args": ["mcp"]
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "wa",
      "args": ["mcp"]
    }
  }
}
```

### OpenBot & Antigravity
```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "wa",
      "args": ["mcp"]
    }
  }
}
```

For complete step-by-step setup guides, Windows path configurations, and instructions for **VS Code Copilot**, **Claude Code**, and **Codex**, see the [AI Agent Integration Guide](./docs/agent-integration.md).

---

## Reusable Agent Skill (`skills/whatsapp/`)

This repository includes a portable, self-contained Agent Skill under [`skills/whatsapp/`](./skills/whatsapp/):
- **`skill.json`**: Official agent manifest declaring capabilities, tool dependencies, and media limits.
- **`SKILL.md`**: Conversational guidance, pre-flight verification rules, and error recovery procedures.
- **`references/mcp-tools.md`**: Full parameter schemas and error codes.
- **`examples/tool-usage.md`**: Concrete agent interaction scenarios.

### Installing the Skill
- **Antigravity / Gemini CLI:**
  ```bash
  cp -r skills/whatsapp ~/.gemini/antigravity-cli/skills/
  ```
- **OpenBot:**
  ```bash
  cp -r skills/whatsapp ~/.openbot/skills/
  ```
- **Cursor / VS Code:**
  Reference [`skills/whatsapp/SKILL.md`](./skills/whatsapp/SKILL.md) in your `.cursorrules` or `.github/copilot-instructions.md`.

---

## Linux System Tray & Suspend/Resume Recovery

`wa` includes a native Linux system-tray indicator (`src/tray/manager.py`) using system `AyatanaAppIndicator3` / `Gtk 3.0` bindings (Wayland & X11 compatible, tested on Hyprland, Quickshell, Waybar, GNOME, KDE).

### Visual State Icons (`assets/tray/`)

| State | Appearance | Meaning |
| :--- | :--- | :--- |
| **Ready** | Green (`#25D366`) with checkmark badge | Connected, authenticated, and verified operational |
| **Connecting** | Blue (`#0288D1`) with syncing dots badge | Connecting to WhatsApp Web or syncing chats |
| **Recovering** | Amber (`#FF9800`) with circular sync badge | Reconnecting session after network drop or sleep |
| **Error** | Red (`#E53935`) with alert badge | Intervention required or recovery exhausted |
| **Offline** | Grey (`#757575`) with slash badge | Daemon stopped or unreachable |

### Automated Sleep / Wake Lifecycle
When a laptop suspends, network interfaces drop and background headless Chromium sessions often wedge into infinite reload loops.
- `wa` monitors systemd-logind's `PrepareForSleep` DBus signal via `src/daemon/sleep.js`.
- On sleep, active probes pause and the daemon enters a suspended state.
- On wake, the daemon polls network and DNS reachability for `web.whatsapp.com` with exponential backoff before initiating reconnection.
- Reconnection is verified via `isClientUsable()` before advertising readiness.

### Autostart Management
```bash
# Enable systemd user autostart for daemon and tray. The unit sets
# WA_HOST=127.0.0.1 and WA_PORT=47310.
wa autostart enable

# Check status
wa autostart status

# Disable autostart
wa autostart disable
```

After a reboot, verify the daemon responds on its reserved port with
`curl -i http://127.0.0.1:47310/status` (include the daemon token header when
checking authenticated status).

On Windows, place `scripts/start-daemon.bat` in the Startup folder or configure
Task Scheduler to run it at logon. It sets `WA_PORT=47310` and loopback host.

---

## Development & Testing

All unit tests run offline with zero network requests or WhatsApp credentials:

```bash
# Run complete test suite (93 unit tests)
npm test

# Test specific module
node --test test/unit/media.test.js
node --test test/unit/mcp.test.js
node --test test/unit/sleep.test.js
```

### whatsapp-web.js Compatibility Patch
The CLI pins `whatsapp-web.js` to 1.34.8. This release handles `$1` message keys in the poll callback. Live vote capture still needs verification. The `postinstall` script keeps the chat and media compatibility checks. To run it again:
```bash
npm run patch
```

---

## Security & Privacy

WhatsApp CLI is strictly **local-first** by default:
- The background daemon listens only on `127.0.0.1`.
- Authentication tokens are generated randomly per boot with `0600` file permissions.
- Session credentials and messages are stored on your local disk in `.wwebjs_auth/` and are **never** transmitted to third-party servers.
- Media paths are strictly validated to prevent directory traversal and reject non-regular files.

Public API mode (`docs/public-api.md`) is the opt-in exception: it binds the
daemon to `0.0.0.0` behind an API key, with TLS, rate limiting, a body cap,
and a deny-by-default CORS policy. Never expose it over plain HTTP.

For full security architecture and vulnerability reporting, see [SECURITY.md](./SECURITY.md).

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, testing standards, and pull request guidelines.

---

## License

[ISC](./LICENSE) © 2026 Hanzla Ahmad Cheema.
