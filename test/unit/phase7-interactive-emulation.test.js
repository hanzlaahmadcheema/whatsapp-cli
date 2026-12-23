"use strict";

// Phase 7 — buttons/lists emulation, polls, profile, typing:
// emulation formatting, reply parsing (number / label / out-of-range),
// option timeout, poll/profile/typing pass-through or NOT_SUPPORTED,
// HTTP routes + scope enforcement, and the interactive_reply event on
// the service bus, in the durable store, and in the webhook bridge.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  DEFAULT_TIMEOUT_MS,
  MAX_BUTTONS,
  MAX_LIST_ROWS,
  resolveInteractiveConfig,
  validateOptions,
  formatOptionsMessage,
  parseOptionReply,
  PendingOptionsStore,
} = require("../../src/interactive");
const { normalizeStoredMessage } = require("../../src/store/message-store");
const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const { ApiKeyStore } = require("../../src/daemon/api-keys");
const { WebhookBridge, DeliveryQueue, createEndpoint, applyPrivacyFilter, isEventEligible } = require("../../src/webhook");

const CONTACT_JID = "15551234567@c.us";
const NOW = Math.floor(Date.now() / 1000);

const BUTTONS = {
  title: "Pick a time",
  buttons: [
    { id: "morning", label: "Morning" },
    { id: "afternoon", label: "Afternoon" },
    { id: "evening", label: "Evening" },
  ],
};

const LIST = {
  title: "Choose a plan",
  list: [
    { id: "basic", title: "Basic", description: "Free forever" },
    { id: "pro", title: "Pro", description: "$9 a month" },
  ],
};

function makeMockClient(overrides = {}) {
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.sent = [];
  mock.calls = {};
  mock.info = {
    wid: { user: "15551234567", _serialized: CONTACT_JID },
    pushname: "Hanzla",
  };
  mock.sendMessage = async (to, content, options = {}) => {
    mock.sent.push({ to, content, options });
    return { id: { _serialized: `true_${to}_3EB0${String(mock.sent.length).padStart(4, "0")}` } };
  };
  mock.getMessageById = async (id) => ({ id: { _serialized: id }, hasMedia: false });
  mock.getChats = async () => [];
  mock.getContacts = async () => [];
  mock.getContactById = async (id) => ({
    id: { _serialized: id },
    getAbout: async () => "Available for work",
  });
  mock.setDisplayName = async (name) => {
    mock.calls.setDisplayName = name;
    return true;
  };
  mock.setStatus = async (status) => {
    mock.calls.setStatus = status;
  };
  mock.getChatById = async (id) => {
    if (id !== CONTACT_JID) throw new Error(`Chat ${id} not found`);
    return {
      id: { _serialized: CONTACT_JID },
      sendStateTyping: async () => {
        mock.calls.typing = (mock.calls.typing || 0) + 1;
      },
      sendStateRecording: async () => {
        mock.calls.recording = (mock.calls.recording || 0) + 1;
      },
      clearState: async () => {
        mock.calls.cleared = (mock.calls.cleared || 0) + 1;
      },
    };
  };
  Object.assign(mock, overrides);
  return mock;
}

function tmpDir(t, prefix = "wa-phase7-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestService(t, serviceOpts = {}) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  const mock = makeMockClient(serviceOpts.mockOverrides || {});
  setClientFactory(() => mock);
  const dataDir = tmpDir(t);
  const service = new WhatsAppService({ dataDir, ...serviceOpts });
  await service.start();
  service.state = STATE.READY;
  t.after(() => service.stop());
  return { service, mock, dataDir };
}

async function startTestServer(t, serviceOpts = {}) {
  const { service, mock, dataDir } = await startTestService(t, serviceOpts);
  const dir = tmpDir(t);
  const keysFile = path.join(dir, "api-keys.json");
  const apiKeyStore = new ApiKeyStore({ file: keysFile });
  const server = new DaemonServer({ service, apiKeyStore });
  const port = await server.start();
  t.after(() => server.stop());
  return { server, service, mock, apiKeyStore, base: `http://127.0.0.1:${port}` };
}

function rawMessage(id, overrides = {}) {
  return {
    id: { _serialized: id, fromMe: false, remote: CONTACT_JID },
    from: CONTACT_JID,
    body: "hello",
    timestamp: NOW,
    type: "chat",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Options validation + formatting (pure module)
// ---------------------------------------------------------------------------

test("phase7 options: validateOptions accepts 1–3 buttons and 1–10 list rows", () => {
  const buttons = validateOptions(BUTTONS);
  assert.equal(buttons.ok, true);
  assert.equal(buttons.options.kind, "buttons");
  assert.equal(buttons.options.title, "Pick a time");
  assert.deepEqual(buttons.options.items, [
    { id: "morning", label: "Morning" },
    { id: "afternoon", label: "Afternoon" },
    { id: "evening", label: "Evening" },
  ]);

  const list = validateOptions(LIST);
  assert.equal(list.ok, true);
  assert.equal(list.options.kind, "list");
  assert.deepEqual(list.options.items[0], {
    id: "basic",
    label: "Basic",
    title: "Basic",
    description: "Free forever",
  });
  assert.equal(list.options.items[1].description, "$9 a month");

  // Title is optional; ids/labels are trimmed.
  const noTitle = validateOptions({ buttons: [{ id: " a ", label: " Yes " }] });
  assert.equal(noTitle.ok, true);
  assert.equal(noTitle.options.title, null);
  assert.deepEqual(noTitle.options.items, [{ id: "a", label: "Yes" }]);

  // Bounds: exactly 3 buttons and exactly 10 rows are fine.
  assert.equal(validateOptions({ buttons: [1, 2, 3].map((n) => ({ id: `b${n}`, label: `B${n}` })) }).ok, true);
  assert.equal(
    validateOptions({ list: Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, title: `R${i}` })) }).ok,
    true
  );
  assert.equal(MAX_BUTTONS, 3);
  assert.equal(MAX_LIST_ROWS, 10);
});

test("phase7 options: validateOptions rejects malformed options with INVALID_OPTIONS", () => {
  const bad = [
    null,
    "yes",
    [],
    {},
    { buttons: [], list: [] },
    { buttons: [{ id: "a", label: "A" }], list: [{ id: "b", title: "B" }] },
    { buttons: [] },
    { buttons: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }, { id: "d", label: "D" }] },
    { list: [] },
    { list: Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, title: `R${i}` })) },
    { buttons: [{ label: "No id" }] },
    { buttons: [{ id: " ", label: "Blank id" }] },
    { buttons: [{ id: "a", label: " " }] },
    { buttons: [{ id: "a", label: "A" }, { id: "a", label: "Dup id" }] },
    { list: [{ id: "a" }] },
    { list: [{ id: "a", title: "T", description: " " }] },
    { title: " ", buttons: [{ id: "a", label: "A" }] },
    { title: "x".repeat(201), buttons: [{ id: "a", label: "A" }] },
    { buttons: [{ id: "x".repeat(65), label: "A" }] },
    { buttons: "not-an-array" },
  ];
  for (const options of bad) {
    const result = validateOptions(options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.code, "INVALID_OPTIONS", JSON.stringify(options));
    assert.equal(typeof result.message, "string");
  }
});

test("phase7 options: formatOptionsMessage renders title, message, numbers and hint", () => {
  const { options } = validateOptions(BUTTONS);
  const text = formatOptionsMessage({ message: "When works for you?", options });
  assert.equal(
    text,
    "Pick a time\nWhen works for you?\n\n1. Morning\n2. Afternoon\n3. Evening\n\nReply with a number (1–3)."
  );

  const list = validateOptions(LIST).options;
  assert.equal(
    formatOptionsMessage({ message: "Pick one:", options: list }),
    "Choose a plan\nPick one:\n\n1. Basic — Free forever\n2. Pro — $9 a month\n\nReply with a number (1–2)."
  );

  // No title: message first, no leading blank line.
  const noTitle = validateOptions({ buttons: [{ id: "y", label: "Yes" }] }).options;
  assert.equal(
    formatOptionsMessage({ message: "Confirm?", options: noTitle }),
    "Confirm?\n\n1. Yes\n\nReply with a number (1–1)."
  );
});

test("phase7 options: parseOptionReply matches numbers and labels, rejects the rest", () => {
  const items = validateOptions(BUTTONS).options.items;
  assert.deepEqual(parseOptionReply("1", items), { optionId: "morning", label: "Morning" });
  assert.deepEqual(parseOptionReply("  2  ", items), { optionId: "afternoon", label: "Afternoon" });
  assert.deepEqual(parseOptionReply("3", items), { optionId: "evening", label: "Evening" });
  // Label text, case-insensitive.
  assert.deepEqual(parseOptionReply("morning", items), { optionId: "morning", label: "Morning" });
  assert.deepEqual(parseOptionReply("AFTERNOON", items), { optionId: "afternoon", label: "Afternoon" });
  // Out of range, zero, free text, empty: not an option reply.
  assert.equal(parseOptionReply("0", items), null);
  assert.equal(parseOptionReply("4", items), null);
  assert.equal(parseOptionReply("99", items), null);
  assert.equal(parseOptionReply("maybe tomorrow", items), null);
  assert.equal(parseOptionReply("", items), null);
  assert.equal(parseOptionReply("   ", items), null);
  assert.equal(parseOptionReply("1.5", items), null);
  assert.equal(parseOptionReply("-1", items), null);
  assert.equal(parseOptionReply(null, items), null);
  assert.equal(parseOptionReply("1", []), null);
});

test("phase7 options: resolveInteractiveConfig defaults to 10 minutes and honours the env var", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 10 * 60 * 1000);
  assert.equal(resolveInteractiveConfig({ env: {} }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(
    resolveInteractiveConfig({ env: { WA_INTERACTIVE_TIMEOUT_MS: "60000" } }).timeoutMs,
    60000
  );
  assert.equal(resolveInteractiveConfig({ timeoutMs: 5000 }).timeoutMs, 5000);
  // Invalid values fall back to the default, never to "never expire".
  assert.equal(resolveInteractiveConfig({ env: { WA_INTERACTIVE_TIMEOUT_MS: "0" } }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(resolveInteractiveConfig({ env: { WA_INTERACTIVE_TIMEOUT_MS: "-5" } }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(resolveInteractiveConfig({ env: { WA_INTERACTIVE_TIMEOUT_MS: "abc" } }).timeoutMs, DEFAULT_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Pending options store: timeout + one-shot consumption
// ---------------------------------------------------------------------------

test("phase7 pending store: register/match consumes on match, keeps live on non-match", () => {
  let now = 1_000_000;
  const store = new PendingOptionsStore({ timeoutMs: 60000, nowFn: () => now });
  const items = validateOptions(BUTTONS).options.items;
  store.register(CONTACT_JID, { items, originalMessageId: "true_1" });
  assert.equal(store.size, 1);
  assert.equal(store.pending(CONTACT_JID).originalMessageId, "true_1");

  // Free text does not match and does not consume the entry.
  assert.equal(store.match(CONTACT_JID, "hello there"), null);
  assert.equal(store.size, 1);
  // Out-of-range number does not consume either.
  assert.equal(store.match(CONTACT_JID, "9"), null);
  assert.equal(store.size, 1);
  // A real pick consumes it.
  assert.deepEqual(store.match(CONTACT_JID, "2"), {
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: "true_1",
  });
  assert.equal(store.size, 0);
  assert.equal(store.pending(CONTACT_JID), null);
  // A second reply finds nothing left.
  assert.equal(store.match(CONTACT_JID, "1"), null);
});

test("phase7 pending store: @lid replies match @c.us registrations (TC-14a)", () => {
  let now = 1_000_000;
  const store = new PendingOptionsStore({ timeoutMs: 60000, nowFn: () => now });
  const items = validateOptions(BUTTONS).options.items;
  // Same digits, different suffix: registered under @c.us, reply in @lid.
  store.register("244410113613956@c.us", { items, originalMessageId: "true_1" });
  assert.deepEqual(store.match("244410113613956@lid", "2"), {
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: "true_1",
  });
  // Registered under @lid, reply in @lid.
  store.register("244410113613956@lid", { items, originalMessageId: "true_2" });
  assert.deepEqual(store.match("244410113613956@lid", "1"), {
    optionId: "morning",
    label: "Morning",
    originalMessageId: "true_2",
  });
  // Distinct LID (live TC-14a: sent to a phone number, reply in a
  // different-digit @lid chat) matches via the sent-id alias.
  store.register("923124706501@c.us", {
    items,
    originalMessageId: "true_3",
    aliases: ["244410113613956@lid"],
  });
  assert.deepEqual(store.match("244410113613956@lid", "3"), {
    optionId: "evening",
    label: "Evening",
    originalMessageId: "true_3",
  });
  // pending() also resolves through the canonical keys.
  store.register("244410113613956@c.us", { items, originalMessageId: "true_4" });
  assert.equal(store.pending("244410113613956@lid").originalMessageId, "true_4");
});

test("phase7 pending store: entries expire after the timeout; re-register replaces", () => {
  let now = 1_000_000;
  const store = new PendingOptionsStore({ timeoutMs: 60000, nowFn: () => now });
  const items = validateOptions(BUTTONS).options.items;
  store.register(CONTACT_JID, { items, originalMessageId: "true_1" });
  now += 60001; // 1 ms past the window
  assert.equal(store.match(CONTACT_JID, "1"), null);
  assert.equal(store.pending(CONTACT_JID), null);
  assert.equal(store.size, 0);

  // Still inside the window: matches.
  now = 1_000_000;
  store.register(CONTACT_JID, { items, originalMessageId: "true_2" });
  now += 59999;
  assert.deepEqual(store.match(CONTACT_JID, "1"), {
    optionId: "morning",
    label: "Morning",
    originalMessageId: "true_2",
  });

  // A newer options message in the same chat replaces the older one.
  store.register(CONTACT_JID, { items, originalMessageId: "true_3" });
  store.register(CONTACT_JID, { items, originalMessageId: "true_4" });
  assert.equal(store.size, 1);
  assert.equal(store.pending(CONTACT_JID).originalMessageId, "true_4");

  // prune() drops expired entries and reports the count.
  now += 120000;
  assert.equal(store.prune(), 1);
  assert.equal(store.size, 0);
});

// ---------------------------------------------------------------------------
// Service: send with options + inbound interactive_reply
// ---------------------------------------------------------------------------

test("phase7 service: send with options formats the numbered text and registers pending options", async (t) => {
  const { service, mock } = await startTestService(t);
  const result = await service.send({ to: CONTACT_JID, body: "When works for you?", options: BUTTONS });
  assert.equal(result.ok, true);
  assert.equal(result.interactive, true);
  assert.equal(result.options.kind, "buttons");
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0].to, CONTACT_JID);
  assert.equal(
    mock.sent[0].content,
    "Pick a time\nWhen works for you?\n\n1. Morning\n2. Afternoon\n3. Evening\n\nReply with a number (1–3)."
  );
  // Pending entry is keyed by the chat JID with the sent message id.
  const pending = service._interactiveOptions.pending(CONTACT_JID);
  assert.ok(pending);
  assert.equal(pending.originalMessageId, result.messageId);
  assert.equal(pending.items.length, 3);

  // A list send works the same way, with descriptions in the text.
  const listResult = await service.send({ to: CONTACT_JID, body: "Pick one:", options: LIST });
  assert.equal(listResult.ok, true);
  assert.equal(mock.sent[1].content.includes("1. Basic — Free forever"), true);
  assert.equal(service._interactiveOptions.pending(CONTACT_JID).originalMessageId, listResult.messageId);

  // Delivery tracking still applies to the interactive send.
  assert.equal(service.getDeliveryStatus(result.messageId).status, "sent");
});

test("phase7 service: send with invalid options fails fast with 400 and sends nothing", async (t) => {
  const { service, mock } = await startTestService(t);
  for (const bad of [
    { buttons: [] },
    { buttons: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }, { id: "d", label: "D" }] },
    { buttons: [{ id: "a", label: "A" }], list: [{ id: "b", title: "B" }] },
    { list: [{ id: "a", title: "T" }, { id: "a", title: "Dup" }] },
  ]) {
    const result = await service.send({ to: CONTACT_JID, body: "hi", options: bad });
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.equal(result.error.code, "INVALID_OPTIONS", JSON.stringify(bad));
  }
  assert.equal(mock.sent.length, 0);

  // Plain sends without options are unchanged.
  const plain = await service.send({ to: CONTACT_JID, body: "plain" });
  assert.equal(plain.ok, true);
  assert.equal(plain.interactive, undefined);
  assert.equal(mock.sent[0].content, "plain");
});

test("phase7 service: inbound '2' emits interactive_reply and stores it; other replies stay plain", async (t) => {
  const { service, mock } = await startTestService(t);
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));

  const sent = await service.send({ to: CONTACT_JID, body: "When works?", options: BUTTONS });
  assert.equal(sent.ok, true);
  broadcast.length = 0;

  // Reply "2": a message event AND an interactive_reply event.
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0R2", { body: "2", timestamp: NOW + 10 }));
  assert.equal(broadcast.filter((e) => e.event === "message").length, 1);
  const reply = broadcast.find((e) => e.event === "interactive_reply");
  assert.ok(reply, "interactive_reply event expected");
  assert.equal(reply.optionId, "afternoon");
  assert.equal(reply.label, "Afternoon");
  assert.equal(reply.originalMessageId, sent.messageId);
  assert.equal(reply.messageId, "false_15551234567@c.us_3EB0R2");
  assert.equal(reply.chatId, CONTACT_JID);
  assert.equal(reply.body, "2");

  // The stored record keeps the raw reply plus the normalised fields.
  const stored = service.getStoredMessage("false_15551234567@c.us_3EB0R2");
  assert.ok(stored);
  assert.equal(stored.body, "2");
  assert.deepEqual(stored.interactiveReply, {
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: sent.messageId,
  });
  // And it replays with the interactiveReply field.
  const replayed = service.getStoredMessages({ chatId: CONTACT_JID });
  assert.equal(replayed.messages[0].interactiveReply.optionId, "afternoon");

  // The window is one-shot: a second "1" is a plain message only.
  broadcast.length = 0;
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0R3", { body: "1", timestamp: NOW + 20 }));
  assert.equal(broadcast.filter((e) => e.event === "message").length, 1);
  assert.equal(broadcast.filter((e) => e.event === "interactive_reply").length, 0);
  assert.equal(service.getStoredMessage("false_15551234567@c.us_3EB0R3").interactiveReply, null);
});

// TC-14a live: sent to a phone number, the reply arrives in a
// different-digit @lid chat. The sent message id carries that @lid
// as its remote, so the pending entry is registered under it too.
test("phase7 service: inbound '1' from a @lid chat matches options sent to a phone number (TC-14a)", async (t) => {
  const LID = "244410113613956@lid";
  const { service, mock } = await startTestService(t, {
    mockOverrides: {
      sendMessage: async (to, content, options = {}) => {
        mock.sent.push({ to, content, options });
        return { id: { _serialized: `true_244410113613956@lid_3EB0C213` } };
      },
    },
  });
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));
  const sent = await service.send({ to: "923124706501@c.us", body: "When?", options: BUTTONS });
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, "true_244410113613956@lid_3EB0C213");
  mock.emit(
    "message",
    rawMessage("false_244410113613956@lid_3EB02ECA", {
      body: "1",
      from: LID,
      timestamp: NOW + 10,
      id: { _serialized: "false_244410113613956@lid_3EB02ECA", fromMe: false, remote: LID },
    })
  );
  // forwardMsg hydrates asynchronously only when a quote is present;
  // this plain reply is processed synchronously, but await a tick
  // anyway so the async handler has run.
  await new Promise((r) => setTimeout(r, 10));
  const reply = broadcast.find((e) => e.event === "interactive_reply");
  assert.ok(reply, "interactive_reply event expected from @lid reply");
  assert.equal(reply.optionId, "morning");
  assert.equal(reply.originalMessageId, sent.messageId);
  assert.equal(service.getStoredMessage("false_244410113613956@lid_3EB02ECA").interactiveReply.optionId, "morning");
});

// TC-3 live: a quote-reply whose _data has no hydrated quotedMsg,
// only quotedStanzaID, and whose getQuotedMessage() returns the
// quoted message — the stored summary must carry quotedMsg.
test("phase7 service: inbound quote-reply is hydrated via getQuotedMessage (TC-3)", async (t) => {
  const { service, mock } = await startTestService(t);
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));
  const quoted = {
    id: { _serialized: "true_244410113613956@lid_3EB0F1AB" },
    from: "244410113613956@lid",
    fromMe: false,
    body: "Live test TC-3 A — please reply to this message with a quote.",
    type: "chat",
    hasMedia: false,
  };
  mock.emit(
    "message",
    rawMessage("false_244410113613956@lid_3EB0563D", {
      body: "quoted reply here",
      from: "244410113613956@lid",
      timestamp: NOW + 10,
      hasQuotedMsg: false,
      _data: { quotedStanzaID: "true_244410113613956@lid_3EB0F1AB", quotedParticipant: "244410113613956@lid" },
      getQuotedMessage: async () => quoted,
      id: { _serialized: "false_244410113613956@lid_3EB0563D", fromMe: false, remote: "244410113613956@lid" },
    })
  );
  await new Promise((r) => setTimeout(r, 50));
  const stored = service.getStoredMessage("false_244410113613956@lid_3EB0563D");
  assert.ok(stored, "reply should be stored");
  assert.equal(stored.hasQuotedMsg, true);
  assert.ok(stored.quotedMsg, "quotedMsg should be hydrated");
  assert.equal(stored.quotedMsg.id, "true_244410113613956@lid_3EB0F1AB");
  assert.equal(stored.quotedMsg.body, "Live test TC-3 A — please reply to this message with a quote.");
});

test("phase7 service: label reply matches; free text and out-of-range do not; own messages never match", async (t) => {
  const { service, mock } = await startTestService(t);
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));
  const sent = await service.send({ to: CONTACT_JID, body: "When works?", options: BUTTONS });

  // Label text (case-insensitive) matches.
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0L1", { body: "evening", timestamp: NOW + 10 }));
  let reply = broadcast.find((e) => e.event === "interactive_reply");
  assert.ok(reply);
  assert.equal(reply.optionId, "evening");
  assert.equal(reply.originalMessageId, sent.messageId);

  // New options message, then free text and out-of-range: plain only.
  broadcast.length = 0;
  await service.send({ to: CONTACT_JID, body: "Again?", options: BUTTONS });
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0F1", { body: "maybe later", timestamp: NOW + 20 }));
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0F2", { body: "7", timestamp: NOW + 21 }));
  assert.equal(broadcast.filter((e) => e.event === "interactive_reply").length, 0);
  assert.equal(broadcast.filter((e) => e.event === "message").length, 2);

  // An own message ("message_create" echo of the sent options text) never
  // matches, even if its body is a bare number.
  broadcast.length = 0;
  mock.emit(
    "message_create",
    rawMessage("true_15551234567@c.us_3EB0OWN", {
      body: "1",
      fromMe: true,
      from: "me",
      timestamp: NOW + 30,
    })
  );
  assert.equal(broadcast.filter((e) => e.event === "interactive_reply").length, 0);
});

test("phase7 service: expired option window never matches; timeout is configurable", async (t) => {
  let nowMs = Date.now();
  const { service, mock } = await startTestService(t, {
    interactiveOptions: new PendingOptionsStore({ timeoutMs: 1000, nowFn: () => nowMs }),
  });
  const broadcast = [];
  service.subscribe((e) => broadcast.push(e));
  await service.send({ to: CONTACT_JID, body: "When?", options: BUTTONS });
  nowMs += 1001; // past the 1 s window
  mock.emit("message", rawMessage("false_15551234567@c.us_3EB0EXP", { body: "1", timestamp: NOW + 10 }));
  assert.equal(broadcast.filter((e) => e.event === "interactive_reply").length, 0);
  assert.equal(service.getStoredMessage("false_15551234567@c.us_3EB0EXP").interactiveReply, null);
});

test("phase7 service: options send enqueues in queue mode and registers at drain time", async (t) => {
  const { service, mock } = await startTestService(t, {
    queueConfig: { enabled: true, delayMs: 5, jitterMs: 0, perContactCooldownMs: 0, dailyCap: 0 },
  });
  assert.equal(service.queueEnabled(), true);
  const result = await service.send({ to: CONTACT_JID, body: "When?", options: BUTTONS });
  assert.equal(result.ok, true);
  assert.equal(result.queued, true);
  assert.ok(result.queueId);
  // Nothing sent yet; no pending options until the worker drains.
  assert.equal(mock.sent.length, 0);
  assert.equal(service._interactiveOptions.pending(CONTACT_JID), null);
  // Wait for the worker to drain.
  for (let i = 0; i < 50 && mock.sent.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0].content.includes("1. Morning"), true);
  const pending = service._interactiveOptions.pending(CONTACT_JID);
  assert.ok(pending);
  assert.equal(pending.items.length, 3);
});

test("phase7 service: normalizeStoredMessage keeps interactiveReply, null otherwise", () => {
  const rec = normalizeStoredMessage({
    id: "m1",
    chatId: CONTACT_JID,
    body: "2",
    timestamp: NOW,
    interactiveReply: { optionId: "afternoon", label: "Afternoon", originalMessageId: "true_1" },
  });
  assert.deepEqual(rec.interactiveReply, {
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: "true_1",
  });
  const plain = normalizeStoredMessage({ id: "m2", chatId: CONTACT_JID, body: "hi", timestamp: NOW });
  assert.equal(plain.interactiveReply, null);
});

// ---------------------------------------------------------------------------
// Polls (service level, mocked client)
// ---------------------------------------------------------------------------

test("phase7 poll: sendPoll sends a native Poll with the question, options and allowMultiple", async (t) => {
  const { service, mock } = await startTestService(t);
  const opened = [];
  mock.interface = { openChatWindow: async (chatId) => { opened.push({ chatId, sendCount: mock.sent.length }); } };
  const result = await service.sendPoll({
    to: CONTACT_JID,
    question: "Lunch?",
    options: ["Pizza", "Sushi"],
    allowMultiple: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.question, "Lunch?");
  assert.deepEqual(result.options, ["Pizza", "Sushi"]);
  assert.equal(result.allowMultiple, true);
  assert.equal(mock.sent.length, 1);
  const poll = mock.sent[0].content;
  assert.equal(poll.pollName, "Lunch?");
  assert.deepEqual(poll.pollOptions, [
    { name: "Pizza", localId: 0 },
    { name: "Sushi", localId: 1 },
  ]);
  assert.equal(poll.options.allowMultipleAnswers, true);
  assert.deepEqual(opened, [{ chatId: CONTACT_JID, sendCount: 1 }]);
  // Delivery tracking applies to the poll send.
  assert.equal(service.getDeliveryStatus(result.messageId).status, "sent");

  // Single-choice (allowMultiple omitted) defaults to false.
  const single = await service.sendPoll({ to: CONTACT_JID, question: "One?", options: ["A", "B"] });
  assert.equal(single.ok, true);
  assert.equal(single.allowMultiple, false);
  assert.equal(mock.sent[1].content.options.allowMultipleAnswers, false);
});

test("phase7 poll: open-chat errors do not fail an accepted poll send", async (t) => {
  const { service, mock } = await startTestService(t);
  mock.interface = { openChatWindow: async () => { throw new Error("open failed"); } };
  const result = await service.sendPoll({ to: CONTACT_JID, question: "Question?", options: ["A", "B"] });
  assert.equal(mock.sent.length, 1);
  assert.equal(result.ok, true);
  assert.match(result.messageId, /^true_/);
});

test("phase7 non-poll sends do not open a chat window", async (t) => {
  const { service, mock } = await startTestService(t);
  let openCalls = 0;
  mock.interface = { openChatWindow: async () => { openCalls += 1; } };
  const result = await service.send({ to: CONTACT_JID, body: "ordinary message" });
  assert.equal(result.ok, true);
  assert.equal(openCalls, 0);
});

test("phase7 poll: sendPoll validates question and options", async (t) => {
  const { service, mock } = await startTestService(t);
  const bad = [
    [{ to: CONTACT_JID, question: "", options: ["A", "B"] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "   ", options: ["A", "B"] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "x".repeat(256), options: ["A", "B"] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: ["Only one"] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: [] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: Array.from({ length: 13 }, (_, i) => `O${i}`) }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: ["A", ""] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: ["A", "x".repeat(101)] }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: "not-an-array" }, "BAD_REQUEST"],
    [{ to: CONTACT_JID, question: "Q?", options: ["A", "B"], allowMultiple: "yes" }, "BAD_REQUEST"],
    [{ question: "Q?", options: ["A", "B"] }, "BAD_REQUEST"],
  ];
  for (const [args, code] of bad) {
    const result = await service.sendPoll(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, code, JSON.stringify(args));
  }
  assert.equal(mock.sent.length, 0);
  // Exactly 12 options is fine.
  const max = await service.sendPoll({
    to: CONTACT_JID,
    question: "Q?",
    options: Array.from({ length: 12 }, (_, i) => `O${i}`),
  });
  assert.equal(max.ok, true);
});

// ---------------------------------------------------------------------------
// Profile (service level, mocked client)
// ---------------------------------------------------------------------------

test("phase7 profile: getProfile reads number, name and about from the client", async (t) => {
  const { service } = await startTestService(t);
  const result = await service.getProfile();
  assert.equal(result.ok, true);
  assert.equal(result.number, "15551234567");
  assert.equal(result.name, "Hanzla");
  assert.equal(result.about, "Available for work");
});

test("phase7 profile: getProfile tolerates a missing about and a missing contact", async (t) => {
  const { service } = await startTestService(t, {
    mockOverrides: {
      getContactById: async () => ({ getAbout: async () => { throw new Error("privacy"); } }),
    },
  });
  const result = await service.getProfile();
  assert.equal(result.ok, true);
  assert.equal(result.about, null);
  assert.equal(result.number, "15551234567");
});

test("phase7 profile: updateProfile sets name and about, returns the fresh profile", async (t) => {
  const { service, mock } = await startTestService(t);
  const result = await service.updateProfile({ name: "Hanzla Ahmad", about: "Busy building" });
  assert.equal(result.ok, true);
  assert.equal(mock.calls.setDisplayName, "Hanzla Ahmad");
  assert.equal(mock.calls.setStatus, "Busy building");
  assert.equal(result.name, "Hanzla Ahmad");

  // Name only / about only.
  mock.calls.setDisplayName = undefined;
  const nameOnly = await service.updateProfile({ name: "Hanzla" });
  assert.equal(nameOnly.ok, true);
  assert.equal(mock.calls.setDisplayName, "Hanzla");

  const aboutOnly = await service.updateProfile({ about: "" });
  assert.equal(aboutOnly.ok, true);
  assert.equal(mock.calls.setStatus, "");
});

test("phase7 profile: updateProfile validates input and reports unsupported clients", async (t) => {
  const { service, mock } = await startTestService(t);
  for (const [args, code] of [
    [{}, "BAD_REQUEST"],
    [{ name: "" }, "BAD_REQUEST"],
    [{ name: "   " }, "BAD_REQUEST"],
    [{ name: "x".repeat(101) }, "BAD_REQUEST"],
    [{ name: 42 }, "BAD_REQUEST"],
    [{ about: "x".repeat(140) }, "BAD_REQUEST"],
    [{ about: 42 }, "BAD_REQUEST"],
  ]) {
    const result = await service.updateProfile(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, code, JSON.stringify(args));
  }
  assert.equal(mock.calls.setDisplayName, undefined);

  // A client without setDisplayName reports NOT_SUPPORTED, nothing set.
  // (Object.assign with an `undefined` override value clears the method.)
  const noName = await startTestService(t, {
    mockOverrides: { setDisplayName: undefined },
  });
  const unsupported = await noName.service.updateProfile({ name: "New" });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error.code, "NOT_SUPPORTED");
  assert.equal(noName.mock.calls.setStatus, undefined);

  // setDisplayName returning false (WhatsApp refused) is NOT_SUPPORTED.
  // TC-13: the refusal is per-field — the about update is still
  // attempted independently instead of being short-circuited.
  const refused = await startTestService(t, {
    mockOverrides: { setDisplayName: async () => false },
  });
  const refusedResult = await refused.service.updateProfile({ name: "New", about: "x" });
  assert.equal(refusedResult.ok, false);
  assert.equal(refusedResult.error.code, "NOT_SUPPORTED");
  assert.equal(refusedResult.results.name.ok, false);
  assert.equal(refusedResult.results.name.code, "NOT_SUPPORTED");
  assert.equal(refusedResult.results.about.ok, true);
  assert.equal(refused.mock.calls.setStatus, "x");

  // setStatus throwing "setMyStatus is not a function" (live TC-13:
  // WhatsApp Web no longer exposes it) is NOT_SUPPORTED, honestly,
  // with the real message surfaced — not PROFILE_UPDATE_FAILED.
  const noAbout = await startTestService(t, {
    mockOverrides: {
      setStatus: async () => {
        throw new Error("window.require(...).setMyStatus is not a function");
      },
    },
  });
  const aboutResult = await noAbout.service.updateProfile({ name: "New", about: "x" });
  assert.equal(aboutResult.ok, false);
  assert.equal(aboutResult.error.code, "NOT_SUPPORTED");
  assert.equal(aboutResult.results.about.ok, false);
  assert.equal(aboutResult.results.about.code, "NOT_SUPPORTED");
  assert.equal(aboutResult.results.about.message.includes("setMyStatus"), true);
  // The name update still succeeded independently.
  assert.equal(aboutResult.results.name.ok, true);
  assert.equal(noAbout.mock.calls.setDisplayName, "New");

  // A different setStatus throw is surfaced with its real message.
  const aboutThrow = await startTestService(t, {
    mockOverrides: {
      setStatus: async () => {
        throw new Error("boom-timeout");
      },
    },
  });
  const throwResult = await aboutThrow.service.updateProfile({ about: "x" });
  assert.equal(throwResult.ok, false);
  assert.equal(throwResult.error.code, "PROFILE_UPDATE_FAILED");
  assert.equal(throwResult.error.message, "boom-timeout");
  assert.equal(throwResult.results.about.message, "boom-timeout");
});

// ---------------------------------------------------------------------------
// Typing / recording (service level, mocked client)
// ---------------------------------------------------------------------------

test("phase7 typing: setTyping starts and clears typing; setRecording starts recording", async (t) => {
  const { service, mock } = await startTestService(t);
  const start = await service.setTyping({ chatId: CONTACT_JID, typing: true });
  assert.equal(start.ok, true);
  assert.deepEqual({ chatId: start.chatId, typing: start.typing }, { chatId: CONTACT_JID, typing: true });
  assert.equal(mock.calls.typing, 1);

  const stop = await service.setTyping({ chatId: CONTACT_JID, typing: false });
  assert.equal(stop.ok, true);
  assert.equal(stop.typing, false);
  assert.equal(mock.calls.cleared, 1);

  const rec = await service.setRecording({ chatId: CONTACT_JID });
  assert.equal(rec.ok, true);
  assert.equal(rec.recording, true);
  assert.equal(mock.calls.recording, 1);
});

test("phase7 typing: unknown chat is 404, non-boolean typing is 400", async (t) => {
  const { service } = await startTestService(t);
  const unknown = await service.setTyping({ chatId: "15550001111@c.us", typing: true });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "NOT_FOUND");
  const unknownRec = await service.setRecording({ chatId: "15550001111@c.us" });
  assert.equal(unknownRec.ok, false);
  assert.equal(unknownRec.error.code, "NOT_FOUND");
  for (const bad of [undefined, "yes", 1, null]) {
    const result = await service.setTyping({ chatId: CONTACT_JID, typing: bad });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "BAD_REQUEST");
  }
  const noChat = await service.setTyping({ chatId: "", typing: true });
  assert.equal(noChat.ok, false);
  assert.equal(noChat.error.code, "BAD_REQUEST");
});

test("phase7 typing: a chat without the state methods is a no-op 200, not a 409", async (t) => {
  const { service } = await startTestService(t, {
    mockOverrides: {
      getChatById: async () => ({ id: { _serialized: CONTACT_JID } }),
    },
  });
  const typing = await service.setTyping({ chatId: CONTACT_JID, typing: true });
  assert.equal(typing.ok, true);
  assert.equal(typing.typing, false);
  assert.equal(typing.supported, false);
  const cleared = await service.setTyping({ chatId: CONTACT_JID, typing: false });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.typing, false);
  const recording = await service.setRecording({ chatId: CONTACT_JID });
  assert.equal(recording.ok, true);
  assert.equal(recording.recording, false);
  assert.equal(recording.supported, false);
});

// ---------------------------------------------------------------------------
// HTTP: /send with options, /send-poll, /profile, /chat/:id/typing|recording
// ---------------------------------------------------------------------------

test("phase7 http: POST /send with options, and scope enforcement", async (t) => {
  const { base, mock, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const sendHeaders = { "x-wa-token": sendKey, "content-type": "application/json" };
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });

  const res = await fetch(`${base}/send`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ to: CONTACT_JID, message: "When?", options: BUTTONS }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.interactive, true);
  assert.equal(body.options.kind, "buttons");
  assert.equal(mock.sent[0].content.includes("1. Morning"), true);

  // Bad options -> 400 INVALID_OPTIONS, nothing sent.
  const badRes = await fetch(`${base}/send`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ to: CONTACT_JID, message: "When?", options: { buttons: [] } }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, "INVALID_OPTIONS");
  assert.equal(mock.sent.length, 1);

  // A read key may not send.
  const forbidden = await fetch(`${base}/send`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ to: CONTACT_JID, message: "When?", options: BUTTONS }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "FORBIDDEN_SCOPE");
});

test("phase7 http: POST /send-poll and GET/POST /profile over REST", async (t) => {
  const { base, mock, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const sendHeaders = { "x-wa-token": sendKey, "content-type": "application/json" };
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const readHeaders = { "x-wa-token": readKey };

  const pollRes = await fetch(`${base}/send-poll`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ to: CONTACT_JID, question: "Lunch?", options: ["Pizza", "Sushi"], allowMultiple: false }),
  });
  assert.equal(pollRes.status, 200);
  const pollBody = await pollRes.json();
  assert.equal(pollBody.ok, true);
  assert.equal(pollBody.question, "Lunch?");
  assert.equal(mock.sent[0].content.pollName, "Lunch?");

  const pollId = pollBody.messageId;
  mock.getMessageById = async () => ({
    id: { _serialized: pollId }, type: "poll_creation",
    getPollVotes: async () => [{ voter: CONTACT_JID, selectedOptions: [{ name: "Pizza", localId: 0 }], interractedAtTs: 1234 }],
  });
  const votesRes = await fetch(`${base}/polls/votes?${new URLSearchParams({ messageId: pollId })}`, { headers: readHeaders });
  assert.equal(votesRes.status, 200);
  assert.deepEqual((await votesRes.json()).votes, [{ voter: CONTACT_JID, selectedOptions: [{ name: "Pizza", localId: 0 }], timestamp: 1234 }]);
  const forbiddenVotes = await fetch(`${base}/polls/votes?messageId=${encodeURIComponent(pollId)}`);
  assert.equal(forbiddenVotes.status, 401);

  // One option -> 400 BAD_REQUEST.
  const badPoll = await fetch(`${base}/send-poll`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ to: CONTACT_JID, question: "Lunch?", options: ["Pizza"] }),
  });
  assert.equal(badPoll.status, 400);
  assert.equal((await badPoll.json()).error.code, "BAD_REQUEST");

  // Read key may not send a poll.
  const forbiddenPoll = await fetch(`${base}/send-poll`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ to: CONTACT_JID, question: "Lunch?", options: ["Pizza", "Sushi"] }),
  });
  assert.equal(forbiddenPoll.status, 403);

  // Profile read (read key) and update (send key).
  const getRes = await fetch(`${base}/profile`, { headers: readHeaders });
  assert.equal(getRes.status, 200);
  const profile = await getRes.json();
  assert.equal(profile.ok, true);
  assert.equal(profile.number, "15551234567");
  assert.equal(profile.name, "Hanzla");
  assert.equal(profile.about, "Available for work");

  const updateRes = await fetch(`${base}/profile`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ about: "Out for lunch" }),
  });
  assert.equal(updateRes.status, 200);
  assert.equal((await updateRes.json()).ok, true);
  assert.equal(mock.calls.setStatus, "Out for lunch");

  // Empty profile update -> 400; read key may not update -> 403.
  const emptyRes = await fetch(`${base}/profile`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).error.code, "BAD_REQUEST");
  const forbiddenProfile = await fetch(`${base}/profile`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ name: "Nope" }),
  });
  assert.equal(forbiddenProfile.status, 403);
});

test("phase7 poll vote updates normalize object voters and preserve exact serialized JIDs", async (t) => {
  const { service, mock } = await startTestService(t);
  const events = [];
  service.subscribe((event) => events.push(event));
  mock.emit("vote_update", {
    parentMessage: { id: { _serialized: "poll-123" } }, voter: { _serialized: CONTACT_JID },
    selectedOptions: [{ name: "Sushi", localId: 1 }], interractedAtTs: 4567,
  });
  mock.emit("vote_update", {
    parentMessage: { id: { _serialized: "poll-123" } }, voter: "778899@lid",
    selectedOptions: [{ name: "Sushi", localId: 1 }], interractedAtTs: 4568,
  });
  mock.emit("vote_update", {
    parentMsgKey: { $1: "poll-parent-key-only" }, voter: "778899@lid",
    selectedOptions: [{ name: "Tea", localId: 0 }], interractedAtTs: 4569,
  });
  assert.deepEqual(events, [
    { event: "poll_vote", pollMessageId: "poll-123", voter: CONTACT_JID, selectedOptions: [{ name: "Sushi", localId: 1 }], timestamp: 4567 },
    { event: "poll_vote", pollMessageId: "poll-123", voter: "778899@lid", selectedOptions: [{ name: "Sushi", localId: 1 }], timestamp: 4568 },
    { event: "poll_vote", pollMessageId: "poll-parent-key-only", voter: "778899@lid", selectedOptions: [{ name: "Tea", localId: 0 }], timestamp: 4569 },
  ]);
});

test("phase7 http: POST /chat/:id/typing and /recording over REST", async (t) => {
  const { base, mock, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const sendHeaders = { "x-wa-token": sendKey, "content-type": "application/json" };
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });

  const typingRes = await fetch(`${base}/chat/${encodeURIComponent(CONTACT_JID)}/typing`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ typing: true }),
  });
  assert.equal(typingRes.status, 200);
  const typingBody = await typingRes.json();
  assert.equal(typingBody.ok, true);
  assert.equal(typingBody.typing, true);
  assert.equal(mock.calls.typing, 1);

  const stopRes = await fetch(`${base}/chat/${encodeURIComponent(CONTACT_JID)}/typing`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ typing: false }),
  });
  assert.equal(stopRes.status, 200);
  assert.equal((await stopRes.json()).typing, false);
  assert.equal(mock.calls.cleared, 1);

  const recRes = await fetch(`${base}/chat/${encodeURIComponent(CONTACT_JID)}/recording`, {
    method: "POST",
    headers: sendHeaders,
  });
  assert.equal(recRes.status, 200);
  assert.equal((await recRes.json()).recording, true);
  assert.equal(mock.calls.recording, 1);

  // Unknown chat -> 404; non-boolean typing -> 400; read key -> 403.
  const unknownRes = await fetch(`${base}/chat/${encodeURIComponent("15550001111@c.us")}/typing`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ typing: true }),
  });
  assert.equal(unknownRes.status, 404);
  assert.equal((await unknownRes.json()).error.code, "NOT_FOUND");
  const badRes = await fetch(`${base}/chat/${encodeURIComponent(CONTACT_JID)}/typing`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ typing: "yes" }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, "BAD_REQUEST");
  const forbidden = await fetch(`${base}/chat/${encodeURIComponent(CONTACT_JID)}/typing`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ typing: true }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "FORBIDDEN_SCOPE");
});

// ---------------------------------------------------------------------------
// Webhook: interactive_reply reaches subscribed endpoints
// ---------------------------------------------------------------------------

test("phase7 webhook: interactive_reply dispatches to a subscribed endpoint", async (t) => {
  const dir = tmpDir(t, "wa-phase7-webhook-");
  const captured = [];
  const queue = { enqueue: (item) => captured.push(item) };
  const bridge = new WebhookBridge({ queue, dataDir: dir });

  const server = require("http").createServer((req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;

  createEndpoint(
    {
      url: `http://127.0.0.1:${port}/hook`,
      name: "CRM",
      events: ["interactive_reply"],
      privacy: { includeContent: true, includeSenderName: true, includeMediaMetadata: true },
      security: { allowLocalhost: true, requireHttps: false },
    },
    dir
  );

  bridge.handleBroadcastEvent({
    event: "interactive_reply",
    messageId: "false_15551234567@c.us_3EB0R2",
    id: "false_15551234567@c.us_3EB0R2",
    chatId: CONTACT_JID,
    chatName: "Alice",
    from: CONTACT_JID,
    senderName: "Alice",
    author: null,
    body: "2",
    timestamp: NOW,
    isGroup: false,
    fromMe: false,
    hasMedia: false,
    type: "chat",
    quotedMsg: null,
    ack: null,
    mentionedJidList: [],
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: "true_15551234567@c.us_3EB00001",
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].eventType, "interactive_reply");
  const payload = captured[0].payload;
  assert.equal(payload.event, "interactive_reply");
  assert.equal(payload.data.optionId, "afternoon");
  assert.equal(payload.data.label, "Afternoon");
  assert.equal(payload.data.originalMessageId, "true_15551234567@c.us_3EB00001");
  assert.equal(payload.data.messageId, "false_15551234567@c.us_3EB0R2");
  assert.equal(payload.data.body, "2");

  // A duplicate broadcast of the same reply is not dispatched twice.
  bridge.handleBroadcastEvent({
    event: "interactive_reply",
    messageId: "false_15551234567@c.us_3EB0R2",
    id: "false_15551234567@c.us_3EB0R2",
    chatId: CONTACT_JID,
    from: CONTACT_JID,
    body: "2",
    timestamp: NOW,
    isGroup: false,
    fromMe: false,
    mentionedJidList: [],
    optionId: "afternoon",
    label: "Afternoon",
    originalMessageId: "true_15551234567@c.us_3EB00001",
  });
  assert.equal(captured.length, 1);
});

test("phase7 webhook: poll_vote delivers exact poll JID and updated selections to subscribers", async (t) => {
  const dir = tmpDir(t, "wa-phase7-poll-webhook-");
  const captured = [];
  const bridge = new WebhookBridge({ queue: { enqueue: (item) => captured.push(item) }, dataDir: dir });
  createEndpoint({
    url: "http://127.0.0.1:43891/poll-hook",
    name: "CRM poll listener",
    events: ["poll_vote"],
    privacy: { includeContent: true, includeSenderName: true, includeMediaMetadata: true },
    security: { allowLocalhost: true, requireHttps: false },
  }, dir);

  const event = {
    event: "poll_vote",
    pollMessageId: "true_244410113613956@lid_3EB0POLL",
    voter: "244410113613956@lid",
    selectedOptions: [{ name: "Later", localId: 1 }],
    timestamp: 1_797_000_000_123,
  };
  bridge.handleBroadcastEvent(event);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].eventType, "poll_vote");
  assert.equal(captured[0].payload.event, "poll_vote");
  assert.equal(captured[0].payload.data.pollMessageId, event.pollMessageId);
  assert.equal(captured[0].payload.data.voter, event.voter);
  assert.deepEqual(captured[0].payload.data.selectedOptions, event.selectedOptions);
  assert.equal(captured[0].payload.data.timestamp, event.timestamp);
  assert.equal(captured[0].payload.timestamp, Math.floor(event.timestamp / 1000));
  assert.equal(isEventEligible("poll_vote", captured[0].payload), true);

  bridge.handleBroadcastEvent(event);
  assert.equal(captured.length, 1, "an identical event is deduplicated");
  bridge.handleBroadcastEvent({ ...event, selectedOptions: [{ name: "Soon", localId: 0 }] });
  assert.equal(captured.length, 2, "a changed selection is delivered even when WhatsApp reuses its timestamp");
});

test("phase7 poll_vote webhook privacy can redact voter identity and selected choices", () => {
  const payload = { event: "poll_vote", data: { pollMessageId: "poll-id", voter: "123@c.us", selectedOptions: [{ name: "Yes", localId: 0 }] } };
  const redacted = applyPrivacyFilter(payload, { includeContent: false, includeSenderName: false });
  assert.equal(redacted.data.voter, null);
  assert.deepEqual(redacted.data.selectedOptions, []);
  assert.equal(redacted.data.voterRedacted, true);
  assert.equal(redacted.data.contentRedacted, true);
  assert.equal(payload.data.voter, "123@c.us", "privacy filtering does not mutate the shared source payload");
  assert.equal(isEventEligible("poll_vote", { event: "poll_vote", data: { pollMessageId: "poll-id", selectedOptions: [{ name: "Yes", localId: 0 }] } }), true);
  assert.equal(isEventEligible("poll_vote", { event: "poll_vote", data: { pollMessageId: "poll-id", selectedOptions: [{ localId: "bad" }] } }), false);
  assert.equal(isEventEligible("poll_vote", { event: "poll_vote", data: { pollMessageId: "poll-id", selectedOptions: [{ localId: -1 }] } }), false);
});
