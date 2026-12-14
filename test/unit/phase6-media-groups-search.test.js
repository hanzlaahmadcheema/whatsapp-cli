"use strict";

// Phase 6 — media/voice, groups, REST search: audio/voice-note sends
// (mocked client), group list/participants/add/remove/promote/demote,
// search scopes and pagination, contact/chat search, media scope
// enforcement, and group-JID sending via POST /send.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const { ApiKeyStore } = require("../../src/daemon/api-keys");
const { loadMessageMedia, MAX_AUDIO_SIZE_BYTES } = require("../../src/media");

const GROUP_ID = "120363012345678@g.us";
const CONTACT_JID = "15551234567@c.us";
const AUDIO_B64 = Buffer.from("fake-opus-audio-bytes").toString("base64");

function makeGroupChat(overrides = {}) {
  const chat = {
    id: { _serialized: GROUP_ID },
    name: "CRM Test Group",
    formattedTitle: "CRM Test Group",
    isGroup: true,
    timestamp: 1765000000,
    lastMessage: null,
    participants: [
      { id: { _serialized: "15551234567@c.us" }, isAdmin: true, isSuperAdmin: false },
      { id: { _serialized: "15550001111@c.us" }, isAdmin: false, isSuperAdmin: false },
    ],
    groupMetadata: {
      owner: { _serialized: "15551234567@c.us" },
      desc: "A group for testing",
      creation: 1764000000,
      participants: [
        { id: { _serialized: "15551234567@c.us" }, isAdmin: true, isSuperAdmin: false },
        { id: { _serialized: "15550001111@c.us" }, isAdmin: false, isSuperAdmin: false },
      ],
    },
    description: "A group for testing",
    createdAt: new Date(1764000000 * 1000),
    calls: {},
    addParticipants: async (ids) => {
      chat.calls.add = ids;
      return Object.fromEntries(ids.map((id) => [id, { code: 200, message: "added", isInviteV4Sent: false }]));
    },
    removeParticipants: async (ids) => {
      chat.calls.remove = ids;
      return Object.fromEntries(ids.map((id) => [id, { code: 200, message: "removed" }]));
    },
    promoteParticipants: async (ids) => {
      chat.calls.promote = ids;
      return Object.fromEntries(ids.map((id) => [id, { code: 200, message: "promoted" }]));
    },
    demoteParticipants: async (ids) => {
      chat.calls.demote = ids;
      return Object.fromEntries(ids.map((id) => [id, { code: 200, message: "demoted" }]));
    },
    fetchMessages: async () => [],
    ...overrides,
  };
  return chat;
}

function makeMockClient() {
  const groupChat = makeGroupChat();
  const directChat = {
    id: { _serialized: CONTACT_JID },
    name: "Alice",
    formattedTitle: "Alice",
    isGroup: false,
    timestamp: 1765000100,
    lastMessage: null,
    fetchMessages: async () => [],
  };
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.groupChat = groupChat;
  mock.directChat = directChat;
  mock.sent = [];
  mock.sendMessage = async (to, content, options = {}) => {
    mock.sent.push({ to, content, options });
    return { id: { _serialized: `m:${to}:${mock.sent.length}` } };
  };
  mock.getChats = async () => [groupChat, directChat];
  mock.getContacts = async () => [
    { id: { _serialized: CONTACT_JID }, name: "Alice", number: "15551234567", pushname: "Alice" },
    { id: { _serialized: "15550001111@c.us" }, name: "Bob", number: "15550001111", pushname: "Bob" },
  ];
  mock.getChatById = async (id) => {
    if (id === GROUP_ID) return groupChat;
    if (id === CONTACT_JID) return directChat;
    return null;
  };
  mock.getMessageById = async (id) => ({ id: { _serialized: id }, hasMedia: false });
  return mock;
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-phase6-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestService(t, serviceOpts = {}) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  const mock = makeMockClient();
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

function authHeaders(server) {
  return { [TOKEN_HEADER]: server.token };
}

// ---------------------------------------------------------------------------
// Audio media loading (unit level)
// ---------------------------------------------------------------------------

test("phase6 audio: loadMessageMedia accepts audio base64 and file, rejects non-audio", (t) => {
  const media = loadMessageMedia({ data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg", isAudio: true });
  assert.equal(media.mimetype, "audio/ogg");
  assert.equal(media.filename, "note.ogg");
  assert.equal(media.data, AUDIO_B64);
  assert.ok(media.filesize > 0);

  assert.throws(
    () => loadMessageMedia({ data: AUDIO_B64, mimetype: "image/png", filename: "pic.png", isAudio: true }),
    /not an audio file/
  );

  const dir = tmpDir(t);
  const wavPath = path.join(dir, "note.wav");
  fs.writeFileSync(wavPath, Buffer.from("RIFF....fake-wav"));
  const fromFile = loadMessageMedia({ filePath: wavPath, isAudio: true });
  assert.equal(fromFile.mimetype, "audio/wav");

  const pngPath = path.join(dir, "pic.png");
  fs.writeFileSync(pngPath, Buffer.from("fake-png"));
  assert.throws(() => loadMessageMedia({ filePath: pngPath, isAudio: true }), /not an audio file/);
});

test("phase6 audio: base64 payload over 16 MB is rejected", () => {
  // ~17 MB decoded: a base64 string of ~22.7M chars. Build it without
  // holding a second copy: repeat a 4-char block.
  const big = Buffer.alloc(17 * 1024 * 1024, 0).toString("base64");
  assert.throws(
    () => loadMessageMedia({ data: big, mimetype: "audio/ogg", filename: "big.ogg", isAudio: true }),
    /exceeds the maximum allowed limit/
  );
  assert.equal(MAX_AUDIO_SIZE_BYTES, 16 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// Audio / voice-note sends (service level, mocked client)
// ---------------------------------------------------------------------------

test("phase6 audio: sendAudio sends media as audio with caption, not as voice", async (t) => {
  const { service, mock } = await startTestService(t);
  const media = loadMessageMedia({ data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg", isAudio: true });
  const result = await service.sendAudio({ to: CONTACT_JID, media, options: { caption: "listen" } });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "audio");
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0].to, CONTACT_JID);
  assert.equal(mock.sent[0].content, media);
  assert.equal(mock.sent[0].options.sendAudioAsVoice, false);
  assert.equal(mock.sent[0].options.caption, "listen");
});

test("phase6 audio: sendVoiceNote sends with sendAudioAsVoice and no caption", async (t) => {
  const { service, mock } = await startTestService(t);
  const media = loadMessageMedia({ data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg", isAudio: true });
  const result = await service.sendVoiceNote({ to: CONTACT_JID, media });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "voice-note");
  assert.equal(mock.sent[0].options.sendAudioAsVoice, true);
  assert.equal(mock.sent[0].options.caption, undefined);
});

test("phase6 audio: audio send records delivery state like /send-media", async (t) => {
  const { service } = await startTestService(t);
  const media = loadMessageMedia({ data: AUDIO_B64, mimetype: "audio/mpeg", filename: "a.mp3", isAudio: true });
  const result = await service.sendVoiceNote({ to: CONTACT_JID, media });
  assert.equal(result.ok, true);
  const status = service.getDeliveryStatus(result.messageId);
  assert.equal(status.status, "sent");
  assert.equal(status.to, CONTACT_JID);
});

test("phase6 audio: voice-note send enqueues instead of sending when queue mode is on", async (t) => {
  const { service } = await startTestService(t, {
    queueConfig: { enabled: true, delayMs: 10, jitterMs: 0, perContactCooldownMs: 0, dailyCap: 0 },
  });
  assert.equal(service.queueEnabled(), true);
  const media = loadMessageMedia({ data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg", isAudio: true });
  const result = await service.sendVoiceNote({ to: CONTACT_JID, media });
  assert.equal(result.ok, true);
  assert.equal(result.queued, true);
  assert.ok(result.queueId);
  assert.equal(result.status, "queued");
});

// ---------------------------------------------------------------------------
// Groups (service level, mocked client)
// ---------------------------------------------------------------------------

test("phase6 groups: getGroups lists groups only, with the documented shape", async (t) => {
  const { service } = await startTestService(t);
  const groups = await service.getGroups({ limit: 50 });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, GROUP_ID);
  assert.equal(groups[0].name, "CRM Test Group");
  assert.equal(groups[0].participantsCount, 2);
  assert.equal(groups[0].timestamp, 1765000000);
  assert.equal(groups[0].lastMessage, null);
});

test("phase6 groups: getGroups distinguishes a true empty list from unavailable or invalid data", async (t) => {
  const { service, mock } = await startTestService(t);

  mock.getChats = async () => [];
  assert.deepEqual(await service.getGroups(), []);

  service.state = STATE.LINKING;
  const notReady = await service.getGroups();
  assert.equal(notReady.ok, false);
  assert.equal(notReady.error.code, "NOT_READY");

  service.state = STATE.READY;
  service.controller.client.client = null;
  const noClient = await service.getGroups();
  assert.equal(noClient.ok, false);
  assert.equal(noClient.error.code, "NO_CLIENT");

  service.controller.client.client = mock;
  mock.getChats = async () => ({ groups: [] });
  const invalid = await service.getGroups();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "INVALID_GROUPS_RESPONSE");

  mock.getChats = async () => { throw new Error("temporary chat fetch failure"); };
  const unavailable = await service.getGroups();
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, "GROUPS_UNAVAILABLE");
  assert.doesNotMatch(unavailable.error.message, /temporary chat fetch failure/);
});

test("phase6 groups: getGroup returns detail; non-group and unknown ids fail", async (t) => {
  const { service, mock } = await startTestService(t);
  const detail = await service.getGroup(GROUP_ID);
  assert.equal(detail.ok, true);
  assert.equal(detail.id, GROUP_ID);
  assert.equal(detail.description, "A group for testing");
  assert.equal(detail.participantsCount, 2);
  assert.equal(detail.isGroup, true);
  assert.equal(detail.owner, "15551234567@c.us");

  const notGroup = await service.getGroup(CONTACT_JID);
  assert.equal(notGroup.ok, false);
  assert.equal(notGroup.error.code, "INVALID_GROUP");

  const unknown = await service.getGroup("999999999999999@g.us");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "NOT_FOUND");

  mock.getChatById = async () => { throw new Error("temporary lookup failure"); };
  const unavailable = await service.getGroup(GROUP_ID);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, "GROUPS_UNAVAILABLE");
});

test("phase6 groups: getGroupParticipants maps {id, name, number, isAdmin}", async (t) => {
  const { service, mock } = await startTestService(t);
  // Populate the contact cache from the client so names resolve (the
  // same path the daemon takes on ready); uncached participants fall
  // back to their number as the name.
  await service.refreshContactsCache();
  const result = await service.getGroupParticipants(GROUP_ID);
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.deepEqual(result.participants[0], {
    id: "15551234567@c.us",
    name: "Alice",
    number: "15551234567",
    isAdmin: true,
  });
  assert.equal(result.participants[1].isAdmin, false);
  assert.equal(result.participants[1].number, "15550001111");

  const unknown = await service.getGroupParticipants("999999999999999@g.us");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "NOT_FOUND");

  mock.groupChat.participants = undefined;
  mock.groupChat.groupMetadata.participants = undefined;
  const unavailable = await service.getGroupParticipants(GROUP_ID);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, "GROUP_PARTICIPANTS_UNAVAILABLE");
  assert.equal(service._groupSummary(mock.groupChat).participantsCount, null);
});

test("phase6 groups: add/remove/promote/demote resolve numbers and call the GroupChat methods", async (t) => {
  const { service, mock } = await startTestService(t);
  const add = await service.addGroupParticipants(GROUP_ID, ["15550001111"]);
  assert.equal(add.ok, true);
  assert.equal(add.action, "addParticipants");
  assert.deepEqual(mock.groupChat.calls.add, ["15550001111@c.us"]);
  assert.equal(add.results["15550001111@c.us"].code, 200);

  const remove = await service.removeGroupParticipants(GROUP_ID, ["15550001111@c.us"]);
  assert.equal(remove.ok, true);
  assert.deepEqual(mock.groupChat.calls.remove, ["15550001111@c.us"]);

  const promote = await service.promoteGroupParticipants(GROUP_ID, ["15550001111"]);
  assert.equal(promote.ok, true);
  assert.deepEqual(mock.groupChat.calls.promote, ["15550001111@c.us"]);

  const demote = await service.demoteGroupParticipants(GROUP_ID, ["15550001111"]);
  assert.equal(demote.ok, true);
  assert.deepEqual(mock.groupChat.calls.demote, ["15550001111@c.us"]);
});

test("phase6 groups: membership changes validate input", async (t) => {
  const { service } = await startTestService(t);
  for (const bad of [[], "15550001111", [""], [123]]) {
    const result = await service.addGroupParticipants(GROUP_ID, bad);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "BAD_REQUEST");
  }
  const badNumber = await service.addGroupParticipants(GROUP_ID, ["not-a-number"]);
  assert.equal(badNumber.ok, false);
  assert.equal(badNumber.error.code, "BAD_REQUEST");
  const unknown = await service.addGroupParticipants("999999999999999@g.us", ["15550001111"]);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "NOT_FOUND");
});

// ---------------------------------------------------------------------------
// HTTP: audio / voice-note endpoints
// ---------------------------------------------------------------------------

test("phase6 http: POST /send-audio and /send-voice-note work with a send key", async (t) => {
  const { server, base, mock, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const headers = { "x-wa-token": sendKey, "content-type": "application/json" };

  const audioRes = await fetch(`${base}/send-audio`, {
    method: "POST",
    headers,
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg", caption: "hi" }),
  });
  assert.equal(audioRes.status, 200);
  const audioBody = await audioRes.json();
  assert.equal(audioBody.ok, true);
  assert.equal(audioBody.kind, "audio");
  assert.equal(mock.sent[0].options.sendAudioAsVoice, false);
  assert.equal(mock.sent[0].options.caption, "hi");

  const voiceRes = await fetch(`${base}/send-voice-note`, {
    method: "POST",
    headers,
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "audio/ogg", filename: "note.ogg" }),
  });
  assert.equal(voiceRes.status, 200);
  const voiceBody = await voiceRes.json();
  assert.equal(voiceBody.ok, true);
  assert.equal(voiceBody.kind, "voice-note");
  assert.equal(mock.sent[1].options.sendAudioAsVoice, true);

  // Non-audio mimetype is 400 INVALID_MEDIA, nothing is sent.
  const badRes = await fetch(`${base}/send-audio`, {
    method: "POST",
    headers,
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "image/png", filename: "pic.png" }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, "INVALID_MEDIA");
  assert.equal(mock.sent.length, 2);

  // Missing `to` / missing media is 400 BAD_REQUEST.
  const missingRes = await fetch(`${base}/send-voice-note`, {
    method: "POST",
    headers,
    body: JSON.stringify({ to: CONTACT_JID }),
  });
  assert.equal(missingRes.status, 400);
  assert.equal((await missingRes.json()).error.code, "BAD_REQUEST");

  // A read key may not send audio.
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const forbidden = await fetch(`${base}/send-audio`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "audio/ogg" }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "FORBIDDEN_SCOPE");

  // The default admin token can also send audio.
  const adminRes = await fetch(`${base}/send-audio`, {
    method: "POST",
    headers: { ...authHeaders(server), "content-type": "application/json" },
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "audio/mpeg", filename: "a.mp3" }),
  });
  assert.equal(adminRes.status, 200);
});

// ---------------------------------------------------------------------------
// HTTP: group endpoints
// ---------------------------------------------------------------------------

test("phase6 http: group list/detail/participants/actions over REST", async (t) => {
  const { base, mock, service, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const sendHeaders = { "x-wa-token": sendKey, "content-type": "application/json" };
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const readHeaders = { "x-wa-token": readKey };

  const listRes = await fetch(`${base}/groups?limit=10`, { headers: readHeaders });
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);
  assert.equal(list.groups[0].id, GROUP_ID);
  assert.equal(list.groups[0].participantsCount, 2);

  mock.getChats = async () => [];
  const emptyListRes = await fetch(`${base}/groups`, { headers: readHeaders });
  assert.equal(emptyListRes.status, 200);
  assert.deepEqual((await emptyListRes.json()).groups, []);

  mock.getChats = async () => { throw new Error("temporary chat fetch failure"); };
  const unavailableRes = await fetch(`${base}/groups`, { headers: readHeaders });
  assert.equal(unavailableRes.status, 503);
  assert.equal((await unavailableRes.json()).error.code, "GROUPS_UNAVAILABLE");

  mock.getChats = async () => ({ groups: [] });
  const invalidRes = await fetch(`${base}/groups`, { headers: readHeaders });
  assert.equal(invalidRes.status, 502);
  assert.equal((await invalidRes.json()).error.code, "INVALID_GROUPS_RESPONSE");

  mock.getChats = async () => [mock.groupChat, mock.directChat];
  service.state = STATE.LINKING;
  const notReadyRes = await fetch(`${base}/groups`, { headers: readHeaders });
  assert.equal(notReadyRes.status, 409);
  assert.equal((await notReadyRes.json()).error.code, "NOT_READY");
  service.state = STATE.READY;

  const detailRes = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}`, { headers: readHeaders });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.ok, true);
  assert.equal(detail.description, "A group for testing");

  mock.getChatById = async () => { throw new Error("temporary group lookup failure"); };
  const detailUnavailableRes = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}`, { headers: readHeaders });
  assert.equal(detailUnavailableRes.status, 503);
  assert.equal((await detailUnavailableRes.json()).error.code, "GROUPS_UNAVAILABLE");
  mock.getChatById = async (id) => id === GROUP_ID ? mock.groupChat : id === CONTACT_JID ? mock.directChat : null;

  const partsRes = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}/participants`, { headers: readHeaders });
  assert.equal(partsRes.status, 200);
  const parts = await partsRes.json();
  assert.equal(parts.ok, true);
  assert.equal(parts.count, 2);
  assert.equal(parts.participants[0].number, "15551234567");
  assert.equal(parts.participants[0].isAdmin, true);

  mock.groupChat.participants = undefined;
  mock.groupChat.groupMetadata.participants = undefined;
  const participantsUnavailableRes = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}/participants`, { headers: readHeaders });
  assert.equal(participantsUnavailableRes.status, 503);
  assert.equal((await participantsUnavailableRes.json()).error.code, "GROUP_PARTICIPANTS_UNAVAILABLE");
  mock.groupChat.participants = [
    { id: { _serialized: "15551234567@c.us" }, isAdmin: true, isSuperAdmin: false },
    { id: { _serialized: "15550001111@c.us" }, isAdmin: false, isSuperAdmin: false },
  ];
  mock.groupChat.groupMetadata.participants = mock.groupChat.participants;

  // Unknown group -> 404; a 1:1 chat id -> 400 INVALID_GROUP.
  const unknownRes = await fetch(`${base}/groups/${encodeURIComponent("999999999999999@g.us")}`, { headers: readHeaders });
  assert.equal(unknownRes.status, 404);
  assert.equal((await unknownRes.json()).error.code, "NOT_FOUND");
  const notGroupRes = await fetch(`${base}/groups/${encodeURIComponent(CONTACT_JID)}`, { headers: readHeaders });
  assert.equal(notGroupRes.status, 400);
  assert.equal((await notGroupRes.json()).error.code, "INVALID_GROUP");

  // Actions with a send key.
  for (const action of ["add", "remove", "promote", "demote"]) {
    const res = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}/${action}`, {
      method: "POST",
      headers: sendHeaders,
      body: JSON.stringify({ numbers: ["15550001111"] }),
    });
    assert.equal(res.status, 200, action);
    const body = await res.json();
    assert.equal(body.ok, true, action);
    assert.equal(body.groupId, GROUP_ID, action);
  }
  assert.deepEqual(mock.groupChat.calls.add, ["15550001111@c.us"]);

  // Empty numbers -> 400; read key may not mutate a group -> 403.
  const emptyRes = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}/add`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ numbers: [] }),
  });
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).error.code, "BAD_REQUEST");
  const forbidden = await fetch(`${base}/groups/${encodeURIComponent(GROUP_ID)}/add`, {
    method: "POST",
    headers: { "x-wa-token": readKey, "content-type": "application/json" },
    body: JSON.stringify({ numbers: ["15550001111"] }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "FORBIDDEN_SCOPE");
});

test("phase6 http: sending to a group JID via POST /send keeps working", async (t) => {
  const { base, mock, apiKeyStore } = await startTestServer(t);
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const res = await fetch(`${base}/send`, {
    method: "POST",
    headers: { "x-wa-token": sendKey, "content-type": "application/json" },
    body: JSON.stringify({ to: GROUP_ID, message: "Hello group" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(mock.sent[0].to, GROUP_ID);
});

// ---------------------------------------------------------------------------
// HTTP: REST search scopes + pagination, contacts, chats
// ---------------------------------------------------------------------------

test("phase6 http: GET /search scopes and pagination over REST", async (t) => {
  const { base, apiKeyStore } = await startTestServer(t);
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const headers = { "x-wa-token": readKey };

  // Contacts scope: "Alice" matches the mocked address book.
  const contactsRes = await fetch(`${base}/search?query=Alice&scope=contacts`, { headers });
  assert.equal(contactsRes.status, 200);
  const contacts = await contactsRes.json();
  assert.equal(contacts.ok, true);
  assert.equal(contacts.scope, "contacts");
  assert.ok(contacts.totalMatches >= 1);
  assert.equal(contacts.results[0].resultType, "contact");
  assert.equal(contacts.results[0].senderName, "Alice");

  // Chats scope, paginated: 2 chats in the mock, limit 1.
  const page1 = await fetch(`${base}/search?query=&scope=chats&limit=1&offset=0`, { headers });
  const page1Body = await page1.json();
  assert.equal(page1Body.ok, true);
  assert.equal(page1Body.totalMatches, 2);
  assert.equal(page1Body.count, 1);
  assert.equal(page1Body.limit, 1);
  assert.equal(page1Body.offset, 0);
  const page2 = await fetch(`${base}/search?query=&scope=chats&limit=1&offset=1`, { headers });
  const page2Body = await page2.json();
  assert.equal(page2Body.count, 1);
  assert.notEqual(page2Body.results[0].id, page1Body.results[0].id);

  // Messages scope with a sender filter that matches nobody.
  const noneRes = await fetch(`${base}/search?query=hello&scope=messages&sender=00000000000`, { headers });
  const noneBody = await noneRes.json();
  assert.equal(noneBody.ok, true);
  assert.equal(noneBody.totalMatches, 0);
  assert.deepEqual(noneBody.results, []);

  // `q` is accepted as an alias for `query` (same as the daemon handler).
  const aliasRes = await fetch(`${base}/search?q=Bob&scope=contacts`, { headers });
  const aliasBody = await aliasRes.json();
  assert.equal(aliasBody.ok, true);
  assert.ok(aliasBody.totalMatches >= 1);
  assert.equal(aliasBody.results[0].senderName, "Bob");
});

test("phase6 http: GET /contacts?name= and /chats?limit= match the MCP shapes", async (t) => {
  const { base, apiKeyStore } = await startTestServer(t);
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const headers = { "x-wa-token": readKey };

  const contactsRes = await fetch(`${base}/contacts?name=ali`, { headers });
  assert.equal(contactsRes.status, 200);
  const contacts = await contactsRes.json();
  assert.equal(contacts.ok, true);
  assert.equal(contacts.contacts.length, 1);
  assert.deepEqual(Object.keys(contacts.contacts[0]).sort(), ["id", "name", "number"]);
  assert.equal(contacts.contacts[0].name, "Alice");

  const allRes = await fetch(`${base}/contacts`, { headers });
  assert.equal((await allRes.json()).contacts.length, 2);

  const chatsRes = await fetch(`${base}/chats?limit=1`, { headers });
  assert.equal(chatsRes.status, 200);
  const chats = await chatsRes.json();
  assert.equal(chats.ok, true);
  assert.equal(chats.chats.length, 1);
  assert.equal(chats.chats[0].id, GROUP_ID);
  assert.equal(chats.chats[0].isGroup, true);
});

// ---------------------------------------------------------------------------
// HTTP: media endpoints under scoped keys (Phase 6 item 4 verification)
// ---------------------------------------------------------------------------

test("phase6 http: media endpoints work with read/send keys; clean stays admin-only", async (t) => {
  const { server, base, apiKeyStore } = await startTestServer(t);
  const { plaintext: readKey } = apiKeyStore.create({ name: "reader", scope: "read" });
  const { plaintext: sendKey } = apiKeyStore.create({ name: "sender", scope: "send" });
  const readHeaders = { "x-wa-token": readKey };
  const sendHeaders = { "x-wa-token": sendKey, "content-type": "application/json" };

  // Read key: info / recent / stats are reachable (they answer about the
  // media itself, not about scope — NO_MEDIA / empty list, not 403).
  const infoRes = await fetch(`${base}/media/info?messageId=false_${CONTACT_JID}_3EB0`, { headers: readHeaders });
  assert.equal(infoRes.status, 409);
  assert.equal((await infoRes.json()).error.code, "NO_MEDIA");

  const recentRes = await fetch(`${base}/media/recent?limit=5`, { headers: readHeaders });
  assert.equal(recentRes.status, 200);
  assert.equal((await recentRes.json()).ok, true);

  const statsRes = await fetch(`${base}/media/stats`, { headers: readHeaders });
  assert.equal(statsRes.status, 200);
  assert.equal((await statsRes.json()).ok, true);

  const downloadRes = await fetch(`${base}/media/download`, {
    method: "POST",
    headers: readHeaders,
    body: JSON.stringify({ messageId: `false_${CONTACT_JID}_3EB0` }),
  });
  assert.equal(downloadRes.status, 409);
  assert.equal((await downloadRes.json()).error.code, "NO_MEDIA");

  // Read key may not clean; send key may not clean either — admin only.
  for (const key of [readKey, sendKey]) {
    const cleanRes = await fetch(`${base}/media/clean`, {
      method: "POST",
      headers: { "x-wa-token": key, "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(cleanRes.status, 403);
    assert.equal((await cleanRes.json()).error.code, "FORBIDDEN_SCOPE");
  }

  // Admin (default token) can clean (dry run: nothing is deleted).
  const adminClean = await fetch(`${base}/media/clean`, {
    method: "POST",
    headers: { ...authHeaders(server), "content-type": "application/json" },
    body: JSON.stringify({ dryRun: true }),
  });
  assert.equal(adminClean.status, 200);
  assert.equal((await adminClean.json()).ok, true);

  // Send key can use /send-media (already existed; still send-scoped).
  const mediaRes = await fetch(`${base}/send-media`, {
    method: "POST",
    headers: sendHeaders,
    body: JSON.stringify({ to: CONTACT_JID, data: AUDIO_B64, mimetype: "image/png", filename: "pic.png" }),
  });
  assert.equal(mediaRes.status, 200);
  assert.equal((await mediaRes.json()).ok, true);
});
