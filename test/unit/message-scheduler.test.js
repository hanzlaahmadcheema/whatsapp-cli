"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MessageScheduler } = require("../../src/daemon/message-scheduler");
const { parseSendTime } = require("../../src/cli/schedule");
const { requiredScope } = require("../../src/daemon/api-keys");
const { SendQueue } = require("../../src/daemon/send-queue");

const account = "15551234567@c.us";
const other = "15559876543@c.us";
const recipient = "15550001234@c.us";
const input = { to: recipient, message: "A future message", scheduledAt: 3000 };

function fixture(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-scheduled-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let time = 1000;
  let linked = account;
  const sends = [];
  const service = {
    getScheduleAccount: () => linked,
    send: async (args) => { sends.push(args); return { ok: true, messageId: "wa-sent" }; },
    ...overrides,
  };
  const make = () => new MessageScheduler({ service, dataDir, now: () => time });
  return { make, service, sends, time: (next) => { time = next; }, link: (next) => { linked = next; } };
}

test("parse an exact time with an offset or a relative delay and reject invalid dates", () => {
  const now = Date.UTC(2027, 0, 1);
  assert.equal(parseSendTime({ at: "2027-01-03T19:00+05:00", now }), Date.UTC(2027, 0, 3, 14));
  assert.equal(parseSendTime({ after: "15m", now }), now + 15 * 60000);
  assert.throws(() => parseSendTime({ at: "2027-02-29 12:00", now }), /does not exist/);
  assert.throws(() => parseSendTime({ at: "2027-01-01T00:00Z", now }), /future/);
  assert.throws(() => parseSendTime({ at: "2027-02-01 12:00", after: "5s", now }), /Choose one send time/);
});

test("persist a future send and wait for the original ready account after restart", async (t) => {
  const fixtureState = fixture(t);
  const first = fixtureState.make();
  const { item } = first.add(input);
  const restarted = fixtureState.make();
  assert.equal(restarted.list()[0].id, item.id);
  await restarted.tick();
  fixtureState.time(3000);
  fixtureState.link(null);
  await restarted.tick();
  fixtureState.link(other);
  await restarted.tick();
  assert.equal(fixtureState.sends.length, 0);
  fixtureState.link(account);
  await Promise.all([restarted.tick(), restarted.tick()]);
  assert.deepEqual(fixtureState.sends, [{ to: recipient, body: input.message, scheduleAccount: account }]);
  assert.equal(restarted.get(item.id).status, "sent");
  assert.equal(restarted.list().length, 0);
  assert.equal(restarted.list(true)[0].messageId, "wa-sent");
});

test("cancel a pending schedule, and never repeat a send interrupted by restart", async (t) => {
  const fixtureState = fixture(t);
  const first = fixtureState.make();
  const cancelled = first.add(input).item.id;
  const interrupted = first.add(input).item.id;
  assert.ok(first.cancel(cancelled).ok);
  // A previous process persisted the start of the attempt but lost the reply.
  first.update(interrupted, { status: "sending" });
  fixtureState.time(3001);
  const restarted = fixtureState.make();
  await restarted.tick();
  assert.equal(restarted.get(cancelled).status, "cancelled");
  assert.equal(restarted.get(interrupted).status, "uncertain");
  assert.equal(fixtureState.sends.length, 0);
  assert.equal(restarted.cancel(interrupted).error.code, "SCHEDULE_TOO_LATE");
});

test("use send-queue status and allow cancellation while the send is still queued", async (t) => {
  let state = "queued";
  const fixtureState = fixture(t, {
    send: async () => ({ ok: true, queued: true, queueId: "q-1" }),
    getQueueItem: () => ({ status: state }),
    cancelQueueItem: (id) => {
      assert.equal(id, "q-1");
      state = "cancelled";
      return { ok: true };
    },
  });
  const scheduler = fixtureState.make();
  const id = scheduler.add(input).item.id;
  fixtureState.time(3000);
  await scheduler.tick();
  assert.equal(scheduler.get(id).status, "queued");
  assert.equal(scheduler.cancel(id).item.status, "cancelled");
  const second = scheduler.add({ ...input, scheduledAt: 4000 }).item.id;
  fixtureState.time(4000);
  state = "queued";
  await scheduler.tick();
  state = "sent";
  fixtureState.service.getQueueItem = () => ({ status: state, messageId: "wa-queued-sent" });
  await scheduler.tick();
  assert.equal(scheduler.get(second).messageId, "wa-queued-sent");
});

test("the send queue does not retry uncertain scheduled sends", async () => {
  const queue = new SendQueue({
    sendFn: async () => ({ ok: false, error: { message: "WhatsApp timed out" } }),
    setTimeoutFn: () => ({}), clearTimeoutFn: () => {},
  });
  const { item } = queue.enqueue({ to: recipient, body: input.message, scheduleAccount: account });
  await queue._dispatch();
  assert.equal(item.status, "failed");
  assert.deepEqual(queue.retryFailed().retried, []);
  queue.stop();
});

test("scheduled-message endpoints require a send-capable key", () => {
  assert.equal(requiredScope("GET", "/schedule"), "send");
  assert.equal(requiredScope("POST", "/schedule"), "send");
  assert.equal(requiredScope("POST", "/schedule/id/cancel"), "send");
});
