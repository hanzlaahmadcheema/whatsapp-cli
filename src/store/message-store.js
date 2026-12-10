"use strict";

// Phase 2 — durable inbound message store + outbound delivery tracking.
//
// Two files under the daemon data dir (default `.data/`, overridable per
// service via `dataDir`):
//   messages.jsonl  — one JSON object per line, one line per message event
//                     on the daemon event bus (the same SSE `/receive`
//                     stream, including own messages flagged `fromMe`).
//                     Appended with fsync on every write; deduped by
//                     WhatsApp serialized `messageId`.
//   delivery.json   — outbound delivery state keyed by `messageId`
//                     (`sent -> delivered -> read -> failed`), rewritten
//                     atomically (tmp file + fsync + rename) on change.
//
// Retention mirrors the media store defaults (30 days / 500 MB):
//   WA_MESSAGES_RETENTION_DAYS / WA_MESSAGES_MAX_STORAGE_MB, falling back
//   to WA_MEDIA_RETENTION_DAYS / WA_MEDIA_MAX_STORAGE_MB when the
//   messages-specific variable is unset.
// On open, an existing store is never deleted: it is loaded as-is, then
// pruned only of records past retention / over the size budget. On first
// run with no store, the store starts empty.

const fs = require("fs");
const path = require("path");
const {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_MAX_STORAGE_MB,
} = require("../media/constants");

const MESSAGES_FILE = "messages.jsonl";
const DELIVERY_FILE = "delivery.json";

// whatsapp-web.js 1.34.7 ack values (Client `message_ack` event, and the
// `ack` field on Message): 0 pending, 1 sent, 2 delivered, 3 read,
// 4 played, -1 error.
const ACK = Object.freeze({
  PENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  PLAYED: 4,
  ERROR: -1,
});

const STATUS_RANK = Object.freeze({ sent: 1, delivered: 2, read: 3, failed: 4 });

function resolveMessageStoreConfig({ env = process.env, retentionDays, maxStorageMb } = {}) {
  const retention =
    retentionDays !== undefined
      ? retentionDays
      : env.WA_MESSAGES_RETENTION_DAYS !== undefined
        ? parseInt(env.WA_MESSAGES_RETENTION_DAYS, 10)
        : env.WA_MEDIA_RETENTION_DAYS !== undefined
          ? parseInt(env.WA_MEDIA_RETENTION_DAYS, 10)
          : DEFAULT_RETENTION_DAYS;
  const maxMb =
    maxStorageMb !== undefined
      ? maxStorageMb
      : env.WA_MESSAGES_MAX_STORAGE_MB !== undefined
        ? parseInt(env.WA_MESSAGES_MAX_STORAGE_MB, 10)
        : env.WA_MEDIA_MAX_STORAGE_MB !== undefined
          ? parseInt(env.WA_MEDIA_MAX_STORAGE_MB, 10)
          : DEFAULT_MAX_STORAGE_MB;
  return {
    retentionDays: Number.isFinite(retention) && retention > 0 ? retention : DEFAULT_RETENTION_DAYS,
    maxStorageMb: Number.isFinite(maxMb) && maxMb > 0 ? maxMb : DEFAULT_MAX_STORAGE_MB,
  };
}

// Normalise a unix timestamp that may be in seconds or milliseconds to
// whole seconds, mirroring the ring buffer's convention.
function toUnixSeconds(ts) {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  return ts > 1e11 ? Math.floor(ts / 1000) : Math.floor(ts);
}

// Normalise an SSE/webhook message summary (which carries `id`) into the
// stored record shape. The replay endpoints return this same enriched
// shape, with `messageId` as the primary key and the legacy `id` kept
// alongside it for compatibility.
function normalizeStoredMessage(summary) {
  if (!summary || typeof summary !== "object") return null;
  const messageId =
    typeof summary.messageId === "string" && summary.messageId
      ? summary.messageId
      : typeof summary.id === "string" && summary.id
        ? summary.id
        : summary.id && typeof summary.id === "object"
          ? summary.id._serialized || summary.id.id || null
          : null;
  if (!messageId) return null;
  const timestamp = toUnixSeconds(summary.timestamp) ?? Math.floor(Date.now() / 1000);
  return {
    messageId,
    id: messageId,
    chatId: summary.chatId || summary.from || null,
    chatName: summary.chatName || null,
    from: summary.from || null,
    to: summary.to || null,
    senderName: summary.senderName || null,
    author: summary.author || null,
    body: typeof summary.body === "string" ? summary.body : "",
    timestamp,
    isGroup: Boolean(summary.isGroup),
    fromMe: Boolean(summary.fromMe),
    hasMedia: Boolean(summary.hasMedia),
    type: summary.type || (summary.hasMedia ? "media" : "chat"),
    quotedMsg: summary.quotedMsg || null,
    hasQuotedMsg: Boolean(summary.hasQuotedMsg || summary.quotedMsg),
    // Phase 7 — when the stored message is a reply that matched live
    // pending options, the normalised reply is kept alongside the raw
    // message: { optionId, label, originalMessageId }. Absent otherwise.
    interactiveReply:
      summary.interactiveReply && typeof summary.interactiveReply === "object"
        ? {
            optionId: summary.interactiveReply.optionId || null,
            label: summary.interactiveReply.label || null,
            originalMessageId: summary.interactiveReply.originalMessageId || null,
          }
        : null,
    ack: typeof summary.ack === "number" ? summary.ack : null,
    mimetype: summary.mimetype || null,
    filename: summary.filename || null,
    filesize: summary.filesize || null,
    caption: summary.caption || "",
    mentionedJidList: Array.isArray(summary.mentionedJidList) ? summary.mentionedJidList : [],
    storedAt: Math.floor(Date.now() / 1000),
  };
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch (_) {}
}

// Atomic rewrite: tmp file in the same directory, fsync, rename, 0600.
function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {}
}

class PersistentMessageStore {
  constructor({ dataDir, fileName = MESSAGES_FILE, retentionDays, maxStorageMb, env = process.env } = {}) {
    if (!dataDir) throw new Error("PersistentMessageStore requires a dataDir.");
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, fileName);
    const config = resolveMessageStoreConfig({ env, retentionDays, maxStorageMb });
    this.retentionDays = config.retentionDays;
    this.maxStorageMb = config.maxStorageMb;
    this.maxStorageBytes = this.maxStorageMb * 1024 * 1024;
    this.records = [];
    this._byId = new Map();
    this._loaded = false;
    this.load();
  }

  // Load the file if it exists (first run: starts empty). Corrupt lines
  // are skipped, duplicates keep their first occurrence. Records past
  // retention or over the size budget are pruned and the file rewritten.
  load() {
    this.records = [];
    this._byId = new Map();
    let raw = null;
    try {
      if (fs.existsSync(this.filePath)) raw = fs.readFileSync(this.filePath, "utf8");
    } catch (_) {
      raw = null;
    }
    if (raw) {
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let rec = null;
        try {
          rec = JSON.parse(trimmed);
        } catch (_) {
          continue; // corrupt line: skip, never fail the daemon start
        }
        if (!rec || typeof rec !== "object" || !rec.messageId) continue;
        if (this._byId.has(rec.messageId)) continue;
        this._byId.set(rec.messageId, rec);
        this.records.push(rec);
      }
    }
    this._loaded = true;
    this.prune();
    return this.records.length;
  }

  get size() {
    return this.records.length;
  }

  get loaded() {
    return this._loaded;
  }

  // Append one event. Returns the stored record, or null when the event
  // has no messageId or is a duplicate. The write is fsync'd before
  // returning, so a record is durable once append reports it stored.
  append(summary) {
    const rec = normalizeStoredMessage(summary);
    if (!rec) return null;
    if (this._byId.has(rec.messageId)) return null;
    ensureDir(this.dataDir);
    const line = JSON.stringify(rec) + "\n";
    const fd = fs.openSync(this.filePath, "a", 0o600);
    try {
      fs.writeSync(fd, line, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch (_) {}
    this._byId.set(rec.messageId, rec);
    this.records.push(rec);
    // Size cap: prune only when the file is over budget, so the common
    // path stays a single append.
    try {
      if (fs.statSync(this.filePath).size > this.maxStorageBytes) this.prune();
    } catch (_) {}
    return rec;
  }

  get(messageId) {
    if (!messageId) return null;
    return this._byId.get(String(messageId)) || null;
  }

  // Replay query: timestamp-ascending order (oldest first), so a CRM
  // paging with `since` walks forward through the outage window.
  query({ since, chatId, limit = 50, offset = 0 } = {}) {
    const sinceSec = since === undefined || since === null ? null : toUnixSeconds(Number(since));
    let result = this.records;
    if (sinceSec !== null && sinceSec !== undefined) {
      result = result.filter((r) => (r.timestamp || 0) >= sinceSec);
    }
    if (chatId) {
      const target = String(chatId);
      // TC-14a: a 1:1 chat may be stored under @c.us and queried under
      // @lid (or vice versa) — match any canonical form of the target.
      let targets = [target];
      try {
        const { canonicalChatKeys } = require("../ipc/jid");
        targets = canonicalChatKeys(target);
      } catch (_) {}
      const targetSet = new Set(targets);
      result = result.filter(
        (r) =>
          targetSet.has(r.chatId) ||
          targetSet.has(r.to) ||
          targetSet.has(r.from) ||
          // Also match the sent-id remote: a record whose messageId
          // carries the @lid remote of a @c.us query (and vice versa).
          (r.messageId && [...targetSet].some((t) => String(r.messageId).includes(t)))
      );
    }
    const total = result.length;
    const sorted = [...result].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const lim = Math.max(1, Math.min(Number(limit) || 50, 100));
    const off = Math.max(0, Number(offset) || 0);
    const page = sorted.slice(off, off + lim);
    return { messages: page, total, count: page.length, limit: lim, offset: off };
  }

  // Drop records older than retentionDays and, when still over the size
  // budget, the oldest records first. Rewrites the file atomically when
  // anything was dropped. Returns { removed, remaining, bytes }.
  prune({ nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const cutoff = nowSec - this.retentionDays * 86400;
    let kept = this.records.filter((r) => (r.timestamp || 0) >= cutoff);
    // Estimate the on-disk size from the kept records and drop the oldest
    // until under budget (oldest-first by timestamp, then file order).
    const estimateBytes = (list) =>
      list.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r), "utf8") + 1, 0);
    if (estimateBytes(kept) > this.maxStorageBytes) {
      const sorted = [...kept].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      let bytes = estimateBytes(kept);
      let drop = 0;
      while (bytes > this.maxStorageBytes && drop < sorted.length) {
        bytes -= Buffer.byteLength(JSON.stringify(sorted[drop]), "utf8") + 1;
        drop += 1;
      }
      if (drop > 0) {
        const dropIds = new Set(sorted.slice(0, drop).map((r) => r.messageId));
        kept = kept.filter((r) => !dropIds.has(r.messageId));
      }
    }
    const removed = this.records.length - kept.length;
    if (removed === 0) return { removed: 0, remaining: kept.length, bytes: estimateBytes(kept) };
    this.records = kept;
    this._byId = new Map(kept.map((r) => [r.messageId, r]));
    if (kept.length === 0) {
      try {
        if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
      } catch (_) {}
    } else {
      atomicWriteJson(this.filePath, kept.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }
    return { removed, remaining: kept.length, bytes: estimateBytes(kept) };
  }
}

// Map a whatsapp-web.js ack value to a delivery status. ack 4 (played)
// implies the message was read, and the status shape has no playedAt, so
// it lands on `read`. ack 0 (pending) and unknown values cause no
// transition: a record only exists once send has returned an id, i.e.
// the message is already at least `sent`.
function ackToStatus(ack) {
  switch (Number(ack)) {
    case ACK.SENT:
      return "sent";
    case ACK.DELIVERED:
      return "delivered";
    case ACK.READ:
    case ACK.PLAYED:
      return "read";
    case ACK.ERROR:
      return "failed";
    default:
      return null;
  }
}

class DeliveryStore {
  constructor({ dataDir, fileName = DELIVERY_FILE } = {}) {
    if (!dataDir) throw new Error("DeliveryStore requires a dataDir.");
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, fileName);
    this.records = {};
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw);
        this.records = parsed && typeof parsed === "object" ? parsed : {};
      }
    } catch (_) {
      this.records = {};
    }
    return Object.keys(this.records).length;
  }

  _save() {
    atomicWriteJson(this.filePath, JSON.stringify(this.records, null, 2));
  }

  // Called when POST /send or POST /send-media returns a messageId.
  recordSent({ messageId, to, sentAt = Math.floor(Date.now() / 1000) } = {}) {
    if (!messageId) return null;
    const existing = this.records[messageId];
    const rec = {
      messageId,
      to: to || (existing && existing.to) || null,
      status: "sent",
      sentAt: (existing && existing.sentAt) || sentAt,
      deliveredAt: (existing && existing.deliveredAt) || null,
      readAt: (existing && existing.readAt) || null,
      failedAt: (existing && existing.failedAt) || null,
      failedReason: (existing && existing.failedReason) || null,
    };
    this.records[messageId] = rec;
    this._save();
    return { ...rec };
  }

  // Consume a `message_ack` event for a message sent through this daemon.
  // Unknown ids (never sent here, e.g. acks for messages from another
  // device) are ignored — they must not create a status record. Later acks
  // never regress an earlier state (a late `delivered` after `read` is a
  // no-op); `failed` is terminal unless the message was already read.
  recordAck({ messageId, ack, at = Math.floor(Date.now() / 1000) } = {}) {
    if (!messageId) return null;
    const rec = this.records[messageId];
    if (!rec) return null;
    const status = ackToStatus(ack);
    if (!status) return { ...rec };
    if (status === "failed") {
      if (rec.status === "read") return { ...rec };
      if (rec.status !== "failed") {
        rec.status = "failed";
        rec.failedAt = at;
        rec.failedReason = "Delivery failed (ack -1: WhatsApp reported an error)";
      }
      this._save();
      return { ...rec };
    }
    if (STATUS_RANK[status] <= STATUS_RANK[rec.status]) return { ...rec };
    rec.status = status;
    if (status === "delivered" && !rec.deliveredAt) rec.deliveredAt = at;
    if (status === "read" && !rec.readAt) rec.readAt = at;
    this._save();
    return { ...rec };
  }

  // Mark a known outbound message failed with an explicit reason (e.g. a
  // daemon/send error surfaced for an id that was already assigned).
  // Unknown ids return null — a send that fails before WhatsApp assigns an
  // id has no status record; its failure is reported by POST /send itself.
  recordFailed({ messageId, reason, at = Math.floor(Date.now() / 1000) } = {}) {
    if (!messageId) return null;
    const rec = this.records[messageId];
    if (!rec) return null;
    if (rec.status === "read") return { ...rec };
    rec.status = "failed";
    rec.failedAt = at;
    rec.failedReason = String(reason || "Send failed");
    this._save();
    return { ...rec };
  }

  get(messageId) {
    if (!messageId) return null;
    const rec = this.records[String(messageId)];
    return rec ? { ...rec } : null;
  }

  get size() {
    return Object.keys(this.records).length;
  }
}

module.exports = {
  ACK,
  ackToStatus,
  toUnixSeconds,
  normalizeStoredMessage,
  resolveMessageStoreConfig,
  PersistentMessageStore,
  DeliveryStore,
  MESSAGES_FILE,
  DELIVERY_FILE,
};
