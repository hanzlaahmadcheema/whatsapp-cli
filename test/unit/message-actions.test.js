"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");

const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const { createMcpServer } = require("../../src/mcp/server");
const { messageSummary } = require("../../src/conversation");

// Serialized ids in the whatsapp-web.js shape: <fromMe>_<remote>_<stanza>.
const QUOTED_ID = "false_15551234567@c.us_3EB0ABC";
const OWN_ID = "true_15551234567@c.us_3EB0DEF";
const OTHER_ID = "false_15551234567@c.us_3EB0GHI";
const UNKNOWN_ID = "false_15551234567@c.us_3EB0ZZZ";

function makeMockMessage({ id = OWN_ID, fromMe = true, editable = true } = {}) {
  const calls = { react: [], edit: [], delete: [] };
  const msg = {
    id: { _serialized: id, fromMe, remote: "15551234567@c.us" },
    fromMe,
    react: async (emoji) => {
      calls.react.push(emoji);
    },
    edit: async (content) => {
      calls.edit.push(content);
      if (!editable) return null;
      return { id: { _serialized: id } };
    },
    delete: async (everyone) => {
      calls.delete.push(everyone);
    },
    _calls: calls,
  };
  return msg;
}

function makeMockClient() {
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.sendCalls = [];
  mock.sendMessage = async (to, body, options) => {
    mock.sendCalls.push({ to, body, options });
    return { id: { _serialized: `m:${to}:${body}` } };
  };
  mock.messages = new Map();
  // Mirrors whatsapp-web.js 1.34.7 Client.getMessageById: malformed ids
  // throw, unknown well-formed ids resolve to null.
  mock.getMessageById = async (id) => {
    if (mock.messages.has(id)) return mock.messages.get(id);
    const params = String(id).split("_");
    if (params.length !== 3 && params.length !== 4) {
      throw new Error("Invalid serialized message id specified");
    }
    return null;
  };
  mock.getChats = async () => [];
  mock.getContacts = async () => [];
  return mock;
}

async function setupService(mock) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => mock);
  const service = new WhatsAppService({});
  await service.start();
  service.state = STATE.READY;
  return service;
}

// ---- quote-reply ----

test("send with a resolvable quotedMessageId sends a quote-reply and echoes it", async () => {
  const mock = makeMockClient();
  mock.messages.set(QUOTED_ID, makeMockMessage({ id: QUOTED_ID, fromMe: false }));
  const service = await setupService(mock);
  try {
    const res = await service.send({ to: "15551234567@c.us", body: "replying", quotedMessageId: QUOTED_ID });
    assert.equal(res.ok, true);
    assert.equal(res.quotedMessageId, QUOTED_ID);
    assert.equal(mock.sendCalls.length, 1);
    assert.deepEqual(mock.sendCalls[0].options, { quotedMessageId: QUOTED_ID });
  } finally {
    service.stop();
  }
});

test("send with an unknown quoted id fails INVALID_QUOTED_MESSAGE and sends nothing", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    const res = await service.send({ to: "15551234567@c.us", body: "replying", quotedMessageId: UNKNOWN_ID });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "INVALID_QUOTED_MESSAGE");
    assert.equal(mock.sendCalls.length, 0);
  } finally {
    service.stop();
  }
});

test("send with a malformed quoted id fails INVALID_QUOTED_MESSAGE and sends nothing", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    const res = await service.send({ to: "15551234567@c.us", body: "replying", quotedMessageId: "not-an-id" });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "INVALID_QUOTED_MESSAGE");
    assert.equal(mock.sendCalls.length, 0);
  } finally {
    service.stop();
  }
});

test("send without quotedMessageId passes no options (existing behaviour unchanged)", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    const res = await service.send({ to: "15551234567@c.us", body: "hi" });
    assert.equal(res.ok, true);
    assert.equal(res.quotedMessageId, null);
    assert.equal(mock.sendCalls[0].options, undefined);
  } finally {
    service.stop();
  }
});

// ---- reactions ----

test("reactToMessage reacts, and an empty emoji removes the reaction", async () => {
  const mock = makeMockClient();
  const msg = makeMockMessage({ id: QUOTED_ID, fromMe: false });
  mock.messages.set(QUOTED_ID, msg);
  const service = await setupService(mock);
  try {
    const res = await service.reactToMessage({ messageId: QUOTED_ID, emoji: "👍" });
    assert.equal(res.ok, true);
    assert.equal(res.removed, false);
    assert.deepEqual(msg._calls.react, ["👍"]);

    const removed = await service.reactToMessage({ messageId: QUOTED_ID, emoji: "" });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.deepEqual(msg._calls.react, ["👍", ""]);
  } finally {
    service.stop();
  }
});

test("reactToMessage rejects non-emoji and multi-emoji input with INVALID_REACTION", async () => {
  const mock = makeMockClient();
  const msg = makeMockMessage({ id: QUOTED_ID, fromMe: false });
  mock.messages.set(QUOTED_ID, msg);
  const service = await setupService(mock);
  try {
    for (const bad of ["hello", "👍👍", "👍 ", "ab"]) {
      const res = await service.reactToMessage({ messageId: QUOTED_ID, emoji: bad });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "INVALID_REACTION");
    }
    assert.deepEqual(msg._calls.react, []);
    // ZWJ sequences, flags and skin tones are one emoji
    for (const good of ["👨‍👩‍👧", "🇵🇰", "👋🏽", "❤️"]) {
      const res = await service.reactToMessage({ messageId: QUOTED_ID, emoji: good });
      assert.equal(res.ok, true);
    }
  } finally {
    service.stop();
  }
});

test("reactToMessage returns NOT_FOUND for an unknown message id", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    const res = await service.reactToMessage({ messageId: UNKNOWN_ID, emoji: "👍" });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "NOT_FOUND");
  } finally {
    service.stop();
  }
});

// ---- edit ----

test("editMessage edits and reports NOT_SUPPORTED when the library returns null", async () => {
  const mock = makeMockClient();
  const editable = makeMockMessage({ id: OWN_ID, editable: true });
  const locked = makeMockMessage({ id: OTHER_ID, fromMe: false, editable: false });
  mock.messages.set(OWN_ID, editable);
  mock.messages.set(OTHER_ID, locked);
  const service = await setupService(mock);
  try {
    const res = await service.editMessage({ messageId: OWN_ID, text: "fixed" });
    assert.equal(res.ok, true);
    assert.equal(res.editedMessageId, OWN_ID);
    assert.deepEqual(editable._calls.edit, ["fixed"]);

    const notSupported = await service.editMessage({ messageId: OTHER_ID, text: "fixed" });
    assert.equal(notSupported.ok, false);
    assert.equal(notSupported.error.code, "NOT_SUPPORTED");

    const missing = await service.editMessage({ messageId: UNKNOWN_ID, text: "fixed" });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "NOT_FOUND");
  } finally {
    service.stop();
  }
});

test("editMessage rejects empty and over-long text", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    for (const bad of ["", "   ", "x".repeat(65001)]) {
      const res = await service.editMessage({ messageId: OWN_ID, text: bad });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "BAD_REQUEST");
    }
    const ok = await service.editMessage({ messageId: OWN_ID, text: "x".repeat(65000) });
    // Unknown id here (no message registered) -> NOT_FOUND, not BAD_REQUEST:
    // validation passed, lookup failed.
    assert.equal(ok.error.code, "NOT_FOUND");
  } finally {
    service.stop();
  }
});

// ---- delete ----

test("deleteMessage defaults to for-everyone for own messages, for-me otherwise", async () => {
  const mock = makeMockClient();
  const own = makeMockMessage({ id: OWN_ID, fromMe: true });
  const other = makeMockMessage({ id: OTHER_ID, fromMe: false });
  mock.messages.set(OWN_ID, own);
  mock.messages.set(OTHER_ID, other);
  const service = await setupService(mock);
  try {
    const ownRes = await service.deleteMessage({ messageId: OWN_ID });
    assert.equal(ownRes.ok, true);
    assert.equal(ownRes.deletedForEveryone, true);
    assert.deepEqual(own._calls.delete, [true]);

    const otherRes = await service.deleteMessage({ messageId: OTHER_ID });
    assert.equal(otherRes.ok, true);
    assert.equal(otherRes.deletedForEveryone, false);
    assert.deepEqual(other._calls.delete, [false]);

    const explicit = await service.deleteMessage({ messageId: OWN_ID, forEveryone: false });
    assert.equal(explicit.deletedForEveryone, false);
    assert.deepEqual(own._calls.delete, [true, false]);
  } finally {
    service.stop();
  }
});

// ---- per-message seen (NOT SUPPORTED in wwebjs 1.34.7) ----

test("markMessageSeen reports NOT_SUPPORTED instead of faking it", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  try {
    const res = await service.markMessageSeen({ messageId: QUOTED_ID });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "NOT_SUPPORTED");
    assert.ok(res.error.message.includes(require("whatsapp-web.js").version));
  } finally {
    service.stop();
  }
});

test("message actions return NOT_READY before the session is healthy", async () => {
  const mock = makeMockClient();
  const service = await setupService(mock);
  service.state = STATE.CONNECTING;
  try {
    for (const res of [
      await service.reactToMessage({ messageId: QUOTED_ID, emoji: "👍" }),
      await service.editMessage({ messageId: OWN_ID, text: "x" }),
      await service.deleteMessage({ messageId: OWN_ID }),
    ]) {
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "NOT_READY");
    }
  } finally {
    service.stop();
  }
});

// ---- HTTP routes ----

test("daemon HTTP routes for /messages/:id/* enforce auth, validation and status codes", async (t) => {
  const mock = makeMockClient();
  const quoted = makeMockMessage({ id: QUOTED_ID, fromMe: false });
  const own = makeMockMessage({ id: OWN_ID, fromMe: true });
  const other = makeMockMessage({ id: OTHER_ID, fromMe: false });
  mock.messages.set(QUOTED_ID, quoted);
  mock.messages.set(OWN_ID, own);
  mock.messages.set(OTHER_ID, other);
  const service = await setupService(mock);
  const server = new DaemonServer({ service });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });

  const base = `http://127.0.0.1:${port}`;
  const h = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };
  const post = (p, body, headers = h) =>
    fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) }).then(async (r) => ({
      status: r.status,
      json: await r.json(),
    }));
  const del = (p, body, headers = h) =>
    fetch(base + p, {
      method: "DELETE",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }));

  // Quote-reply over POST /send
  const sendQuoted = await post("/send", { to: "15551234567@c.us", message: "reply", quotedMessageId: QUOTED_ID });
  assert.equal(sendQuoted.status, 200);
  assert.equal(sendQuoted.json.ok, true);
  assert.equal(sendQuoted.json.quotedMessageId, QUOTED_ID);

  // Unknown quoted id -> 400 INVALID_QUOTED_MESSAGE, nothing sent
  const before = mock.sendCalls.length;
  const badQuote = await post("/send", { to: "15551234567@c.us", message: "reply", quotedMessageId: UNKNOWN_ID });
  assert.equal(badQuote.status, 400);
  assert.equal(badQuote.json.error.code, "INVALID_QUOTED_MESSAGE");
  assert.equal(mock.sendCalls.length, before);

  // React
  const react = await post(`/messages/${encodeURIComponent(QUOTED_ID)}/react`, { emoji: "❤️" });
  assert.equal(react.status, 200);
  assert.equal(react.json.ok, true);
  assert.deepEqual(quoted._calls.react, ["❤️"]);

  // Invalid emoji -> 400 INVALID_REACTION
  const badEmoji = await post(`/messages/${encodeURIComponent(QUOTED_ID)}/react`, { emoji: "not-an-emoji" });
  assert.equal(badEmoji.status, 400);
  assert.equal(badEmoji.json.error.code, "INVALID_REACTION");

  // DELETE react removes it
  const unreact = await del(`/messages/${encodeURIComponent(QUOTED_ID)}/react`);
  assert.equal(unreact.status, 200);
  assert.equal(unreact.json.removed, true);
  assert.deepEqual(quoted._calls.react, ["❤️", ""]);

  // React on unknown id -> 404
  const reactMissing = await post(`/messages/${encodeURIComponent(UNKNOWN_ID)}/react`, { emoji: "👍" });
  assert.equal(reactMissing.status, 404);
  assert.equal(reactMissing.json.error.code, "NOT_FOUND");

  // Edit
  const edit = await post(`/messages/${encodeURIComponent(OWN_ID)}/edit`, { text: "corrected" });
  assert.equal(edit.status, 200);
  assert.equal(edit.json.ok, true);
  assert.deepEqual(own._calls.edit, ["corrected"]);

  // Empty edit text -> 400
  const emptyEdit = await post(`/messages/${encodeURIComponent(OWN_ID)}/edit`, { text: "" });
  assert.equal(emptyEdit.status, 400);
  assert.equal(emptyEdit.json.error.code, "BAD_REQUEST");

  // Delete own message, default forEveryone -> deletedForEveryone true
  const delOwn = await del(`/messages/${encodeURIComponent(OWN_ID)}`);
  assert.equal(delOwn.status, 200);
  assert.equal(delOwn.json.deletedForEveryone, true);
  assert.deepEqual(own._calls.delete, [true]);

  // Delete someone else's message via ?forEveryone=false -> false
  const delOther = await del(`/messages/${encodeURIComponent(OTHER_ID)}?forEveryone=false`);
  assert.equal(delOther.status, 200);
  assert.equal(delOther.json.deletedForEveryone, false);
  assert.deepEqual(other._calls.delete, [false]);

  // Delete unknown id -> 404
  const delMissing = await del(`/messages/${encodeURIComponent(UNKNOWN_ID)}`);
  assert.equal(delMissing.status, 404);
  assert.equal(delMissing.json.error.code, "NOT_FOUND");

  // Per-message seen -> 409 NOT_SUPPORTED
  const seen = await post(`/messages/${encodeURIComponent(QUOTED_ID)}/seen`, {});
  assert.equal(seen.status, 409);
  assert.equal(seen.json.error.code, "NOT_SUPPORTED");

  // Bad token -> 401 on the new routes
  const unauth = await fetch(base + `/messages/${encodeURIComponent(QUOTED_ID)}/react`, {
    method: "POST",
    headers: { [TOKEN_HEADER]: "wrong", "content-type": "application/json" },
    body: JSON.stringify({ emoji: "👍" }),
  });
  assert.equal(unauth.status, 401);
});

// ---- inbound quoted shape (verified, unchanged) ----

test("inbound summaries carry hasQuotedMsg + quotedMsg with the documented shape", () => {
  const summary = messageSummary({
    id: { _serialized: "m_reply_1", fromMe: false, remote: "15551234567@c.us" },
    from: "15551234567@c.us",
    body: "Yes, agreed",
    timestamp: 1700000000,
    type: "chat",
    hasQuotedMsg: true,
    _data: {
      quotedMsg: {
        id: { _serialized: "m_original_1" },
        from: "15552223333@c.us",
        participant: "15552223333@c.us",
        body: "Can you review this?",
        type: "chat",
      },
    },
  });
  assert.equal(summary.hasQuotedMsg, true);
  assert.deepEqual(Object.keys(summary.quotedMsg).sort(), [
    "body",
    "filename",
    "from",
    "fromMe",
    "hasMedia",
    "id",
    "mimetype",
    "senderName",
    "type",
  ]);
  assert.equal(summary.quotedMsg.id, "m_original_1");
  assert.equal(summary.quotedMsg.from, "15552223333@c.us");
  assert.equal(summary.quotedMsg.fromMe, false);
  assert.equal(summary.quotedMsg.body, "Can you review this?");
  assert.equal(summary.quotedMsg.type, "chat");
  assert.equal(summary.quotedMsg.hasMedia, false);

  const plain = messageSummary({
    id: { _serialized: "m_plain", fromMe: false, remote: "15551234567@c.us" },
    from: "15551234567@c.us",
    body: "hi",
    timestamp: 1700000000,
    type: "chat",
  });
  assert.equal(plain.hasQuotedMsg, false);
  assert.equal(plain.quotedMsg, null);
});

// ---- MCP tools ----

test("MCP tools for react/edit/delete/seen and quoted send pass parameters through", async () => {
  const calls = { send: [], react: [], edit: [], delete: [], seen: [] };
  const mockClient = {
    sendMessage: async (target, message, opts = {}) => {
      calls.send.push({ target, message, opts });
      return { ok: true, messageId: "m_out_1", to: target, timestamp: 1 };
    },
    reactToMessage: async (messageId, emoji) => {
      calls.react.push({ messageId, emoji });
      return { ok: true, messageId, emoji, removed: emoji === "" };
    },
    editMessage: async (messageId, text) => {
      calls.edit.push({ messageId, text });
      return { ok: true, messageId, text, editedMessageId: messageId, timestamp: 1 };
    },
    deleteMessage: async (messageId, { forEveryone } = {}) => {
      calls.delete.push({ messageId, forEveryone });
      return { ok: true, messageId, deletedForEveryone: forEveryone };
    },
    markMessageSeen: async (messageId) => {
      calls.seen.push({ messageId });
      throw Object.assign(new Error(
        "Marking a single message seen is not supported by whatsapp-web.js " + require("whatsapp-web.js").version
      ), { code: "NOT_SUPPORTED", status: 409 });
    },
  };

  const { server } = createMcpServer({ client: mockClient });
  const tools = server._registeredTools;

  assert.ok(tools["whatsapp_react_to_message"]);
  assert.ok(tools["whatsapp_edit_message"]);
  assert.ok(tools["whatsapp_delete_message"]);
  assert.ok(tools["whatsapp_mark_message_seen"]);

  const sendRes = await tools["whatsapp_send_message"].handler({
    target: "15551234567",
    message: "reply",
    quotedMessageId: QUOTED_ID,
  });
  assert.equal(sendRes.isError, false);
  assert.deepEqual(calls.send[0].opts, { quotedMessageId: QUOTED_ID });

  const reactRes = await tools["whatsapp_react_to_message"].handler({ messageId: QUOTED_ID, emoji: "👍" });
  assert.equal(reactRes.isError, false);
  assert.deepEqual(calls.react[0], { messageId: QUOTED_ID, emoji: "👍" });

  const editRes = await tools["whatsapp_edit_message"].handler({ messageId: OWN_ID, text: "fixed" });
  assert.equal(editRes.isError, false);
  assert.deepEqual(calls.edit[0], { messageId: OWN_ID, text: "fixed" });

  const delRes = await tools["whatsapp_delete_message"].handler({ messageId: OWN_ID, forEveryone: true });
  assert.equal(delRes.isError, false);
  assert.deepEqual(calls.delete[0], { messageId: OWN_ID, forEveryone: true });

  // Per-message seen tool surfaces the documented NOT_SUPPORTED failure
  const seenRes = await tools["whatsapp_mark_message_seen"].handler({ messageId: QUOTED_ID });
  assert.equal(seenRes.isError, true);
  assert.equal(JSON.parse(seenRes.content[0].text).error.code, "NOT_SUPPORTED");
  assert.equal(JSON.parse(seenRes.content[0].text).error.message,
    "Marking a single message seen is not supported by whatsapp-web.js " + require("whatsapp-web.js").version);

  // Error path surfaces as isError
  mockClient.reactToMessage = async () => {
    throw new Error("React failed");
  };
  const failRes = await tools["whatsapp_react_to_message"].handler({ messageId: QUOTED_ID, emoji: "👍" });
  assert.equal(failRes.isError, true);
  assert.match(JSON.parse(failRes.content[0].text).error.message, /React failed/);
});
