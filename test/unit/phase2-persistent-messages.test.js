"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const {
  PersistentMessageStore,
  DeliveryStore,
  normalizeStoredMessage,
  ackToStatus,
} = require("../../src/store/message-store");
const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-phase2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const NOW = Math.floor(Date.now() / 1000);

function summary(id, overrides = {}) {
  return {
    id,
    chatId: "15551234567@c.us",
    chatName: "Alice",
    from: "15551234567@c.us",
    senderName: "Alice",
    author: null,
    body: `body ${id}`,
    timestamp: NOW - 100,
    isGroup: false,
    fromMe: false,
    hasMedia: false,
    type: "chat",
    quotedMsg: null,
    ack: 1,
    ...overrides,
  };
}

// ---- store: append / dedupe / shape ----

test("store appends one JSONL line per event, fsync'd to disk, deduped by messageId", async (t) => {
  const dir = tmpDir(t);
  const store = new PersistentMessageStore({ dataDir: dir });
  assert.equal(store.size, 0);

  const rec = store.append(summary("false_15551234567@c.us_3EB0AAA"));
  assert.ok(rec);
  assert.equal(rec.messageId, "false_15551234567@c.us_3EB0AAA");
  assert.equal(rec.chatId, "15551234567@c.us");
  assert.equal(rec.chatName, "Alice");
  assert.equal(rec.senderName, "Alice");
  assert.equal(rec.body, "body false_15551234567@c.us_3EB0AAA");
  assert.equal(rec.timestamp, NOW - 100);
  assert.equal(rec.fromMe, false);
  assert.equal(rec.ack, 1);

  // Duplicate append: no second line, returns null
  assert.equal(store.append(summary("false_15551234567@c.us_3EB0AAA")), null);
  assert.equal(store.size, 1);

  // On-disk: exactly one line, valid JSON, same shape
  const lines = fs.readFileSync(path.join(dir, "messages.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).messageId, "false_15551234567@c.us_3EB0AAA");

  // No messageId -> not stored
  assert.equal(store.append({ body: "no id" }), null);
  assert.equal(store.size, 1);
});

test("store skips corrupt lines on load and keeps the first occurrence of a duplicate id", async (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(
    path.join(dir, "messages.jsonl"),
    `{"messageId":"m1","timestamp":${NOW - 30},"chatId":"a@c.us"}\n` +
      "this is not json\n" +
      `{"messageId":"m1","timestamp":${NOW - 29},"chatId":"b@c.us"}\n` +
      `{"messageId":"m2","timestamp":${NOW - 28},"chatId":"a@c.us"}\n`
  );
  const store = new PersistentMessageStore({ dataDir: dir });
  assert.equal(store.size, 2);
  assert.equal(store.get("m1").timestamp, NOW - 30);
  assert.equal(store.get("m2").chatId, "a@c.us");
  assert.equal(store.get("missing"), null);
});

// ---- store: replay ordering / since / chatId / pagination ----

test("replay query returns timestamp-ascending order with since, chatId, limit and offset", async (t) => {
  const dir = tmpDir(t);
  const store = new PersistentMessageStore({ dataDir: dir });
  // Appended out of timestamp order on purpose.
  store.append(summary("m3", { timestamp: NOW + 300, chatId: "15559998888@c.us" }));
  store.append(summary("m1", { timestamp: NOW + 100 }));
  store.append(summary("m2", { timestamp: NOW + 200 }));
  store.append(summary("m4", { timestamp: NOW + 400 }));

  let res = store.query({});
  assert.deepEqual(res.messages.map((m) => m.messageId), ["m1", "m2", "m3", "m4"]);
  assert.equal(res.total, 4);
  assert.equal(res.count, 4);

  res = store.query({ since: NOW + 200 });
  assert.deepEqual(res.messages.map((m) => m.messageId), ["m2", "m3", "m4"]);

  // `since` in milliseconds is accepted too
  res = store.query({ since: (NOW + 200) * 1000 });
  assert.deepEqual(res.messages.map((m) => m.messageId), ["m2", "m3", "m4"]);

  res = store.query({ chatId: "15559998888@c.us" });
  assert.deepEqual(res.messages.map((m) => m.messageId), ["m3"]);

  res = store.query({ limit: 2, offset: 1 });
  assert.deepEqual(res.messages.map((m) => m.messageId), ["m2", "m3"]);
  assert.equal(res.total, 4);
  assert.equal(res.limit, 2);
  assert.equal(res.offset, 1);

  // limit clamps to 1..100
  assert.equal(store.query({ limit: 500 }).limit, 100);
  assert.equal(store.query({ limit: 0 }).limit, 50);
});

// ---- store: pruning + restart persistence ----

test("store prunes records older than retention on load and never deletes the store file itself", async (t) => {
  const dir = tmpDir(t);
  const now = Math.floor(Date.now() / 1000);
  const store = new PersistentMessageStore({ dataDir: dir, retentionDays: 30 });
  store.append(summary("old", { timestamp: now - 40 * 86400 }));
  store.append(summary("fresh", { timestamp: now - 10 * 86400 }));
  assert.equal(store.size, 2);

  // Restart: a new instance over the same dir drops the stale record only.
  const reopened = new PersistentMessageStore({ dataDir: dir, retentionDays: 30 });
  assert.equal(reopened.size, 1);
  assert.equal(reopened.get("fresh").messageId, "fresh");
  assert.equal(reopened.get("old"), null);
  assert.ok(fs.existsSync(path.join(dir, "messages.jsonl")));
});

test("store prunes oldest-first when over the size budget", async (t) => {
  const dir = tmpDir(t);
  // ~1 KB budget: each record is a few hundred bytes.
  const store = new PersistentMessageStore({ dataDir: dir, maxStorageMb: 0.001 });
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 6; i++) {
    store.append(summary(`s${i}`, { timestamp: now - 100 + i, body: "x".repeat(120) }));
  }
  const pruned = store.prune();
  assert.ok(pruned.remaining < 6, `expected pruning, got ${JSON.stringify(pruned)}`);
  assert.ok(pruned.remaining >= 1);
  // The newest record survives oldest-first pruning.
  assert.equal(store.get("s5").messageId, "s5");
  // File on disk matches the in-memory records.
  const lines = fs.readFileSync(path.join(dir, "messages.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, store.size);
});

test("restart persistence: write, reopen in a new instance, read back", async (t) => {
  const dir = tmpDir(t);
  const first = new PersistentMessageStore({ dataDir: dir });
  first.append(summary("r1", { timestamp: NOW + 100 }));
  first.append(summary("r2", { timestamp: NOW + 200 }));

  const second = new PersistentMessageStore({ dataDir: dir });
  assert.equal(second.size, 2);
  assert.deepEqual(
    second.query({}).messages.map((m) => m.messageId),
    ["r1", "r2"]
  );

  const deliveryFirst = new DeliveryStore({ dataDir: dir });
  deliveryFirst.recordSent({ messageId: "out1", to: "15551234567@c.us", sentAt: NOW });
  const deliverySecond = new DeliveryStore({ dataDir: dir });
  assert.equal(deliverySecond.get("out1").status, "sent");
});

// ---- delivery store: ack transitions ----

test("ackToStatus maps whatsapp-web.js ack values (1 sent, 2 delivered, 3 read, 4 played, -1 failed)", () => {
  assert.equal(ackToStatus(1), "sent");
  assert.equal(ackToStatus(2), "delivered");
  assert.equal(ackToStatus(3), "read");
  assert.equal(ackToStatus(4), "read");
  assert.equal(ackToStatus(-1), "failed");
  assert.equal(ackToStatus(0), null);
  assert.equal(ackToStatus(99), null);
});

test("delivery store tracks sent -> delivered -> read with timestamps, and never regresses", async (t) => {
  const dir = tmpDir(t);
  const store = new DeliveryStore({ dataDir: dir });

  // Unknown id: no record is created by an ack.
  assert.equal(store.recordAck({ messageId: "never-sent", ack: 2 }), null);
  assert.equal(store.get("never-sent"), null);

  const sent = store.recordSent({ messageId: "o1", to: "15551234567@c.us", sentAt: 1000 });
  assert.deepEqual(sent, {
    messageId: "o1",
    to: "15551234567@c.us",
    status: "sent",
    sentAt: 1000,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    failedReason: null,
  });

  const delivered = store.recordAck({ messageId: "o1", ack: 2, at: 1010 });
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.deliveredAt, 1010);
  assert.equal(delivered.readAt, null);

  const read = store.recordAck({ messageId: "o1", ack: 3, at: 1020 });
  assert.equal(read.status, "read");
  assert.equal(read.readAt, 1020);
  assert.equal(read.deliveredAt, 1010);

  // A late delivered ack does not downgrade a read message.
  const late = store.recordAck({ messageId: "o1", ack: 2, at: 1030 });
  assert.equal(late.status, "read");
  assert.equal(late.deliveredAt, 1010);

  // ack 4 (played) also lands on read.
  const played = store.recordSent({ messageId: "o2", to: "15551234567@c.us", sentAt: 1000 });
  assert.equal(played.status, "sent");
  const playedAck = store.recordAck({ messageId: "o2", ack: 4, at: 1005 });
  assert.equal(playedAck.status, "read");
  assert.equal(playedAck.readAt, 1005);
});

test("delivery store captures failed reason from ack -1 and from recordFailed", async (t) => {
  const dir = tmpDir(t);
  const store = new DeliveryStore({ dataDir: dir });

  store.recordSent({ messageId: "f1", to: "15551234567@c.us", sentAt: 1000 });
  const failed = store.recordAck({ messageId: "f1", ack: -1, at: 1005 });
  assert.equal(failed.status, "failed");
  assert.equal(failed.failedAt, 1005);
  assert.match(failed.failedReason, /ack -1/);
  assert.equal(failed.sentAt, 1000);

  store.recordSent({ messageId: "f2", to: "15551234567@c.us", sentAt: 1000 });
  const failed2 = store.recordFailed({ messageId: "f2", reason: "NOT_READY", at: 1001 });
  assert.equal(failed2.status, "failed");
  assert.equal(failed2.failedReason, "NOT_READY");
  assert.equal(failed2.failedAt, 1001);

  // recordFailed for an id never sent through the daemon: no record.
  assert.equal(store.recordFailed({ messageId: "ghost", reason: "x" }), null);
  assert.equal(store.get("ghost"), null);

  // A failed message is not later overwritten by a delivered ack.
  const after = store.recordAck({ messageId: "f1", ack: 2, at: 1010 });
  assert.equal(after.status, "failed");
});

// ---- service integration ----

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
  return mock;
}

function rawMessage(id, overrides = {}) {
  return {
    id: { _serialized: id, fromMe: false, remote: "15551234567@c.us" },
    from: "15551234567@c.us",
    body: `hello ${id}`,
    timestamp: NOW - 50,
    type: "chat",
    ...overrides,
  };
}

async function setupService(t, mock, dataDir) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => mock);
  const service = new WhatsAppService({ dataDir });
  await service.start();
  service.state = STATE.READY;
  t.after(() => service.stop());
  return service;
}

test("service persists inbound events from the same bus and keeps the SSE broadcast unchanged", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir);
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));

  // whatsapp-web.js fires message_create for every message and message for
  // inbound ones; the service dedupes, so one stored record + one broadcast.
  mock.emit("message_create", rawMessage("in1", { timestamp: NOW + 100 }));
  mock.emit("message", rawMessage("in1", { timestamp: NOW + 100 }));
  mock.emit("message", rawMessage("in2", { timestamp: NOW + 200 }));

  assert.equal(service.getStoredMessages({}).total, 2);
  assert.deepEqual(
    service.getStoredMessages({}).messages.map((m) => m.messageId),
    ["in1", "in2"]
  );
  assert.equal(broadcast.filter((e) => e.event === "message").length, 2);
  assert.equal(broadcast[0].body, "hello in1");

  // Stored record carries the enriched replay shape.
  const stored = service.getStoredMessage("in1");
  assert.equal(stored.messageId, "in1");
  assert.equal(stored.chatId, "15551234567@c.us");
  assert.equal(stored.from, "15551234567@c.us");
  assert.equal(stored.fromMe, false);
  assert.equal(stored.hasMedia, false);
  assert.equal(stored.type, "chat");
  assert.equal(stored.ack, null);
});

test("service records delivery on send and transitions it on message_ack events", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir);

  const res = await service.send({ to: "15551234567@c.us", body: "hi" });
  assert.equal(res.ok, true);
  const id = res.messageId;
  let status = service.getDeliveryStatus(id);
  assert.equal(status.status, "sent");
  assert.equal(status.to, "15551234567@c.us");
  assert.ok(status.sentAt);

  // Ack for an id never sent here is ignored.
  service.handleAck({ id: { _serialized: "ghost" }, timestamp: NOW }, 3);
  assert.equal(service.getDeliveryStatus("ghost"), null);

  // Drive the transition through the raw client event, as whatsapp-web.js
  // delivers it (forwarded by the client wrapper).
  mock.emit("message_ack", { id: { _serialized: id }, timestamp: NOW + 10 }, 2);
  status = service.getDeliveryStatus(id);
  assert.equal(status.status, "delivered");
  assert.equal(status.deliveredAt, NOW + 10);

  mock.emit("message_ack", { id: { _serialized: id }, timestamp: NOW + 20 }, 3);
  status = service.getDeliveryStatus(id);
  assert.equal(status.status, "read");
  assert.equal(status.readAt, NOW + 20);

  // Failed reason via ack -1 on a second send.
  const res2 = await service.send({ to: "15551234567@c.us", body: "second" });
  mock.emit("message_ack", { id: { _serialized: res2.messageId }, timestamp: NOW + 30 }, -1);
  const failed = service.getDeliveryStatus(res2.messageId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failedAt, NOW + 30);
  assert.match(failed.failedReason, /ack -1/);
});

test("service restart persistence: a new service over the same dataDir replays stored messages and delivery state", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const first = await setupService(t, mock, dir);
  mock.emit("message", rawMessage("restart1", { timestamp: NOW + 100 }));
  const sent = await first.send({ to: "15551234567@c.us", body: "persist me" });
  assert.equal(sent.ok, true);
  first.stop();

  const mock2 = makeMockClient();
  const second = await setupService(t, mock2, dir);
  assert.equal(second.getStoredMessages({}).total, 1);
  assert.equal(second.getStoredMessage("restart1").body, "hello restart1");
  const status = second.getDeliveryStatus(sent.messageId);
  assert.equal(status.status, "sent");
  assert.equal(status.to, "15551234567@c.us");
});

// ---- HTTP routes ----

test("HTTP replay + status routes: list, single, status, 404s, auth, bad since", async (t) => {
  const dir = tmpDir(t);
  const mock = makeMockClient();
  const service = await setupService(t, mock, dir);
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const get = (p, headers = h) =>
    fetch(base + p, { headers }).then(async (r) => ({ status: r.status, json: await r.json() }));

  // Seed two inbound messages and one outbound send.
  mock.emit("message", rawMessage("h1", { timestamp: NOW + 100 }));
  mock.emit("message", rawMessage("h2", { timestamp: NOW + 200, from: "15559998888@c.us" }));
  const sent = await fetch(base + "/send", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ to: "15551234567@c.us", message: "out" }),
  }).then((r) => r.json());
  assert.equal(sent.ok, true);

  // List, timestamp-ascending
  const list = await get("/messages");
  assert.equal(list.status, 200);
  assert.equal(list.json.ok, true);
  assert.deepEqual(list.json.messages.map((m) => m.messageId), ["h1", "h2"]);
  assert.equal(list.json.total, 2);

  // since filter
  const since = await get(`/messages?since=${NOW + 200}`);
  assert.deepEqual(since.json.messages.map((m) => m.messageId), ["h2"]);

  // chatId filter
  const byChat = await get("/messages?chatId=15559998888@c.us");
  assert.deepEqual(byChat.json.messages.map((m) => m.messageId), ["h2"]);

  // limit / offset
  const page = await get("/messages?limit=1&offset=1");
  assert.deepEqual(page.json.messages.map((m) => m.messageId), ["h2"]);
  assert.equal(page.json.total, 2);

  // Bad since -> 400
  const badSince = await get("/messages?since=not-a-number");
  assert.equal(badSince.status, 400);
  assert.equal(badSince.json.error.code, "BAD_REQUEST");

  // Single stored message
  const one = await get(`/messages/${encodeURIComponent("h1")}`);
  assert.equal(one.status, 200);
  assert.equal(one.json.message.messageId, "h1");
  assert.equal(one.json.message.body, "hello h1");

  const missing = await get(`/messages/${encodeURIComponent("nope")}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, "NOT_FOUND");

  // Delivery status for the sent message
  const st = await get(`/messages/${encodeURIComponent(sent.messageId)}/status`);
  assert.equal(st.status, 200);
  assert.deepEqual(Object.keys(st.json).sort(), [
    "deliveredAt",
    "failedAt",
    "failedReason",
    "messageId",
    "ok",
    "readAt",
    "sentAt",
    "status",
    "to",
  ]);
  assert.equal(st.json.status, "sent");
  assert.equal(st.json.to, "15551234567@c.us");

  // Ack through the client moves the status, visible over HTTP.
  mock.emit("message_ack", { id: { _serialized: sent.messageId }, timestamp: NOW + 300 }, 2);
  const st2 = await get(`/messages/${encodeURIComponent(sent.messageId)}/status`);
  assert.equal(st2.json.status, "delivered");
  assert.equal(st2.json.deliveredAt, NOW + 300);

  // Status for an id never sent -> 404
  const stMissing = await get(`/messages/${encodeURIComponent("never-sent")}/status`);
  assert.equal(stMissing.status, 404);
  assert.equal(stMissing.json.error.code, "NOT_FOUND");

  // No token -> 401 on the new routes
  const unauth = await fetch(base + "/messages", { headers: { [TOKEN_HEADER]: "wrong" } });
  assert.equal(unauth.status, 401);
});
