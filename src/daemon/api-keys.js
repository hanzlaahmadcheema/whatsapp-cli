"use strict";

// Phase 4 — scoped API keys.
//
// A scoped key is a bearer credential with one of three scopes (read <
// send < admin) that can be handed to a CRM or a person without giving
// them the daemon's master key. Keys live only on the server, in
// `.data/api-keys.json` (mode 0600). Only the SHA-256 hash of a key is
// ever stored; the plaintext is generated once, shown once, and never
// logged or written to disk. Phase 5 adds an optional `session` field to
// each record: a key bound to a session may only access that session.
//
// The existing WA_API_KEY / stored daemon token remains the default admin
// key for backwards compatibility: when no keys file exists it is the
// only key, and it keeps working as admin even after scoped keys exist.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { paths } = require("../config/paths");

const SCOPES = Object.freeze(["read", "send", "admin"]);

// Rank so a scope check is a single comparison: a key may use a route
// whose required scope is at or below its own rank.
const SCOPE_RANK = Object.freeze({ read: 1, send: 2, admin: 3 });

const KEY_FILE_MODE = 0o600;

// lastUsedAt is a bookkeeping field, not a security control: it is only
// persisted when the stored value is older than this, so a busy key does
// not rewrite the file on every request.
const LAST_USED_WRITE_MS = 60 * 1000;

function sha256Hex(plaintext) {
  return crypto.createHash("sha256").update(plaintext, "utf8").digest("hex");
}

function generateKeyId() {
  return `key_${crypto.randomBytes(6).toString("hex")}`;
}

// Plaintext keys carry a `wa_` prefix so they are recognisable in logs
// and configs (and so a leaked value can be told apart from the daemon
// token, which is bare hex). 32 random bytes = 256 bits of entropy.
function generatePlaintextKey() {
  return `wa_${crypto.randomBytes(32).toString("hex")}`;
}

function isValidScope(scope) {
  return SCOPES.includes(scope);
}

// The public view of a stored record: everything the list endpoint and
// the CLI may show. Never includes keyHash or any plaintext. Phase 5: a
// key may carry an optional `session` — when set, the key may only access
// that session (a request for any other session answers
// 404 SESSION_NOT_FOUND); when absent, the key may access whichever
// session's daemon reads this keys file.
function publicKey(record) {
  return {
    id: record.id,
    name: record.name,
    scope: record.scope,
    session: record.session || null,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    revoked: record.revoked,
  };
}

class ApiKeyStore {
  constructor({ file = null } = {}) {
    // WA_API_KEYS_FILE is a test hook so the CLI and the daemon can be
    // pointed at a scratch file; production always uses .data/api-keys.json.
    this.file = file || process.env.WA_API_KEYS_FILE || paths.apiKeysFile;
  }

  exists() {
    try {
      fs.accessSync(this.file, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return { version: 1, keys: [] };
      throw err;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new Error(`API keys file ${this.file} is not valid JSON: ${err.message}`);
    }
    if (!data || !Array.isArray(data.keys)) return { version: 1, keys: [] };
    return { version: 1, keys: data.keys };
  }

  save(data) {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(data, null, 2) + "\n", {
      encoding: "utf8",
      mode: KEY_FILE_MODE,
    });
    // writeFileSync mode only applies on creation; force 0600 so a file
    // created earlier with looser permissions is tightened on every save.
    try {
      fs.chmodSync(this.file, KEY_FILE_MODE);
    } catch (_) {}
  }

  list() {
    return this.load().keys.map(publicKey);
  }

  // Find a stored record by its plaintext key. Returns the full record
  // (including keyHash) or null. Revocation is checked by the caller so
  // the store stays a dumb lookup and auth stays the policy.
  findByPlaintext(plaintext) {
    if (typeof plaintext !== "string" || !plaintext) return null;
    const hash = sha256Hex(plaintext);
    const { keys } = this.load();
    return keys.find((k) => k.keyHash === hash) || null;
  }

  findById(id) {
    const { keys } = this.load();
    return keys.find((k) => k.id === id) || null;
  }

  create({ name, scope, session }) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error("Key `name` is required (e.g. --name crm-read-only).");
    }
    if (!isValidScope(scope)) {
      throw new Error(
        `Invalid scope "${scope}": expected one of ${SCOPES.join(", ")}.`
      );
    }
    // Phase 5: an optional session binding. A malformed name is rejected
    // here, before anything is stored.
    let sessionValue = null;
    if (session !== undefined && session !== null && String(session) !== "") {
      const { isValidSessionName, invalidSessionError } = require("../config/sessions");
      if (!isValidSessionName(String(session))) {
        throw invalidSessionError(String(session));
      }
      sessionValue = String(session);
    }
    const plaintext = generatePlaintextKey();
    const now = new Date().toISOString();
    const record = {
      id: generateKeyId(),
      name: name.trim(),
      scope,
      session: sessionValue,
      keyHash: sha256Hex(plaintext),
      createdAt: now,
      lastUsedAt: null,
      revoked: false,
    };
    const data = this.load();
    data.keys.push(record);
    this.save(data);
    return { key: publicKey(record), plaintext };
  }

  // Revoking is idempotent: revoking an already-revoked key still
  // returns it (revoked: true). Returns null when the id is unknown.
  revoke(id) {
    const data = this.load();
    const record = data.keys.find((k) => k.id === id);
    if (!record) return null;
    record.revoked = true;
    this.save(data);
    return publicKey(record);
  }

  // Rotate replaces the stored hash, so the old plaintext stops working
  // immediately — no restart, no grace period. A revoked key cannot be
  // rotated; revoke is terminal. Returns null when the id is unknown.
  rotate(id) {
    const data = this.load();
    const record = data.keys.find((k) => k.id === id);
    if (!record) return null;
    if (record.revoked) {
      throw new Error(`Key "${id}" is revoked and cannot be rotated.`);
    }
    const plaintext = generatePlaintextKey();
    record.keyHash = sha256Hex(plaintext);
    record.lastUsedAt = null;
    this.save(data);
    return { key: publicKey(record), plaintext };
  }

  // Record a successful use. Throttled: the file is only rewritten when
  // the stored lastUsedAt is older than LAST_USED_WRITE_MS (or null).
  touch(id, nowMs = Date.now()) {
    const data = this.load();
    const record = data.keys.find((k) => k.id === id);
    if (!record || record.revoked) return false;
    const prev = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
    if (nowMs - prev < LAST_USED_WRITE_MS) return false;
    record.lastUsedAt = new Date(nowMs).toISOString();
    this.save(data);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Scope map: the minimum scope for every route, enforced in middleware in
// src/daemon/server.js. Returns "read" | "send" | "admin", or null when the
// path is not a known route (the router then answers 404 as before).
//
// Classification notes:
// - POST /media/download only reads a stored attachment, so it is `read`.
// - DELETE /messages/:id and POST /chat/archive are message/chat
//   mutations, so they are `send` even though the spec's send list names
//   only react/edit/seen.
// - GET /login streams the QR code, which links a new device: `admin`.
// - GET /receive only streams inbound messages: `read`.
// ---------------------------------------------------------------------------

function requiredScope(method, pathname) {
  const parts = pathname.split("/").filter(Boolean);

  // Key management — admin only, every method.
  if (parts[0] === "keys") return "admin";

  // Webhook management — admin only, every method.
  if (parts[0] === "webhooks") return "admin";
  if (parts[0] === "schedule") return "send";

  // GET /health, /status, /chats, /contacts, /history, /messages,
  // /messages/:id, /messages/:id/status, /search, /queue, /queue/:id,
  // /media/info, /media/recent, /media/stats, /receive,
  // /groups, /groups/:id, /groups/:id/participants (Phase 6),
  // /profile (Phase 7)
  if (method === "GET") {
    if (
      pathname === "/health" ||
      pathname === "/status" ||
      pathname === "/chats" ||
      pathname === "/contacts" ||
      pathname === "/history" ||
      pathname === "/messages" ||
      pathname === "/search" ||
      pathname === "/queue" ||
      pathname === "/receive" ||
      pathname === "/groups" ||
      pathname === "/media/info" ||
      pathname === "/media/content" ||
      pathname === "/polls/votes" ||
      pathname === "/media/recent" ||
      pathname === "/media/stats" ||
      pathname === "/profile"
    ) {
      return "read";
    }
    // Phase 6 — group reads: GET /groups/:id and
    // GET /groups/:id/participants.
    if (parts[0] === "groups" && parts.length === 2) return "read"; // /groups/:id
    if (parts[0] === "groups" && parts.length === 3 && parts[2] === "participants") {
      return "read"; // /groups/:id/participants
    }
    if (parts[0] === "messages" && parts.length === 2) return "read"; // /messages/:id
    if (parts[0] === "messages" && parts.length === 3 && parts[2] === "status") {
      return "read"; // /messages/:id/status
    }
    if (parts[0] === "queue" && parts.length === 2) return "read"; // /queue/:id
    if (pathname === "/login") return "admin"; // SSE QR stream links a device
    return null;
  }

  if (method === "POST") {
    if (pathname === "/send" || pathname === "/send-media") return "send";
    // Phase 6 — audio / voice-note sends, and group membership changes.
    if (pathname === "/send-audio" || pathname === "/send-voice-note") return "send";
    // Phase 7 — polls, profile updates, typing/recording state.
    if (pathname === "/send-poll") return "send";
    if (pathname === "/profile") return "send";
    if (
      parts[0] === "chat" &&
      parts.length === 3 &&
      (parts[2] === "typing" || parts[2] === "recording")
    ) {
      return "send"; // POST /chat/:id/typing, POST /chat/:id/recording
    }
    if (parts[0] === "chats" && parts.length === 3 && parts[2] === "open") {
      return "admin"; // POST /chats/:id/open
    }
    if (
      parts[0] === "groups" &&
      parts.length === 3 &&
      ["add", "remove", "promote", "demote"].includes(parts[2])
    ) {
      return "send"; // POST /groups/:id/add|remove|promote|demote
    }
    if (pathname === "/chat/seen" || pathname === "/chat/archive") return "send";
    if (pathname === "/media/download") return "read"; // read-only download
    if (pathname === "/media/clean") return "admin";
    if (pathname === "/logout" || pathname === "/reconnect") return "admin";
    if (pathname === "/suspend" || pathname === "/resume") return "admin";
    if (pathname === "/queue/retry-failed") return "send";
    if (parts[0] === "queue" && parts.length === 3 && parts[2] === "cancel") {
      return "send"; // /queue/:id/cancel
    }
    if (parts[0] === "messages" && parts.length === 3) {
      if (parts[2] === "react" || parts[2] === "edit" || parts[2] === "seen") {
        return "send";
      }
    }
    return null;
  }

  if (method === "DELETE") {
    if (parts[0] === "messages" && parts.length === 2) return "send"; // DELETE /messages/:id
    if (parts[0] === "messages" && parts.length === 3 && parts[2] === "react") {
      return "send"; // DELETE /messages/:id/react (remove reaction)
    }
    return null;
  }

  return null;
}

function scopeAllows(keyScope, required) {
  if (!required) return true;
  if (!keyScope || !(keyScope in SCOPE_RANK)) return false;
  return SCOPE_RANK[keyScope] >= SCOPE_RANK[required];
}

module.exports = {
  SCOPES,
  SCOPE_RANK,
  KEY_FILE_MODE,
  sha256Hex,
  generateKeyId,
  generatePlaintextKey,
  isValidScope,
  publicKey,
  ApiKeyStore,
  requiredScope,
  scopeAllows,
};
