"use strict";

const http = require("http");
const { URL } = require("url");
const { ROUTES, ok, fail, STATE } = require("../ipc/protocol");
const { generateToken, TOKEN_HEADER } = require("../ipc/token");
const daemonStore = require("../store/daemon");
const { handleWebhookRoute } = require("./webhook-routes");
const { handleTranscriptionRoute } = require("./transcription-routes");

class DaemonServer {
  constructor({
    service,
    port = 0,
    host = "127.0.0.1",
    token = null,
    webhookDataDir = null,
    transcriptionDataDir = null,
  }) {
    this.service = service;
    this.host = host;
    this.port = port;
    this.token = token || generateToken();
    this.server = null;
    this.sseClients = new Set();
    this.webhookDataDir = webhookDataDir;
    this.transcriptionDataDir = transcriptionDataDir;
    this._webhookQueue = null;
    this._webhookBridge = null;
    this._transcriptionManager = null;
  }

  start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.attachWebhookBridge();
    this.attachTranscriptionManager();
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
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
    if (!this.authorize(req)) {
      return this.json(res, 401, fail("UNAUTHORIZED", "Missing or invalid token"));
    }
    const { pathname } = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const method = req.method;

    if (pathname === ROUTES.HEALTH && method === "GET") {
      return this.json(res, 200, ok({ state: this.service.state }));
    }
    if (pathname === ROUTES.STATUS && method === "GET") {
      return this.json(res, 200, ok(this.statusPayload()));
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
    if (pathname === ROUTES.SEND_MEDIA && method === "POST") {
      return this.withBody(req, res, (body) => this.handleSendMedia(res, body));
    }
    if (pathname === ROUTES.MEDIA_INFO && method === "GET") {
      return this.handleMediaInfo(req, res);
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

    return this.json(res, 404, fail("NOT_FOUND", `No route for ${method} ${pathname}`));
  }

  authorize(req) {
    if (req.headers[TOKEN_HEADER] === this.token) {
      return true;
    }
    const auth = req.headers["authorization"];
    if (typeof auth === "string") {
      const match = auth.match(/^Bearer\s+(.+)$/i);
      if (match && match[1].trim() === this.token) {
        return true;
      }
    }
    return false;
  }

  statusPayload() {
    return {
      state: this.service.state,
      account: this.service.account,
      lastError: this.service.lastError,
      qr: this.service.latestQr || this.service.controller?.client?.latestQr || null,
      nodeVersion: process.version,
      appVersion: require("../../package.json").version,
    };
  }

  async handleSend(res, body) {
    const { to, message } = body || {};
    if (!to || !message) {
      return this.json(res, 400, fail("BAD_REQUEST", "`to` and `message` are required"));
    }
    const result = await this.service.send({ to, body: message });
    return this.json(res, result.ok ? 200 : 409, result);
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
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ type: eventName, at: Date.now() })}\n\n`);

    if (eventName === "/login") {
      const currentState = this.service.state;
      res.write(`event: state\ndata: ${JSON.stringify({ event: "state", state: currentState })}\n\n`);
      const currentQr = this.service.latestQr || this.service.controller?.client?.latestQr;
      if (currentQr) {
        res.write(`event: qr\ndata: ${JSON.stringify({ event: "qr", qr: currentQr })}\n\n`);
      } else if (
        currentState === STATE.LOGGED_OUT ||
        currentState === STATE.ERROR ||
        currentState === STATE.UNLINKED
      ) {
        if (!this.service.recoverPromise && !this.service.controller?._recoveringPromise) {
          this.service.recoverFromFrameFailure?.("login_requested").catch(() => {});
        }
      }
    }

    const unsub = this.service.subscribe((event) => {
      if (res.writableEnded) return;
      res.write(`event: ${event.event || "event"}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    res.on("close", () => unsub());
    return res;
  }

  withBody(req, res, handler) {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      try {
        handler(JSON.parse(data || "{}"));
      } catch {
        this.json(res, 400, fail("BAD_JSON", "Invalid JSON body"));
      }
    });
  }
}

module.exports = { DaemonServer };