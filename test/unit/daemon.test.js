"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");

const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const { paths } = require("../../src/config/paths");
const fs = require("fs");

test("client preserves modern serialized message keys for native media and poll operations", async () => {
  const { WhatsAppClient } = require("../../src/whatsapp/client");
  const raw = new EventEmitter();
  const exactId = "false_987654@lid_MESSAGE";
  raw.getMessageById = async (id) => id === "missing" ? null : ({
    id: { $1: id },
    downloadMedia() { return this.id._serialized; },
    async getPollVotes() { return (await raw.getMessageById(this.id._serialized)).id._serialized; },
  });
  const wrapper = new WhatsAppClient();
  wrapper.attachEvents(raw);
  const message = await raw.getMessageById(exactId);
  assert.equal(message.downloadMedia(), exactId);
  assert.equal(await message.getPollVotes(), exactId);
  assert.equal(await raw.getMessageById("missing"), null);
  let incoming;
  wrapper.on("message", (value) => { incoming = value; });
  raw.emit("message", { id: { $1: exactId } });
  assert.equal(incoming.id._serialized, exactId);
  raw.emit("message", { id: { _serialized: "existing", $1: "different" } });
  assert.equal(incoming.id._serialized, "existing");
  let update;
  wrapper.on("vote_update", (value) => { update = value; });
  raw.emit("vote_update", { parentMessage: { id: { $1: exactId } }, parentMsgKey: { $1: exactId } });
  assert.equal(update.parentMessage.id._serialized, exactId);
  assert.equal(update.parentMsgKey._serialized, exactId);

  const parentKeyOnlyId = "true_778899@lid_POLL_ONLY_KEY";
  raw.emit("vote_update", {
    parentMsgKey: { $1: parentKeyOnlyId },
    voter: "778899@lid",
    selectedOptions: [],
  });
  assert.equal(update.parentMessage, undefined, "the wrapper must not require parentMessage when parentMsgKey is present");
  assert.equal(update.parentMsgKey._serialized, parentKeyOnlyId);
  assert.equal(update.voter, "778899@lid", "the original LID voter is forwarded unchanged");
});

function makeMockClient() {
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.sendMessage = async (to, body) => ({
    id: { _serialized: `m:${to}:${body}` },
  });
  mock.getChats = async () => [{ id: { _serialized: "15551234567@c.us" } }];
  mock.getContactById = async () => ({});
  mock.getContacts = async () => [
    {
      id: { _serialized: "15551234567@c.us" },
      name: "Alex",
      pushname: "Alex P",
      number: "15551234567",
    },
  ];
  mock.getChatById = async (id) => ({
    id: { _serialized: id },
    fetchMessages: async () => [
      { id: { _serialized: "m1" }, from: "me", to: id, body: "hello", timestamp: 1700000000 },
    ],
  });
  mock.info;
  return mock;
}

test("daemon serves status, send, chats, contacts, history over HTTP", async (t) => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  const mock = makeMockClient();
  setClientFactory(() => mock);

  const service = new WhatsAppService({});
  await service.start();
  service.state = STATE.READY;

  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });

  const base = `http://127.0.0.1:${port}`;
  const token = server.token;
  const h = { [TOKEN_HEADER]: token };
  const get = (p) => fetch(base + p, { headers: h }).then((r) => r.json());

  const status = await get("/status");
  assert.equal(status.ok, true);
  assert.equal(status.state, STATE.READY);

  const send = await fetch(base + "/send", {
    method: "POST",
    headers: { ...h, "content-type": "application/json" },
    body: JSON.stringify({ to: "15551234567@c.us", message: "hi" }),
  }).then((r) => r.json());
  assert.equal(send.ok, true);
  assert.equal(send.messageId, "m:15551234567@c.us:hi");

  const chats = await get("/chats?limit=5");
  assert.equal(chats.ok, true);
  assert.equal(chats.chats.length, 1);

  const contacts = await get("/contacts");
  assert.equal(contacts.ok, true);
  assert.equal(contacts.contacts[0].number, "15551234567");

  const history = await get("/history?chatId=15551234567@c.us&limit=5");
  assert.equal(history.ok, true);
  assert.equal(history.messages[0].body, "hello");
});

test("admin POST /chats/:id/open opens the exact requested JID", async (t) => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  const opened = [];
  const mock = makeMockClient();
  mock.interface = { openChatWindow: async (chatId) => { opened.push(chatId); } };
  setClientFactory(() => mock);
  const service = new WhatsAppService({ persistentMessages: false });
  await service.start();
  service.state = STATE.READY;
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });

  const response = await fetch(`http://127.0.0.1:${port}/chats/${encodeURIComponent("778899@lid")}/open`, {
    method: "POST",
    headers: { [TOKEN_HEADER]: server.token },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).opened, true);
  assert.deepEqual(opened, ["778899@lid"]);
});

test("daemon rejects requests with a bad token", async (t) => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());

  const service = new WhatsAppService({});
  service.state = STATE.READY;
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });

  const res = await fetch(`http://127.0.0.1:${port}/status`, {
    headers: { [TOKEN_HEADER]: "wrong" },
  });
  assert.equal(res.status, 401);
});

test("send returns NOT_READY before the session is healthy", async () => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());

  const service = new WhatsAppService({});
  const res = await service.send({ to: "15551234567@c.us", body: "hi" });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "NOT_READY");
});

test("service broadcasts state and qr to subscribers", () => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());
  const service = new WhatsAppService({});
  const seen = [];
  service.subscribe((e) => seen.push(e.event));

  const qrClient = service.controller.client;
  qrClient.emit("qr", "ABC123");
  assert.ok(seen.includes("qr"));
  service.stop();
});

test("service broadcasts incoming and outgoing messages with chatId and fromMe", () => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());
  const service = new WhatsAppService({});
  const messages = [];
  service.subscribe((e) => {
    if (e.event === "message") messages.push(e);
  });

  const client = service.controller.client;
  client.emit("message_create", {
    id: { _serialized: "out_1", remote: "923266900001@c.us", fromMe: true },
    fromMe: true,
    from: "me",
    to: "923266900001@c.us",
    body: "outgoing message",
    timestamp: 1700000001,
  });

  client.emit("message_create", {
    id: { _serialized: "in_1", remote: "923266900001@c.us", fromMe: false },
    fromMe: false,
    from: "923266900001@c.us",
    to: "me",
    body: "incoming message",
    timestamp: 1700000002,
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].fromMe, true);
  assert.equal(messages[0].from, "me");
  assert.equal(messages[0].chatId, "923266900001@c.us");
  assert.equal(messages[0].body, "outgoing message");

  assert.equal(messages[1].fromMe, false);
  assert.equal(messages[1].from, "923266900001@c.us");
  assert.equal(messages[1].chatId, "923266900001@c.us");
  assert.equal(messages[1].body, "incoming message");
  service.stop();
});

test("service detects detached-frame errors and triggers recovery", async () => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());
  const service = new WhatsAppService({});
  service.state = STATE.READY;

  const err = new Error("Attempted to use detached Frame '04CB7E...'");
  assert.equal(service.isFrameError(err), true);
  assert.equal(service.isFrameError(new Error("some other error")), false);
  assert.equal(service.isFrameError(new Error("probe timeout")), false);
  assert.equal(service.isFrameError(new Error("operation timeout")), false);

  // recovery kicks the state to CONNECTING and broadcasts a reason
  const states = [];
  service.subscribe((e) => states.push(e));
  const recoverPromise = service.recoverFromFrameFailure("getChats");
  assert.equal(service.state, STATE.CONNECTING);
  assert.match(service.lastError, /reconnecting/);
  await recoverPromise;
  assert.ok(states.some((e) => e.state === STATE.CONNECTING));
  service.stop();
});

test("store daemon file roundtrip", () => {
  const daemon = require("../../src/store/daemon");
  const os = require("os");
  const path = require("path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-daemon-test-"));
  const orig = paths.daemonFile;
  paths.daemonFile = path.join(tmpDir, "wa-daemon-test.json");
  try {
    daemon.write({ pid: 42, port: 9999, token: "tok" });
    assert.equal(daemon.read().port, 9999);
    daemon.update({ state: "ready" });
    assert.equal(daemon.read().state, "ready");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
    paths.daemonFile = orig;
  }
});

test("admin /login immediately sends the current QR and every rotation exactly once", { timeout: 5000 }, async (t) => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  const mock = makeMockClient();
  setClientFactory(() => mock);

  const service = new WhatsAppService({});
  service.state = STATE.LINKING;
  service.controller.client.emit("qr", "test-qr-12345");

  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });

  const base = `http://127.0.0.1:${port}`;
  const token = server.token;

  // Read-scoped status must not expose a device-link QR.
  const statusRes = await fetch(base + "/status", {
    headers: { [TOKEN_HEADER]: token },
  }).then((r) => r.json());
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.state, STATE.LINKING);
  assert.equal("qr" in statusRes, false);

  const { plaintext: readKey } = server.apiKeyStore.create({ name: "status reader", scope: "read" });
  const readStatus = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: readKey } }).then((r) => r.json());
  assert.equal(readStatus.ok, true);
  assert.equal("qr" in readStatus, false);
  const readLogin = await fetch(base + "/login", { headers: { [TOKEN_HEADER]: readKey } });
  assert.equal(readLogin.status, 403);
  await readLogin.body.cancel();

  // Verify /login SSE immediately sends state and qr
  const events = [];
  const { get } = require("http");
  await new Promise((resolve) => {
    const req = get(
      base + "/login",
      { headers: { [TOKEN_HEADER]: token } },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          const lines = buf.split("\n\n");
          buf = lines.pop();
          for (const line of lines) {
            const dataLine = line.split("\n").find((l) => l.startsWith("data:"));
            if (dataLine) {
              try {
                events.push(JSON.parse(dataLine.slice(6)));
              } catch (_) {}
            }
          }
          const codes = events.filter((e) => e.event === "qr");
          if (codes.length === 1) {
            service.controller.client.emit("qr", "second");
            service.controller.client.emit("qr", "second");
            service.controller.client.emit("qr", "third");
            service.controller.client.emit("authenticated");
          }
          if (events.some((e) => e.state === "syncing")) {
            req.destroy();
            resolve();
          }
        });
      }
    );
  });

  assert.ok(events.some((e) => e.event === "state" && e.state === STATE.LINKING));
  const codes = events.filter(e => e.event === "qr");
  assert.deepEqual(codes.map(e => e.qr), ["test-qr-12345", "second", "third"]);
  assert.ok(codes.every(e => e.remainingMs > 0 && e.remainingMs <= 20000 && Number.isFinite(e.expiresAt)));
  assert.equal(service.currentQrEvent(), null);
});
