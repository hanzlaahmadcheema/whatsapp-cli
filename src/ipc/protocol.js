"use strict";

const ROUTES = Object.freeze({
  HEALTH: "/health",
  STATUS: "/status",
  LOGIN: "/login",
  SEND: "/send",
  SCHEDULE: "/schedule",
  CHATS: "/chats",
  CONTACTS: "/contacts",
  HISTORY: "/history",
  RECEIVE: "/receive",
  LOGOUT: "/logout",
  CHAT_SEEN: "/chat/seen",
  CHAT_ARCHIVE: "/chat/archive",
  // RESTful message-action routes live under this prefix with a path id:
  // POST /messages/:id/react, DELETE /messages/:id/react,
  // POST /messages/:id/edit, DELETE /messages/:id,
  // POST /messages/:id/seen (see service.js: not supported by wwebjs 1.34.7).
  // Phase 2 adds GET /messages (replay), GET /messages/:id (one stored
  // message) and GET /messages/:id/status (outbound delivery state).
  // Phase 3 adds the send queue: GET /queue, GET /queue/:id,
  // POST /queue/:id/cancel, POST /queue/retry-failed.
  // Phase 4 — scoped API keys: GET /keys, POST /keys,
  // POST /keys/:id/revoke, POST /keys/:id/rotate (admin only).
  KEYS: "/keys",
  QUEUE: "/queue",
  QUEUE_RETRY_FAILED: "/queue/retry-failed",
  MESSAGES: "/messages",
  SEND_MEDIA: "/send-media",
  // Phase 6 — audio/voice notes and groups.
  SEND_AUDIO: "/send-audio",
  SEND_VOICE_NOTE: "/send-voice-note",
  GROUPS: "/groups",
  // Phase 7 — polls, profile, typing/recording. The chat typing routes
  // live under /chat/:id/typing and /chat/:id/recording (path id, like
  // /groups/:id and /messages/:id).
  SEND_POLL: "/send-poll",
  PROFILE: "/profile",
  MEDIA_INFO: "/media/info",
  MEDIA_DOWNLOAD: "/media/download",
  MEDIA_CONTENT: "/media/content",
  POLL_VOTES: "/polls/votes",
  RECENT_MEDIA: "/media/recent",
  MEDIA_STATS: "/media/stats",
  MEDIA_CLEAN: "/media/clean",
  SEARCH: "/search",
  WEBHOOKS: "/webhooks",
  TRANSCRIPTION: "/transcription",
  RECONNECT: "/reconnect",
  SUSPEND: "/suspend",
  RESUME: "/resume",
});

const STATE = Object.freeze({
  UNLINKED: "unlinked",
  CONNECTING: "connecting",
  LINKING: "linking",
  SYNCING: "syncing",
  READY: "ready",
  DEGRADED: "degraded",
  LOGGED_OUT: "logged_out",
  ERROR: "error",
});

function ok(data) {
  return { ok: true, ...data };
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

module.exports = { ROUTES, STATE, ok, fail };
