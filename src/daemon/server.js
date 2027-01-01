"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const { ROUTES, ok, fail, STATE } = require("../ipc/protocol");
const { generateToken, TOKEN_HEADER } = require("../ipc/token");
const daemonStore = require("../store/daemon");
const { handleWebhookRoute } = require("./webhook-routes");
const { handleTranscriptionRoute } = require("./transcription-routes");
const {
  DEFAULTS: PUBLIC_DEFAULTS,
  RateLimiter,
  corsHeadersFor,
  validateTlsConfig,
} = require("./public-api");
// Phase 4 — scoped API keys: server-side store, scope map, enforcement.
const { ApiKeyStore, requiredScope, scopeAllows } = require("./api-keys");

class DaemonServer {
  constructor({
    service,
    scheduler = null,
    port = 0,
    host = "127.0.0.1",
    token = null,
    webhookDataDir = null,
    transcriptionDataDir = null,
    tlsCert = null,
    tlsKey = null,
    rateLimitPerMin = PUBLIC_DEFAULTS.rateLimitPerMin,
    bodyLimitBytes = PUBLIC_DEFAULTS.bodyLimitBytes,
    corsOrigins = PUBLIC_DEFAULTS.corsOrigins,
    // Phase 4 — injectable for tests; default is the on-disk store at
    // .data/api-keys.json (created lazily on first key creation).
    apiKeyStore = null,
    // Phase 5 — the session this daemon serves (default "session").
    // Every request is checked against it: the X-WA-Session header must
    // name this session (or be absent, which means the default session),
    // and a key bound to a session may only access that session.
    sessionName = "session",
  } = {}) {
    this.service = service;
    this.scheduler = scheduler;
    this.host = host;
    this.port = port;
    this.sessionName = sessionName;
    this.token = token || generateToken();
    this.server = null;
    this.sseClients = new Set();
    this.webhookDataDir = webhookDataDir;
    this.transcriptionDataDir = transcriptionDataDir;
    this._webhookQueue = null;
    this._webhookBridge = null;
    this._transcriptionManager = null;
    this.tlsCert = tlsCert;
    this.tlsKey = tlsKey;
    this.isHttps = Boolean(tlsCert && tlsKey);
    // Fail loudly at construction when only half of a TLS pair is given.
    validateTlsConfig({ tlsCert, tlsKey, host });
    this.rateLimiter = new RateLimiter(rateLimitPerMin);
    this.rateLimitPerMin = rateLimitPerMin;
    // Phase 4 — per-key limiter: one bucket per key id, shared across
    // IPs, on top of the per-IP+key global limiter above. Both default
    // to WA_RATE_LIMIT_PER_MIN (60). The default (WA_API_KEY / stored
    // token) key uses id "default".
    this.keyRateLimiter = new RateLimiter(rateLimitPerMin);
    this.apiKeyStore = apiKeyStore || new ApiKeyStore();
    this.bodyLimitBytes = bodyLimitBytes;
    this.corsOrigins = Array.isArray(corsOrigins) ? corsOrigins : [];
  }

  start() {
    let server;
    if (this.isHttps) {
      let key;
      let cert;
      try {
        key = fs.readFileSync(this.tlsKey);
      } catch (err) {
        throw new Error(`TLS key file could not be read (${this.tlsKey}): ${err.message}`);
      }
      try {
        cert = fs.readFileSync(this.tlsCert);
      } catch (err) {
        throw new Error(`TLS certificate file could not be read (${this.tlsCert}): ${err.message}`);
      }
      server = https.createServer({ key, cert }, (req, res) => this.handle(req, res));
    } else {
      server = http.createServer((req, res) => this.handle(req, res));
    }
    this.server = server;
    this.attachWebhookBridge();
    this.attachTranscriptionManager();
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        this.scheduler?.start();
        resolve(this.port);
      });
    });
  }

  attachWebhookBridge() {
    if (!this._webhookBridge && this.service) {
      const { WebhookBridge } = require("../webhook");
      this._webhookBridge = new WebhookBridge({
        service: this.service,
        queue: this.getWebhookQueue(),
        dataDir: this.webhookDataDir || undefined,
      });
      this._webhookBridge.start();
    }
  }

  attachTranscriptionManager() {
    if (!this._transcriptionManager && this.service) {
      const { TranscriptionManager } = require("../transcription");
      this._transcriptionManager = new TranscriptionManager({
        service: this.service,
        bridge: this.getWebhookBridge(),
        dataDir: this.transcriptionDataDir || undefined,
      });
      this._transcriptionManager.start();
    }
  }

  stop() {
    this.scheduler?.stop();
    if (this._transcriptionManager) {
      this._transcriptionManager.stop();
      this._transcriptionManager = null;
    }
    if (this._webhookBridge) {
      this._webhookBridge.stop();
      this._webhookBridge = null;
    }
    if (this._webhookQueue) {
      this._webhookQueue.shutdown().catch(() => {});
      this._webhookQueue = null;
    }
    if (this.server) this.server.close();
    this.server = null;
  }

  getTranscriptionManager() {
    if (!this._transcriptionManager && this.service) {
      this.attachTranscriptionManager();
    }
    return this._transcriptionManager;
  }

  getWebhookBridge() {
    if (!this._webhookBridge && this.service) {
      this.attachWebhookBridge();
    }
    return this._webhookBridge;
  }

  getWebhookQueue() {
    if (!this._webhookQueue) {
      const { DeliveryQueue } = require("../webhook");
      this._webhookQueue = new DeliveryQueue({
        dataDir: this.webhookDataDir || undefined,
      });
      this._webhookQueue.init().catch(() => {});
    }
    return this._webhookQueue;
  }

  handle(req, res) {
    // 1. Rate limiting applies to every request, authenticated or not, so a
    // flood cannot starve the daemon before auth is even checked.
    // req.socket may be absent when handle() is driven directly in tests.
    const remoteIp = (req.socket && req.socket.remoteAddress) || "unknown";
    const rateKey = `${remoteIp}:${this.requestToken(req) || ""}`;
    const rate = this.rateLimiter.check(rateKey);
    if (!rate.allowed) {
      res.setHeader("retry-after", String(rate.retryAfterSec));
      return this.json(
        res,
        429,
        fail(
          "RATE_LIMITED",
          `Rate limit exceeded: ${this.rateLimitPerMin} requests per minute per IP and API key. Retry in ${rate.retryAfterSec}s.`
        )
      );
    }

    // 2. CORS preflight: browsers send OPTIONS without credentials, so it is
    // answered before auth. Only a listed origin gets CORS headers back.
    const corsHeaders = corsHeadersFor(req.headers.origin, this.corsOrigins);
    if (req.method === "OPTIONS") {
      if (corsHeaders) res.writeHead(204, corsHeaders);
      else res.writeHead(204);
      res.end();
      return;
    }
    if (corsHeaders) {
      for (const [name, value] of Object.entries(corsHeaders)) res.setHeader(name, value);
    }

    // 3. Auth, then Phase 5 session resolution, then per-key rate
    // limiting, then scope enforcement.
    // Missing/invalid key -> 401 UNAUTHORIZED (unchanged); a valid key
    // without the scope for this route -> 403 FORBIDDEN_SCOPE.
    const auth = this.authenticate(req);
    if (!auth) {
      return this.json(res, 401, fail("UNAUTHORIZED", "Missing or invalid token"));
    }
    const { pathname } = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const method = req.method;
    // Phase 5 — every endpoint accepts an optional X-WA-Session header
    // (absent means the default session). A malformed name is
    // 400 INVALID_SESSION; a well-formed name this daemon does not serve
    // — including a key bound to a different session — is
    // 404 SESSION_NOT_FOUND. The session check runs before scope
    // enforcement so a wrong-session request never leaks whether the key
    // would have had scope for the route.
    const sessionCheck = this.resolveRequestSession(req, auth);
    if (!sessionCheck.ok) {
      return this.json(res, sessionCheck.status, sessionCheck.error);
    }
    const keyRate = this.keyRateLimiter.check(`key:${auth.keyId}`);
    if (!keyRate.allowed) {
      res.setHeader("retry-after", String(keyRate.retryAfterSec));
      return this.json(
        res,
        429,
        fail(
          "RATE_LIMITED",
          `Rate limit exceeded: ${this.rateLimitPerMin} requests per minute per API key. Retry in ${keyRate.retryAfterSec}s.`
        )
      );
    }
    const needed = requiredScope(method, pathname);
    if (needed && !scopeAllows(auth.scope, needed)) {
      return this.json(
        res,
        403,
        fail(
          "FORBIDDEN_SCOPE",
          `This API key has scope "${auth.scope}" but ${method} ${pathname} requires "${needed}".`
        )
      );
    }

    if (pathname === ROUTES.HEALTH && method === "GET") {
      return this.json(res, 200, ok({ state: this.service.state }));
    }
    if (pathname === ROUTES.STATUS && method === "GET") {
      return this.json(res, 200, ok(this.statusPayload()));
    }
    const chatOpenRoute = this.matchChatOpenRoute(pathname);
    if (chatOpenRoute && method === "POST") {
      return this.handleChatOpen(res, chatOpenRoute.id);
    }
    if (pathname === ROUTES.LOGIN && method === "GET") {
      return this.sse(res, "/login");
    }
    if (pathname === ROUTES.RECEIVE && method === "GET") {
      return this.sse(res, "/receive");
    }
    if (pathname === ROUTES.SEND && method === "POST") {
      return this.withBody(req, res, (body) => this.handleSend(res, body));
    }
    if (pathname === ROUTES.SCHEDULE || pathname.startsWith(ROUTES.SCHEDULE + "/")) {
      return this.handleSchedule(req, res, pathname, method);
    }
    // Phase 7 — polls: POST /send-poll {to, question, options, allowMultiple?}.
    if (pathname === ROUTES.SEND_POLL && method === "POST") {
      return this.withBody(req, res, (body) => this.handleSendPoll(res, body));
    }
    // Phase 7 — profile: GET /profile, POST /profile {name?, about?}.
    if (pathname === ROUTES.PROFILE && method === "GET") {
      return this.handleProfileGet(res);
    }
    if (pathname === ROUTES.PROFILE && method === "POST") {
      return this.withBody(req, res, (body) => this.handleProfileUpdate(res, body));
    }
    // Phase 7 — typing/recording state: POST /chat/:id/typing
    // {typing} and POST /chat/:id/recording. The :id is a URL-encoded
    // chat JID. These sit beside the body-based /chat/seen and
    // /chat/archive routes above (matched by exact pathname, so the
    // path-id pattern here cannot shadow them).
    const chatStateRoute = this.matchChatStateRoute(pathname);
    if (chatStateRoute && method === "POST") {
      const { id, action } = chatStateRoute;
      if (action === "typing") {
        return this.withBody(req, res, (body) => this.handleChatTyping(res, id, body));
      }
      return this.handleChatRecording(res, id);
    }
    if (pathname === ROUTES.SEND_MEDIA && method === "POST") {
      // Media uploads carry base64 payloads and keep their existing (uncapped)
      // behaviour; the generic JSON body cap does not apply here.
      return this.withBody(req, res, (body) => this.handleSendMedia(res, body), {
        maxBytes: Infinity,
      });
    }
    // Phase 6 — audio / voice-note sends: base64 payloads like
    // /send-media, so the same uncapped body applies (audio ≤ 16 MB,
    // enforced when the media is loaded).
    if (pathname === ROUTES.SEND_AUDIO && method === "POST") {
      return this.withBody(req, res, (body) => this.handleSendAudio(res, body), {
        maxBytes: Infinity,
      });
    }
    if (pathname === ROUTES.SEND_VOICE_NOTE && method === "POST") {
      return this.withBody(req, res, (body) => this.handleSendVoiceNote(res, body), {
        maxBytes: Infinity,
      });
    }
    // Phase 6 — groups: GET /groups (list), GET /groups/:id (detail),
    // GET /groups/:id/participants, POST /groups/:id/add|remove|
    // promote|demote. The :id is a URL-encoded group JID (...@g.us).
    if (pathname === ROUTES.GROUPS && method === "GET") {
      return this.handleGroupsList(req, res);
    }
    const groupRoute = this.matchGroupRoute(pathname);
    if (groupRoute) {
      const { id, action } = groupRoute;
      if (!action && method === "GET") {
        return this.handleGroupGet(res, id);
      }
      if (action === "participants" && method === "GET") {
        return this.handleGroupParticipants(res, id);
      }
      if (["add", "remove", "promote", "demote"].includes(action) && method === "POST") {
        return this.withBody(req, res, (body) => this.handleGroupAction(res, id, action, body));
      }
    }
    if (pathname === ROUTES.MEDIA_INFO && method === "GET") {
      return this.handleMediaInfo(req, res);
    }
    if (pathname === ROUTES.MEDIA_CONTENT && method === "GET") {
      return this.handleMediaContent(req, res);
    }
    if (pathname === ROUTES.POLL_VOTES && method === "GET") {
      return this.handlePollVotes(req, res);
    }
    if (pathname === ROUTES.MEDIA_DOWNLOAD && method === "POST") {
      return this.withBody(req, res, (body) => this.handleMediaDownload(res, body));
    }
    if (pathname === ROUTES.RECENT_MEDIA && method === "GET") {
      return this.handleRecentMedia(req, res);
    }
    if (pathname === ROUTES.MEDIA_STATS && method === "GET") {
      return this.handleMediaStats(req, res);
    }
    if (pathname === ROUTES.MEDIA_CLEAN && method === "POST") {
      return this.withBody(req, res, (body) => this.handleMediaClean(res, body));
    }
    if (pathname === ROUTES.SEARCH && method === "GET") {
      return this.handleSearch(req, res);
    }
    if (pathname === ROUTES.WEBHOOKS || pathname.startsWith(ROUTES.WEBHOOKS + "/")) {
      return handleWebhookRoute(this, req, res, pathname, method);
    }
    if (pathname === ROUTES.TRANSCRIPTION || pathname.startsWith(ROUTES.TRANSCRIPTION + "/")) {
      return handleTranscriptionRoute(this, req, res, pathname, method);
    }
    if (pathname === ROUTES.CHATS && method === "GET") {
      return this.handleChats(req, res);
    }
    if (pathname === ROUTES.CONTACTS && method === "GET") {
      return this.handleContacts(req, res);
    }
    if (pathname === ROUTES.HISTORY && method === "GET") {
      return this.handleHistory(req, res);
    }
    if (pathname === ROUTES.LOGOUT && method === "POST") {
      return this.handleLogout(res);
    }
    if (pathname === ROUTES.CHAT_SEEN && method === "POST") {
      return this.withBody(req, res, (body) => this.handleChatAction(res, body, "markSeen"));
    }
    if (pathname === ROUTES.CHAT_ARCHIVE && method === "POST") {
      return this.withBody(req, res, (body) => this.handleChatAction(res, body, "setArchived", body && { archived: !!body.archived }));
    }
    if (pathname === ROUTES.RECONNECT && method === "POST") {
      return this.handleReconnect(res);
    }
    if (pathname === ROUTES.SUSPEND && method === "POST") {
      return this.handleSuspend(res);
    }
    if (pathname === ROUTES.RESUME && method === "POST") {
      return this.handleResume(res);
    }

    // Phase 4 — scoped API key management (admin only; the scope check
    // above already rejected non-admin keys). POST /keys returns the
    // plaintext key exactly once; it is never stored or shown again.
    if (pathname === ROUTES.KEYS && method === "GET") {
      return this.handleKeysList(res);
    }
    if (pathname === ROUTES.KEYS && method === "POST") {
      return this.withBody(req, res, (body) => this.handleKeysCreate(res, body));
    }
    const keyAction = pathname.match(/^\/keys\/([^/]+)\/(revoke|rotate)$/);
    if (keyAction && method === "POST") {
      const keyId = decodeURIComponent(keyAction[1]);
      if (keyAction[2] === "revoke") return this.handleKeysRevoke(res, keyId);
      return this.handleKeysRotate(res, keyId);
    }

    // Phase 3 — send queue: GET /queue, GET /queue/:id,
    // POST /queue/:id/cancel, POST /queue/retry-failed. The retry-failed
    // path is matched before the :id pattern, or "retry-failed" would be
    // read as an id.
    if (pathname === ROUTES.QUEUE && method === "GET") {
      return this.handleQueueList(req, res);
    }
    if (pathname === ROUTES.QUEUE_RETRY_FAILED && method === "POST") {
      return this.handleQueueRetryFailed(res);
    }
    const queueCancel = pathname.match(/^\/queue\/([^/]+)\/cancel$/);
    if (queueCancel && method === "POST") {
      return this.handleQueueCancel(res, decodeURIComponent(queueCancel[1]));
    }
    const queueItem = pathname.match(/^\/queue\/([^/]+)$/);
    if (queueItem && method === "GET") {
      return this.handleQueueGet(res, decodeURIComponent(queueItem[1]));
    }

    // Phase 2 — durable replay + delivery status (GET only; the POST /
    // DELETE actions below are Phase 1). GET /messages lists the durable
    // store, GET /messages/:id returns one stored message,
    // GET /messages/:id/status returns outbound delivery state.
    if (pathname === ROUTES.MESSAGES && method === "GET") {
      return this.handleMessagesList(req, res);
    }

    // RESTful message actions (Phase 1): /messages/:id/react|edit|seen,
    // DELETE /messages/:id. The :id is a URL-encoded serialized message id.
    const messageAction = this.matchMessageRoute(pathname);
    if (messageAction) {
      const { id, action } = messageAction;
      if (action === "status" && method === "GET") {
        return this.handleMessageStatus(res, id);
      }
      if (!action && method === "GET") {
        return this.handleMessageGet(res, id);
      }
      if (action === "react" && method === "POST") {
        return this.withBody(req, res, (body) => this.handleMessageReact(res, id, body));
      }
      if (action === "react" && method === "DELETE") {
        return this.handleMessageReact(res, id, { emoji: "" });
      }
      if (action === "edit" && method === "POST") {
        return this.withBody(req, res, (body) => this.handleMessageEdit(res, id, body));
      }
      if (action === "seen" && method === "POST") {
        return this.handleMessageSeen(res, id);
      }
      if (!action && method === "DELETE") {
        return this.withBody(req, res, (body) => this.handleMessageDelete(req, res, id, body));
      }
    }

    return this.json(res, 404, fail("NOT_FOUND", `No route for ${method} ${pathname}`));
  }

  // Phase 7 — matches /chat/:id/typing and /chat/:id/recording.
  // Returns { id, action } or null. The :id is a URL-encoded chat JID.
  matchChatStateRoute(pathname) {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "chat" || parts.length !== 3) return null;
    if (parts[2] !== "typing" && parts[2] !== "recording") return null;
    try {
      return { id: decodeURIComponent(parts[1]), action: parts[2] };
    } catch {
      return null;
    }
  }

  // Matches the admin-only POST /chats/:id/open route.
  matchChatOpenRoute(pathname) {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "chats" || parts.length !== 3 || parts[2] !== "open") return null;
    try {
      return { id: decodeURIComponent(parts[1]) };
    } catch {
      return null;
    }
  }

  async handleChatOpen(res, chatId) {
    const result = await this.service.openChatWindow(chatId);
    return this.json(res, this.resultStatus(result), result);
  }

  // Matches /messages/:id and /messages/:id/:action (react|edit|seen).
  // Returns { id, action } or null when the path is not a message route.
  matchMessageRoute(pathname) {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "messages" || !parts[1]) return null;
    if (parts.length === 2) {
      try {
        return { id: decodeURIComponent(parts[1]), action: null };
      } catch {
        return null;
      }
    }
    if (parts.length === 3) {
      try {
        return { id: decodeURIComponent(parts[1]), action: parts[2] };
      } catch {
        return null;
      }
    }
    return null;
  }

  // Phase 6 — matches /groups/:id and /groups/:id/:action
  // (participants|add|remove|promote|demote). Returns { id, action } or
  // null. The :id is a URL-encoded group JID (...@g.us).
  matchGroupRoute(pathname) {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "groups" || !parts[1]) return null;
    try {
      const id = decodeURIComponent(parts[1]);
      if (parts.length === 2) return { id, action: null };
      if (parts.length === 3) return { id, action: parts[2] };
    } catch {
      return null;
    }
    return null;
  }

  // HTTP status for a service result: validation errors are 400, unknown
  // ids are 404, everything else that failed (not ready, not supported,
  // send failures) is 409. The daily send cap is a 429 (Phase 3).
  resultStatus(result) {
    if (result.ok) return 200;
    const code = (result.error && result.error.code) || "";
    if (code === "GROUPS_UNAVAILABLE") return 503;
    if (code === "GROUP_PARTICIPANTS_UNAVAILABLE") return 503;
    if (code === "INVALID_GROUPS_RESPONSE") return 502;
    if (code === "BAD_REQUEST" || code.startsWith("INVALID_")) return 400;
    if (code === "NOT_FOUND") return 404;
    if (code === "DAILY_CAP_REACHED") return 429;
    return 409;
  }

  // The API key presented on this request (x-wa-token header or Bearer
  // token), or null when none was presented. Used to bucket rate limits.
  requestToken(req) {
    if (req.headers[TOKEN_HEADER]) return String(req.headers[TOKEN_HEADER]);
    const auth = req.headers["authorization"];
    if (typeof auth === "string") {
      const match = auth.match(/^Bearer\s+(.+)$/i);
      if (match) return match[1].trim();
    }
    return null;
  }

  // Phase 4 — resolve the presented key to { scope, keyId, session } or
  // null. The daemon token (WA_API_KEY, or the auto-generated stored
  // token) is the default admin key (id "default") for backwards
  // compatibility; it is not bound to any session. Any other key is
  // looked up in the scoped-key store by SHA-256 hash; a revoked key is
  // rejected exactly like an unknown one (401). Phase 5: a key record may
  // carry a `session` binding, returned here so the session check can
  // enforce it. A successful scoped-key auth also refreshes its
  // lastUsedAt (throttled inside the store, at most one file write per
  // minute).
  authenticate(req) {
    const presented = this.requestToken(req);
    if (!presented) return null;
    if (presented === this.token) {
      return { scope: "admin", keyId: "default", session: null };
    }
    const record = this.apiKeyStore.findByPlaintext(presented);
    if (!record || record.revoked) return null;
    this.apiKeyStore.touch(record.id);
    return { scope: record.scope, keyId: record.id, session: record.session || null };
  }

  // Phase 5 — resolve the session a request targets from its
  // X-WA-Session header (absent = the default session) and check it
  // against this daemon and the authenticated key. Returns
  // { ok: true, session } or { ok: false, status, error } with the
  // fail() payload to answer with.
  resolveRequestSession(req, auth) {
    const { DEFAULT_SESSION, isValidSessionName } = require("../config/sessions");
    const raw = req.headers["x-wa-session"];
    const requested =
      raw === undefined || raw === null || String(raw).trim() === ""
        ? DEFAULT_SESSION
        : String(raw).trim();
    if (!isValidSessionName(requested)) {
      return {
        ok: false,
        status: 400,
        error: fail(
          "INVALID_SESSION",
          `Invalid session name "${requested}": must match /^[a-z0-9][a-z0-9_-]{0,31}$/ (lowercase letters, digits, _ and -, 1-32 characters).`
        ),
      };
    }
    if (requested !== this.sessionName) {
      return {
        ok: false,
        status: 404,
        error: fail(
          "SESSION_NOT_FOUND",
          `Session "${requested}" is not served by this daemon (this daemon serves session "${this.sessionName}"). ` +
            `Each session runs its own daemon on its own port — see \`wa sessions list\`.`
        ),
      };
    }
    if (auth.session && auth.session !== requested) {
      return {
        ok: false,
        status: 404,
        error: fail(
          "SESSION_NOT_FOUND",
          `This API key is scoped to session "${auth.session}" and cannot access session "${requested}".`
        ),
      };
    }
    return { ok: true, session: requested };
  }

  // Phase 4 — scoped API key management handlers (admin only).
  handleKeysList(res) {
    const keys = this.apiKeyStore.list();
    return this.json(res, 200, ok({ count: keys.length, keys }));
  }

  handleKeysCreate(res, body) {
    const { name, scope, session } = body || {};
    // Phase 5: a key may be bound to a session at creation. The binding
    // must name this daemon's own session — keys for another session are
    // created on that session's daemon (its keys file is separate).
    if (session !== undefined && session !== null && String(session) !== "") {
      const { isValidSessionName } = require("../config/sessions");
      if (!isValidSessionName(String(session))) {
        return this.json(
          res,
          400,
          fail(
            "INVALID_SESSION",
            `Invalid session name "${session}": must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`
          )
        );
      }
      if (String(session) !== this.sessionName) {
        return this.json(
          res,
          400,
          fail(
            "INVALID_SESSION",
            `Cannot create a key for session "${session}" on this daemon: this daemon serves session "${this.sessionName}". Create it on that session's daemon instead.`
          )
        );
      }
    }
    try {
      const { key, plaintext } = this.apiKeyStore.create({ name, scope, session });
      return this.json(res, 201, ok({ key, plaintext }));
    } catch (err) {
      const code = String((err && err.message) || "").includes("Invalid scope")
        ? "INVALID_SCOPE"
        : "BAD_REQUEST";
      return this.json(res, 400, fail(code, err.message));
    }
  }

  handleKeysRevoke(res, keyId) {
    const key = this.apiKeyStore.revoke(keyId);
    if (!key) {
      return this.json(res, 404, fail("NOT_FOUND", `No API key with id "${keyId}".`));
    }
    return this.json(res, 200, ok({ key }));
  }

  handleKeysRotate(res, keyId) {
    try {
      const result = this.apiKeyStore.rotate(keyId);
      if (!result) {
        return this.json(res, 404, fail("NOT_FOUND", `No API key with id "${keyId}".`));
      }
      return this.json(res, 200, ok({ key: result.key, plaintext: result.plaintext }));
    } catch (err) {
      return this.json(res, 409, fail("KEY_REVOKED", err.message));
    }
  }

  statusPayload() {
    return {
      state: this.service.state,
      // Phase 5 — which session this daemon serves.
      session: this.sessionName,
      account: this.service.account,
      lastError: this.service.lastError,
      // QR values link a WhatsApp device and are available only on the
      // admin-scoped /login stream, never on read-scoped /status.
      // Phase 3 — session health: epoch-ms timestamps (null when never).
      lastDisconnectAt: this.service.lastDisconnectAt || null,
      lastQrAt: this.service.lastQrAt || null,
      queueEnabled: typeof this.service.queueEnabled === "function" ? this.service.queueEnabled() : false,
      nodeVersion: process.version,
      appVersion: require("../../package.json").version,
    };
  }

  async handleSend(res, body) {
    const { to, message, quotedMessageId, options } = body || {};
    if (!to || !message) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to` and `message` are required"));
    }
    const result = await this.service.send({ to, body: message, quotedMessageId, options });
    return this.json(res, this.resultStatus(result), result);
  }

  handleSchedule(req, res, pathname, method) {
    if (!this.scheduler) {
      return this.json(res, 503, fail("SCHEDULE_UNAVAILABLE", "Scheduling is unavailable on this daemon."));
    }
    const send = (action, successStatus = 200) => {
      try {
        const result = action();
        const status = result.ok ? successStatus : {
          SCHEDULE_NOT_FOUND: 404,
          SCHEDULE_TOO_LATE: 409,
          SCHEDULE_LOGIN_REQUIRED: 409,
        }[result.error?.code] || 400;
        return this.json(res, status, result);
      } catch {
        return this.json(res, 503, fail("SCHEDULE_STORAGE_ERROR", "Could not access the saved schedule. Check storage permissions and try again."));
      }
    };
    if (pathname === ROUTES.SCHEDULE && method === "GET") {
      const all = new URL(req.url, "http://localhost").searchParams.get("all") === "true";
      return send(() => ok({ items: this.scheduler.list(all) }));
    }
    if (pathname === ROUTES.SCHEDULE && method === "POST") {
      return this.withBody(req, res, (body) => send(() => this.scheduler.add(body || {}), 201));
    }
    const match = /^\/schedule\/([0-9a-f-]{36})(\/cancel)?$/i.exec(pathname);
    if (match && !match[2] && method === "GET") {
      return send(() => {
        const item = this.scheduler.get(match[1]);
        return item ? ok({ item }) : fail("SCHEDULE_NOT_FOUND", "No message has that schedule ID. Run wa schedule list --all.");
      });
    }
    if (match && match[2] && method === "POST") {
      return send(() => this.scheduler.cancel(match[1]));
    }
    return this.json(res, 404, fail("SCHEDULE_NOT_FOUND", "Run wa schedule --help for scheduling commands."));
  }

  // Phase 7 — POST /send-poll {to, question, options: [2–12 strings],
  // allowMultiple?}: native poll via whatsapp-web.js 1.34.7.
  async handleSendPoll(res, body) {
    const { to, question, options, allowMultiple } = body || {};
    if (!to || !question || !options) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to`, `question` and `options` are required"));
    }
    const result = await this.service.sendPoll({ to, question, options, allowMultiple });
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 7 — GET /profile: the linked account's {number, name, about}.
  async handleProfileGet(res) {
    const result = await this.service.getProfile();
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 7 — POST /profile {name?, about?}: update the display name
  // and/or about text. At least one field is required.
  async handleProfileUpdate(res, body) {
    const { name, about } = body || {};
    if (name === undefined && about === undefined) {
      return this.json(res, 400, fail("BAD_REQUEST", "Provide `name` and/or `about` to update."));
    }
    const result = await this.service.updateProfile({ name, about });
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 7 — POST /chat/:id/typing {typing: true|false}.
  async handleChatTyping(res, chatId, body) {
    const { typing } = body || {};
    if (typeof typing !== "boolean") {
      return this.json(res, 400, fail("BAD_REQUEST", "`typing` is required and must be true or false."));
    }
    const result = await this.service.setTyping({ chatId, typing });
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 7 — POST /chat/:id/recording (no body needed).
  async handleChatRecording(res, chatId) {
    const result = await this.service.setRecording({ chatId });
    return this.json(res, this.resultStatus(result), result);
  }

  async handleMessageReact(res, messageId, body) {
    const { emoji } = body || {};
    // An empty string is a valid emoji value: it removes the reaction.
    if (typeof emoji !== "string") {
      return this.json(res, 400, fail("BAD_REQUEST", "`emoji` is required (send an empty string to remove the reaction)"));
    }
    const result = await this.service.reactToMessage({ messageId, emoji });
    return this.json(res, this.resultStatus(result), result);
  }

  async handleMessageEdit(res, messageId, body) {
    const { text } = body || {};
    if (typeof text !== "string" || !text) {
      return this.json(res, 400, fail("BAD_REQUEST", "`text` is required (1–65,000 characters)"));
    }
    const result = await this.service.editMessage({ messageId, text });
    return this.json(res, this.resultStatus(result), result);
  }

  async handleMessageDelete(req, res, messageId, body) {
    // forEveryone comes from the JSON body, or the ?forEveryone= query
    // parameter (DELETE bodies are dropped by some clients/proxies).
    // Absent from both, the service defaults it to true.
    let forEveryone;
    if (body && body.forEveryone !== undefined) {
      forEveryone = !!body.forEveryone;
    } else {
      const qs = new URL(req.url, "http://x").searchParams;
      const q = qs.get("forEveryone");
      if (q !== null) forEveryone = q === "true" || q === "1";
    }
    const result = await this.service.deleteMessage({ messageId, forEveryone });
    return this.json(res, this.resultStatus(result), result);
  }

  async handleMessageSeen(res, messageId) {
    const result = await this.service.markMessageSeen({ messageId });
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 2 — replay over the durable inbound store.
  // GET /messages?since=<unix-seconds>&chatId=<jid>&limit=<1-100, default 50>&offset=
  // Returns stored messages in timestamp order (oldest first).
  async handleMessagesList(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const sinceRaw = qs.get("since");
    const chatId = qs.get("chatId") || undefined;
    let since;
    if (sinceRaw !== null) {
      since = Number(sinceRaw);
      if (!Number.isFinite(since)) {
        return this.json(res, 400, fail("BAD_REQUEST", "`since` must be a unix timestamp in seconds."));
      }
    }
    const limitRaw = qs.get("limit");
    let limit = limitRaw === null ? 50 : parseInt(limitRaw, 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(limit, 100));
    const offsetRaw = qs.get("offset");
    let offset = offsetRaw === null ? 0 : parseInt(offsetRaw, 10);
    if (!Number.isFinite(offset)) offset = 0;
    offset = Math.max(0, offset);
    const result = this.service.getStoredMessages({ since, chatId, limit, offset });
    return this.json(res, 200, ok(result));
  }

  // Phase 2 — GET /messages/:id: one stored message, 404 when absent.
  async handleMessageGet(res, messageId) {
    const message = this.service.getStoredMessage(messageId);
    if (!message) {
      return this.json(res, 404, fail("NOT_FOUND", `Message with ID "${messageId}" was not found in the stored messages.`));
    }
    return this.json(res, 200, ok({ message }));
  }

  // Phase 2 — GET /messages/:id/status: outbound delivery state, 404 when
  // the id was never sent through this daemon.
  async handleMessageStatus(res, messageId) {
    const status = this.service.getDeliveryStatus(messageId);
    if (!status) {
      return this.json(res, 404, fail("NOT_FOUND", `No delivery record for message "${messageId}": it was never sent through this daemon.`));
    }
    return this.json(res, 200, ok(status));
  }

  // Phase 3 — GET /queue?status=pending|failed|all (default pending):
  // pending/processing items with queueId, to, status, queuedAt, attempts.
  // When queue mode is off the list is empty and enabled is false.
  async handleQueueList(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const status = qs.get("status") || "pending";
    if (!["pending", "failed", "all", "queued", "processing", "sent", "cancelled"].includes(status)) {
      return this.json(res, 400, fail("BAD_REQUEST", "`status` must be pending, failed, all, or a single queue status."));
    }
    const result = this.service.getQueueItems({ status });
    return this.json(res, 200, ok(result));
  }

  // Phase 3 — GET /queue/:id: one queued item, 404 when absent.
  async handleQueueGet(res, queueId) {
    if (!this.service.queueEnabled()) {
      return this.json(res, 409, fail("QUEUE_DISABLED", "Queue mode is not enabled. Start the daemon with --queue or WA_QUEUE_ENABLED=1."));
    }
    const item = this.service.getQueueItem(queueId);
    if (!item) {
      return this.json(res, 404, fail("NOT_FOUND", `No queued message with id "${queueId}".`));
    }
    return this.json(res, 200, ok({ item }));
  }

  // Phase 3 — POST /queue/:id/cancel: cancel a queued item (409 when it
  // is already processing, sent, failed or cancelled).
  async handleQueueCancel(res, queueId) {
    const result = this.service.cancelQueueItem(queueId);
    if (!result.ok) {
      const code = result.error.code;
      const status = code === "NOT_FOUND" ? 404 : 409;
      return this.json(res, status, result);
    }
    return this.json(res, 200, result);
  }

  // Phase 3 — POST /queue/retry-failed: reset all failed items to queued.
  async handleQueueRetryFailed(res) {
    const result = this.service.retryFailedQueue();
    if (!result.ok) return this.json(res, 409, result);
    return this.json(res, 200, result);
  }

  async handleSendMedia(res, body) {
    const { to, filePath, data, mimetype, filename, caption, sendMediaAsDocument, isImage } = body || {};
    if (!to || (!filePath && !data)) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to` and either `filePath` or `data` are required"));
    }
    try {
      const { loadMessageMedia } = require("../media");
      const media = loadMessageMedia({
        filePath,
        data,
        mimetype,
        filename,
        isImage: !!isImage,
        isDocument: !!sendMediaAsDocument,
      });

      const result = await this.service.sendMedia({
        to,
        media,
        options: {
          caption: caption || undefined,
          sendMediaAsDocument: !!sendMediaAsDocument,
        },
      });
      return this.json(res, result.ok ? 200 : 409, result);
    } catch (err) {
      return this.json(res, 400, fail("INVALID_MEDIA", err && err.message ? err.message : String(err)));
    }
  }

  // Phase 6 — POST /send-audio {to, filePath|data+base64, mimetype,
  // filename?, caption?}: send an audio file as audio (not a document).
  // Audio is capped at 16 MB (MAX_AUDIO_SIZE_BYTES); anything that is
  // not audio/* is 400 INVALID_MEDIA.
  async handleSendAudio(res, body) {
    const { to, filePath, data, mimetype, filename, caption } = body || {};
    if (!to || (!filePath && !data)) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to` and either `filePath` or `data` are required"));
    }
    try {
      const { loadMessageMedia } = require("../media");
      const media = loadMessageMedia({
        filePath,
        data,
        mimetype,
        filename,
        isAudio: true,
      });
      const result = await this.service.sendAudio({
        to,
        media,
        options: { caption: caption || undefined },
      });
      return this.json(res, this.resultStatus(result), result);
    } catch (err) {
      return this.json(res, 400, fail("INVALID_MEDIA", err && err.message ? err.message : String(err)));
    }
  }

  // Phase 6 — POST /send-voice-note {to, filePath|data+base64}: send
  // the audio as a voice note (whatsapp-web.js 1.34.7 sendAudioAsVoice).
  // Voice notes take no caption. The native format is opus in ogg
  // (audio/ogg); other audio/* is handed to WhatsApp Web's media prep.
  async handleSendVoiceNote(res, body) {
    const { to, filePath, data, mimetype, filename } = body || {};
    if (!to || (!filePath && !data)) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to` and either `filePath` or `data` are required"));
    }
    try {
      const { loadMessageMedia } = require("../media");
      const media = loadMessageMedia({
        filePath,
        data,
        mimetype,
        filename,
        isAudio: true,
      });
      const result = await this.service.sendVoiceNote({ to, media });
      return this.json(res, this.resultStatus(result), result);
    } catch (err) {
      return this.json(res, 400, fail("INVALID_MEDIA", err && err.message ? err.message : String(err)));
    }
  }

  // Phase 6 — GET /groups?limit= (default 50, clamped 1–200): groups
  // only, with {id, name, participantsCount, timestamp, lastMessage}.
  async handleGroupsList(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    let limit = parseInt(qs.get("limit") || "50", 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(limit, 200));
    const groups = await this.service.getGroups({ limit });
    if (!Array.isArray(groups)) return this.json(res, this.resultStatus(groups), groups);
    return this.json(res, 200, ok({ count: groups.length, groups }));
  }

  // Phase 6 — GET /groups/:id: group detail (404 when the id is not a
  // group, 400 INVALID_GROUP when the chat exists but is not a group).
  async handleGroupGet(res, groupId) {
    const result = await this.service.getGroup(groupId);
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 6 — GET /groups/:id/participants: {id, name, number, isAdmin}
  // per participant.
  async handleGroupParticipants(res, groupId) {
    const result = await this.service.getGroupParticipants(groupId);
    return this.json(res, this.resultStatus(result), result);
  }

  // Phase 6 — POST /groups/:id/add|remove|promote|demote
  // {numbers: []}: membership changes. `numbers` are international
  // phone numbers (no "+") or @c.us JIDs; the per-participant outcome
  // is the whatsapp-web.js result, keyed by JID.
  async handleGroupAction(res, groupId, action, body) {
    const { numbers } = body || {};
    let result;
    if (action === "add") result = await this.service.addGroupParticipants(groupId, numbers);
    else if (action === "remove") result = await this.service.removeGroupParticipants(groupId, numbers);
    else if (action === "promote") result = await this.service.promoteGroupParticipants(groupId, numbers);
    else result = await this.service.demoteGroupParticipants(groupId, numbers);
    return this.json(res, this.resultStatus(result), result);
  }

  async handleMediaInfo(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const messageId = qs.get("messageId");
    if (!messageId) {
      return this.json(res, 400, fail("BAD_REQUEST", "`messageId` query parameter is required."));
    }
    const result = await this.service.getMediaInfo({ messageId });
    const code = result.ok ? 200 : (result.error && result.error.code === "NOT_FOUND" ? 404 : 409);
    return this.json(res, code, result);
  }

  async handleMediaDownload(res, body) {
    const { messageId, outputDir, filename } = body || {};
    if (!messageId) {
      return this.json(res, 400, fail("BAD_REQUEST", "`messageId` is required in request body."));
    }
    const result = await this.service.downloadMedia({ messageId, outputDir, filename });
    const code = result.ok ? 200 : (result.error && result.error.code === "NOT_FOUND" ? 404 : 409);
    return this.json(res, code, result);
  }

  async handleMediaContent(req, res) {
    const messageId = new URL(req.url, "http://x").searchParams.get("messageId");
    if (!messageId) return this.json(res, 400, fail("BAD_REQUEST", "`messageId` query parameter is required."));
    const result = await this.service.downloadMedia({ messageId });
    if (!result.ok) {
      const code = result.error && result.error.code;
      return this.json(res, code === "NOT_FOUND" ? 404 : code === "NOT_READY" ? 503 : 409, result);
    }
    const fs = require("fs");
    let stat;
    try {
      const link = fs.lstatSync(result.filePath);
      if (!link.isFile() || link.isSymbolicLink()) throw new Error("not a regular file");
      stat = fs.statSync(result.filePath);
    } catch (_) {
      return this.json(res, 404, fail("MEDIA_FILE_MISSING", "The downloaded media file is no longer available."));
    }
    const filename = String(result.filename || "media").replace(/[\r\n"\\]/g, "_");
    const headers = {
      "content-type": result.mimetype || "application/octet-stream",
      "content-disposition": `inline; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "x-media-filename": encodeURIComponent(filename),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
    };
    const range = req.headers.range;
    let status = 200;
    let start = 0;
    let end = Math.max(0, stat.size - 1);
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2]) || stat.size === 0) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}`, "accept-ranges": "bytes" });
        return res.end();
      }
      if (!match[1]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) {
          res.writeHead(416, { "content-range": `bytes */${stat.size}`, "accept-ranges": "bytes" });
          return res.end();
        }
        start = Math.max(0, stat.size - suffix);
      } else {
        start = Number(match[1]);
        if (match[2]) end = Number(match[2]);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= stat.size) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}`, "accept-ranges": "bytes" });
        return res.end();
      }
      end = Math.min(end, stat.size - 1);
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers["content-length"] = String(end - start + 1);
    res.writeHead(status, headers);
    const stream = require("fs").createReadStream(result.filePath, { start, end });
    stream.on("error", () => { if (!res.writableEnded) res.destroy(); });
    stream.pipe(res);
    return res;
  }

  async handlePollVotes(req, res) {
    const messageId = new URL(req.url, "http://x").searchParams.get("messageId");
    if (!messageId) return this.json(res, 400, fail("BAD_REQUEST", "`messageId` query parameter is required."));
    const result = await this.service.getPollVotes({ messageId });
    return this.json(res, result.ok ? 200 : result.error?.code === "NOT_FOUND" ? 404 : result.error?.code === "NOT_READY" ? 503 : 409, result);
  }

  async handleRecentMedia(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const chatId = qs.get("chatId") || undefined;
    const type = qs.get("type") || "all";
    const limit = parseInt(qs.get("limit") || "20", 10) || 20;
    const sinceTimestamp = qs.get("sinceTimestamp") ? parseInt(qs.get("sinceTimestamp"), 10) : undefined;
    const result = await this.service.getRecentMedia({ chatId, type, limit, sinceTimestamp });
    return this.json(res, 200, ok({ count: result.length, media: result }));
  }

  async handleMediaStats(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const customDir = qs.get("dir") || null;
    const result = await this.service.getMediaStats({ customDir });
    return this.json(res, result.ok ? 200 : 500, result);
  }

  async handleMediaClean(res, body) {
    const { olderThanDays, maxStorageMb, dryRun, apply, customDir } = body || {};
    const result = await this.service.cleanMedia({
      olderThanDays: olderThanDays !== undefined ? Number(olderThanDays) : undefined,
      maxStorageMb: maxStorageMb !== undefined ? Number(maxStorageMb) : undefined,
      dryRun,
      apply,
      customDir,
    });
    return this.json(res, result.ok ? 200 : 500, result);
  }

  async handleSearch(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const query = qs.get("query") || qs.get("q") || "";
    const scope = qs.get("scope") || "all";
    const chatId = qs.get("chatId") || qs.get("chat") || null;
    const sender = qs.get("sender") || null;
    const type = qs.get("type") || "all";
    const since = qs.get("since") || null;
    const until = qs.get("until") || null;
    const limit = qs.get("limit") ? parseInt(qs.get("limit"), 10) : 20;
    const offset = qs.get("offset") ? parseInt(qs.get("offset"), 10) : 0;

    try {
      const result = await this.service.search({
        query,
        scope,
        chatId,
        sender,
        type,
        since,
        until,
        limit,
        offset,
      });
      return this.json(res, result.ok ? 200 : 400, result);
    } catch (err) {
      return this.json(res, 400, fail("SEARCH_ERROR", err.message));
    }
  }

  async handleChats(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const limit = parseInt(qs.get("limit") || "50", 10) || 50;
    const result = await this.service.getChats({ limit });
    return this.json(res, 200, ok({ chats: result }));
  }

  async handleContacts(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const name = qs.get("name") || "";
    const result = await this.service.getContacts({ name });
    return this.json(res, 200, ok({ contacts: result }));
  }

  async handleHistory(req, res) {
    const qs = new URL(req.url, "http://x").searchParams;
    const chatId = qs.get("chatId") || "";
    const limit = parseInt(qs.get("limit") || "50", 10) || 30;
    if (!chatId) {
      return this.json(res, 400, fail("BAD_REQUEST", "`chatId` is required"));
    }
    const result = await this.service.getHistory({ chatId, limit });
    return this.json(res, 200, ok({ messages: result }));
  }

  async handleChatAction(res, body, action, extra = {}) {
    const { chatId } = body || {};
    if (!chatId) {
      return this.json(res, 400, fail("BAD_REQUEST", "`chatId` is required"));
    }
    const result = await this.service[action]({ chatId, ...extra });
    return this.json(res, result.ok ? 200 : 409, result);
  }

  async handleLogout(res) {
    this.service.controller.stop();
    daemonStore.update({ logoutRequested: true });
    this.service.broadcast({ event: "logout" });
    await this.service.controller.client?.client?.logout?.();
    return this.json(res, 200, ok({ state: STATE.LOGGED_OUT }));
  }

  async handleReconnect(res) {
    try {
      const result = await this.service.recover();
      return this.json(res, 200, ok({ state: this.service.state, ...(result || {}) }));
    } catch (err) {
      return this.json(res, 500, fail("RECONNECT_FAILED", String((err && err.message) || err)));
    }
  }

  async handleSuspend(res) {
    this.service.handleSuspend();
    return this.json(res, 200, ok({ state: this.service.state }));
  }

  async handleResume(res) {
    this.service.handleResume();
    return this.json(res, 200, ok({ state: this.service.state }));
  }

  json(res, code, payload) {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  }

  sse(res, eventName) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ type: eventName, at: Date.now() })}\n\n`);

    const login = eventName === "/login";
    let heartbeat;
    if (login) {
      const currentState = this.service.state;
      res.write(`event: state\ndata: ${JSON.stringify({ event: "state", state: currentState })}\n\n`);
      const currentQr = this.service.currentQrEvent();
      const recover = () => {
        if (res.writableEnded || res.destroyed || this.service.recoverPromise ||
            this.service.controller?._recoveringPromise || this.service.currentQrEvent()) return;
        console.info("[daemon] qr login_requested recovery");
        this.service.recoverFromFrameFailure?.("login_requested").catch(() => {});
      };
      // Rotate in place first. Never replace a page that has since authenticated
      // or delivered a fresh QR while the evaluation was pending.
      const refresh = async () => {
        if (this.service.state !== STATE.LINKING) return;
        const client = this.service.client;
        const outcome = await this.service.refreshStaleQr();
        if (outcome === "recover" && this.service.state === STATE.LINKING && client === this.service.client) {
          recover();
        }
      };
      if (currentQr) {
        res.write(`event: qr\ndata: ${JSON.stringify(currentQr)}\n\n`);
      } else if (currentState === STATE.LINKING) {
        void refresh();
      } else if ([STATE.LOGGED_OUT, STATE.ERROR, STATE.UNLINKED].includes(currentState)) {
        recover();
      }
      heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write(": login keepalive\n\n");
        void refresh();
      }, 5000);
    }

    const unsub = this.service.subscribe((event) => {
      if (res.writableEnded || res.destroyed) return;
      if (!login && (event.event === "qr" || event.event === "qr_refreshing")) return;
      if (login && !["state", "qr", "qr_refreshing", "logged_out", "auth_failure",
        "error", "session.disconnected"].includes(event.event)) return;
      res.write(`event: ${event.event || "event"}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    res.on("close", () => {
      clearInterval(heartbeat);
      unsub();
    });
    return res;
  }

  // Reads a JSON body, enforcing a size cap (default: the daemon's
  // bodyLimitBytes). Media uploads pass { maxBytes: Infinity } to keep their
  // existing behaviour. Oversized bodies get 413 and the stream is cut off.
  withBody(req, res, handler, { maxBytes = this.bodyLimitBytes } = {}) {
    let data = "";
    let receivedBytes = 0;
    let rejected = false;
    req.on("data", (chunk) => {
      if (rejected) return;
      receivedBytes += Buffer.byteLength(chunk);
      if (receivedBytes > maxBytes) {
        rejected = true;
        this.json(res, 413, fail("BODY_TOO_LARGE", `Request body exceeds the ${maxBytes} byte limit`));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        handler(JSON.parse(data || "{}"));
      } catch {
        this.json(res, 400, fail("BAD_JSON", "Invalid JSON body"));
      }
    });
  }
}

module.exports = { DaemonServer };
