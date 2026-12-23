"use strict";

// Phase 4 — scoped API keys: key store, scope enforcement per route,
// key create/list/revoke/rotate, per-key rate limiting, backwards
// compatibility with WA_API_KEY alone.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER } = require("../../src/ipc/token");
const {
  ApiKeyStore,
  SCOPES,
  requiredScope,
  scopeAllows,
  sha256Hex,
} = require("../../src/daemon/api-keys");

function tmpKeysFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-keys-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "api-keys.json");
}

function makeMockClient() {
  const mock = new EventEmitter();
  mock.initialize = async () => {};
  mock.logout = async () => {};
  mock.sendMessage = async (to, body) => ({
    id: { _serialized: `m:${to}:${body}` },
  });
  mock.getChats = async () => [{ id: { _serialized: "15551234567@c.us" } }];
  mock.getContactById = async () => ({});
  mock.getContacts = async () => [];
  mock.getChatById = async (id) => ({
    id: { _serialized: id },
    fetchMessages: async () => [],
  });
  return mock;
}

async function startTestServer(t, serverOpts = {}) {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());
  const service = new WhatsAppService({});
  await service.start();
  service.state = STATE.READY;
  const server = new DaemonServer({ service, ...serverOpts });
  const port = await server.start();
  t.after(async () => {
    server.stop();
    service.stop();
  });
  return { server, service, port, base: `http://127.0.0.1:${port}` };
}

// Drive server.handle() directly with a fake req/res so the source IP
// can be varied — fetch always comes from 127.0.0.1.
function invokeHandle(server, { method = "GET", path = "/health", token = null, ip = "127.0.0.1" }) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = path;
    req.headers = { host: "localhost", ...(token ? { "x-wa-token": token } : {}) };
    req.socket = { remoteAddress: ip };
    const chunks = [];
    const res = {
      statusCode: null,
      headers: {},
      setHeader(name, value) {
        this.headers[String(name).toLowerCase()] = value;
      },
      writeHead(code, headers) {
        this.statusCode = code;
        Object.assign(this.headers, headers || {});
      },
      end(data) {
        if (data) chunks.push(String(data));
        let body = null;
        try {
          body = JSON.parse(chunks.join(""));
        } catch (_) {}
        resolve({ status: this.statusCode, headers: this.headers, body });
      },
    };
    server.handle(req, res);
  });
}

// ---------------------------------------------------------------------------
// Key store (unit level)
// ---------------------------------------------------------------------------

test("key store: create stores only a SHA-256 hash, never the plaintext", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const { key, plaintext } = store.create({ name: "crm-read", scope: "read" });

  assert.match(plaintext, /^wa_[0-9a-f]{64}$/);
  assert.match(key.id, /^key_[0-9a-f]+$/);
  assert.equal(key.name, "crm-read");
  assert.equal(key.scope, "read");
  assert.equal(key.revoked, false);
  assert.ok(key.createdAt);
  assert.equal(key.lastUsedAt, null);
  assert.equal("keyHash" in key, false);
  assert.equal("plaintext" in key, false);

  const raw = fs.readFileSync(file, "utf8");
  assert.equal(raw.includes(plaintext), false, "plaintext must never be written to disk");
  const stored = JSON.parse(raw);
  assert.equal(stored.keys.length, 1);
  assert.equal(stored.keys[0].keyHash, sha256Hex(plaintext));
  assert.equal(stored.keys[0].keyHash.length, 64);
});

test("key store: file is created with 0600 permissions", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  store.create({ name: "x", scope: "send" });
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("key store: create rejects bad scope and missing name", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  assert.throws(() => store.create({ name: "x", scope: "root" }), /Invalid scope/);
  assert.throws(() => store.create({ name: "x", scope: "READ" }), /Invalid scope/);
  assert.throws(() => store.create({ name: "", scope: "read" }), /name/);
  assert.throws(() => store.create({ scope: "read" }), /name/);
  for (const scope of SCOPES) {
    assert.doesNotThrow(() => store.create({ name: `k-${scope}`, scope }));
  }
});

test("key store: find, list, revoke, rotate", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const { key, plaintext } = store.create({ name: "sender", scope: "send" });

  const found = store.findByPlaintext(plaintext);
  assert.equal(found.id, key.id);
  assert.equal(found.scope, "send");
  assert.equal(store.findByPlaintext("wa_" + "0".repeat(64)), null);
  assert.equal(store.findByPlaintext("not-a-key"), null);

  const listed = store.list();
  assert.equal(listed.length, 1);
  assert.equal("keyHash" in listed[0], false);

  // Rotate: new plaintext works, old stops working immediately.
  const rotated = store.rotate(key.id);
  assert.match(rotated.plaintext, /^wa_[0-9a-f]{64}$/);
  assert.notEqual(rotated.plaintext, plaintext);
  assert.equal(rotated.key.id, key.id);
  assert.equal(store.findByPlaintext(plaintext), null);
  assert.equal(store.findByPlaintext(rotated.plaintext).id, key.id);

  // Revoke: the key is dead, revoke is idempotent, unknown id is null.
  const revoked = store.revoke(key.id);
  assert.equal(revoked.revoked, true);
  assert.equal(store.revoke(key.id).revoked, true);
  assert.equal(store.revoke("key_doesnotexist"), null);
  assert.equal(store.rotate("key_doesnotexist"), null);
  // A revoked key cannot be rotated back to life.
  assert.throws(() => store.rotate(key.id), /revoked/);
});

test("key store: missing file loads empty, list is empty", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  assert.equal(store.exists(), false);
  assert.deepEqual(store.list(), []);
  assert.equal(store.findByPlaintext("wa_" + "0".repeat(64)), null);
});

test("key store: touch updates lastUsedAt, throttled to one write a minute", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const { key, plaintext } = store.create({ name: "t", scope: "read" });
  const now = Date.now();

  assert.equal(store.touch(key.id, now), true);
  assert.equal(store.findByPlaintext(plaintext).lastUsedAt, new Date(now).toISOString());
  // 30s later: in-memory value is fresh, no rewrite.
  assert.equal(store.touch(key.id, now + 30 * 1000), false);
  // 61s later: rewrite.
  assert.equal(store.touch(key.id, now + 61 * 1000), true);
  assert.equal(
    store.findByPlaintext(plaintext).lastUsedAt,
    new Date(now + 61 * 1000).toISOString()
  );
  // Revoked keys are never touched.
  store.revoke(key.id);
  assert.equal(store.touch(key.id, now + 120 * 1000), false);
});

// ---------------------------------------------------------------------------
// Scope map (unit level)
// ---------------------------------------------------------------------------

test("scope map: read routes, send routes, admin routes, unknown is null", () => {
  const read = [
    ["GET", "/health"],
    ["GET", "/status"],
    ["GET", "/chats"],
    ["GET", "/contacts"],
    ["GET", "/history"],
    ["GET", "/messages"],
    ["GET", "/messages/true_1@c.us_3EB0"],
    ["GET", "/messages/true_1@c.us_3EB0/status"],
    ["GET", "/media/info"],
    ["GET", "/media/content"],
    ["GET", "/polls/votes"],
    ["GET", "/media/recent"],
    ["GET", "/media/stats"],
    ["GET", "/queue"],
    ["GET", "/queue/q-abc"],
    ["GET", "/search"],
    ["GET", "/receive"],
    ["POST", "/media/download"],
  ];
  const send = [
    ["POST", "/send"],
    ["POST", "/send-media"],
    ["POST", "/chat/seen"],
    ["POST", "/chat/archive"],
    ["POST", "/messages/true_1@c.us_3EB0/react"],
    ["POST", "/messages/true_1@c.us_3EB0/edit"],
    ["POST", "/messages/true_1@c.us_3EB0/seen"],
    ["DELETE", "/messages/true_1@c.us_3EB0/react"],
    ["DELETE", "/messages/true_1@c.us_3EB0"],
    ["POST", "/queue/q-abc/cancel"],
    ["POST", "/queue/retry-failed"],
  ];
  const admin = [
    ["GET", "/keys"],
    ["POST", "/keys"],
    ["POST", "/keys/key_abc/revoke"],
    ["POST", "/keys/key_abc/rotate"],
    ["GET", "/login"],
    ["POST", "/logout"],
    ["POST", "/reconnect"],
    ["POST", "/suspend"],
    ["POST", "/resume"],
    ["POST", "/media/clean"],
    ["POST", "/chats/778899%40lid/open"],
    ["GET", "/webhooks"],
    ["POST", "/webhooks"],
    ["GET", "/webhooks/abc"],
    ["DELETE", "/webhooks/abc"],
    ["GET", "/webhooks/deliveries"],
    ["POST", "/webhooks/routes"],
  ];
  for (const [method, path] of read) assert.equal(requiredScope(method, path), "read", `${method} ${path}`);
  for (const [method, path] of send) assert.equal(requiredScope(method, path), "send", `${method} ${path}`);
  for (const [method, path] of admin) assert.equal(requiredScope(method, path), "admin", `${method} ${path}`);
  assert.equal(requiredScope("GET", "/nope"), null);
  assert.equal(requiredScope("POST", "/nope"), null);
  assert.equal(requiredScope("GET", "/messages/true_1@c.us_3EB0/bogus"), null);
});

test("scopeAllows: rank read < send < admin, unknown required allows", () => {
  assert.equal(scopeAllows("read", "read"), true);
  assert.equal(scopeAllows("read", "send"), false);
  assert.equal(scopeAllows("read", "admin"), false);
  assert.equal(scopeAllows("send", "read"), true);
  assert.equal(scopeAllows("send", "send"), true);
  assert.equal(scopeAllows("send", "admin"), false);
  assert.equal(scopeAllows("admin", "admin"), true);
  assert.equal(scopeAllows("admin", null), true);
  assert.equal(scopeAllows(null, "read"), false);
  assert.equal(scopeAllows("root", "read"), false);
});

// ---------------------------------------------------------------------------
// Live server: scope enforcement
// ---------------------------------------------------------------------------

async function startScopedServer(t, { rateLimitPerMin } = {}) {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const read = store.create({ name: "read-only", scope: "read" });
  const send = store.create({ name: "sender", scope: "send" });
  const admin = store.create({ name: "admin", scope: "admin" });
  const opts = { apiKeyStore: store };
  if (rateLimitPerMin) opts.rateLimitPerMin = rateLimitPerMin;
  const { server, base } = await startTestServer(t, opts);
  return { server, base, store, read, send, admin };
}

test("live: read key can read, cannot send; send key can send, cannot manage keys", async (t) => {
  const { base, read, send } = await startScopedServer(t);
  const rh = { [TOKEN_HEADER]: read.plaintext };
  const sh = { [TOKEN_HEADER]: send.plaintext };

  const status = await fetch(base + "/status", { headers: rh });
  assert.equal(status.status, 200);

  const queue = await fetch(base + "/queue", { headers: rh });
  assert.equal(queue.status, 200);

  const forbidden = await fetch(base + "/send", {
    method: "POST",
    headers: { ...rh, "content-type": "application/json" },
    body: JSON.stringify({ to: "15551234567@c.us", message: "hi" }),
  });
  assert.equal(forbidden.status, 403);
  const forbiddenBody = await forbidden.json();
  assert.equal(forbiddenBody.ok, false);
  assert.equal(forbiddenBody.error.code, "FORBIDDEN_SCOPE");

  const sendOk = await fetch(base + "/send", {
    method: "POST",
    headers: { ...sh, "content-type": "application/json" },
    body: JSON.stringify({ to: "15551234567@c.us", message: "hi" }),
  });
  assert.equal(sendOk.status, 200);
  assert.equal((await sendOk.json()).ok, true);

  const keysForbidden = await fetch(base + "/keys", { headers: sh });
  assert.equal(keysForbidden.status, 403);
  assert.equal((await keysForbidden.json()).error.code, "FORBIDDEN_SCOPE");

  const logoutForbidden = await fetch(base + "/logout", { method: "POST", headers: sh });
  assert.equal(logoutForbidden.status, 403);

  const cleanForbidden = await fetch(base + "/media/clean", {
    method: "POST",
    headers: { ...sh, "content-type": "application/json" },
    body: JSON.stringify({ dryRun: true }),
  });
  assert.equal(cleanForbidden.status, 403);
});

test("live: admin key can manage keys; read key cannot even list them", async (t) => {
  const { base, admin, read } = await startScopedServer(t);
  const ah = { [TOKEN_HEADER]: admin.plaintext };

  const list = await fetch(base + "/keys", { headers: ah }).then((r) => r.json());
  assert.equal(list.ok, true);
  assert.equal(list.count, 3);
  for (const k of list.keys) {
    assert.equal("keyHash" in k, false);
    assert.equal("plaintext" in k, false);
  }

  const listDenied = await fetch(base + "/keys", { headers: { [TOKEN_HEADER]: read.plaintext } });
  assert.equal(listDenied.status, 403);
});

test("live: revoked key is 401, unknown key is 401, missing key is 401", async (t) => {
  const { base, store, send } = await startScopedServer(t);
  const h = { [TOKEN_HEADER]: send.plaintext };
  const before = await fetch(base + "/status", { headers: h });
  assert.equal(before.status, 200);

  store.revoke(send.key.id);
  const after = await fetch(base + "/status", { headers: h });
  assert.equal(after.status, 401);
  assert.equal((await after.json()).error.code, "UNAUTHORIZED");

  const unknown = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: "wa_" + "f".repeat(64) } });
  assert.equal(unknown.status, 401);

  const missing = await fetch(base + "/status");
  assert.equal(missing.status, 401);
});

test("live: key management over REST — create once, revoke, rotate invalidates old", async (t) => {
  const { base, server } = await startScopedServer(t);
  const admin = { [TOKEN_HEADER]: server.token }; // default admin key

  const created = await fetch(base + "/keys", {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ name: "rest-key", scope: "read" }),
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.match(createdBody.plaintext, /^wa_[0-9a-f]{64}$/);
  assert.equal(createdBody.key.name, "rest-key");
  assert.equal(createdBody.key.scope, "read");
  const keyId = createdBody.key.id;

  // The new key works as read-only.
  const ok = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: createdBody.plaintext } });
  assert.equal(ok.status, 200);

  // Bad scope and missing name are 400.
  const badScope = await fetch(base + "/keys", {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ name: "x", scope: "root" }),
  });
  assert.equal(badScope.status, 400);
  assert.equal((await badScope.json()).error.code, "INVALID_SCOPE");
  const noName = await fetch(base + "/keys", {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ scope: "read" }),
  });
  assert.equal(noName.status, 400);

  // Unknown id revoke/rotate are 404.
  const revoke404 = await fetch(base + "/keys/key_nope/revoke", { method: "POST", headers: admin });
  assert.equal(revoke404.status, 404);

  // Rotate: old plaintext dies immediately, new one works.
  const rotated = await fetch(base + `/keys/${keyId}/rotate`, { method: "POST", headers: admin });
  assert.equal(rotated.status, 200);
  const rotatedBody = await rotated.json();
  assert.notEqual(rotatedBody.plaintext, createdBody.plaintext);
  const oldDead = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: createdBody.plaintext } });
  assert.equal(oldDead.status, 401);
  const newAlive = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: rotatedBody.plaintext } });
  assert.equal(newAlive.status, 200);

  // Revoke: the rotated key dies too.
  const revoked = await fetch(base + `/keys/${keyId}/revoke`, { method: "POST", headers: admin });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).key.revoked, true);
  const dead = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: rotatedBody.plaintext } });
  assert.equal(dead.status, 401);
});

test("live: backwards compatibility — WA_API_KEY alone, no keys file, is full admin", async (t) => {
  const file = tmpKeysFile(t); // file never created: no keys exist
  const store = new ApiKeyStore({ file });
  const { server, base } = await startTestServer(t, { apiKeyStore: store });
  const h = { [TOKEN_HEADER]: server.token };

  const status = await fetch(base + "/status", { headers: h });
  assert.equal(status.status, 200);
  const send = await fetch(base + "/send", {
    method: "POST",
    headers: { ...h, "content-type": "application/json" },
    body: JSON.stringify({ to: "15551234567@c.us", message: "hi" }),
  });
  assert.equal(send.status, 200);
  const keys = await fetch(base + "/keys", { headers: h }).then((r) => r.json());
  assert.equal(keys.ok, true);
  assert.equal(keys.count, 0);
});

// ---------------------------------------------------------------------------
// Per-key rate limiting
// ---------------------------------------------------------------------------

test("live: per-key rate limit — one exhausted key does not starve another", async (t) => {
  const { base, read, send } = await startScopedServer(t, { rateLimitPerMin: 3 });
  const rh = { [TOKEN_HEADER]: read.plaintext };
  const sh = { [TOKEN_HEADER]: send.plaintext };

  for (let i = 0; i < 3; i++) {
    assert.equal((await fetch(base + "/health", { headers: rh })).status, 200);
  }
  const limited = await fetch(base + "/health", { headers: rh });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  assert.equal((await limited.json()).error.code, "RATE_LIMITED");

  // A different key still has its own budget.
  assert.equal((await fetch(base + "/health", { headers: sh })).status, 200);
});

test("live: per-key limit is shared across IPs (unlike the per-IP+key floor)", async (t) => {
  const { server, read } = await startScopedServer(t, { rateLimitPerMin: 2 });
  const token = read.plaintext;

  // Two requests from IP A use up the key's whole budget.
  assert.equal((await invokeHandle(server, { token, ip: "10.0.0.1" })).status, 200);
  assert.equal((await invokeHandle(server, { token, ip: "10.0.0.1" })).status, 200);
  // Same key from a different IP: the per-IP+key floor would allow it,
  // the per-key limiter must not.
  const third = await invokeHandle(server, { token, ip: "10.0.0.2" });
  assert.equal(third.status, 429);
  assert.equal(third.body.error.code, "RATE_LIMITED");
  assert.ok(third.headers["retry-after"]);
});

// ---------------------------------------------------------------------------
// CLI: wa keys (spawned, pointed at a scratch file via WA_API_KEYS_FILE)
// ---------------------------------------------------------------------------

function runWaKeys(t, args, keysFile) {
  const wa = path.join(__dirname, "..", "..", "bin", "wa.js");
  return spawnSync(process.execPath, [wa, "keys", ...args], {
    encoding: "utf8",
    env: { ...process.env, WA_API_KEYS_FILE: keysFile },
  });
}

test("cli: wa keys create/list/revoke/rotate end to end", (t) => {
  const keysFile = tmpKeysFile(t);

  const created = runWaKeys(t, ["create", "--name", "cli-read", "--scope", "read"], keysFile);
  assert.equal(created.status, 0, created.stderr);
  const plaintext = (created.stdout.match(/wa_[0-9a-f]{64}/) || [])[0];
  assert.ok(plaintext, "create must print the plaintext key once");
  const id = (created.stdout.match(/key_[0-9a-f]+/) || [])[0];
  assert.ok(id, "create must print the key id");
  assert.match(created.stdout, /shown ONCE/);

  // list shows id/name/scope but never the key value.
  const listed = runWaKeys(t, ["list"], keysFile);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes(id));
  assert.ok(listed.stdout.includes("cli-read"));
  assert.ok(listed.stdout.includes("read"));
  assert.equal(listed.stdout.includes(plaintext), false);

  // rotate: new key printed once, old one dead in the store.
  const rotated = runWaKeys(t, ["rotate", id], keysFile);
  assert.equal(rotated.status, 0, rotated.stderr);
  const newPlaintext = (rotated.stdout.match(/wa_[0-9a-f]{64}/) || [])[0];
  assert.ok(newPlaintext);
  assert.notEqual(newPlaintext, plaintext);
  const store = new ApiKeyStore({ file: keysFile });
  assert.equal(store.findByPlaintext(plaintext), null);
  assert.equal(store.findByPlaintext(newPlaintext).id, id);

  // revoke: the rotated key dies too.
  const revoked = runWaKeys(t, ["revoke", id], keysFile);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.match(revoked.stdout, /Revoked/);
  assert.equal(store.findByPlaintext(newPlaintext).revoked, true);
});

test("cli: wa keys rejects bad scope, missing name, unknown id", (t) => {
  const keysFile = tmpKeysFile(t);

  const badScope = runWaKeys(t, ["create", "--name", "x", "--scope", "root"], keysFile);
  assert.notEqual(badScope.status, 0);
  assert.match(badScope.stderr, /Invalid scope/);

  const noName = runWaKeys(t, ["create", "--scope", "read"], keysFile);
  assert.notEqual(noName.status, 0);

  const unknown = runWaKeys(t, ["revoke", "key_nope"], keysFile);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /No API key/);

  const empty = runWaKeys(t, ["list"], keysFile);
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No scoped API keys/);
});
