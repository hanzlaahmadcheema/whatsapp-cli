"use strict";

const path = require("path");
const { paths } = require("../config/paths");

const DEFAULT_WEBHOOK_DIR = path.join(paths.dataDir, "webhooks");
const DEFAULT_ENDPOINTS_FILE = "endpoints.json";
const DEFAULT_QUEUE_FILE = "queue.json";
const DEFAULT_HISTORY_FILE = "history.json";
const DEFAULT_CHECKPOINTS_FILE = "recovery_checkpoints.json";
const DEFAULT_ROUTES_FILE = "routes.json";

const WEBHOOK_EVENTS = Object.freeze([
  "message.received",
  "message.sent",
  "message.updated",
  "message.ack",
  "media.received",
  "message.transcribed",
  // Phase 7 — an inbound reply ("1", "2", … or the label text) to an
  // emulated buttons/lists message, normalised to {optionId, label,
  // originalMessageId} plus the message fields (see docs/public-api.md).
  "interactive_reply",
  "poll_vote",
  "session.state",
  "session.qr",
  // Phase 3 — session health alerts (emitted on disconnect, QR required,
  // reconnect and auth failure; see docs/public-api.md).
  "session.disconnected",
  "session.qr_required",
  "session.reconnected",
  "session.auth_failure",
  "webhook.test",
]);

const WEBHOOK_HEADERS = Object.freeze({
  SIGNATURE_256: "x-hub-signature-256",
  SIGNATURE_WA: "x-wa-signature",
  TIMESTAMP: "x-wa-timestamp",
  EVENT_ID: "x-wa-event-id",
  IDEMPOTENCY_KEY: "idempotency-key",
  USER_AGENT: "user-agent",
});

const DELIVERY_STATUS = Object.freeze({
  PENDING: "pending",
  DELIVERING: "delivering",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  DEAD_LETTER: "dead_letter",
});

const SIGNING_PROFILES = Object.freeze({
  GENERIC: "generic",
  OPENBOT: "openbot",
});

const OPENBOT_HEADERS = Object.freeze({
  TIMESTAMP: "x-openbot-timestamp",
  DELIVERY_ID: "x-openbot-delivery-id",
  SIGNATURE: "x-openbot-signature",
});

const OPENBOT_MAX_BODY_BYTES = 64 * 1024; // 64 KiB

const OPENBOT_STATUS_CODES = Object.freeze({
  ACCEPTED: Object.freeze([200, 202]),
  RETRYABLE: Object.freeze([429, 503]),
  PERMANENT: Object.freeze([400, 401, 404, 413, 415]),
});

const DEFAULT_QUEUE_CONFIG = Object.freeze({
  maxAttempts: 5,
  initialBackoffMs: 1000,
  maxBackoffMs: 60000,
  backoffFactor: 2,
  timeoutMs: 10000,
  concurrency: 5,
  perEndpointConcurrency: 1,
  maxHistoryEntries: 500,
  historyRetentionMs: 7 * 24 * 60 * 60 * 1000, // 7 days
});

const DEFAULT_SECURITY_CONFIG = Object.freeze({
  allowLocalhost: false,
  allowLan: false,
  requireHttps: true,
  maxRedirects: 0,
});

const DEFAULT_PRIVACY_CONFIG = Object.freeze({
  includeContent: true,
  includeSenderName: true,
  includeMediaMetadata: true,
});

const PERMISSIONS = Object.freeze({
  DIR_MODE: 0o700,
  FILE_MODE: 0o600,
});

module.exports = {
  DEFAULT_WEBHOOK_DIR,
  DEFAULT_ENDPOINTS_FILE,
  DEFAULT_QUEUE_FILE,
  DEFAULT_HISTORY_FILE,
  DEFAULT_CHECKPOINTS_FILE,
  DEFAULT_ROUTES_FILE,
  WEBHOOK_EVENTS,
  WEBHOOK_HEADERS,
  DELIVERY_STATUS,
  DEFAULT_QUEUE_CONFIG,
  DEFAULT_SECURITY_CONFIG,
  DEFAULT_PRIVACY_CONFIG,
  PERMISSIONS,
  SIGNING_PROFILES,
  OPENBOT_HEADERS,
  OPENBOT_MAX_BODY_BYTES,
  OPENBOT_STATUS_CODES,
};
