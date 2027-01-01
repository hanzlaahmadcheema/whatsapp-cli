"use strict";

// Phase 3 — send queue with pacing / anti-ban + daily cap.
//
// When queue mode is enabled (WA_QUEUE_ENABLED=1 or --queue, default OFF),
// POST /send and POST /send-media enqueue instead of sending immediately
// and a single worker drains the queue in order, one recipient at a time:
//   * at least WA_SEND_DELAY_MS (+ random 0..WA_SEND_JITTER_MS) between sends
//   * at least WA_PER_CONTACT_COOLDOWN_MS between two sends to the same contact
//   * at most WA_DAILY_CAP successful sends per UTC day (0 = unlimited);
//     enqueueing past the cap returns 429 DAILY_CAP_REACHED
// Failed sends retry with exponential backoff (max 3 attempts, then failed
// with the reason kept on the queue item).
//
// The queue is in-memory only: queued items do not survive a daemon
// restart. Delivery tracking (Phase 2) still applies to every message the
// worker actually sends, because the worker calls the same direct send path.
//
// Timers are injectable (setTimeoutFn / clearTimeoutFn / nowFn / randomFn)
// so tests can drive the worker with a fake clock.

const DEFAULTS = Object.freeze({
  enabled: false,
  delayMs: 2000,
  jitterMs: 1000,
  perContactCooldownMs: 30000,
  dailyCap: 0,
  maxAttempts: 3,
});

function parseBoolFlag(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  throw new Error(`Invalid boolean "${value}": expected 1/0, true/false, yes/no or on/off.`);
}

function parseNonNegativeInt(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${name} "${value}": expected a non-negative integer.`);
  }
  return n;
}

// Resolve the queue configuration.
// Precedence: explicit flags > environment variables > defaults.
function resolveQueueConfig({ flags = {}, env = process.env } = {}) {
  const enabled = parseBoolFlag(
    flags.queue !== undefined && flags.queue !== null ? flags.queue : env.WA_QUEUE_ENABLED,
    DEFAULTS.enabled
  );
  const delayMs = parseNonNegativeInt(
    flags["send-delay-ms"] !== undefined && flags["send-delay-ms"] !== null
      ? flags["send-delay-ms"]
      : env.WA_SEND_DELAY_MS,
    DEFAULTS.delayMs,
    "WA_SEND_DELAY_MS"
  );
  const jitterMs = parseNonNegativeInt(
    flags["send-jitter-ms"] !== undefined && flags["send-jitter-ms"] !== null
      ? flags["send-jitter-ms"]
      : env.WA_SEND_JITTER_MS,
    DEFAULTS.jitterMs,
    "WA_SEND_JITTER_MS"
  );
  const perContactCooldownMs = parseNonNegativeInt(
    flags["per-contact-cooldown-ms"] !== undefined && flags["per-contact-cooldown-ms"] !== null
      ? flags["per-contact-cooldown-ms"]
      : env.WA_PER_CONTACT_COOLDOWN_MS,
    DEFAULTS.perContactCooldownMs,
    "WA_PER_CONTACT_COOLDOWN_MS"
  );
  const dailyCap = parseNonNegativeInt(
    flags["daily-cap"] !== undefined && flags["daily-cap"] !== null
      ? flags["daily-cap"]
      : env.WA_DAILY_CAP,
    DEFAULTS.dailyCap,
    "WA_DAILY_CAP"
  );
  return { enabled, delayMs, jitterMs, perContactCooldownMs, dailyCap, maxAttempts: DEFAULTS.maxAttempts };
}

// UTC calendar day ("YYYY-MM-DD") for a millisecond timestamp.
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

let _nextId = 0;

class SendQueue {
  constructor({
    config = {},
    sendFn,
    isReady = () => true,
    onSent = null,
    onFailed = null,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    nowFn = Date.now,
    randomFn = Math.random,
    idGenerator = null,
  } = {}) {
    if (typeof sendFn !== "function") {
      throw new Error("SendQueue requires a sendFn(item) that performs one send.");
    }
    this.config = { ...DEFAULTS, ...config };
    this.sendFn = sendFn;
    this.isReady = isReady;
    this.onSent = onSent;
    this.onFailed = onFailed;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._now = nowFn;
    this._random = randomFn;
    this._idGenerator =
      idGenerator ||
      (() => {
        _nextId += 1;
        return `q-${Date.now().toString(36)}-${_nextId}`;
      });
    this.items = [];
    this._timer = null;
    this._dispatching = false;
    this._lastSentAt = null; // ms timestamp of the last successful send
    this._lastSentByContact = new Map(); // to -> ms timestamp
    this._sentToday = 0;
    this._sentDay = utcDay(this._now());
    this._stopped = false;
  }

  get enabled() {
    return Boolean(this.config.enabled);
  }

  // Number of successful sends in the current UTC day (resets at midnight).
  get sentToday() {
    this._rolloverDay();
    return this._sentToday;
  }

  get size() {
    return this.items.length;
  }

  get pendingCount() {
    return this.items.filter((i) => i.status === "queued" || i.status === "processing").length;
  }

  _rolloverDay() {
    const day = utcDay(this._now());
    if (day !== this._sentDay) {
      this._sentDay = day;
      this._sentToday = 0;
    }
  }

  capReached() {
    this._rolloverDay();
    return this.config.dailyCap > 0 && this._sentToday >= this.config.dailyCap;
  }

  // Enqueue one send. Returns { ok: true, item } or
  // { ok: false, code: "DAILY_CAP_REACHED", message } when the daily cap
  // is already reached — nothing is queued in that case.
  enqueue({ to, kind = "text", body = null, quotedMessageId = null, media = null, options = {}, scheduleAccount } = {}) {
    if (!to) return { ok: false, code: "BAD_REQUEST", message: "`to` is required." };
    if (this.capReached()) {
      return {
        ok: false,
        code: "DAILY_CAP_REACHED",
        message:
          `Daily send cap of ${this.config.dailyCap} reached. ` +
          "No more messages will be queued or sent until tomorrow (UTC).",
      };
    }
    const now = this._now();
    const item = {
      queueId: this._idGenerator(),
      to,
      kind,
      body,
      quotedMessageId: quotedMessageId || null,
      media,
      options,
      ...(scheduleAccount ? { scheduleAccount } : {}),
      status: "queued",
      queuedAt: now,
      attempts: 0,
      lastError: null,
      nextAttemptAt: null,
      sentAt: null,
      messageId: null,
    };
    this.items.push(item);
    this._schedule();
    return { ok: true, item };
  }

  // Public view of one item (media payloads are summarised, never dumped).
  view(item) {
    if (!item) return null;
    return {
      queueId: item.queueId,
      to: item.to,
      kind: item.kind,
      status: item.status,
      queuedAt: item.queuedAt,
      attempts: item.attempts,
      lastError: item.lastError,
      nextAttemptAt: item.nextAttemptAt,
      sentAt: item.sentAt,
      messageId: item.messageId,
      position: this.positionOf(item.queueId),
    };
  }

  // 1-based position among pending (queued/processing) items, or null when
  // the item is no longer pending.
  positionOf(queueId) {
    const pending = this.items.filter((i) => i.status === "queued" || i.status === "processing");
    const idx = pending.findIndex((i) => i.queueId === queueId);
    return idx === -1 ? null : idx + 1;
  }

  // Pending (queued/processing) items by default; status=all lists
  // everything, status=failed lists only failed items.
  list({ status = "pending" } = {}) {
    let items = this.items;
    if (status === "pending") {
      items = items.filter((i) => i.status === "queued" || i.status === "processing");
    } else if (status === "failed") {
      items = items.filter((i) => i.status === "failed");
    } else if (status !== "all") {
      items = items.filter((i) => i.status === status);
    }
    return items.map((i) => this.view(i));
  }

  get(queueId) {
    return this.items.find((i) => i.queueId === queueId) || null;
  }

  // Cancel a queued item. Processing items are mid-flight and cannot be
  // cancelled; finished items are already done.
  cancel(queueId) {
    const item = this.get(queueId);
    if (!item) return { ok: false, code: "NOT_FOUND", message: `No queued message with id "${queueId}".` };
    if (item.status !== "queued") {
      return {
        ok: false,
        code: "NOT_CANCELLABLE",
        message: `Queued message "${queueId}" is ${item.status} and cannot be cancelled.`,
      };
    }
    item.status = "cancelled";
    this._schedule();
    return { ok: true, item: this.view(item) };
  }

  // Reset every failed item to queued (attempts back to 0) and resume the
  // worker. Returns the retried queue ids.
  retryFailed() {
    const now = this._now();
    const retried = [];
    for (const item of this.items) {
      if (item.status === "failed" && !item.scheduleAccount) {
        item.status = "queued";
        item.attempts = 0;
        item.lastError = null;
        item.nextAttemptAt = null;
        item.queuedAt = now;
        retried.push(item.queueId);
      }
    }
    if (retried.length > 0) this._schedule();
    return { ok: true, retried, count: retried.length };
  }

  stop() {
    this._stopped = true;
    if (this._timer !== null) {
      try {
        this._clearTimeout(this._timer);
      } catch (_) {}
      this._timer = null;
    }
  }

  // ---- worker ----

  _setTimer(ms, fn) {
    if (this._timer !== null) {
      try {
        this._clearTimeout(this._timer);
      } catch (_) {}
    }
    this._timer = this._setTimeout(() => {
      this._timer = null;
      fn();
    }, ms);
    // A real timer must not keep the process alive on its own; fake
    // timers in tests have no unref.
    if (this._timer && typeof this._timer.unref === "function") {
      try {
        this._timer.unref();
      } catch (_) {}
    }
  }

  _head() {
    return this.items.find((i) => i.status === "queued") || null;
  }

  // Milliseconds to wait before the head item may be sent: the longest of
  // the global delay (+ jitter), the per-contact cooldown, and any retry
  // backoff still pending for that item. 0 when it may go now.
  _waitFor(item, now) {
    let wait = 0;
    if (this._lastSentAt !== null) {
      const elapsed = now - this._lastSentAt;
      const delay = this.config.delayMs + Math.floor(this._random() * this.config.jitterMs);
      wait = Math.max(wait, delay - elapsed);
    }
    const lastForContact = this._lastSentByContact.get(item.to);
    if (lastForContact !== undefined) {
      wait = Math.max(wait, this.config.perContactCooldownMs - (now - lastForContact));
    }
    if (item.nextAttemptAt !== null) {
      wait = Math.max(wait, item.nextAttemptAt - now);
    }
    return Math.max(0, wait);
  }

  _schedule() {
    if (this._stopped || this._dispatching || this._timer !== null) return;
    const head = this._head();
    if (!head) return;
    if (this.capReached()) {
      // Resume at the next UTC midnight, when the cap resets.
      const now = this._now();
      const nextMidnight = Date.parse(`${utcDay(now)}T00:00:00.000Z`) + 86400000;
      this._setTimer(Math.max(1000, nextMidnight - now), () => this._schedule());
      return;
    }
    if (!this.isReady()) {
      // Do not burn attempts while the session is down: poll until ready.
      this._setTimer(Math.max(1000, this.config.delayMs), () => this._schedule());
      return;
    }
    const wait = this._waitFor(head, this._now());
    if (wait > 0) {
      this._setTimer(wait, () => this._schedule());
      return;
    }
    // Dispatch asynchronously so enqueue() never runs a send inline.
    this._setTimer(0, () => this._dispatch());
  }

  async _dispatch() {
    if (this._stopped || this._dispatching) return;
    const item = this._head();
    if (!item) return;
    if (this.capReached()) {
      this._schedule();
      return;
    }
    if (!this.isReady()) {
      this._schedule();
      return;
    }
    this._dispatching = true;
    item.status = "processing";
    item.attempts += 1;
    item.nextAttemptAt = null;
    const now = this._now();
    try {
      const result = await this.sendFn(item);
      if (result && result.ok) {
        item.status = "sent";
        item.sentAt = this._now();
        item.messageId = result.messageId || null;
        item.lastError = null;
        this._lastSentAt = item.sentAt;
        this._lastSentByContact.set(item.to, item.sentAt);
        this._rolloverDay();
        this._sentToday += 1;
        if (this.onSent) {
          try {
            this.onSent(item, result);
          } catch (_) {}
        }
      } else {
        this._failAttempt(item, (result && result.error && result.error.message) || "Send failed");
      }
    } catch (err) {
      this._failAttempt(item, String((err && err.message) || err));
    } finally {
      this._dispatching = false;
      this._schedule();
    }
  }

  // One failed attempt: retry with exponential backoff (base = send delay)
  // until maxAttempts, then failed with the reason kept on the item.
  _failAttempt(item, reason) {
    item.lastError = reason;
    // A scheduled send may have reached WhatsApp before an error came back.
    if (item.scheduleAccount || item.attempts >= this.config.maxAttempts) {
      item.status = "failed";
      item.nextAttemptAt = null;
      if (this.onFailed) {
        try {
          this.onFailed(item);
        } catch (_) {}
      }
    } else {
      item.status = "queued";
      const backoff = this.config.delayMs * 2 ** (item.attempts - 1);
      item.nextAttemptAt = this._now() + backoff;
    }
  }
}

module.exports = { DEFAULTS, resolveQueueConfig, parseBoolFlag, SendQueue, utcDay };
