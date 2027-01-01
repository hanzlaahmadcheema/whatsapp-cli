"use strict";

const { EventEmitter } = require("events");
const { Controller } = require("./controller");
const { PINNED_WHATSWEBJS_VERSION } = require("../config");
const { fetchAccountInfo, withTimeout } = require("../whatsapp/probe");
const { STATE } = require("../ipc/protocol");
const { ok, fail } = require("../ipc/protocol");
const stateStore = require("../store/state");
const { ContactCache, enrichMessageSummary, messageSummary } = require("../conversation");
const { SelfChat } = require("./self-chat");

// Conservative display window, not a promise of server-side validity.
const QR_WINDOW_MS = 20_000;

function legacyMessageSummary(m, opts = {}) {
  return enrichMessageSummary(m, opts);
}

class WhatsAppService extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    // Phase 5: opts.sessionName / opts.authDir / opts.cacheDir flow
    // through the Controller into the WhatsApp client, so this service's
    // client authenticates as exactly one session (its own auth dir and
    // web-build cache). opts.dataDir scopes the durable stores below.
    this.controller = new Controller(opts);
    this.state = STATE.UNLINKED;
    this.lastError = null;
    this.latestQr = null;
    this.account = null;
    // Phase 2 — durable stores. Defaults live under `.data/`; pass
    // `dataDir` (or ready-made `messageStore` / `deliveryStore` instances)
    // to redirect them, e.g. in tests. Pass `persistentMessages: false`
    // to run without persistence (in-memory behaviour only).
    const { paths } = require("../config/paths");
    const { PersistentMessageStore, DeliveryStore } = require("../store/message-store");
    const dataDir = opts.dataDir || paths.dataDir;
    this._selfChat = new SelfChat(dataDir);
    this._messageStore =
      opts.messageStore !== undefined
        ? opts.messageStore
        : opts.persistentMessages === false
          ? null
          : new PersistentMessageStore({ dataDir, env: opts.env || process.env });
    this._deliveryStore =
      opts.deliveryStore !== undefined
        ? opts.deliveryStore
        : opts.persistentMessages === false
          ? null
          : new DeliveryStore({ dataDir });
    this._contactCache = new ContactCache();
    this._subscribers = new Set();
    this._heartbeatTimer = setInterval(() => this._checkHeartbeat(), 30000);
    if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === "function") {
      this._heartbeatTimer.unref();
    }

    this._qrObservers = new WeakSet();
    this.controller.on("state", (s) => {
      const changed = this.state !== s;
      this.state = s;
      if (s !== STATE.READY) this._selfChat.reset();
      if (changed) this.emit("state", s);
      // The wrapper sets CONNECTING immediately before creating the raw client.
      if (s === STATE.CONNECTING) queueMicrotask(() => this._observeQrDrops());
      if (s !== STATE.LINKING) {
        this.latestQr = null;
        this.qrRefreshStartedAt = null;
        this.nextQrRefreshAt = 0;
      }
      this.broadcast({ event: "state", state: s });
    });
    this.controller.on("qr", (qr) => {
      this._observeQrDrops();
      if (!qr || qr === this.latestQr) {
        console.info(qr ? "[daemon] qr duplicate" : "[daemon] qr empty");
        return;
      }
      this.qrRefreshStartedAt = null;
      this.latestQr = qr;
      this.lastQrAt = Date.now();
      this.account = null;
      this.state = STATE.LINKING;
      this.broadcast(this.currentQrEvent(this.lastQrAt));
      this.broadcast(this._sessionHealthEvent("session.qr_required"));
    });
    this.controller.on("logged_out", () => {
      this.state = STATE.LOGGED_OUT;
      this.latestQr = null;
      this.lastError = "Session logged out. Run `wa login` to re-link.";
      this.broadcast({ event: "logged_out" });
      stateStore.update({ state: STATE.LOGGED_OUT });
    });
    this.controller.on("probe_done", ({ usable }) => {
      if (!usable && this.state !== STATE.READY) {
        this.state = STATE.CONNECTING;
        this.lastError = "Authenticated but not ready yet";
        this.broadcast({ event: "probe_done", usable });
      }
    });
    this.controller.on("ready", () => {
      this.emit("ready");
      this.latestQr = null;
      this.lastError = null;
      this.refreshAccountInfo();
      this.refreshContactsCache().catch(() => {});
      // Phase 3: only a ready that follows a disconnect is a reconnect —
      // the first-ever ready is not.
      if (this._wasDisconnected) {
        this._wasDisconnected = false;
        this.broadcast(this._sessionHealthEvent("session.reconnected"));
      }
    });
    this.controller.on("recovery_success", ({ attempt }) => {
      this.latestQr = null;
      this.lastError = null;
      this.refreshAccountInfo();
      this.refreshContactsCache().catch(() => {});
      this.broadcast({ event: "recovery_success", attempt });
    });
    this.controller.on("recovery_failed", ({ attempts, error }) => {
      this.state = STATE.ERROR;
      this.lastError = `Recovery failed after ${attempts} attempts: ${error}`;
      this.broadcast({ event: "recovery_failed", attempts, error: this.lastError });
    });
    this.controller.on("recovering", () => {
      this.state = STATE.CONNECTING;
      this.lastError = "WhatsApp page reloaded — reconnecting…";
      this.broadcast({ event: "state", state: STATE.CONNECTING, reason: "reconnecting" });
    });

    const { SleepNotifier } = require("./sleep");
    this.sleepNotifier = opts.sleepNotifier || new SleepNotifier(opts.sleepOpts || {});
    this.sleepNotifier.on("suspend", () => this.handleSuspend());
    this.sleepNotifier.on("resume", () => this.handleResume());
    // Phase 3 — session health tracking: timestamps for the last
    // disconnect / QR request, surfaced on GET /status and in the
    // session.* health events below. A disconnect only counts as a
    // "reconnect" once the session comes back (ready after a disconnect).
    this.lastDisconnectAt = null;
    this.lastQrAt = null;
    this.qrRefreshStartedAt = null;
    this.nextQrRefreshAt = 0;
    this.qrRefreshing = false;
    this._wasDisconnected = false;
    // Phase 3 — send queue (default OFF). When enabled, send()/sendMedia()
    // enqueue instead of sending immediately and the worker drains the
    // queue with pacing. Pass a ready-made `sendQueue` (tests) or a
    // resolved `queueConfig` ({enabled, delayMs, jitterMs,
    // perContactCooldownMs, dailyCap}).
    const { resolveQueueConfig, SendQueue } = require("./send-queue");
    this._queueConfig =
      opts.queueConfig || resolveQueueConfig({ env: opts.env || process.env });
    this._sendQueue =
      opts.sendQueue !== undefined
        ? opts.sendQueue
        : this._queueConfig.enabled
          ? new SendQueue({
              config: this._queueConfig,
              isReady: () => this.state === STATE.READY,
              sendFn: (item) =>
                item.kind === "media"
                  ? this._sendMediaDirect({ to: item.to, media: item.media, options: item.options })
                  : this._sendDirect({ to: item.to, body: item.body, quotedMessageId: item.quotedMessageId,
                      options: item.options, scheduleAccount: item.scheduleAccount }),
            })
          : null;
    // Phase 7 — pending interactive options (buttons/lists emulation):
    // one live entry per chat, expiring after the configured window
    // (default 10 minutes, WA_INTERACTIVE_TIMEOUT_MS). A ready-made
    // store may be injected (tests); otherwise one is built here.
    // In-memory only, like the send queue: pending options do not
    // survive a daemon restart.
    const {
      resolveInteractiveConfig,
      PendingOptionsStore,
    } = require("../interactive");
    this._interactiveConfig =
      opts.interactiveConfig || resolveInteractiveConfig({ env: opts.env || process.env });
    this._interactiveOptions =
      opts.interactiveOptions !== undefined
        ? opts.interactiveOptions
        : new PendingOptionsStore({ timeoutMs: this._interactiveConfig.timeoutMs });
    const client = this.controller.client;
    client.on("ready", () => {
      this.lastError = null;
      this.refreshAccountInfo();
      this.refreshContactsCache().catch(() => {});
    });
    client.on("auth_failure", (err) => {
      this.lastError = String((err && err.message) || err);
      this.broadcast({ event: "auth_failure", message: this.lastError });
      // Phase 3: health event with the standard shape.
      this.broadcast(this._sessionHealthEvent("session.auth_failure"));
    });
    // Phase 3: the raw client's `disconnected` event arrives on the
    // wrapper as `disconnect` ({reason, isLogout}). A logout already has
    // its own `logged_out` broadcast; a plain disconnect is a health event
    // and starts the reconnect watch (see the controller "ready" handler).
    client.on("disconnect", ({ reason, isLogout } = {}) => {
      this.latestQr = null;
      if (isLogout) return;
      this.lastDisconnectAt = Date.now();
      this.lastError = `WhatsApp session disconnected${reason ? `: ${reason}` : ""}. Reconnecting…`;
      this._wasDisconnected = true;
      this.broadcast(this._sessionHealthEvent("session.disconnected"));
    });
    const seenMsgIds = new Set();
    const forwardMsg = async (msg) => {
      if (!msg) return;
      const id = (msg.id && (msg.id._serialized || msg.id)) || null;
      if (id) {
        if (seenMsgIds.has(id)) return;
        seenMsgIds.add(id);
        if (seenMsgIds.size > 1000) {
          const oldest = seenMsgIds.values().next().value;
          seenMsgIds.delete(oldest);
        }
      }
      // TC-3: live WhatsApp Web does not reliably carry a hydrated
      // quotedMsg at event time — the quoted message is only available
      // via the async getQuotedMessage(). If this message quotes
      // another, hydrate it (2s timeout) and attach it in the raw
      // shape extractQuotedMessage() reads, before building the
      // summary. A timeout / failure leaves the message unquoted
      // rather than dropping it.
      const needsQuote =
        Boolean(msg.hasQuotedMsg) ||
        Boolean(msg._data && msg._data.quotedStanzaID);
      if (needsQuote && typeof msg.getQuotedMessage === "function") {
        try {
          const quoted = await Promise.race([
            msg.getQuotedMessage(),
            new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (quoted) {
            const qid = (quoted.id && (quoted.id._serialized || quoted.id)) || null;
            if (qid) {
              if (!msg._data) msg._data = {};
              msg._data.quotedMsg = {
                id: qid,
                fromMe: Boolean(quoted.fromMe),
                from: quoted.from || null,
                participant: quoted.author || quoted.from || null,
                notifyName: quoted._notifyName || quoted.notifyName || "",
                body: quoted.body || quoted.caption || "",
                caption: quoted.caption || "",
                type: quoted.type || "chat",
                hasMedia: Boolean(quoted.hasMedia),
                mimetype: quoted.mimetype || null,
                filename: quoted.filename || null,
              };
            }
          }
        } catch (_) {
          // Leave unquoted; the stanza-id fallback in
          // extractQuotedMessage() still yields the quoted id.
        }
      }
      if (this._contactCache && msg._data) {
        const sender = msg.author || msg.from;
        const notify = msg._data.notifyName || msg._data.pushname;
        if (sender && notify && !this._contactCache.getContact(sender)) {
          this._contactCache.setContact({ id: sender, name: notify });
        }
      }
      const summary = enrichMessageSummary(msg, {
        contactCache: this._contactCache,
        myNumber: this.account?.number,
      });
      const selfChat = this.state === STATE.READY
        ? this._selfChat.destination(this.client, msg, summary)
        : null;
      // Phase 7 — buttons/lists emulation: an inbound (never own) reply
      // of "1", "2", … (or the label text) in a chat with live pending
      // options is normalised to an `interactive_reply` event. The raw
      // reply is still a message — it is stored and broadcast as one,
      // with `interactiveReply` attached — and the normalised event is
      // broadcast alongside it, so SSE and webhook subscribers get both.
      // A match consumes the pending entry (one-shot); free text and
      // out-of-range numbers leave the entry live and the message plain.
      let interactiveReply = null;
      if (
        summary &&
        !summary.fromMe &&
        typeof summary.body === "string" &&
        this._interactiveOptions
      ) {
        try {
          interactiveReply = this._interactiveOptions.match(summary.chatId, summary.body);
        } catch (_) {
          interactiveReply = null;
        }
      }
      const storedSummary = interactiveReply
        ? { ...summary, interactiveReply }
        : summary;
      // Phase 2: the durable store is fed from this same event bus, not a
      // second listener — the record stored is the exact summary that is
      // broadcast to SSE/webhook subscribers below. A store failure must
      // never break the live broadcast.
      if (this._messageStore) {
        try {
          this._messageStore.append(storedSummary);
        } catch (_) {}
      }
      this.broadcast({
        event: "message",
        ...summary,
      });
      if (selfChat) {
        this.emit("self_chat_message", { ...summary, chatId: selfChat.chat },
          selfChat.addresses, selfChat.key);
      }
      if (interactiveReply) {
        this.broadcast({
          event: "interactive_reply",
          ...summary,
          messageId: summary.id,
          optionId: interactiveReply.optionId,
          label: interactiveReply.label,
          originalMessageId: interactiveReply.originalMessageId,
        });
      }
    };
    client.on("message_create", forwardMsg);
    client.on("message", forwardMsg);
    // Phase 2: delivery tracking consumes the whatsapp-web.js `message_ack`
    // event — the same event the webhook bridge receives as `message.ack`
    // (which the bridge excludes from webhook delivery per its strict
    // filtering rules, so the ack is consumed here instead of in the queue).
    client.on("message_ack", (msg, ack) => {
      try {
        this.handleAck(msg, ack);
      } catch (_) {}
    });
    client.on("vote_update", (vote) => {
      try {
        const pollMessageId = vote.parentMessage?.id?._serialized || vote.parentMsgKey?._serialized;
        if (!pollMessageId) return;
        const voter = typeof vote.voter === "string"
          ? vote.voter
          : typeof vote.voter?._serialized === "string"
            ? vote.voter._serialized
            : null;
        this.broadcast({
          event: "poll_vote",
          pollMessageId,
          voter,
          selectedOptions: Array.isArray(vote.selectedOptions) ? vote.selectedOptions : [],
          timestamp: vote.interractedAtTs || null,
        });
      } catch (_) {}
    });
  }

  async start() {
    if (this.sleepNotifier && typeof this.sleepNotifier.start === "function") {
      this.sleepNotifier.start();
    }
    this.controller.start().catch((err) => {
      this.lastError = String(err && err.message ? err.message : err);
      this.state = STATE.ERROR;
      this.broadcast({ event: "error", message: this.lastError });
    });
  }

  handleSuspend() {
    this.state = STATE.CONNECTING;
    this.lastError = "System suspended — waiting for resume…";
    this.broadcast({ event: "sleep", timestamp: Date.now() });
    if (this.controller && typeof this.controller.suspend === "function") {
      this.controller.suspend();
    }
  }

  async handleResume() {
    this.broadcast({ event: "resume", timestamp: Date.now() });
    this.lastError = "System resumed — checking network & recovering…";
    this.broadcast({ event: "state", state: STATE.CONNECTING, reason: "resuming" });
    try {
      if (this.controller && typeof this.controller.resume === "function") {
        await this.controller.resume({
          autoReconnect: this.opts.autoReconnectOnResume !== false,
          networkTimeoutMs: this.opts.networkTimeoutMs ?? 30000,
          dnsLookupFn: this.opts.dnsLookupFn,
        });
      }
      await this.refreshAccountInfo();
    } catch (err) {
      this.state = STATE.ERROR;
      this.lastError = "Resume recovery failed: " + String((err && err.message) || err);
      this.broadcast({ event: "state", state: STATE.ERROR, error: this.lastError });
    }
  }

  async recover() {
    this.state = STATE.CONNECTING;
    this.lastError = "Manual reconnect requested — reconnecting…";
    this.broadcast({ event: "state", state: STATE.CONNECTING, reason: "reconnecting" });
    try {
      if (this.controller && typeof this.controller.recover === "function") {
        await this.controller.recover();
      }
      await this.refreshAccountInfo();
      return { ok: true, state: this.state };
    } catch (err) {
      this.state = STATE.ERROR;
      this.lastError = "Reconnect failed: " + String((err && err.message) || err);
      this.broadcast({ event: "state", state: STATE.ERROR, error: this.lastError });
      throw err;
    }
  }

  async refreshAccountInfo() {
    try {
      const info = await fetchAccountInfo(this.client);
      if (info && this.state !== STATE.LINKING) {
        this.account = info;
        stateStore.update({ account: info, linkedAt: Date.now() });
        this.refreshContactsCache().catch(() => {});
      }
    } catch (err) {
      this.lastError = "Account info fetch failed: " + String((err && err.message) || err);
    }
    return this.account;
  }

  async prepareSelfChat() {
    if (this.state !== STATE.READY) return null;
    const client = this.client;
    const addresses = await this.withClient("prepare self-chat", () => this._selfChat.prepare(client), 10000);
    return this.state === STATE.READY && this.client === client ? addresses : null;
  }

  async refreshContactsCache() {
    if (!this._contactCache) this._contactCache = new ContactCache();
    if (this.client && typeof this.client.getContacts === "function") {
      try {
        const contacts = await this.withClient("getContacts", () => this.client.getContacts(), 10000);
        if (contacts && this._contactCache) {
          this._contactCache.loadContacts(contacts);
        }
      } catch (_) {}
    }
    if (this.client && typeof this.client.getChats === "function") {
      try {
        const chats = await this.withClient("getChats", () => this.client.getChats(), 10000);
        if (chats && this._contactCache) {
          this._contactCache.loadChats(chats);
        }
      } catch (_) {}
    }
  }

  get client() {
    return this.controller.client.client;
  }

  currentQrEvent(now = Date.now()) {
    if (this.state !== STATE.LINKING || !this.latestQr || !this.lastQrAt) return null;
    const expiresAt = this.lastQrAt + QR_WINDOW_MS;
    if (now >= expiresAt || now < this.lastQrAt) return null;
    return { event: "qr", qr: this.latestQr, expiresAt, remainingMs: expiresAt - now };
  }

  // WhatsAppClient filters these events before the controller sees them.
  // Observe the decision before its handler updates latestQr. Never log the code.
  _observeQrDrops() {
    const client = this.client;
    if (!client?.prependListener || this._qrObservers.has(client)) return;
    this._qrObservers.add(client);
    client.prependListener("qr", (qr) => {
      if (client !== this.client) console.info("[daemon] qr obsolete");
      else if (!qr) console.info("[daemon] qr empty");
      else if (qr === this.controller.client.latestQr) console.info("[daemon] qr duplicate");
    });
  }

  async refreshStaleQr() {
    // Only an active admin login stream requests rotations. Multiple open
    // terminals/tabs share this throttle. Never reuse the old value.
    const now = Date.now();
    if (this.state !== STATE.LINKING || this.currentQrEvent(now)) return;
    if (now < this.nextQrRefreshAt || this.qrRefreshing) {
      console.info("[daemon] qr refresh throttled");
      return;
    }
    this.nextQrRefreshAt = now + 10_000;
    const page = this.client?.pupPage;
    if (!page || page.isClosed?.()) {
      console.info("[daemon] qr page unavailable");
      return "recover";
    }
    console.info("[daemon] qr page open");
    this.qrRefreshing = true;
    try {
      // A successful command is not a fresh QR. Allow a full display window
      // for a rotation, then recheck the socket before escalating to recovery.
      const expired = this.qrRefreshStartedAt != null && now - this.qrRefreshStartedAt >= QR_WINDOW_MS;
      const state = await withTimeout(page.evaluate(async (expired) => {
        const state = window.require("WAWebSocketModel").Socket.state;
        if (!["PAIRING", "UNPAIRED", "UNPAIRED_IDLE"].includes(state)) return null;
        if (!expired) await window.require("WAWebCmd").Cmd.refreshQR();
        return state;
      }, expired), 5000);
      if (!["PAIRING", "UNPAIRED", "UNPAIRED_IDLE"].includes(state)) {
        console.info("[daemon] qr refresh skipped for socket state");
        this.qrRefreshStartedAt = null;
        return;
      }
      console.info("[daemon] qr socket", state);
      if (page !== this.client?.pupPage || this.state !== STATE.LINKING || this.currentQrEvent()) return;
      if (expired) {
        console.info("[daemon] qr refresh produced no new code");
        return "recover";
      }
      this.qrRefreshStartedAt ??= now;
    } catch (err) {
      console.info(err?.message === "probe timeout" ? "[daemon] qr evaluation timeout" : "[daemon] qr evaluation threw");
      if (page === this.client?.pupPage && this.state === STATE.LINKING && !this.currentQrEvent()) {
        this.broadcast({ event: "qr_refreshing" });
        return "recover";
      }
    } finally {
      this.qrRefreshing = false;
    }
  }

  // ---- frame-liveness ----

  // The Puppeteer page frame can silently detach (WhatsApp reloads the page
  // under a long-running client). Every injected call then throws
  // "Attempted to use detached Frame". Detect it, restart the client, and
  // surface a friendly reason instead of a raw "r: r".
  isFrameError(err) {
    const msg = String((err && err.message) || err);
    return /detached\s+frame|already\s+disposed|execut.*?destroyed|target.*?closed|node\s+is\s+no\s+longer\s+attached/i.test(
      msg,
    );
  }

  async _checkHeartbeat() {
    if (this.state === STATE.LINKING) {
      return;
    }
    if (this.state === STATE.ERROR) {
      await this.recoverFromFrameFailure("heartbeat_error_recovery");
      return;
    }
    if (this.state !== STATE.READY || !this.client || typeof this.client.getState !== "function") return;
    try {
      await this.withClient("heartbeat", () => this.client.getState());
    } catch (err) {
      // withClient intercepts true frame errors and triggers recoverFromFrameFailure automatically.
    }
  }

  async recoverFromFrameFailure(action) {
    this.state = STATE.CONNECTING;
    this.broadcast({ event: "state", state: STATE.CONNECTING, reason: "reconnecting" });
    this.lastError = `${action} failed because the WhatsApp page reloaded. Reconnecting own session…`;
    this.recoverPromise =
      this.recoverPromise ||
      this.controller.recover().then(
        () => {
          this.recoverPromise = null;
          this.refreshAccountInfo();
        },
        (err) => {
          this.recoverPromise = null;
          this.lastError = "Reconnect failed: " + String((err && err.message) || err);
        },
      );
    return this.recoverPromise;
  }

  async withClient(action, fn, timeoutMs = 25000) {
    try {
      return await withTimeout(fn(), timeoutMs);
    } catch (err) {
      if (this.isFrameError(err)) {
        await this.recoverFromFrameFailure(action);
        return null;
      }
      throw err;
    }
  }

  // ---- actions ----

  // Phase 3 — one session-health event, one shape, on both SSE and
  // webhooks: {event, state, lastError, timestamp, account}.
  _sessionHealthEvent(event) {
    return {
      event,
      state: this.state,
      lastError: this.lastError,
      timestamp: Date.now(),
      account: this.account,
    };
  }

  // Phase 3 — send queue accessors (null queue when queue mode is off).
  queueEnabled() {
    return Boolean(this._sendQueue);
  }

  getScheduleAccount() {
    if (this.state !== STATE.READY) return null;
    const wid = this.client?.info?.wid;
    const raw = wid?._serialized || wid?.$1 || (wid?.user && wid?.server ? `${wid.user}@${wid.server}` : "");
    if (typeof raw !== "string") return null;
    const account = raw.replace(/:\d+(?=@)/, "").replace(/@s\.whatsapp\.net$/, "@c.us");
    const { isContactJid, isLidJid } = require("../ipc/jid");
    return isContactJid(account) || isLidJid(account) ? account : null;
  }

  getQueueConfig() {
    return { ...this._queueConfig };
  }

  getQueueItems({ status = "pending" } = {}) {
    if (!this._sendQueue) return { enabled: false, items: [], count: 0 };
    const items = this._sendQueue.list({ status });
    return { enabled: true, items, count: items.length };
  }

  getQueueItem(queueId) {
    if (!this._sendQueue) return null;
    const item = this._sendQueue.get(queueId);
    return item ? this._sendQueue.view(item) : null;
  }

  cancelQueueItem(queueId) {
    if (!this._sendQueue) {
      return fail("QUEUE_DISABLED", "Queue mode is not enabled. Start the daemon with --queue or WA_QUEUE_ENABLED=1.");
    }
    const result = this._sendQueue.cancel(queueId);
    if (!result.ok) return fail(result.code, result.message);
    return ok({ queueId, status: "cancelled", item: result.item });
  }

  retryFailedQueue() {
    if (!this._sendQueue) {
      return fail("QUEUE_DISABLED", "Queue mode is not enabled. Start the daemon with --queue or WA_QUEUE_ENABLED=1.");
    }
    const result = this._sendQueue.retryFailed();
    return ok({ retried: result.count, queueIds: result.retried });
  }

  // Phase 3 — enqueue a text send. Returns the queued acknowledgement
  // {ok, queued: true, queueId, to, status: "queued", position}, or a
  // failure (DAILY_CAP_REACHED / INVALID_QUOTED_MESSAGE / BAD_REQUEST).
  // A quoted id is validated up front when the session is ready, so a bad
  // quote still fails fast with 400 instead of burning retries in the
  // worker; when the session is down the worker validates at drain time.
  // Phase 7: `options` (buttons/lists emulation) is carried on the queue
  // item untouched; formatting and pending-option registration happen in
  // _sendDirect at drain time, when the messageId is known.
  async _enqueueText({ to, body, quotedMessageId, options, scheduleAccount }) {
    if (!to || !body) {
      return fail("BAD_REQUEST", "`to` and `message` are required");
    }
    if (quotedMessageId && this.state === STATE.READY) {
      const invalid = await this._validateQuotedMessageId(quotedMessageId);
      if (invalid) return invalid;
    }
    const result = this._sendQueue.enqueue({ to, kind: "text", body, quotedMessageId, options, scheduleAccount });
    if (!result.ok) return fail(result.code, result.message);
    return ok({
      queued: true,
      queueId: result.item.queueId,
      to,
      status: "queued",
      position: this._sendQueue.positionOf(result.item.queueId),
    });
  }

  // Phase 3 — enqueue a media send (same acknowledgement shape).
  async _enqueueMedia({ to, media, options = {} }) {
    if (!to || !media) {
      return fail("BAD_REQUEST", "`to` and media are required");
    }
    const result = this._sendQueue.enqueue({ to, kind: "media", media, options });
    if (!result.ok) return fail(result.code, result.message);
    return ok({
      queued: true,
      queueId: result.item.queueId,
      to,
      status: "queued",
      position: this._sendQueue.positionOf(result.item.queueId),
    });
  }

  // Phase 1 quote validation, shared by the direct send path and the
  // queue enqueue path: null when the id quotes fine, a fail() result
  // when it is malformed or unknown (nothing is sent in that case).
  async _validateQuotedMessageId(quotedMessageId) {
    const client = this.client;
    if (!quotedMessageId || !client || typeof client.getMessageById !== "function") return null;
    let quoted = null;
    try {
      quoted = await this._getMessageById(quotedMessageId);
    } catch (err) {
      return fail(
        "INVALID_QUOTED_MESSAGE",
        `Quoted message "${quotedMessageId}" is not a valid message id (${err && err.message ? err.message : err}). No message was sent.`
      );
    }
    if (!quoted) {
      if (this.state !== STATE.READY) {
        return fail("NOT_READY", "WhatsApp page reloaded — reconnecting. Run `wa status` to monitor.");
      }
      return fail(
        "INVALID_QUOTED_MESSAGE",
        `Quoted message "${quotedMessageId}" was not found and cannot be quoted. No message was sent.`
      );
    }
    return null;
  }

  async send({ to, body, quotedMessageId, options, ttl = 60000, scheduleAccount }) {
    if (scheduleAccount && this.getScheduleAccount() !== scheduleAccount) {
      return fail("SCHEDULE_ACCOUNT_CHANGED", "The original WhatsApp account is not connected.");
    }
    // Phase 7: `options` (buttons/lists emulation) is validated here,
    // up front, so a malformed options value fails fast with 400 in
    // both the direct and the queued path — never after queueing.
    let validatedOptions = null;
    if (options !== undefined && options !== null) {
      const { validateOptions } = require("../interactive");
      const checked = validateOptions(options);
      if (!checked.ok) return fail(checked.code, checked.message);
      validatedOptions = checked.options;
    }
    // Phase 3: queue mode enqueues instead of sending immediately.
    if (this._sendQueue) {
      return this._enqueueText({ to, body, quotedMessageId, options: validatedOptions, scheduleAccount });
    }
    return this._sendDirect({ to, body, quotedMessageId, options: validatedOptions, ttl, scheduleAccount });
  }

  // The direct (synchronous) send path: what POST /send did before
  // Phase 3, and what the queue worker calls for each drained item.
  // Phase 7: when validated `options` are present, the numbered text is
  // formatted here and the pending options are registered under the
  // destination chat's JID once the send succeeds, keyed by the
  // returned messageId (so a reply can be matched to this message).
  async _sendDirect({ to, body, quotedMessageId, options, ttl = 60000, scheduleAccount }) {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client || typeof client.sendMessage !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    try {
      // Quote-reply (Phase 1): when quotedMessageId is present it must
      // resolve to a real message first. whatsapp-web.js 1.34.7's injected
      // sendMessage silently sends a PLAIN message when the quoted id is
      // not found (quotedMsgOptions stays {}), so the daemon validates
      // up front and refuses with INVALID_QUOTED_MESSAGE instead.
      // getMessageById throws "Invalid serialized message id specified"
      // for malformed ids; a valid-but-unknown id resolves to null. (If
      // the client had no getMessageById at all the check is skipped —
      // whatsapp-web.js 1.34.7 always provides it.)
      const invalid = await this._validateQuotedMessageId(quotedMessageId);
      if (invalid) return invalid;
      // whatsapp-web.js 1.34.7: sendMessage(chatId, content, { quotedMessageId })
      // sends a quote-reply to the given message id.
      const sendOptions = quotedMessageId ? { quotedMessageId } : undefined;
      // Phase 7: format the numbered emulation text (title + prompt +
      // numbered options + reply hint) before sending. Validated
      // options have the normalised shape {title, kind, items}.
      const hasInteractiveOptions = Boolean(
        options && Array.isArray(options.items) && options.items.length > 0
      );
      const text = hasInteractiveOptions
        ? require("../interactive").formatOptionsMessage({ message: body, options })
        : body;
      if (scheduleAccount && (this.client !== client || this.getScheduleAccount() !== scheduleAccount)) {
        return fail("SCHEDULE_ACCOUNT_CHANGED", "The original WhatsApp account is not connected.");
      }
      const msg = await this.withClient("send", () => client.sendMessage(to, text, sendOptions), ttl);
      if (!msg) return fail("NOT_READY", "WhatsApp page reloaded — reconnecting. Run `wa status` to monitor.");
      // Phase 2: persist outbound delivery state keyed by the returned id.
      const sentId = (msg.id && (msg.id._serialized || msg.id)) || null;
      if (sentId && this._deliveryStore) {
        try {
          this._deliveryStore.recordSent({ messageId: sentId, to });
        } catch (_) {}
      }
      // Phase 7: register the pending options so the next "1"/"2"/label
      // reply in this chat normalises to an interactive_reply event.
      // The key is the chat JID (toJid normalises a bare number to
      // @c.us and leaves a @g.us group id alone); on any resolution
      // failure the raw `to` is used so a send never fails here.
      if (hasInteractiveOptions && sentId && this._interactiveOptions) {
        let chatId = to;
        try {
          chatId = require("../ipc/jid").toJid(to);
        } catch (_) {}
        // TC-14a: register under the target chat plus every alias the
        // reply may arrive under — the canonical @c.us/@lid forms of
        // the same digits, and the remote JID carried in the sent
        // message id (true_<remote>_<hex>), which is the @lid WhatsApp
        // actually routes the conversation under even when `to` was a
        // phone number. Without the sent-id alias, a reply in the
        // @lid chat never finds the entry registered under @c.us.
        const aliases = [];
        try {
          const { canonicalChatKeys } = require("../ipc/jid");
          for (const key of canonicalChatKeys(chatId)) {
            if (key !== chatId) aliases.push(key);
          }
        } catch (_) {}
        const sentRemote = /^true_(.+@(?:c\.us|lid|g\.us))_[0-9A-F]+$/.exec(sentId);
        if (sentRemote && sentRemote[1] !== chatId && !aliases.includes(sentRemote[1])) {
          aliases.push(sentRemote[1]);
        }
        try {
          this._interactiveOptions.register(chatId, {
            items: options.items,
            originalMessageId: sentId,
            aliases,
          });
        } catch (_) {}
      }
      const result = { to, body, quotedMessageId: quotedMessageId || null, messageId: msg.id._serialized, timestamp: Date.now() };
      if (hasInteractiveOptions) {
        result.options = { kind: options.kind, title: options.title, items: options.items };
        result.interactive = true;
      }
      return ok(result);
    } catch (err) {
      return fail("SEND_FAILED", String(err && err.message ? err.message : err));
    }
  }

  // ---- Phase 2: persistent inbound + delivery tracking ----

  // Consume a whatsapp-web.js `message_ack` event (msg, ack). Only ids
  // previously sent through this daemon have a delivery record; acks for
  // anything else (e.g. messages sent from another device) are ignored.
  handleAck(msg, ack) {
    if (!this._deliveryStore) return null;
    const messageId = (msg && msg.id && (msg.id._serialized || msg.id)) || null;
    if (!messageId) return null;
    const at = msg && typeof msg.timestamp === "number" ? msg.timestamp : Math.floor(Date.now() / 1000);
    return this._deliveryStore.recordAck({ messageId, ack, at });
  }

  // Mark a known outbound message failed with an explicit reason.
  // Returns null when the id was never sent through this daemon.
  markDeliveryFailed({ messageId, reason } = {}) {
    if (!this._deliveryStore) return null;
    return this._deliveryStore.recordFailed({ messageId, reason });
  }

  // Replay query over the durable inbound store (timestamp-ascending).
  getStoredMessages({ since, chatId, limit = 50, offset = 0 } = {}) {
    if (!this._messageStore) return { messages: [], total: 0, count: 0, limit, offset };
    return this._messageStore.query({ since, chatId, limit, offset });
  }

  getStoredMessage(messageId) {
    if (!this._messageStore) return null;
    return this._messageStore.get(messageId);
  }

  // Delivery status for an id sent through this daemon, or null.
  getDeliveryStatus(messageId) {
    if (!this._deliveryStore) return null;
    return this._deliveryStore.get(messageId);
  }

  // ---- message actions (Phase 1) ----
  // RESTful routes: POST /messages/:id/react, DELETE /messages/:id/react,
  // POST /messages/:id/edit, DELETE /messages/:id, POST /messages/:id/seen.

  // Resolves a Message object by serialized id, or null when it cannot be
  // found (or the client has no getMessageById). Callers translate null
  // into NOT_FOUND, matching getMediaInfo/downloadMedia.
  async _getMessageById(messageId) {
    const client = this.client;
    if (!client || typeof client.getMessageById !== "function") return null;
    return this.withClient("getMessageById", () => client.getMessageById(messageId));
  }

  _requireMessageClient() {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client || typeof client.getMessageById !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    return null;
  }

  // React to a message. whatsapp-web.js 1.34.7: Message.react(emoji) /
  // Client.sendReaction(messageId, reaction); an empty string removes the
  // reaction. The emoji must be a single emoji, else INVALID_REACTION.
  async reactToMessage({ messageId, emoji }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (typeof emoji !== "string") {
      return fail("BAD_REQUEST", "`emoji` is required (send an empty string to remove the reaction).");
    }
    if (emoji !== "") {
      const { isSingleEmoji } = require("../ipc/emoji");
      if (!isSingleEmoji(emoji)) {
        return fail("INVALID_REACTION", `"${emoji}" is not a single emoji. Send one emoji (e.g. "👍"), or an empty string to remove the reaction.`);
      }
    }
    const gate = this._requireMessageClient();
    if (gate) return gate;
    try {
      const msg = await this._getMessageById(messageId);
      if (!msg) return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      if (typeof msg.react !== "function") {
        return fail("NOT_SUPPORTED", "This client version does not support reactions.");
      }
      await this.withClient("react", () => msg.react(emoji));
      return ok({ messageId, emoji, removed: emoji === "" });
    } catch (err) {
      return fail("REACT_FAILED", String(err && err.message ? err.message : err));
    }
  }

  // Edit a message. whatsapp-web.js 1.34.7: Message.edit(content) returns
  // the edited Message, or null when the message is not editable (only your
  // own text messages can be edited, within WhatsApp's edit window) — the
  // daemon reports that as 409 NOT_SUPPORTED, per the Phase 1 spec.
  async editMessage({ messageId, text }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (typeof text !== "string" || !text.trim()) {
      return fail("BAD_REQUEST", "`text` is required and cannot be empty (1–65,000 characters).");
    }
    if (text.length > 65000) {
      return fail("BAD_REQUEST", "`text` exceeds the 65,000 character limit.");
    }
    const gate = this._requireMessageClient();
    if (gate) return gate;
    try {
      const msg = await this._getMessageById(messageId);
      if (!msg) return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      if (typeof msg.edit !== "function") {
        return fail("NOT_SUPPORTED", "This client version does not support message editing.");
      }
      const edited = await this.withClient("editMessage", () => msg.edit(text));
      if (!edited) {
        return fail(
          "NOT_SUPPORTED",
          "Message cannot be edited (only your own text messages can be edited, within WhatsApp's edit window)."
        );
      }
      return ok({
        messageId,
        text,
        editedMessageId: (edited.id && (edited.id._serialized || edited.id)) || messageId,
        timestamp: Date.now(),
      });
    } catch (err) {
      return fail("EDIT_FAILED", String(err && err.message ? err.message : err));
    }
  }

  // Delete a message. whatsapp-web.js 1.34.7: Message.delete(everyone,
  // clearMedia). Revoke-for-everyone is only attempted for your own
  // messages (fromMe): that is the case the library can always revoke, and
  // the only one the daemon can confirm. Deleting someone else's message
  // always deletes for you only — group-admin revoke of others' messages
  // is not attempted, so deletedForEveryone is never guessed.
  async deleteMessage({ messageId, forEveryone = true }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    const gate = this._requireMessageClient();
    if (gate) return gate;
    try {
      const msg = await this._getMessageById(messageId);
      if (!msg) return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      if (typeof msg.delete !== "function") {
        return fail("NOT_SUPPORTED", "This client version does not support message deletion.");
      }
      const effectiveForEveryone = Boolean(forEveryone) && msg.fromMe === true;
      await this.withClient("deleteMessage", () => msg.delete(effectiveForEveryone));
      return ok({ messageId, deletedForEveryone: effectiveForEveryone });
    } catch (err) {
      return fail("DELETE_FAILED", String(err && err.message ? err.message : err));
    }
  }

  // Mark a SINGLE message seen. NOT POSSIBLE in whatsapp-web.js 1.34.7:
  // the library only exposes chat-level Client.sendSeen(chatId)
  // (window.WWebJS.sendSeen -> WAWebUpdateUnreadChatAction.sendSeen with no
  // per-message parameter). There is no per-message seen API to call, so
  // this method deliberately reports NOT_SUPPORTED instead of faking it —
  // marking the whole chat seen would misrepresent the request. Use
  // POST /chat/seen for the chat-level action.
  async markMessageSeen({ messageId }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    return fail(
      "NOT_SUPPORTED",
      `Marking a single message seen is not supported by whatsapp-web.js ${PINNED_WHATSWEBJS_VERSION} (only chat-level seen exists). Use POST /chat/seen to mark the whole chat read.`
    );
  }

  async sendMedia({ to, media, options = {} }) {
    // Phase 3: queue mode enqueues instead of sending immediately.
    if (this._sendQueue) return this._enqueueMedia({ to, media, options });
    return this._sendMediaDirect({ to, media, options });
  }

  // The direct media send path: what POST /send-media did before Phase 3,
  // and what the queue worker calls for each drained media item.
  async _sendMediaDirect({ to, media, options = {} }) {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client || typeof client.sendMessage !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    try {
      const msg = await this.withClient("sendMedia", () => client.sendMessage(to, media, options), 60000);
      if (!msg) return fail("NOT_READY", "WhatsApp page reloaded — reconnecting. Run `wa status` to monitor.");
      const messageId = (msg.id && (msg.id._serialized || msg.id)) || "(unknown)";
      // Phase 2: persist outbound delivery state keyed by the returned id.
      if (messageId !== "(unknown)" && this._deliveryStore) {
        try {
          this._deliveryStore.recordSent({ messageId, to });
        } catch (_) {}
      }
      return ok({
        to,
        messageId,
        timestamp: Date.now(),
        filename: media && media.filename ? media.filename : null,
        mimetype: media && media.mimetype ? media.mimetype : null,
      });
    } catch (err) {
      return fail("SEND_MEDIA_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async getChats({ limit = 50 } = {}) {
    if (this.state === STATE.READY && this.client?.getChats) {
      try {
        const chatsRaw = await this.withClient("getChats", () => this.client.getChats());
        if (!Array.isArray(chatsRaw)) return [];
        if (this._contactCache) this._contactCache.loadChats(chatsRaw);
        return chatsRaw.slice(0, limit).map((c) => ({
          id: c.id?._serialized || c.id || "",
          name: c.name || c.formattedTitle || "",
          isGroup: !!c.isGroup,
          timestamp: c.timestamp || null,
          unreadCount: c.unreadCount || 0,
          archived: !!c.archived,
          pinned: !!c.pinned,
          isMuted: !!c.isMuted,
          lastMessage: c.lastMessage
            ? messageSummary(c.lastMessage, {
                contactCache: this._contactCache,
                chat: c,
                myNumber: this.account?.number,
              })
            : null,
        }));
      } catch (err) {
        if (this.isFrameError(err)) {
          this.lastError = "getChats failed: WhatsApp page reloaded — reconnecting";
          await this.recoverFromFrameFailure("getChats");
          return [];
        }
        this.lastError = "getChats failed: " + String(err);
      }
    }
    return [];
  }

  async getContacts({ name } = {}) {
    if (this.state === STATE.READY && this.client?.getContacts) {
      try {
        const contacts = await this.withClient("getContacts", () => this.client.getContacts());
        if (!contacts) return [];
        if (this._contactCache) this._contactCache.loadContacts(contacts);
        const all = contacts.map((c) => ({
          id: c.id._serialized,
          name: c.name || c.pushname || "",
          number: c.number || "",
        }));
        if (!name) return all;
        const q = name.toLowerCase();
        return all.filter((c) => (c.name.toLowerCase().includes(q)));
      } catch (err) {
        if (this.isFrameError(err)) {
          this.lastError = "getContacts failed: WhatsApp page reloaded — reconnecting";
          await this.recoverFromFrameFailure("getContacts");
        }
        return [];
      }
    }
    return [];
  }

  async getHistory({ chatId, limit = 50 }) {
    if (this.state !== STATE.READY || !this.client) return [];
    try {
      const chat = await this.withClient("getHistory", () => this.client.getChatById(chatId));
      if (!chat || typeof chat.fetchMessages !== "function") return [];
      if (this._contactCache) this._contactCache.setChat(chat);
      const messages = await chat.fetchMessages({ limit });
      return messages.map((m) =>
        messageSummary(m, {
          contactCache: this._contactCache,
          chat,
          myNumber: this.account?.number,
        })
      );
    } catch (err) {
      if (this.isFrameError(err)) {
        this.lastError = "getHistory failed: WhatsApp page reloaded — reconnecting";
        await this.recoverFromFrameFailure("getHistory");
      }
      return [];
    }
  }

  async markSeen({ chatId }) {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet.");
    const client = this.client;
    if (!client || typeof client.sendSeen !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    try {
      await this.withClient("markSeen", () => client.sendSeen(chatId));
      return ok({ chatId });
    } catch (err) {
      return fail("MARK_SEEN_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async setArchived({ chatId, archived }) {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet.");
    const client = this.client;
    const fn = archived ? client?.archiveChat : client?.unarchiveChat;
    if (!client || typeof fn !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    try {
      await this.withClient("archive", () => fn.call(client, chatId));
      return ok({ chatId, archived });
    } catch (err) {
      return fail("ARCHIVE_FAILED", String(err && err.message ? err.message : err));
    }
  }

  // ---- Phase 6: audio / voice notes ----
  // whatsapp-web.js 1.34.7 supports voice notes natively: sendMessage
  // with { sendAudioAsVoice: true } sets isPtt in the injected media
  // prep, which generates the waveform and sends the audio as a voice
  // message (ptt). The native format is opus in an ogg container
  // (audio/ogg); other audio/* types are handed to WhatsApp Web's media
  // prep, which transcodes when it can and rejects when it cannot — a
  // rejection surfaces here as SEND_AUDIO_FAILED, never as a silent
  // document send. Both paths share the media send machinery (queue
  // mode, delivery tracking) with /send-media: the only difference is
  // the sendAudioAsVoice flag and the caption (voice notes take none).
  async sendAudio({ to, media, options = {} }) {
    if (this._sendQueue) {
      return this._enqueueMedia({
        to,
        media,
        options: { caption: options.caption || undefined, sendAudioAsVoice: false },
      });
    }
    const result = await this._sendMediaDirect({
      to,
      media,
      options: { caption: options.caption || undefined, sendAudioAsVoice: false },
    });
    return result.ok ? { ...result, kind: "audio" } : result;
  }

  async sendVoiceNote({ to, media }) {
    if (this._sendQueue) {
      return this._enqueueMedia({ to, media, options: { sendAudioAsVoice: true } });
    }
    const result = await this._sendMediaDirect({
      to,
      media,
      options: { sendAudioAsVoice: true },
    });
    return result.ok ? { ...result, kind: "voice-note" } : result;
  }

  // ---- Phase 6: groups ----
  // Group data comes from whatsapp-web.js 1.34.7 GroupChat objects
  // (client.getChats() / getChatById()): isGroup, groupMetadata
  // (participants, owner, desc, creation), and the add/remove/promote/
  // demote participant methods. Sending to a group JID (...@g.us) via
  // POST /send already works — sendMessage takes the JID as-is — and is
  // unchanged by this phase.

  // One group as listed: {id, name, participantsCount, timestamp,
  // lastMessage}. participantsCount is null when the client did not
  // hydrate group metadata for that chat.
  _groupSummary(chat) {
    let participants = null;
    try {
      participants = chat.participants || (chat.groupMetadata && chat.groupMetadata.participants) || null;
    } catch {
      // GroupChat.participants is a getter over groupMetadata and can throw
      // while WhatsApp has not hydrated metadata. Keep the summary readable
      // and represent the participant count as unknown.
    }
    return {
      id: (chat.id && (chat.id._serialized || chat.id)) || "",
      name: chat.name || chat.formattedTitle || "",
      participantsCount: Array.isArray(participants) ? participants.length : null,
      timestamp: chat.timestamp || null,
      lastMessage: chat.lastMessage
        ? messageSummary(chat.lastMessage, {
            contactCache: this._contactCache,
            chat,
            myNumber: this.account?.number,
          })
        : null,
    };
  }

  async getGroups({ limit = 50 } = {}) {
    if (this.state !== STATE.READY) {
      return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    }
    if (!this.client || typeof this.client.getChats !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    try {
      const chats = await this.withClient("getGroups", () => this.client.getChats());
      if (!Array.isArray(chats)) {
        return fail("INVALID_GROUPS_RESPONSE", "WhatsApp returned an invalid group list. Check the connection and try again.");
      }
      return chats
        .filter((c) => c.isGroup)
        .slice(0, Math.max(1, Math.min(limit || 50, 200)))
        .map((c) => this._groupSummary(c));
    } catch (err) {
      if (this.isFrameError(err)) {
        this.lastError = "getGroups failed: WhatsApp page reloaded — reconnecting";
        await this.recoverFromFrameFailure("getGroups");
      }
      return fail("GROUPS_UNAVAILABLE", "WhatsApp groups could not be loaded. Check the connection and try again.");
    }
  }

  // Resolve a group chat by id, or return a fail() result. A chat that
  // exists but is not a group is INVALID_GROUP (400); an unknown id is
  // NOT_FOUND (404). The id is used as-is: group ids are
  // "<digits>-<digits>@g.us" and must NOT go through toJid(), which
  // would rewrite them as a @c.us contact JID.
  async _getGroupChat(groupId) {
    if (!groupId) return fail("BAD_REQUEST", "`groupId` is required.");
    if (this.state !== STATE.READY) {
      return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    }
    const client = this.client;
    if (!client || typeof client.getChatById !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    let chat = null;
    try {
      chat = await this.withClient("getGroupById", () => client.getChatById(groupId));
    } catch {
      return fail("GROUPS_UNAVAILABLE", "WhatsApp could not load this group. Check the connection and try again.");
    }
    if (!chat) return fail("NOT_FOUND", `Group with ID "${groupId}" was not found.`);
    if (!chat.isGroup) {
      return fail("INVALID_GROUP", `Chat "${groupId}" exists but is not a group.`);
    }
    return chat;
  }

  async getGroup(groupId) {
    const chat = await this._getGroupChat(groupId);
    if (chat && chat.ok === false) return chat;
    const summary = this._groupSummary(chat);
    const metadata = chat.groupMetadata || {};
    return ok({
      ...summary,
      description: chat.description || metadata.desc || "",
      owner: (metadata.owner && (metadata.owner._serialized || metadata.owner)) || chat.owner || null,
      createdAt: chat.createdAt ? Math.floor(new Date(chat.createdAt).getTime() / 1000) : null,
      isGroup: true,
    });
  }

  async getGroupParticipants(groupId) {
    const chat = await this._getGroupChat(groupId);
    if (chat && chat.ok === false) return chat;
    let participants;
    try {
      participants = chat.participants || (chat.groupMetadata && chat.groupMetadata.participants);
    } catch {
      return fail("GROUP_PARTICIPANTS_UNAVAILABLE", "WhatsApp has not provided this group's participant list. Check again when the group finishes syncing.");
    }
    if (!Array.isArray(participants)) {
      return fail("GROUP_PARTICIPANTS_UNAVAILABLE", "WhatsApp has not provided this group's participant list. Check again when the group finishes syncing.");
    }
    const list = (Array.isArray(participants) ? participants : []).map((p) => {
      const id = (p.id && (p.id._serialized || p.id)) || String(p.id || "");
      const name =
        (this._contactCache && this._contactCache.resolveSenderName
          ? this._contactCache.resolveSenderName(id)
          : null) || null;
      return {
        id,
        name,
        number: id.split("@")[0] || "",
        isAdmin: p.isAdmin === true || p.isSuperAdmin === true,
      };
    });
    return ok({ groupId, count: list.length, participants: list });
  }

  // Shared membership mutation: resolve each number to a contact JID,
  // call the GroupChat method, and return the library's per-participant
  // result verbatim (keyed by JID: {code, message, isInviteV4Sent} for
  // add; the library's own shape for remove/promote/demote).
  async _mutateGroupParticipants(groupId, numbers, method) {
    if (!Array.isArray(numbers) || numbers.length === 0) {
      return fail("BAD_REQUEST", "`numbers` is required and must be a non-empty array of phone numbers (international format, no \"+\").");
    }
    const invalid = numbers.filter((n) => typeof n !== "string" || !n.trim());
    if (invalid.length > 0) {
      return fail("BAD_REQUEST", "`numbers` must be an array of non-empty strings.");
    }
    const chat = await this._getGroupChat(groupId);
    if (chat && chat.ok === false) return chat;
    if (typeof chat[method] !== "function") {
      return fail("NOT_SUPPORTED", `This client version does not support ${method} on groups.`);
    }
    const { toJid } = require("../ipc/jid");
    let jids;
    try {
      jids = numbers.map((n) => toJid(n.trim()));
    } catch (err) {
      return fail("BAD_REQUEST", err && err.message ? err.message : String(err));
    }
    try {
      const results = await this.withClient(method, () => chat[method](jids));
      return ok({ groupId, action: method, results: results ?? null });
    } catch (err) {
      return fail("GROUP_ACTION_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async addGroupParticipants(groupId, numbers) {
    return this._mutateGroupParticipants(groupId, numbers, "addParticipants");
  }

  async removeGroupParticipants(groupId, numbers) {
    return this._mutateGroupParticipants(groupId, numbers, "removeParticipants");
  }

  async promoteGroupParticipants(groupId, numbers) {
    return this._mutateGroupParticipants(groupId, numbers, "promoteParticipants");
  }

  async demoteGroupParticipants(groupId, numbers) {
    return this._mutateGroupParticipants(groupId, numbers, "demoteParticipants");
  }

  // ---- Phase 7: polls, profile, typing ----
  // Polls are NATIVELY supported by whatsapp-web.js 1.34.7: `new Poll(
  // question, options, { allowMultipleAnswers })` passed to
  // client.sendMessage. No NOT_SUPPORTED path is needed for the pinned
  // library version, but the Poll class is required lazily so a build
  // without it reports NOT_SUPPORTED instead of crashing.
  async sendPoll({ to, question, options, allowMultiple = false }) {
    if (!to) return fail("BAD_REQUEST", "`to` is required.");
    if (typeof question !== "string" || !question.trim()) {
      return fail("BAD_REQUEST", "`question` is required and cannot be empty.");
    }
    if (question.trim().length > 255) {
      return fail("BAD_REQUEST", "`question` exceeds the 255 character limit.");
    }
    if (!Array.isArray(options) || options.length < 2 || options.length > 12) {
      return fail("BAD_REQUEST", "`options` must be an array of 2–12 strings.");
    }
    const bad = options.findIndex(
      (o) => typeof o !== "string" || !o.trim() || o.trim().length > 100
    );
    if (bad !== -1) {
      return fail(
        "BAD_REQUEST",
        `\`options[${bad}]\` must be a non-empty string of at most 100 characters.`
      );
    }
    if (allowMultiple !== undefined && typeof allowMultiple !== "boolean") {
      return fail("BAD_REQUEST", "`allowMultiple` must be a boolean when present.");
    }
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client || typeof client.sendMessage !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    let Poll;
    try {
      ({ Poll } = require("whatsapp-web.js"));
    } catch (err) {
      return fail("NOT_SUPPORTED", `Polls are not supported by this whatsapp-web.js build (${err && err.message ? err.message : err}).`);
    }
    if (typeof Poll !== "function") {
      return fail("NOT_SUPPORTED", "Polls are not supported by this whatsapp-web.js build (no Poll class).");
    }
    try {
      const poll = new Poll(question.trim(), options.map((o) => o.trim()), {
        allowMultipleAnswers: allowMultiple === true,
      });
      const msg = await this.withClient("sendPoll", () => client.sendMessage(to, poll), 60000);
      if (!msg) return fail("NOT_READY", "WhatsApp page reloaded — reconnecting. Run `wa status` to monitor.");
      const messageId = (msg.id && (msg.id._serialized || msg.id)) || null;
      if (messageId && this._deliveryStore) {
        try {
          this._deliveryStore.recordSent({ messageId, to });
        } catch (_) {}
      }
      // Keep the WhatsApp Web conversation active so vote updates can be
      // observed by the linked-device session. This is best-effort: opening
      // the chat must never turn a successfully sent poll into a failure.
      try {
        await this.openChatWindow(to);
      } catch (_) {}
      return ok({
        to,
        messageId,
        timestamp: Date.now(),
        question: question.trim(),
        options: options.map((o) => o.trim()),
        allowMultiple: allowMultiple === true,
      });
    } catch (err) {
      return fail("SEND_POLL_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async openChatWindow(chatId) {
    if (typeof chatId !== "string" || !chatId.trim()) {
      return fail("BAD_REQUEST", "A chat ID is required.");
    }
    if (this.state !== STATE.READY || !this.client) {
      return fail("NOT_READY", "WhatsApp is not ready.");
    }
    const client = this.client;
    if (typeof client.interface?.openChatWindow !== "function") {
      return fail("NOT_SUPPORTED", "This WhatsApp client cannot open a chat window.");
    }
    try {
      const opened = await this.withClient("openChatWindow", () => client.interface.openChatWindow(chatId), 10000);
      if (opened === null) return fail("OPEN_CHAT_FAILED", "WhatsApp could not open that chat.");
      return ok({ opened: true });
    } catch (_) {
      return fail("OPEN_CHAT_FAILED", "WhatsApp could not open that chat.");
    }
  }

  // Profile: GET reads the linked account's own number, display name
  // (pushname) and about (status message); POST updates the name
  // (Client.setDisplayName) and/or about (Client.setStatus) — both
  // natively supported by whatsapp-web.js 1.34.7. The about text comes
  // from the account's own Contact (Contact.getAbout); when WhatsApp
  // does not return it (privacy / not hydrated) it is null, not an
  // error. WhatsApp caps the about/status text at 139 characters.
  async getProfile() {
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client) {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    const number =
      (this.account && this.account.number) ||
      (client.info && client.info.wid && client.info.wid.user) ||
      null;
    const name =
      (this.account && this.account.pushname) ||
      (client.info && (client.info.pushname || client.info.name)) ||
      null;
    let about = null;
    const meJid =
      number
        ? `${number}@c.us`
        : (client.info && client.info.wid && client.info.wid._serialized) || null;
    if (meJid && typeof client.getContactById === "function") {
      try {
        const contact = await this.withClient("getProfileContact", () =>
          client.getContactById(meJid)
        );
        if (contact && typeof contact.getAbout === "function") {
          const value = await this.withClient("getProfileAbout", () => contact.getAbout());
          if (typeof value === "string") about = value;
        }
      } catch (_) {
        about = null;
      }
    }
    return ok({ number, name, about });
  }

  async updateProfile({ name, about }) {
    if (name === undefined && about === undefined) {
      return fail("BAD_REQUEST", "Provide `name` and/or `about` to update.");
    }
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 100)) {
      return fail("BAD_REQUEST", "`name` must be a non-empty string of at most 100 characters.");
    }
    if (about !== undefined && (typeof about !== "string" || about.length > 139)) {
      return fail("BAD_REQUEST", "`about` must be a string of at most 139 characters.");
    }
    if (this.state !== STATE.READY) return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    const client = this.client;
    if (!client) {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    // TC-13: name and about are attempted independently and reported
    // per-field. A refused name must not short-circuit the about
    // update (and vice versa). The result carries `results: { name?,
    // about? }` with { ok, code?, message? } per field; `ok` is true
    // only when every requested field succeeded, and `error` is the
    // first failure (for callers that only read error.code).
    const current = await this.getProfile();
    if (!current.ok) return current;
    const results = {};
    if (name !== undefined) {
      if (typeof client.setDisplayName !== "function") {
        results.name = {
          ok: false,
          code: "NOT_SUPPORTED",
          message: "This client version does not support changing the display name.",
        };
      } else {
        try {
          const couldSet = await this.withClient("setDisplayName", () =>
            client.setDisplayName(name.trim())
          );
          // whatsapp-web.js 1.34.7 setDisplayName returns false when
          // the connection cannot set the pushname
          // (Conn.canSetMyPushname) — a linked-device session cannot
          // change the pushname; change it on the phone itself.
          if (couldSet === false) {
            results.name = {
              ok: false,
              code: "NOT_SUPPORTED",
              message:
                "WhatsApp refused the display-name change for this session (the connection cannot set the pushname right now). Change the pushname on the phone itself, not via WhatsApp Web.",
            };
          } else {
            results.name = { ok: true };
            current.name = name.trim();
            if (this.account) this.account.pushname = name.trim();
          }
        } catch (err) {
          results.name = {
            ok: false,
            code: "PROFILE_UPDATE_FAILED",
            message: String(err && err.message ? err.message : err),
          };
        }
      }
    }
    if (about !== undefined) {
      if (typeof client.setStatus !== "function") {
        results.about = {
          ok: false,
          code: "NOT_SUPPORTED",
          message: "This client version does not support changing the about/status text.",
        };
      } else {
        try {
          await this.withClient("setProfileStatus", () => client.setStatus(about));
          results.about = { ok: true };
          current.about = about;
        } catch (err) {
          const message = String(err && err.message ? err.message : err);
          // TC-13 live: "window.require(...).setMyStatus is not a
          // function" — WhatsApp Web no longer exposes changing the
          // about/status text in the current web build. Report that
          // honestly as NOT_SUPPORTED (like per-message seen), not as
          // a generic PROFILE_UPDATE_FAILED.
          if (/setMyStatus is not a function/i.test(message) || /is not a function/i.test(message)) {
            results.about = {
              ok: false,
              code: "NOT_SUPPORTED",
              message:
                "WhatsApp Web no longer exposes changing the about/status text in the current web build (setMyStatus is not a function). Change the about text on the phone itself.",
            };
          } else {
            results.about = { ok: false, code: "PROFILE_UPDATE_FAILED", message };
          }
        }
      }
    }
    const failed = [results.name, results.about].find((r) => r && !r.ok);
    if (failed) {
      // Per-field results at top level (fail() would nest them inside
      // error); error.code is the first failure for simple callers.
      return {
        ok: false,
        error: { code: failed.code, message: failed.message },
        number: current.number,
        name: current.name,
        about: current.about,
        results,
      };
    }
    return ok({ number: current.number, name: current.name, about: current.about, results });
  }

  // Typing / recording state: natively supported by whatsapp-web.js
  // 1.34.7 on Chat objects (sendStateTyping / sendStateRecording /
  // clearState). Each state lasts ~25 seconds on WhatsApp's side unless
  // cleared sooner; `typing: false` clears it immediately. When the
  // chat does not expose the method (older client), the call is a
  // no-op that still answers 200 with the state false — never a 409 —
  // per the Phase 7 spec.
  async _getChatForState(chatId) {
    if (!chatId) return fail("BAD_REQUEST", "`chatId` is required.");
    if (this.state !== STATE.READY) {
      return fail("NOT_READY", "wa daemon is not ready yet. Wait for sync or run `wa status`.");
    }
    const client = this.client;
    if (!client || typeof client.getChatById !== "function") {
      return fail("NO_CLIENT", "Daemon has no active client (" + this.state + ").");
    }
    let chat = null;
    try {
      chat = await this.withClient("getChatForState", () => client.getChatById(chatId));
    } catch (err) {
      return fail("NOT_FOUND", `Chat with ID "${chatId}" was not found (${err && err.message ? err.message : err}).`);
    }
    if (!chat) return fail("NOT_FOUND", `Chat with ID "${chatId}" was not found.`);
    return chat;
  }

  async setTyping({ chatId, typing }) {
    if (typeof typing !== "boolean") {
      return fail("BAD_REQUEST", "`typing` is required and must be true or false.");
    }
    const chat = await this._getChatForState(chatId);
    if (chat && chat.ok === false) return chat;
    try {
      if (typing) {
        if (typeof chat.sendStateTyping !== "function") {
          return ok({ chatId, typing: false, supported: false });
        }
        await this.withClient("sendStateTyping", () => chat.sendStateTyping());
        return ok({ chatId, typing: true });
      }
      if (typeof chat.clearState !== "function") {
        return ok({ chatId, typing: false, supported: false });
      }
      await this.withClient("clearChatState", () => chat.clearState());
      return ok({ chatId, typing: false });
    } catch (err) {
      return fail("TYPING_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async setRecording({ chatId }) {
    const chat = await this._getChatForState(chatId);
    if (chat && chat.ok === false) return chat;
    try {
      if (typeof chat.sendStateRecording !== "function") {
        return ok({ chatId, recording: false, supported: false });
      }
      await this.withClient("sendStateRecording", () => chat.sendStateRecording());
      return ok({ chatId, recording: true });
    } catch (err) {
      return fail("RECORDING_FAILED", String(err && err.message ? err.message : err));
    }
  }

  async getMediaInfo({ messageId }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (this.state !== STATE.READY) return fail("NOT_READY", "WhatsApp daemon is not ready yet.");

    const { findCachedMedia, extractMediaInfo } = require("../media/store");
    const cached = findCachedMedia(messageId);
    if (cached) {
      return ok({
        media: {
          messageId,
          chatId: cached.chatId || null,
          from: cached.sender || null,
          type: cached.mimetype && cached.mimetype.startsWith("image/") ? "image" : "document",
          mimetype: cached.mimetype,
          filename: cached.filename,
          filesize: cached.size,
          caption: cached.caption || "",
          timestamp: cached.timestamp || null,
          downloaded: true,
          filePath: cached.filePath,
        },
      });
    }

    try {
      const msg = await this.withClient("getMessageById", () => this.client.getMessageById(messageId));
      if (!msg) {
        return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      }
      if (!msg.hasMedia) {
        return fail("NO_MEDIA", `Message "${messageId}" does not contain media.`);
      }
      return ok({ media: extractMediaInfo(msg) });
    } catch (err) {
      return fail("MEDIA_INFO_FAILED", err.message || String(err));
    }
  }

  async downloadMedia({ messageId, outputDir, filename }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (this.state !== STATE.READY) return fail("NOT_READY", "WhatsApp daemon is not ready yet.");

    const { findCachedMedia, saveIncomingMedia } = require("../media/store");
    const existing = findCachedMedia(messageId, outputDir, { purgeCorrupt: true });
    if (existing && (!filename || existing.filename === filename)) {
      return ok({
        messageId,
        filePath: existing.filePath,
        filename: existing.filename,
        mimetype: existing.mimetype,
        size: existing.size,
        sha256: existing.sha256 || null,
        caption: existing.caption || "",
        cached: true,
      });
    }

    try {
      const msg = await this.withClient("getMessageById", () => this.client.getMessageById(messageId));
      if (!msg) {
        return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      }
      if (!msg.hasMedia) {
        return fail("NO_MEDIA", `Message "${messageId}" does not contain media.`);
      }

      if (typeof msg.downloadMedia !== "function") {
        return fail("NOT_SUPPORTED", "Client message does not support downloadMedia.");
      }

      if (this.client.interface && typeof this.client.interface.openChatWindow === "function") {
        try {
          const chatId = (msg.id && msg.id.remote) || msg.from;
          if (chatId) await this.client.interface.openChatWindow(chatId);
        } catch (_) {}
      }

      const media = await this.withClient("downloadMedia", () => msg.downloadMedia(), 60000);
      if (!media || !media.data) {
        return fail("MEDIA_EXPIRED", "Media is expired, unavailable, or failed to download from WhatsApp.");
      }

      const saved = saveIncomingMedia(messageId, media, {
        outputDir,
        overrideFilename: filename,
        caption: msg.body || "",
        sender: msg.from,
        timestamp: msg.timestamp,
        chatId: (msg.id && msg.id.remote) || msg.from,
      });

      return ok(saved);
    } catch (err) {
      return fail("DOWNLOAD_FAILED", err.message || String(err));
    }
  }

  async getPollVotes({ messageId }) {
    if (!messageId) return fail("BAD_REQUEST", "`messageId` is required.");
    if (this.state !== STATE.READY || !this.client) return fail("NOT_READY", "WhatsApp daemon is not ready yet.");
    try {
      const message = await this.withClient("getMessageById", () => this.client.getMessageById(messageId));
      if (!message) return fail("NOT_FOUND", `Message with ID "${messageId}" was not found.`);
      if (message.type !== "poll_creation" || typeof message.getPollVotes !== "function") {
        return fail("NOT_SUPPORTED", "This message is not a poll or this WhatsApp client cannot read poll votes.");
      }
      const votes = await this.withClient("getPollVotes", () => message.getPollVotes(), 30000);
      return ok({
        pollMessageId: messageId,
        votes: votes.map((vote) => ({
          voter: vote.voter || null,
          selectedOptions: Array.isArray(vote.selectedOptions) ? vote.selectedOptions : [],
          timestamp: vote.interractedAtTs || null,
        })),
      });
    } catch (err) {
      return fail("POLL_VOTES_FAILED", err.message || String(err));
    }
  }

  async getRecentMedia({ chatId, type = "all", limit = 20, sinceTimestamp } = {}) {
    if (this.state !== STATE.READY || !this.client) return [];

    const { extractMediaInfo } = require("../media/store");
    const targetLimit = Math.max(1, Math.min(limit || 20, 100));

    const matchesType = (itemType, mimeType) => {
      if (!type || type === "all") return true;
      if (type === "image") {
        return itemType === "image" || (mimeType && mimeType.startsWith("image/"));
      }
      if (type === "document") {
        return itemType === "document" || (mimeType && !mimeType.startsWith("image/"));
      }
      return itemType === type;
    };

    const matchesTimestamp = (ts) => {
      if (!sinceTimestamp) return true;
      const t = ts > 1e11 ? Math.floor(ts / 1000) : ts;
      const s = sinceTimestamp > 1e11 ? Math.floor(sinceTimestamp / 1000) : sinceTimestamp;
      return t >= s;
    };

    const mediaList = [];
    const seenIds = new Set();

    if (chatId) {
      try {
        const { toJid } = require("../ipc/jid");
        const resolvedJid = toJid(chatId);
        const chat = await this.withClient("getChatById", () => this.client.getChatById(resolvedJid));
        if (chat && typeof chat.fetchMessages === "function") {
          const messages = await chat.fetchMessages({ limit: Math.max(50, targetLimit * 2) });
          for (const m of messages) {
            if (!m.hasMedia) continue;
            const mid = m.id && (m.id._serialized || m.id);
            if (!mid || seenIds.has(mid)) continue;
            if (!matchesType(m.type, m.mimetype)) continue;
            if (!matchesTimestamp(m.timestamp)) continue;
            seenIds.add(mid);
            mediaList.push(extractMediaInfo(m));
          }
        }
      } catch (_) {}
    } else {
      try {
        const chats = await this.withClient("getChats", () => this.client.getChats());
        const recentChats = (chats || []).slice(0, 15);
        for (const chat of recentChats) {
          if (mediaList.length >= targetLimit * 2) break;
          if (chat && typeof chat.fetchMessages === "function") {
            try {
              const msgs = await chat.fetchMessages({ limit: 25 });
              for (const m of msgs) {
                if (!m.hasMedia) continue;
                const mid = m.id && (m.id._serialized || m.id);
                if (!mid || seenIds.has(mid)) continue;
                if (!matchesType(m.type, m.mimetype)) continue;
                if (!matchesTimestamp(m.timestamp)) continue;
                seenIds.add(mid);
                mediaList.push(extractMediaInfo(m));
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    }

    mediaList.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return mediaList.slice(0, targetLimit);
  }

  async getMediaStats({ customDir } = {}) {
    const { getMediaStorageStats } = require("../media/store");
    try {
      const stats = getMediaStorageStats(customDir);
      return ok({ stats });
    } catch (err) {
      return fail("MEDIA_STATS_FAILED", err.message || String(err));
    }
  }

  async cleanMedia({ olderThanDays, maxStorageMb, dryRun, apply, customDir } = {}) {
    const { cleanMediaStorage } = require("../media/store");
    try {
      const result = cleanMediaStorage({
        olderThanDays,
        maxStorageMb,
        dryRun,
        apply,
        customDir,
      });
      return ok({ result });
    } catch (err) {
      return fail("MEDIA_CLEAN_FAILED", err.message || String(err));
    }
  }

  async search(options = {}) {
    const { searchWhatsApp } = require("../search");
    try {
      const result = await searchWhatsApp(options, {
        service: this,
        contactCache: this._contactCache,
      });
      return result;
    } catch (err) {
      return fail("SEARCH_FAILED", err.message || String(err));
    }
  }

  subscribe(cb) {
    this._subscribers.add(cb);
    return () => this._subscribers.delete(cb);
  }

  broadcast(event) {
    for (const cb of this._subscribers.values()) {
      try {
        cb(event);
      } catch (_) {}
    }
  }

  stop() {
    if (this._sendQueue && typeof this._sendQueue.stop === "function") {
      this._sendQueue.stop();
    }
    if (this.sleepNotifier && typeof this.sleepNotifier.stop === "function") {
      this.sleepNotifier.stop();
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this.controller && typeof this.controller.stop === "function") {
      this.controller.stop();
    }
  }
}

module.exports = { WhatsAppService };
