"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const { resolveQueueConfig, SendQueue } = require("../../src/daemon/send-queue");
const { parseArgs: parseDaemonArgs } = require("../../src/daemon/index");
const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const { isEventEligible, WebhookBridge } = require("../../src/webhook/ingestion");

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-phase3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- a fake clock: manual setTimeout / Date.now / Math.random ----

class FakeTimers {
  constructor({ randomValue = 0.5 } = {}) {
    this.now = 1_000_000;
    this.timers = new Map();
    this.nextId = 1;
    this.randomValue = randomValue;
  }

  nowFn = () => this.now;

  setTimeout = (fn, ms) => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { fn, due: this.now + Math.max(0, ms || 0) });
    return id;
  };

  clearTimeout = (id) => {
    this.timers.delete(id);
  };

  randomFn = () => this.randomValue;

  // Advance the clock, firing every timer due by the target time in due
  // order, and flushing the microtask queue after each one so async
  // dispatches settle before the next timer fires.
  async advance(ms) {
    const target = this.now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (!next || timer.due < next.due)) {
          next = { id, ...timer };
        }
      }
      if (!next) break;
      this.now = next.due;
      this.timers.delete(next.id);
      await next.fn();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.now = target;
  }
}

function queueWithTimers(t, config, sendFn, opts = {}) {
  const timers = new FakeTimers({ randomValue: opts.randomValue ?? 0.5 });
  const queue = new SendQueue({
    config: { enabled: true, ...config },
    sendFn,
    isReady: opts.isReady || (() => true),
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
    nowFn: timers.nowFn,
    randomFn: timers.randomFn,
  });
  t.after(() => queue.stop());
  return { queue, timers };
}

// ---- config resolution ----

test("resolveQueueConfig defaults: off, 2000ms delay, 1000ms jitter, 30s cooldown, no cap", () => {
  assert.deepEqual(resolveQueueConfig({ env: {} }), {
    enabled: false,
    delayMs: 2000,
    jitterMs: 1000,
    perContactCooldownMs: 30000,
    dailyCap: 0,
    maxAttempts: 3,
  });
});

test("resolveQueueConfig reads env vars and flags (flags win)", () => {
  const fromEnv = resolveQueueConfig({
    env: {
      WA_QUEUE_ENABLED: "1",
      WA_SEND_DELAY_MS: "5000",
      WA_SEND_JITTER_MS: "250",
      WA_PER_CONTACT_COOLDOWN_MS: "60000",
      WA_DAILY_CAP: "10",
    },
  });
  assert.equal(fromEnv.enabled, true);
  assert.equal(fromEnv.delayMs, 5000);
  assert.equal(fromEnv.jitterMs, 250);
  assert.equal(fromEnv.perContactCooldownMs, 60000);
  assert.equal(fromEnv.dailyCap, 10);

  const fromFlags = resolveQueueConfig({
    flags: { queue: true, "send-delay-ms": "100", "daily-cap": "3" },
    env: { WA_QUEUE_ENABLED: "0", WA_SEND_DELAY_MS: "5000", WA_DAILY_CAP: "10" },
  });
  assert.equal(fromFlags.enabled, true);
  assert.equal(fromFlags.delayMs, 100);
  assert.equal(fromFlags.dailyCap, 3);
  // Untouched values still come from env.
  assert.equal(fromFlags.jitterMs, 1000);

  assert.equal(resolveQueueConfig({ env: { WA_QUEUE_ENABLED: "true" } }).enabled, true);
  assert.equal(resolveQueueConfig({ env: { WA_QUEUE_ENABLED: "false" } }).enabled, false);
  assert.equal(resolveQueueConfig({ env: { WA_QUEUE_ENABLED: "yes" } }).enabled, true);
});

test("resolveQueueConfig rejects negative / non-integer pacing values", () => {
  assert.throws(() => resolveQueueConfig({ env: { WA_SEND_DELAY_MS: "-1" } }), /WA_SEND_DELAY_MS/);
  assert.throws(() => resolveQueueConfig({ env: { WA_SEND_JITTER_MS: "1.5" } }), /WA_SEND_JITTER_MS/);
  assert.throws(() => resolveQueueConfig({ env: { WA_DAILY_CAP: "abc" } }), /WA_DAILY_CAP/);
  assert.throws(() => resolveQueueConfig({ env: { WA_QUEUE_ENABLED: "maybe" } }), /boolean/);
});

// ---- daemon entry point: WA_QUEUE_ENABLED must survive parseArgs ----
// Regression test for the live bug reported 7 Dec 2026: starting the daemon
// with `WA_QUEUE_ENABLED=1 node src/daemon/index.js` (no --queue flag) left
// queueEnabled false, because parseArgs passed flags.queue = false (from
// argv.includes("--queue")) and resolveQueueConfig treats an explicit false
// as "flag wins", ignoring the env var. The fix passes undefined when the
// flag is absent, so the env var wins; the explicit flag still wins over
// the env var, and neither means OFF.

test("daemon parseArgs: WA_QUEUE_ENABLED=1 with no --queue flag enables the queue", () => {
  const args = parseDaemonArgs([], { WA_QUEUE_ENABLED: "1" });
  assert.equal(args.queueConfig.enabled, true);
});

test("daemon parseArgs: --queue flag wins over WA_QUEUE_ENABLED=0", () => {
  const args = parseDaemonArgs(["--queue"], { WA_QUEUE_ENABLED: "0" });
  assert.equal(args.queueConfig.enabled, true);
});

test("daemon parseArgs: neither --queue nor WA_QUEUE_ENABLED leaves the queue off", () => {
  const args = parseDaemonArgs([], {});
  assert.equal(args.queueConfig.enabled, false);
});

test("daemon parseArgs: --queue with no env enables the queue", () => {
  const args = parseDaemonArgs(["--queue"], {});
  assert.equal(args.queueConfig.enabled, true);
});

test("daemon parseArgs: pacing env vars still flow through when no flags are given", () => {
  const args = parseDaemonArgs([], {
    WA_QUEUE_ENABLED: "1",
    WA_SEND_DELAY_MS: "5000",
    WA_DAILY_CAP: "10",
  });
  assert.equal(args.queueConfig.enabled, true);
  assert.equal(args.queueConfig.delayMs, 5000);
  assert.equal(args.queueConfig.dailyCap, 10);
});

// ---- queue: ordering + delay/jitter bounds ----

test("queue drains in FIFO order, one at a time", async (t) => {
  const sent = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 100, jitterMs: 0, perContactCooldownMs: 0 },
    async (item) => {
      sent.push(item.body);
      return { ok: true, messageId: `m:${item.body}` };
    }
  );
  const a = queue.enqueue({ to: "1@c.us", body: "a" });
  const b = queue.enqueue({ to: "2@c.us", body: "b" });
  const c = queue.enqueue({ to: "3@c.us", body: "c" });
  assert.equal(a.item.status, "queued");
  assert.equal(queue.positionOf(a.item.queueId), 1);
  assert.equal(queue.positionOf(b.item.queueId), 2);
  assert.equal(queue.positionOf(c.item.queueId), 3);

  await timers.advance(1000);
  assert.deepEqual(sent, ["a", "b", "c"]);
  assert.equal(queue.pendingCount, 0);
  assert.deepEqual(
    queue.list({ status: "all" }).map((i) => i.status),
    ["sent", "sent", "sent"]
  );
});

test("delay/jitter bounds: spacing is delay + random*jitter (mocked random)", async (t) => {
  const sendTimes = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 2000, jitterMs: 1000, perContactCooldownMs: 0 },
    async () => ({ ok: true, messageId: "m" }),
    { randomValue: 0.5 }
  );
  queue.enqueue({ to: "1@c.us", body: "a" });
  queue.enqueue({ to: "2@c.us", body: "b" });
  queue.enqueue({ to: "3@c.us", body: "c" });
  // Record send times through a wrapper on the queue's sendFn.
  const orig = queue.sendFn;
  queue.sendFn = async (item) => {
    sendTimes.push(timers.now);
    return orig(item);
  };
  await timers.advance(20000);
  assert.equal(sendTimes.length, 3);
  // First send is immediate; each next send waits 2000 + 0.5*1000 = 2500ms.
  assert.equal(sendTimes[1] - sendTimes[0], 2500);
  assert.equal(sendTimes[2] - sendTimes[1], 2500);
});

test("delay/jitter bounds: random 0 -> exactly the delay, random ~1 -> delay + jitter", async (t) => {
  for (const [randomValue, expectedGap] of [
    [0, 2000],
    [0.999, 2999],
  ]) {
    const sendTimes = [];
    const { queue, timers } = queueWithTimers(
      t,
      { delayMs: 2000, jitterMs: 1000, perContactCooldownMs: 0 },
      async (item) => {
        sendTimes.push(timers.now);
        return { ok: true, messageId: "m" };
      },
      { randomValue }
    );
    queue.enqueue({ to: "1@c.us", body: "a" });
    queue.enqueue({ to: "2@c.us", body: "b" });
    await timers.advance(20000);
    assert.equal(sendTimes.length, 2, `random=${randomValue}`);
    assert.equal(sendTimes[1] - sendTimes[0], expectedGap, `random=${randomValue}`);
  }
});

test("per-contact cooldown: two sends to the same contact wait out the cooldown", async (t) => {
  const sendTimes = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 100, jitterMs: 0, perContactCooldownMs: 5000 },
    async (item) => {
      sendTimes.push({ to: item.to, at: timers.now });
      return { ok: true, messageId: "m" };
    }
  );
  queue.enqueue({ to: "alice@c.us", body: "a1" });
  queue.enqueue({ to: "bob@c.us", body: "b1" });
  queue.enqueue({ to: "alice@c.us", body: "a2" });
  await timers.advance(20000);
  assert.deepEqual(
    sendTimes.map((s) => s.to),
    ["alice@c.us", "bob@c.us", "alice@c.us"]
  );
  // bob goes after the 100ms global delay; the second alice waits the
  // full 5000ms cooldown from the first alice send.
  assert.equal(sendTimes[1].at - sendTimes[0].at, 100);
  assert.equal(sendTimes[2].at - sendTimes[0].at, 5000);
});

// ---- queue: daily cap ----

test("daily cap: enqueue past the cap returns DAILY_CAP_REACHED and sends stop at N", async (t) => {
  const sent = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 10, jitterMs: 0, perContactCooldownMs: 0, dailyCap: 2 },
    async (item) => {
      sent.push(item.body);
      return { ok: true, messageId: "m" };
    }
  );
  assert.equal(queue.enqueue({ to: "1@c.us", body: "a" }).ok, true);
  assert.equal(queue.enqueue({ to: "2@c.us", body: "b" }).ok, true);
  await timers.advance(1000);
  assert.deepEqual(sent, ["a", "b"]);
  assert.equal(queue.sentToday, 2);
  assert.equal(queue.capReached(), true);

  const third = queue.enqueue({ to: "3@c.us", body: "c" });
  assert.equal(third.ok, false);
  assert.equal(third.code, "DAILY_CAP_REACHED");
  assert.match(third.message, /Daily send cap of 2/);
  assert.equal(queue.pendingCount, 0);
});

// ---- queue: retry with exponential backoff, then fail ----

test("retry: two failures then success — 3 attempts, backoff delay, delay, 2x delay", async (t) => {
  const attemptTimes = [];
  let calls = 0;
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 1000, jitterMs: 0, perContactCooldownMs: 0 },
    async () => {
      calls += 1;
      attemptTimes.push(timers.now);
      if (calls < 3) return { ok: false, error: { code: "SEND_FAILED", message: "boom" } };
      return { ok: true, messageId: "m-ok" };
    }
  );
  const enq = queue.enqueue({ to: "1@c.us", body: "retry me" });
  await timers.advance(30000);
  assert.equal(calls, 3);
  // Backoff is delay * 2^(attempt-1): 1000ms after attempt 1, 2000ms after
  // attempt 2. Attempt times are relative to the fake clock start.
  assert.equal(attemptTimes[1] - attemptTimes[0], 1000);
  assert.equal(attemptTimes[2] - attemptTimes[1], 2000);
  const item = queue.get(enq.item.queueId);
  assert.equal(item.status, "sent");
  assert.equal(item.attempts, 3);
  assert.equal(item.messageId, "m-ok");
  assert.equal(item.lastError, null);
});

test("retry-then-fail: always failing send ends failed after 3 attempts with the reason", async (t) => {
  let calls = 0;
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 100, jitterMs: 0, perContactCooldownMs: 0 },
    async () => {
      calls += 1;
      throw new Error("number not on WhatsApp");
    }
  );
  const enq = queue.enqueue({ to: "1@c.us", body: "doomed" });
  await timers.advance(30000);
  assert.equal(calls, 3);
  const item = queue.get(enq.item.queueId);
  assert.equal(item.status, "failed");
  assert.equal(item.attempts, 3);
  assert.equal(item.lastError, "number not on WhatsApp");
  assert.equal(queue.pendingCount, 0);
  assert.deepEqual(
    queue.list({ status: "failed" }).map((i) => i.queueId),
    [enq.item.queueId]
  );
});

test("retry-failed resets failed items to queued and the worker sends them", async (t) => {
  let fail = true;
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 10, jitterMs: 0, perContactCooldownMs: 0 },
    async () => {
      if (fail) return { ok: false, error: { code: "SEND_FAILED", message: "boom" } };
      return { ok: true, messageId: "m-ok" };
    }
  );
  const enq = queue.enqueue({ to: "1@c.us", body: "retry me" });
  await timers.advance(10000);
  assert.equal(queue.get(enq.item.queueId).status, "failed");

  const retried = queue.retryFailed();
  assert.deepEqual(retried, { ok: true, retried: [enq.item.queueId], count: 1 });
  const reset = queue.get(enq.item.queueId);
  assert.equal(reset.status, "queued");
  assert.equal(reset.attempts, 0);
  assert.equal(reset.lastError, null);

  fail = false;
  await timers.advance(10000);
  assert.equal(queue.get(enq.item.queueId).status, "sent");
});

test("cancel: a queued item is cancelled and never sent; sent items cannot be cancelled", async (t) => {
  const sent = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 10, jitterMs: 0, perContactCooldownMs: 0 },
    async (item) => {
      sent.push(item.body);
      return { ok: true, messageId: "m" };
    }
  );
  const a = queue.enqueue({ to: "1@c.us", body: "a" });
  const b = queue.enqueue({ to: "2@c.us", body: "b" });
  const cancelled = queue.cancel(a.item.queueId);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.item.status, "cancelled");
  assert.equal(queue.cancel("no-such-id").code, "NOT_FOUND");
  await timers.advance(5000);
  assert.deepEqual(sent, ["b"]);
  assert.equal(queue.cancel(b.item.queueId).code, "NOT_CANCELLABLE");
});

test("worker waits while the session is not ready and drains once it is", async (t) => {
  let ready = false;
  const sent = [];
  const { queue, timers } = queueWithTimers(
    t,
    { delayMs: 10, jitterMs: 0, perContactCooldownMs: 0 },
    async (item) => {
      sent.push(item.body);
      return { ok: true, messageId: "m" };
    },
    { isReady: () => ready }
  );
  queue.enqueue({ to: "1@c.us", body: "a" });
  await timers.advance(5000);
  assert.deepEqual(sent, []);
  assert.equal(queue.pendingCount, 1);
  ready = true;
  await timers.advance(5000);
  assert.deepEqual(sent, ["a"]);
});

// ---- service + HTTP integration ----

function makeMockClient() {
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.sendCalls = [];
  mock.sendMessage = async (to, body, options) => {
    mock.sendCalls.push({ to, body, options });
    return { id: { _serialized: `m:${to}:${body}` } };
  };
  mock.getMessageById = async () => null;
  mock.getChats = async () => [];
  mock.getContacts = async () => [];
  // Lets refreshAccountInfo resolve immediately on controller "ready".
  mock.info = { wid: { user: "15551234567" }, pushname: "Test" };
  return mock;
}

async function setupService(t, mock, dataDir, queueConfig) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => mock);
  const service = new WhatsAppService({ dataDir, queueConfig });
  await service.start();
  service.state = STATE.READY;
  t.after(() => service.stop());
  return service;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll until `cond()` is true (or time out): the queue worker runs on
// real timers in the HTTP tests, so waits must be condition-based, not
// fixed sleeps.
async function waitFor(cond, { timeoutMs = 5000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (cond()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

test("HTTP: queue mode enqueues POST /send and drains it; queue endpoints work", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir, {
    enabled: true,
    delayMs: 20,
    jitterMs: 0,
    perContactCooldownMs: 50,
    dailyCap: 0,
    maxAttempts: 3,
  });
  assert.equal(service.queueEnabled(), true);
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const get = (p) => fetch(base + p, { headers: h }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const post = (p, body) =>
    fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(body || {}) }).then(async (r) => ({
      status: r.status,
      json: await r.json(),
    }));

  // Queue mode off by default is covered elsewhere; here /send enqueues.
  // Hold the service not-ready while enqueueing so both items are still
  // pending when the second one lands (the worker drains only when ready).
  service.state = STATE.CONNECTING;
  const first = await post("/send", { to: "15551234567@c.us", message: "hello queued" });
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.queued, true);
  assert.equal(first.json.to, "15551234567@c.us");
  assert.equal(first.json.status, "queued");
  assert.equal(first.json.position, 1);
  assert.ok(first.json.queueId);
  assert.equal(first.json.messageId, undefined, "queued ack carries no messageId");
  assert.equal(mock.sendCalls.length, 0, "nothing sent while not ready");

  const second = await post("/send", { to: "15559998888@c.us", message: "second" });
  assert.equal(second.json.position, 2);

  // The worker drains in order with the configured delay once ready.
  service.state = STATE.READY;
  assert.ok(await waitFor(() => mock.sendCalls.length === 2), "worker drains both sends");
  assert.deepEqual(
    mock.sendCalls.map((c) => c.body),
    ["hello queued", "second"]
  );

  // Queue list: nothing pending; ?status=all shows the sent items.
  const pending = await get("/queue");
  assert.equal(pending.status, 200);
  assert.equal(pending.json.enabled, true);
  assert.equal(pending.json.count, 0);
  const all = await get("/queue?status=all");
  assert.equal(all.json.count, 2);
  assert.deepEqual(
    all.json.items.map((i) => i.status),
    ["sent", "sent"]
  );
  assert.deepEqual(
    all.json.items.map((i) => i.to),
    ["15551234567@c.us", "15559998888@c.us"]
  );

  // Single item + delivery status for the message the worker sent.
  const one = await get(`/queue/${encodeURIComponent(first.json.queueId)}`);
  assert.equal(one.status, 200);
  assert.equal(one.json.item.status, "sent");
  assert.ok(one.json.item.messageId);
  const delivery = await get(`/messages/${encodeURIComponent(one.json.item.messageId)}/status`);
  assert.equal(delivery.status, 200);
  assert.equal(delivery.json.status, "sent");

  // Unknown queue id -> 404; bad status filter -> 400.
  const missing = await get("/queue/nope");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, "NOT_FOUND");
  const badStatus = await get("/queue?status=bogus");
  assert.equal(badStatus.status, 400);

  // Cancel a fresh queued item: hold the service not-ready so the item
  // is still queued when the cancel lands.
  service.state = STATE.CONNECTING;
  const slow = await post("/send", { to: "15551234567@c.us", message: "cancel me" });
  assert.equal(slow.json.queued, true);
  const cancel = await post(`/queue/${encodeURIComponent(slow.json.queueId)}/cancel`);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.status, "cancelled");
  service.state = STATE.READY;
  await sleep(300);
  assert.equal(mock.sendCalls.filter((c) => c.body === "cancel me").length, 0);

  // Cancelling an already-sent item -> 409.
  const cancelSent = await post(`/queue/${encodeURIComponent(first.json.queueId)}/cancel`);
  assert.equal(cancelSent.status, 409);
  assert.equal(cancelSent.json.error.code, "NOT_CANCELLABLE");

  // retry-failed with nothing failed -> 0 retried.
  const retry = await post("/queue/retry-failed");
  assert.equal(retry.status, 200);
  assert.equal(retry.json.retried, 0);
});

test("HTTP: daily cap returns 429 once N sends completed, and queued items wait", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir, {
    enabled: true,
    delayMs: 20,
    jitterMs: 0,
    perContactCooldownMs: 0,
    dailyCap: 1,
    maxAttempts: 3,
  });
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const post = (p, body) =>
    fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(body || {}) }).then(async (r) => ({
      status: r.status,
      json: await r.json(),
    }));

  // Both enqueue fine while the service is not ready (no send has
  // completed yet), then the worker sends the first and stops at the cap
  // — the second stays queued.
  service.state = STATE.CONNECTING;
  const first = await post("/send", { to: "15551234567@c.us", message: "one" });
  assert.equal(first.status, 200);
  const second = await post("/send", { to: "15559998888@c.us", message: "two" });
  assert.equal(second.status, 200);
  service.state = STATE.READY;
  assert.ok(await waitFor(() => mock.sendCalls.length === 1), "worker sends the first");
  await sleep(300);
  assert.equal(mock.sendCalls.length, 1);
  assert.equal(mock.sendCalls[0].body, "one");

  // A third enqueue now hits the cap: 429 DAILY_CAP_REACHED.
  const third = await post("/send", { to: "15551112222@c.us", message: "three" });
  assert.equal(third.status, 429);
  assert.equal(third.json.ok, false);
  assert.equal(third.json.error.code, "DAILY_CAP_REACHED");
  assert.match(third.json.error.message, /Daily send cap of 1/);

  // The second item is still queued, not failed.
  const pending = await fetch(base + "/queue", { headers: h }).then((r) => r.json());
  assert.equal(pending.count, 1);
  assert.equal(pending.items[0].queueId, second.json.queueId);
  assert.equal(pending.items[0].status, "queued");
});

test("HTTP: queue mode off keeps POST /send synchronous and /queue reports disabled", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir, { enabled: false });
  assert.equal(service.queueEnabled(), false);
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const sent = await fetch(base + "/send", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ to: "15551234567@c.us", message: "direct" }),
  }).then((r) => r.json());
  assert.equal(sent.ok, true);
  assert.equal(sent.queued, undefined);
  assert.ok(sent.messageId);
  assert.equal(mock.sendCalls.length, 1);

  const queue = await fetch(base + "/queue", { headers: h }).then((r) => r.json());
  assert.equal(queue.enabled, false);
  assert.equal(queue.count, 0);

  const item = await fetch(base + "/queue/anything", { headers: h });
  assert.equal(item.status, 409);
  assert.equal((await item.json()).error.code, "QUEUE_DISABLED");
});

test("HTTP: POST /send-media enqueues in queue mode", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir, {
    enabled: true,
    delayMs: 20,
    jitterMs: 0,
    perContactCooldownMs: 0,
    dailyCap: 0,
    maxAttempts: 3,
  });
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  // A 1x1 transparent PNG as a data URI.
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const res = await fetch(base + "/send-media", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ to: "15551234567@c.us", data: png, caption: "hi" }),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
  assert.equal(res.status, 200);
  assert.equal(res.json.queued, true);
  assert.equal(res.json.status, "queued");
  assert.ok(res.json.queueId);
  await sleep(300);
  assert.equal(mock.sendCalls.length, 1);
});

test("HTTP: retry-failed re-queues a failed item after the worker exhausts attempts", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  let failSends = true;
  mock.sendMessage = async (to, body, options) => {
    mock.sendCalls.push({ to, body, options });
    if (failSends) throw new Error("boom");
    return { id: { _serialized: `m:${to}:${body}` } };
  };
  const service = await setupService(t, mock, dir, {
    enabled: true,
    delayMs: 10,
    jitterMs: 0,
    perContactCooldownMs: 0,
    dailyCap: 0,
    maxAttempts: 3,
  });
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const post = (p, body) =>
    fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(body || {}) }).then(async (r) => ({
      status: r.status,
      json: await r.json(),
    }));

  const enq = await post("/send", { to: "15551234567@c.us", message: "flaky" });
  assert.equal(enq.json.queued, true);
  await sleep(500);
  assert.equal(mock.sendCalls.length, 3, "3 attempts then failed");
  const failed = await fetch(base + "/queue?status=failed", { headers: h }).then((r) => r.json());
  assert.equal(failed.count, 1);
  assert.equal(failed.items[0].lastError, "boom");

  failSends = false;
  const retry = await post("/queue/retry-failed");
  assert.equal(retry.json.retried, 1);
  assert.deepEqual(retry.json.queueIds, [enq.json.queueId]);
  await sleep(300);
  assert.equal(mock.sendCalls.length, 4);
  const done = await fetch(base + `/queue/${encodeURIComponent(enq.json.queueId)}`, { headers: h }).then((r) => r.json());
  assert.equal(done.item.status, "sent");
});

// ---- session health events ----

test("session health: disconnect / QR / auth failure emit session.* events and set /status fields", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir, { enabled: false });
  const events = [];
  service.subscribe((e) => events.push(e));

  // /status starts with null health timestamps.
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token };
  const getStatus = () => fetch(base + "/status", { headers: h }).then((r) => r.json());

  let status = await getStatus();
  assert.equal(status.lastDisconnectAt, null);
  assert.equal(status.lastQrAt, null);
  assert.equal(status.queueEnabled, false);

  // QR requested. (The wrapper moves the service state to `linking`
  // before the qr event reaches the service, so assert shape, not state.)
  mock.emit("qr", "qr-payload");
  const qrEvent = events.find((e) => e.event === "session.qr_required");
  assert.ok(qrEvent, "session.qr_required broadcast");
  assert.equal(typeof qrEvent.state, "string");
  assert.equal(qrEvent.lastError, null);
  assert.ok(typeof qrEvent.timestamp === "number");
  assert.ok("account" in qrEvent);
  status = await getStatus();
  assert.ok(typeof status.lastQrAt === "number" && status.lastQrAt > 0);

  // Disconnect (non-logout).
  events.length = 0;
  mock.emit("disconnected", "NAVIGATION");
  const discEvent = events.find((e) => e.event === "session.disconnected");
  assert.ok(discEvent, "session.disconnected broadcast");
  assert.match(discEvent.lastError, /NAVIGATION/);
  assert.ok(typeof discEvent.timestamp === "number");
  status = await getStatus();
  assert.ok(typeof status.lastDisconnectAt === "number" && status.lastDisconnectAt > 0);

  // Auth failure.
  events.length = 0;
  mock.emit("auth_failure", new Error("invalid credentials"));
  const authEvent = events.find((e) => e.event === "session.auth_failure");
  assert.ok(authEvent, "session.auth_failure broadcast");
  assert.match(authEvent.lastError, /invalid credentials/);
  // The legacy auth_failure broadcast is kept alongside it.
  assert.ok(events.some((e) => e.event === "auth_failure"));

  // Reconnect: controller ready after a disconnect. (The real flow emits
  // "state" READY before "ready"; mirror that here.)
  events.length = 0;
  service.state = STATE.READY;
  service.controller.emit("state", STATE.READY);
  service.controller.emit("ready");
  const reconEvent = events.find((e) => e.event === "session.reconnected");
  assert.ok(reconEvent, "session.reconnected broadcast after ready");
  assert.equal(reconEvent.state, "ready");

  // A ready with no preceding disconnect emits no reconnected event.
  events.length = 0;
  service.controller.emit("ready");
  assert.equal(events.filter((e) => e.event === "session.reconnected").length, 0);

  // A logout disconnect does NOT emit session.disconnected (logged_out
  // already covers it).
  events.length = 0;
  mock.emit("disconnected", "LOGOUT");
  assert.equal(events.filter((e) => e.event === "session.disconnected").length, 0);
  assert.ok(events.some((e) => e.event === "logged_out"));
});

// ---- webhook eligibility + dispatch for session health events ----

test("webhook: session health events are eligible and dispatched; session.state stays excluded", () => {
  for (const event of [
    "session.disconnected",
    "session.qr_required",
    "session.reconnected",
    "session.auth_failure",
  ]) {
    assert.equal(isEventEligible(event, {}), true, event);
  }
  assert.equal(isEventEligible("session.state", {}), false);
  assert.equal(isEventEligible("session.qr", {}), false);
  assert.equal(isEventEligible("message.ack", {}), false);
  assert.equal(isEventEligible("something.else", {}), false);
});

test("webhook: bridge dispatches session.disconnected to a subscribed endpoint", () => {
  const enqueued = [];
  const bridge = new WebhookBridge({
    service: null,
    queue: { enqueue: (delivery) => enqueued.push(delivery) },
    store: {
      findEndpointsForEvent: () => [
        {
          id: "ep1",
          url: "https://example.com/hook",
          enabled: true,
          events: ["session.disconnected"],
          privacy: {},
        },
      ],
    },
    router: { resolveDestinations: (payload, endpoints) => endpoints },
    checkpointStore: null,
    recoveryCoordinator: null,
  });
  bridge.handleBroadcastEvent({
    event: "session.disconnected",
    state: "connecting",
    lastError: "NAVIGATION",
    timestamp: Date.now(),
    account: { number: "15551234567" },
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].eventType, "session.disconnected");
  assert.equal(enqueued[0].endpointId, "ep1");
  assert.equal(enqueued[0].payload.event, "session.disconnected");
  assert.equal(enqueued[0].payload.data.state, "connecting");
  assert.equal(enqueued[0].payload.data.lastError, "NAVIGATION");
  assert.equal(enqueued[0].payload.account.number, "15551234567");

  // An endpoint subscribed to something else gets nothing.
  enqueued.length = 0;
  bridge.store.findEndpointsForEvent = () => [
    { id: "ep2", url: "https://example.com/hook", enabled: true, events: ["message.received"], privacy: {} },
  ];
  bridge.handleBroadcastEvent({
    event: "session.disconnected",
    state: "connecting",
    lastError: "x",
    timestamp: Date.now(),
    account: null,
  });
  assert.equal(enqueued.length, 0);
});
