"use strict";

// Phase 7 — buttons/lists emulation, polls, profile, typing.
//
// WhatsApp Web has no native equivalent for interactive buttons/lists
// for a regular account, so the daemon emulates them with numbered
// text: POST /send with `options` sends
//
//   <title>
//   <message>
//
//   1. Label one
//   2. Label two
//
//   Reply with a number (1–2).
//
// and an inbound reply of "1", "2", … (or the label text) in that chat
// within the option window is normalised to an `interactive_reply`
// event. The pending options live in memory only, one entry per chat
// (a newer options message in the same chat replaces the older one),
// and expire after the configured timeout.
//
// Why emulation, not native (verified against whatsapp-web.js 1.34.7):
// the library DOES still ship `Buttons` and `List` structures and
// `Client.sendMessage` accepts them — but it logs "Buttons are now
// deprecated" / "Lists are now deprecated" on every send, because
// WhatsApp removed interactive messages from WhatsApp Web for regular
// (non-business-API) accounts. Sending them would silently deliver a
// plain message (or nothing the user can tap), so the daemon emulates
// instead and documents the limits. Polls, by contrast, ARE natively
// supported in 1.34.7 (`Poll` + `sendMessage`), so POST /send-poll
// uses the native path (see service.js).

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_BUTTONS = 3;
const MAX_LIST_ROWS = 10;
const MAX_TITLE_CHARS = 200;
const MAX_LABEL_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_ID_CHARS = 64;

// Resolve the option-window timeout. Precedence: explicit option >
// WA_INTERACTIVE_TIMEOUT_MS env var > 10-minute default. A non-positive
// or non-numeric value falls back to the default (never to "never
// expire": an unbounded window would match stray "1" replies forever).
function resolveInteractiveConfig({ env = process.env, timeoutMs } = {}) {
  let resolved = DEFAULT_TIMEOUT_MS;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    resolved = Number(timeoutMs);
  } else if (env.WA_INTERACTIVE_TIMEOUT_MS !== undefined && env.WA_INTERACTIVE_TIMEOUT_MS !== "") {
    resolved = Number(env.WA_INTERACTIVE_TIMEOUT_MS);
  }
  if (!Number.isFinite(resolved) || resolved <= 0) resolved = DEFAULT_TIMEOUT_MS;
  return { timeoutMs: Math.floor(resolved) };
}

function isNonEmptyString(value, maxChars) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    (maxChars === undefined || value.trim().length <= maxChars)
  );
}

// Validate a POST /send `options` value. Returns
// { ok: true, options: { title, kind, items } } where items are
// [{ id, label }] for buttons and [{ id, label, title, description }]
// for lists (label === title for a list row, so reply matching and
// formatting share one field), or
// { ok: false, code: "INVALID_OPTIONS", message }.
function validateOptions(options) {
  const invalid = (message) => ({ ok: false, code: "INVALID_OPTIONS", message });
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return invalid("`options` must be an object with `buttons` or `list`.");
  }
  const hasButtons = options.buttons !== undefined;
  const hasList = options.list !== undefined;
  if (hasButtons && hasList) {
    return invalid("`options` must have either `buttons` or `list`, not both.");
  }
  if (!hasButtons && !hasList) {
    return invalid("`options` must have either `buttons` (1–3) or `list` (1–10 rows).");
  }
  if (options.title !== undefined && !isNonEmptyString(options.title, MAX_TITLE_CHARS)) {
    return invalid(`\`options.title\` must be a non-empty string of at most ${MAX_TITLE_CHARS} characters.`);
  }
  const title = options.title !== undefined ? options.title.trim() : null;

  const validateItems = (raw, min, max, kindLabel, mapRow) => {
    if (!Array.isArray(raw)) {
      return invalid(`\`options.${kindLabel}\` must be an array of ${min}–${max} entries.`);
    }
    if (raw.length < min || raw.length > max) {
      return invalid(
        `\`options.${kindLabel}\` must have ${min}–${max} entries (got ${raw.length}).`
      );
    }
    const items = [];
    const seenIds = new Set();
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return invalid(`\`options.${kindLabel}[${i}]\` must be an object with an \`id\` and a label.`);
      }
      if (!isNonEmptyString(row.id, MAX_ID_CHARS)) {
        return invalid(
          `\`options.${kindLabel}[${i}].id\` must be a non-empty string of at most ${MAX_ID_CHARS} characters.`
        );
      }
      const id = row.id.trim();
      if (seenIds.has(id)) {
        return invalid(`\`options.${kindLabel}\` has a duplicate id "${id}". Option ids must be unique.`);
      }
      seenIds.add(id);
      const mapped = mapRow(row, i, kindLabel);
      if (!mapped.ok) return mapped;
      items.push(mapped.item);
    }
    return { ok: true, items };
  };

  if (hasButtons) {
    const checked = validateItems(options.buttons, 1, MAX_BUTTONS, "buttons", (row, i) => {
      if (!isNonEmptyString(row.label, MAX_LABEL_CHARS)) {
        return invalid(
          `\`options.buttons[${i}].label\` must be a non-empty string of at most ${MAX_LABEL_CHARS} characters.`
        );
      }
      return { ok: true, item: { id: row.id.trim(), label: row.label.trim() } };
    });
    if (!checked.ok) return checked;
    return { ok: true, options: { title, kind: "buttons", items: checked.items } };
  }

  const checked = validateItems(options.list, 1, MAX_LIST_ROWS, "list", (row, i) => {
    if (!isNonEmptyString(row.title, MAX_LABEL_CHARS)) {
      return invalid(
        `\`options.list[${i}].title\` must be a non-empty string of at most ${MAX_LABEL_CHARS} characters.`
      );
    }
    if (row.description !== undefined && !isNonEmptyString(row.description, MAX_DESCRIPTION_CHARS)) {
      return invalid(
        `\`options.list[${i}].description\` must be a non-empty string of at most ${MAX_DESCRIPTION_CHARS} characters when present.`
      );
    }
    return {
      ok: true,
      item: {
        id: row.id.trim(),
        // `label` is the display text a reply is matched against; for a
        // list row it is the row title.
        label: row.title.trim(),
        title: row.title.trim(),
        description: row.description !== undefined ? row.description.trim() : null,
      },
    };
  });
  if (!checked.ok) return checked;
  return { ok: true, options: { title, kind: "list", items: checked.items } };
}

// Render the numbered text message for a validated `options` value.
// The caller's `message` goes first (it is the prompt); the title, when
// present, heads it. List rows show their description after an em dash.
function formatOptionsMessage({ message, options }) {
  const lines = [];
  if (options.title) lines.push(options.title);
  if (message) lines.push(message);
  lines.push("");
  options.items.forEach((item, i) => {
    let line = `${i + 1}. ${item.label}`;
    if (item.description) line += ` — ${item.description}`;
    lines.push(line);
  });
  lines.push("");
  lines.push(`Reply with a number (1–${options.items.length}).`);
  return lines.join("\n");
}

// Match an inbound reply body against pending items. A reply of "1",
// "2", … (surrounding whitespace ignored) selects that number; the
// label text, case-insensitively, selects by label. Anything else —
// free text, "0", a number past the last option — is not an option
// reply and returns null, so the message stays an ordinary message.
function parseOptionReply(body, items) {
  if (typeof body !== "string" || !Array.isArray(items) || items.length === 0) return null;
  const trimmed = body.trim();
  if (trimmed === "") return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 1 && n <= items.length) {
      const item = items[n - 1];
      return { optionId: item.id, label: item.label };
    }
    return null;
  }
  const folded = trimmed.toLowerCase();
  const byLabel = items.find((item) => item.label.toLowerCase() === folded);
  if (byLabel) return { optionId: byLabel.id, label: byLabel.label };
  return null;
}

// In-memory pending options, one entry per chat. Registering a new
// options message in a chat replaces the previous one (the newest
// message is the one the user is answering). A match consumes the
// entry: the option window closes once the user has picked. Expired
// entries never match. `nowFn` is injectable so tests can drive time.
//
// Chat identity: a 1:1 conversation may be reported under @c.us or
// @lid, and the two forms do NOT share digits — a LID is a separate
// linked-identity id (live TC-14a: sent to 923124706501@c.us, the
// reply arrived in 244410113613956@lid). So an entry is registered
// under its primary chat key plus any alias keys the caller supplies
// (canonical @c.us/@lid forms of the same digits, and the remote JID
// carried in the sent message id), and a match tries every canonical
// key of the inbound chatId.
class PendingOptionsStore {
  constructor({ timeoutMs = DEFAULT_TIMEOUT_MS, nowFn = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    this._now = nowFn;
    this._byChat = new Map();
  }

  register(chatId, { items, originalMessageId, aliases = [] } = {}) {
    if (!chatId || !Array.isArray(items) || items.length === 0) return null;
    const now = this._now();
    const entry = {
      chatId: String(chatId),
      items: items.map((item) => ({ id: item.id, label: item.label })),
      originalMessageId: originalMessageId || null,
      createdAt: now,
      expiresAt: now + this.timeoutMs,
      keys: [],
    };
    const keys = [String(chatId)];
    for (const alias of aliases || []) {
      if (alias && !keys.includes(String(alias))) keys.push(String(alias));
    }
    entry.keys = keys;
    for (const key of keys) this._byChat.set(key, entry);
    return { ...entry };
  }

  // Find the live entry for a chat, trying the chatId itself and its
  // canonical @c.us/@lid equivalents. Returns { key, entry } or null.
  _find(chatId) {
    if (!chatId) return null;
    let canonical = [String(chatId)];
    try {
      const { canonicalChatKeys } = require("../ipc/jid");
      canonical = canonicalChatKeys(chatId);
    } catch (_) {}
    for (const key of canonical) {
      const entry = this._byChat.get(key);
      if (!entry) continue;
      if (this._now() > entry.expiresAt) {
        this._deleteEntry(entry);
        return null;
      }
      return { key, entry };
    }
    return null;
  }

  _deleteEntry(entry) {
    if (!entry) return;
    for (const key of entry.keys || []) this._byChat.delete(key);
    // Fallback: the entry may have been stored before aliases existed.
    if (entry.chatId) this._byChat.delete(String(entry.chatId));
  }

  // Match an inbound body in a chat. Returns
  // { optionId, label, originalMessageId } and consumes the entry, or
  // null when there is no live pending entry for the chat or the body
  // is not an option reply (the entry stays live in that case).
  match(chatId, body) {
    if (!chatId) return null;
    const found = this._find(chatId);
    if (!found) return null;
    const { entry } = found;
    const parsed = parseOptionReply(body, entry.items);
    if (!parsed) return null;
    this._deleteEntry(entry);
    return { ...parsed, originalMessageId: entry.originalMessageId };
  }

  pending(chatId) {
    if (!chatId) return null;
    const found = this._find(chatId);
    if (!found) return null;
    const { entry } = found;
    return { ...entry, items: entry.items.map((item) => ({ ...item })) };
  }

  prune(now = this._now()) {
    let removed = 0;
    const seen = new Set();
    for (const entry of this._byChat.values()) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      if (now > entry.expiresAt) {
        this._deleteEntry(entry);
        removed += 1;
      }
    }
    return removed;
  }

  get size() {
    return new Set(this._byChat.values()).size;
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_BUTTONS,
  MAX_LIST_ROWS,
  resolveInteractiveConfig,
  validateOptions,
  formatOptionsMessage,
  parseOptionReply,
  PendingOptionsStore,
};
