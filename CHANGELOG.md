# Changelog

All notable changes to **WhatsApp CLI** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- **Public API mode** (`docs/public-api.md`):
  - `wa daemon --host 0.0.0.0 --port 47310 --tls-cert ... --tls-key ...`
    (plus `WA_HOST` / `WA_PORT`) to listen publicly; public binds require TLS.
  - API key management: `WA_API_KEY` env var, `wa token show`, `wa token rotate`.
  - TLS via `--tls-cert` / `--tls-key` (or `WA_TLS_CERT` / `WA_TLS_KEY`); a
    half-configured pair fails loudly at startup.
  - Internet hardening on all routes: per-IP+key rate limiting (60/min,
    `WA_RATE_LIMIT_PER_MIN`, `429 RATE_LIMITED`), JSON body cap (1 MB,
    `WA_BODY_LIMIT`; `/send-media` exempt), CORS allowlist
    (`WA_CORS_ORIGINS`, denied by default).
  - `Dockerfile`, `.dockerignore`, `docker-compose.yml`, and
    `Caddyfile.example` (reverse proxy with automatic HTTPS).
- **Scoped API keys (Phase 4)** (`docs/public-api.md`):
  - `wa keys create --name <name> --scope read|send|admin` (plaintext
    printed once), `wa keys list` (never shows key values),
    `wa keys revoke <id>`, `wa keys rotate <id>` (old key dies
    immediately); same operations over REST as `GET/POST /keys`,
    `POST /keys/:id/revoke`, `POST /keys/:id/rotate` (admin only).
  - Keys stored server-side in `.data/api-keys.json` (mode `0600`) as
    SHA-256 hashes only; `WA_API_KEY` / the stored daemon token remains
    the default admin key, and is the only key when no keys file exists.
  - Scope enforced in middleware on every route: `read` (GET
    `/health`, `/status`, `/chats`, `/contacts`, `/history`, `/messages`,
    `/media/*` read, `/queue` read, `/search`, `POST /media/download`),
    `send` (read plus `POST /send`, `/send-media`, `/chat/seen`,
    `/messages/:id/react|edit|seen`, `/queue/*`), `admin` (everything,
    plus key management, `/logout`, `/reconnect`, `/suspend`, `/resume`,
    `/webhooks/*`, `/media/clean`). Wrong scope is `403 FORBIDDEN_SCOPE`.
  - Per-key rate limiting: `WA_RATE_LIMIT_PER_MIN` (60) also applied per
    key id across IPs, on top of the per-IP+key floor; `429 RATE_LIMITED`.
- **Multi-number sessions (Phase 5)** (`docs/public-api.md`):
  - Named sessions: `--session <name>` on every `wa` command, or
    `WA_SESSION=<name>`; the default session is `session` and is
    unchanged (legacy flat layout). Names must match
    `^[a-z0-9][a-z0-9_-]{0,31}$`, else `400 INVALID_SESSION`.
  - Isolation per session: auth `.wwebjs_auth/<name>/`, cache
    `.wwebjs_cache/<name>/`, data `.data/<name>/` (daemon file, token,
    keys, messages, delivery, media, queue, webhooks). No session reads
    another session's auth or token file.
  - Named sessions share the reserved daemon port (`wa daemon --session sales
    --port 47310`); run one daemon at a time. The port is recorded in
    `.data/<name>/daemon.json`. `wa login|status|send --session <name>`;
    one QR scan per number (Settings → Linked Devices per phone).
  - `wa sessions list` (name, state, number, port, startedAt),
    `wa sessions stop <name>`, `wa sessions remove <name> --confirm`
    (logged-out sessions only; deletes the session's auth, cache and
    data dirs and reports what was deleted).
  - Every REST endpoint accepts `X-WA-Session: <name>` (omit it for the
    default session); wrong session is `404 SESSION_NOT_FOUND`. Keys may
    be bound to a session (`wa keys create … --session <name>`,
    `POST /keys` with a `session` field) and then only work on it.
    Still one phone number per daemon process.
- **Buttons/lists emulation, polls, profile, typing (Phase 7)**
  (`docs/public-api.md`):
  - `POST /send` accepts `options` (`{title?, buttons: [{id, label}]}`
    1–3, or `{title?, list: [{id, title, description?}]}` 1–10) and
    sends a numbered text message; a reply of `1`, `2`, … (or the label
    text) in that chat within the option window (10 min,
    `WA_INTERACTIVE_TIMEOUT_MS`) is normalised to an
    `interactive_reply` event (`{optionId, label, originalMessageId}`)
    on SSE and webhooks, and stored with `interactiveReply` in
    `.data/messages.jsonl`. Malformed options are `400 INVALID_OPTIONS`.
  - Native buttons/lists are NOT used: whatsapp-web.js 1.34.7 marks its
    `Buttons`/`List` support deprecated — WhatsApp removed interactive
    messages from WhatsApp Web for regular accounts — so the emulation
    is text the user answers by typing (no tappable buttons, free text
    always possible).
  - `POST /send-poll` (`{to, question, options: [2–12], allowMultiple?}`)
    sends a native poll (whatsapp-web.js `Poll`); poll votes are not
    surfaced by the daemon. `GET /profile` (`{number, name, about}`) and
    `POST /profile` (`{name?, about?}`) read/update the linked account
    (`setDisplayName`/`setStatus`). `POST /chat/:id/typing`
    (`{typing}`) and `POST /chat/:id/recording` drive the native chat
    state (no-op `200` when the client lacks the method).

## [1.1.0] - 2026-10-30

### Added
- **Linux System Tray Manager (`wa tray`)**:
  - Lightweight StatusNotifierItem (SNI) app indicator for Hyprland, Quickshell, Waybar, GNOME, and KDE.
  - 5 vector SVG tray icons representing real-time daemon states: Ready (green), Connecting (blue), Recovering (amber), Error (red), and Offline (grey).
  - Native contextual GTK menu with connection details, recent chats viewer, recent messages viewer, reconnect trigger, daemon lifecycle controls, and autostart preferences.
- **Laptop Suspend / Resume Recovery**:
  - DBus `PrepareForSleep` signal monitoring via systemd-logind (`src/daemon/sleep.js`).
  - Quiesces daemon operations upon sleep and halts active timers to prevent detached frame errors.
  - Automated post-wake network stabilization with exponential backoff DNS verification for `web.whatsapp.com`.
  - Bounded recovery escalation: transitions to explicit error state instead of looping indefinitely if connection cannot be re-established.
- **End-to-End Media Sending**:
  - Send photos and images up to 16 MB with optional captions (`wa send-image <target> <file> [caption]`).
  - Send documents and files up to 100 MB with original filenames (`wa send-file <target> <file> [caption]`).
  - Dedicated daemon endpoint `POST /send-media` with multipart-safe payload handling.
  - MCP tools: `whatsapp_send_image` and `whatsapp_send_document`.
  - Strict security validation: path existence, regular file check (`isFile()`), non-empty check, and MIME resolution.
- **Model Context Protocol (MCP) Server**:
  - Built-in stdio server (`wa mcp`) exposing 9 specialized tools for AI coding assistants and autonomous agents.
  - Zero stdout logging pollution to preserve JSON-RPC message framing.
- **Reusable Agent Skill (`skills/whatsapp/`)**:
  - Portable skill package containing `skill.json` manifest, comprehensive `SKILL.md` instructions, detailed tool schemas (`references/mcp-tools.md`), and end-to-end integration workflows (`examples/tool-usage.md`).
- **Autostart User Services**:
  - `wa autostart [enable|disable|status]` command managing systemd user units (`whatsapp-daemon.service` and `whatsapp-tray.service`) without root privileges.
- **Agent Integration Guide (`docs/agent-integration.md`)**:
  - Complete configuration and verification guides for OpenBot, Claude Desktop, Claude Code, Cursor, VS Code / Copilot, Google Antigravity, and Codex.
- **Cross-Platform Guide (`docs/cross-platform.md`)**:
  - Installation, dependency setup, and lifecycle instructions for Windows 10/11, macOS, and Linux.

### Fixed
- **WhatsApp Web 2026 Getter Memoization Crash**:
  - Resolved `Data passed to getter must include an id property` crash when constructing media objects in WhatsApp Web by stripping `__x_id` and preserving `newMsgKey` in `scripts/wwebjs-patch.js`.
- **Premature Readiness Race Condition**:
  - Prevented daemon from signaling `READY` until `isClientUsable()` verifies active WhatsApp Web chat models.
- **Daemon Cross-Killing on Reload**:
  - Added PID verification to ensure running daemons never kill concurrent or freshly spawned instances.
  - Cleaned up orphaned Chromium singleton locks (`.wwebjs_auth/SingletonLock`) synchronously before browser launch.
- **Unawaited Child Process Cleanup**:
  - Replaced fire-and-forget `pkill` with synchronous process tree inspection to avoid zombie browser instances.

---

## [1.0.0] - 2026-08-08

### Added
- **Two-Process Architecture**:
  - Long-lived background daemon communicating with WhatsApp Web via `whatsapp-web.js` and Puppeteer.
  - Lightweight CLI frontend (`wa`) communicating with daemon over loopback HTTP with ephemeral random bearer tokens (`x-wa-token`).
- **Core CLI Commands**:
  - `wa login`: Interactive QR linking with automatic terminal ASCII rendering.
  - `wa status`: Detailed daemon and session diagnostics.
  - `wa chats`: List recent chats with unread badges.
  - `wa contacts`: Address book search with name filtering.
  - `wa history`: Recent message history for any contact or group.
  - `wa send`: Text message delivery to international numbers and group JIDs.
  - `wa receive`: Server-Sent Events (SSE) stream for incoming messages.
  - `wa logout`: Unlink active device session.
- **Terminal UI (`wa tui`)**:
  - Zero-dependency full-screen ANSI terminal dashboard featuring chat list, conversation view, and message composer.
- **In-Place Upstream Patch (`scripts/wwebjs-patch.js`)**:
  - Automated patching of `whatsapp-web.js@1.34.7` to tolerate minified message keys (`$1`) in WhatsApp Web.
- **Offline Unit Test Suite**:
  - 100% mocked, deterministic test suite running under Node.js native test runner (`node:test`).
