"use strict";

// Phase 5 — multi-number sessions: session-name validation, per-session
// paths, client auth/cache isolation, X-WA-Session enforcement on the
// REST API, session-scoped keys, and wa sessions list/stop/remove.
// Tests run against a scratch WA_SESSIONS_ROOT so nothing touches the
// real .data/ or .wwebjs_auth/ directories.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, execFileSync } = require("child_process");

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wa-sessions-"));

// Tests that need a scratch root set WA_SESSIONS_ROOT themselves (and
// restore it in t.after); sessionPaths() reads it dynamically, so the
// repo-root assertions below see the real repo layout.
function withoutSessionsRoot(fn) {
  const prev = process.env.WA_SESSIONS_ROOT;
  delete process.env.WA_SESSIONS_ROOT;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.WA_SESSIONS_ROOT;
    else process.env.WA_SESSIONS_ROOT = prev;
  }
}

const {
  DEFAULT_SESSION,
  SESSION_NAME_RE,
  isValidSessionName,
  resolveSessionName,
  sessionPaths,
  discoverSessionNames,
  describeSession,
  listSessions,
  stopSession,
  sessionLoggedOut,
  removeSession,
} = require("../../src/config/sessions");
const { buildClientOptions } = require("../../src/config");
const { ApiKeyStore } = require("../../src/daemon/api-keys");
const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");

const REPO_ROOT = path.join(__dirname, "..", "..");

function tmpKeysFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-keys5-"));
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
  mock.getChats = async () => [];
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
  const service = new WhatsAppService({ persistentMessages: false });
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

// Drive server.handle() directly with a fake req/res so the
// X-WA-Session header can be set exactly (same harness as Phase 4).
function invokeHandle(server, { method = "GET", path: urlPath = "/health", token = null, session = undefined, ip = "127.0.0.1" }) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    req.headers = {
      host: "localhost",
      ...(token ? { "x-wa-token": token } : {}),
      ...(session !== undefined ? { "x-wa-session": session } : {}),
    };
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

async function httpJson(base, pathName, { token, session } = {}) {
  const res = await fetch(`${base}${pathName}`, {
    headers: {
      ...(token ? { "x-wa-token": token } : {}),
      ...(session !== undefined ? { "x-wa-session": session } : {}),
    },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function httpJsonPost(base, pathName, { token, session, body }) {
  const res = await fetch(`${base}${pathName}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-wa-token": token } : {}),
      ...(session !== undefined ? { "x-wa-session": session } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ---------------------------------------------------------------------------
// Session names
// ---------------------------------------------------------------------------

test("session names: valid names match the pattern, invalid ones do not", () => {
  for (const name of ["session", "a", "sales", "sales-2", "team_a", "x".repeat(32), "0abc"]) {
    assert.equal(isValidSessionName(name), true, name);
  }
  for (const name of ["", "Sales", "BAD", "has space", "has/slash", "../x", "-lead", "_lead", "a.b", "x".repeat(33), "ümlaut", null, undefined, 42]) {
    assert.equal(isValidSessionName(name), false, String(name));
  }
  assert.match("session", SESSION_NAME_RE);
});

test("resolveSessionName: default, flag wins over env, invalid throws INVALID_SESSION", () => {
  assert.equal(resolveSessionName({}), "session");
  assert.equal(resolveSessionName({ flags: {}, env: {} }), "session");
  assert.equal(resolveSessionName({ flags: {}, env: { WA_SESSION: "sales" } }), "sales");
  assert.equal(
    resolveSessionName({ flags: { session: "support" }, env: { WA_SESSION: "sales" } }),
    "support"
  );
  assert.equal(resolveSessionName({ flags: {}, env: { WA_SESSION: "" } }), "session");
  assert.equal(resolveSessionName({ flags: {}, env: { WA_SESSION: "  " } }), "session");
  assert.throws(
    () => resolveSessionName({ flags: { session: "Bad Name!" } }),
    (err) => err.code === "INVALID_SESSION"
  );
  assert.throws(
    () => resolveSessionName({ flags: {}, env: { WA_SESSION: "../escape" } }),
    (err) => err.code === "INVALID_SESSION"
  );
});

// ---------------------------------------------------------------------------
// Per-session paths
// ---------------------------------------------------------------------------

test("sessionPaths: default session keeps the legacy flat layout", () => {
  withoutSessionsRoot(() => {
    const sp = sessionPaths("session");
    assert.equal(sp.isDefault, true);
    assert.equal(sp.dataDir, path.join(REPO_ROOT, ".data"));
    assert.equal(sp.authDir, path.join(REPO_ROOT, ".wwebjs_auth"));
    assert.equal(sp.cacheDir, path.join(REPO_ROOT, ".wwebjs_cache"));
    assert.equal(sp.daemonFile, path.join(REPO_ROOT, ".data", "daemon.json"));
    assert.equal(sp.apiKeysFile, path.join(REPO_ROOT, ".data", "api-keys.json"));
    assert.equal(sp.stateFile, path.join(REPO_ROOT, ".data", "state.json"));
  });
});

test("sessionPaths: named session is isolated under its own directories", () => {
  withoutSessionsRoot(() => {
    const sp = sessionPaths("sales");
    assert.equal(sp.isDefault, false);
    assert.equal(sp.dataDir, path.join(REPO_ROOT, ".data", "sales"));
    assert.equal(sp.authDir, path.join(REPO_ROOT, ".wwebjs_auth", "sales"));
    assert.equal(sp.cacheDir, path.join(REPO_ROOT, ".wwebjs_cache", "sales"));
    assert.equal(sp.daemonFile, path.join(REPO_ROOT, ".data", "sales", "daemon.json"));
    assert.equal(sp.apiKeysFile, path.join(REPO_ROOT, ".data", "sales", "api-keys.json"));
    assert.equal(sp.stateFile, path.join(REPO_ROOT, ".data", "sales", "state.json"));
    assert.equal(sp.mediaDir, path.join(REPO_ROOT, ".data", "sales", "media"));
    assert.equal(sp.webhookDir, path.join(REPO_ROOT, ".data", "sales", "webhooks"));
    assert.throws(() => sessionPaths("Bad Name"), (err) => err.code === "INVALID_SESSION");
  });
});

// ---------------------------------------------------------------------------
// Client options: auth/cache isolation
// ---------------------------------------------------------------------------

test("buildClientOptions: default session uses the legacy auth dir, named sessions their own", () => {
  withoutSessionsRoot(() => {
    const def = buildClientOptions({});
    assert.equal(def.authStrategy.dataPath, path.join(REPO_ROOT, ".wwebjs_auth"));
    assert.equal(def.authStrategy.clientId, undefined);
    assert.equal(def.webVersionCache.path, path.join(REPO_ROOT, ".wwebjs_cache"));

    const sales = buildClientOptions({ sessionName: "sales" });
    assert.equal(sales.authStrategy.dataPath, path.join(REPO_ROOT, ".wwebjs_auth", "sales"));
    assert.equal(sales.authStrategy.clientId, undefined);
    assert.equal(sales.webVersionCache.path, path.join(REPO_ROOT, ".wwebjs_cache", "sales"));
  });

  // Explicit overrides win (what the daemon passes).
  const explicit = buildClientOptions({
    sessionName: "sales",
    authDir: "/tmp/wa/sales/auth",
    cacheDir: "/tmp/wa/sales/cache",
  });
  assert.equal(explicit.authStrategy.dataPath, "/tmp/wa/sales/auth");
  assert.equal(explicit.webVersionCache.path, "/tmp/wa/sales/cache");
});

// ---------------------------------------------------------------------------
// Two services: separate durable stores per session
// ---------------------------------------------------------------------------

test("two sessions have separate auth/data dirs and separate message stores", async (t) => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "wa-svc-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "wa-svc-b-"));
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });
  const serviceA = new WhatsAppService({
    sessionName: "alpha",
    authDir: path.join(dirA, "auth"),
    cacheDir: path.join(dirA, "cache"),
    dataDir: path.join(dirA, "data"),
  });
  const serviceB = new WhatsAppService({
    sessionName: "beta",
    authDir: path.join(dirB, "auth"),
    cacheDir: path.join(dirB, "cache"),
    dataDir: path.join(dirB, "data"),
  });
  t.after(() => {
    serviceA.stop();
    serviceB.stop();
  });

  const optsA = serviceA.controller.client.buildOptions();
  const optsB = serviceB.controller.client.buildOptions();
  assert.equal(optsA.authStrategy.dataPath, path.join(dirA, "auth"));
  assert.equal(optsB.authStrategy.dataPath, path.join(dirB, "auth"));
  assert.equal(optsA.webVersionCache.path, path.join(dirA, "cache"));
  assert.equal(optsB.webVersionCache.path, path.join(dirB, "cache"));

  assert.notEqual(serviceA._messageStore.filePath, serviceB._messageStore.filePath);
  assert.notEqual(serviceA._deliveryStore.filePath, serviceB._deliveryStore.filePath);

  const summary = {
    messageId: "false_15551234567@c.us_3EB0AAAA",
    chatId: "15551234567@c.us",
    from: "15551234567@c.us",
    body: "hello from alpha",
    timestamp: Math.floor(Date.now() / 1000),
  };
  serviceA._messageStore.append(summary);
  assert.equal(serviceA._messageStore.get(summary.messageId).body, "hello from alpha");
  assert.equal(serviceB._messageStore.get(summary.messageId), null);
  assert.ok(fs.existsSync(path.join(dirA, "data", "messages.jsonl")));
  assert.equal(fs.existsSync(path.join(dirB, "data", "messages.jsonl")), false);
});

// ---------------------------------------------------------------------------
// API keys: optional session binding
// ---------------------------------------------------------------------------

test("key store: create with a session binds the record; invalid session throws", (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const { key } = store.create({ name: "crm-sales", scope: "send", session: "sales" });
  assert.equal(key.session, "sales");
  assert.equal(key.scope, "send");

  const plain = store.create({ name: "plain", scope: "read" });
  assert.equal(plain.key.session, null);

  assert.throws(
    () => store.create({ name: "bad", scope: "read", session: "Bad Name" }),
    (err) => err.code === "INVALID_SESSION"
  );

  const found = store.findByPlaintext(store.create({ name: "x", scope: "read", session: "a" }).plaintext);
  assert.equal(found.session, "a");
});

// ---------------------------------------------------------------------------
// REST: X-WA-Session enforcement
// ---------------------------------------------------------------------------

test("X-WA-Session: matching header works, wrong session is 404, bad name is 400", async (t) => {
  const { server } = await startTestServer(t, { sessionName: "sales" });
  const token = server.token;

  // No header means the default session — this daemon serves "sales".
  const noHeader = await invokeHandle(server, { token });
  assert.equal(noHeader.status, 404);
  assert.equal(noHeader.body.error.code, "SESSION_NOT_FOUND");

  const match = await invokeHandle(server, { token, session: "sales" });
  assert.equal(match.status, 200);
  assert.equal(match.body.ok, true);

  const wrong = await invokeHandle(server, { token, session: "support" });
  assert.equal(wrong.status, 404);
  assert.equal(wrong.body.error.code, "SESSION_NOT_FOUND");

  const bad = await invokeHandle(server, { token, session: "Bad Name!" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "INVALID_SESSION");

  const badPath = await invokeHandle(server, { token, session: "../escape" });
  assert.equal(badPath.status, 400);
  assert.equal(badPath.body.error.code, "INVALID_SESSION");
});

test("X-WA-Session: default daemon is unchanged when no header is given", async (t) => {
  const { server } = await startTestServer(t, {});
  assert.equal(server.sessionName, "session");
  const res = await invokeHandle(server, { token: server.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  // GET /status reports the session it serves.
  const status = await invokeHandle(server, { method: "GET", path: "/status", token: server.token });
  assert.equal(status.body.session, "session");
});

test("session-scoped key: works on its session, 404 on another session, 401 elsewhere", async (t) => {
  const fileA = tmpKeysFile(t);
  const fileB = tmpKeysFile(t);
  const storeA = new ApiKeyStore({ file: fileA });
  const storeB = new ApiKeyStore({ file: fileB });
  const { key: salesKey, plaintext: salesPlain } = storeA.create({
    name: "crm-sales",
    scope: "read",
    session: "sales",
  });
  assert.equal(salesKey.session, "sales");

  const a = await startTestServer(t, { sessionName: "sales", apiKeyStore: storeA });
  const b = await startTestServer(t, { sessionName: "support", apiKeyStore: storeB });

  // The key authenticates on its own daemon and session.
  const own = await httpJson(a.base, "/status", { token: salesPlain, session: "sales" });
  assert.equal(own.status, 200);
  assert.equal(own.body.session, "sales");

  // The same key on the other daemon's store is unknown there (401):
  // token A does not work for session B.
  const foreign = await httpJson(b.base, "/status", { token: salesPlain, session: "support" });
  assert.equal(foreign.status, 401);
  assert.equal(foreign.body.error.code, "UNAUTHORIZED");

  // A key bound to another session but present in this daemon's store is
  // 404 SESSION_NOT_FOUND, not 403: it authenticates, then the session
  // binding rejects it.
  const otherBound = storeA.create({ name: "crm-support", scope: "read", session: "support" });
  const boundWrong = await httpJson(a.base, "/status", {
    token: otherBound.plaintext,
    session: "sales",
  });
  assert.equal(boundWrong.status, 404);
  assert.equal(boundWrong.body.error.code, "SESSION_NOT_FOUND");

  // Each daemon's own default token only works on that daemon.
  const crossToken = await httpJson(b.base, "/status", { token: a.server.token, session: "support" });
  assert.equal(crossToken.status, 401);
});

test("POST /keys: session binding must name this daemon's session", async (t) => {
  const file = tmpKeysFile(t);
  const store = new ApiKeyStore({ file });
  const { server, base } = await startTestServer(t, { sessionName: "sales", apiKeyStore: store });
  const token = server.token;

  const okRes = await httpJsonPost(base, "/keys", {
    token,
    session: "sales",
    body: { name: "k1", scope: "read", session: "sales" },
  });
  assert.equal(okRes.status, 201);
  assert.equal(okRes.body.key.session, "sales");

  const other = await httpJsonPost(base, "/keys", {
    token,
    session: "sales",
    body: { name: "k2", scope: "read", session: "support" },
  });
  assert.equal(other.status, 400);
  assert.equal(other.body.error.code, "INVALID_SESSION");

  const bad = await httpJsonPost(base, "/keys", {
    token,
    session: "sales",
    body: { name: "k3", scope: "read", session: "Bad Name" },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "INVALID_SESSION");
});

// ---------------------------------------------------------------------------
// wa sessions list/stop/remove (scratch WA_SESSIONS_ROOT)
// ---------------------------------------------------------------------------

function writeSessionFiles(name, { state = null, daemon = null } = {}) {
  const sp = sessionPaths(name);
  if (state !== null) {
    fs.mkdirSync(sp.dataDir, { recursive: true });
    fs.writeFileSync(sp.stateFile, JSON.stringify(state), "utf8");
  }
  if (daemon !== null) {
    fs.mkdirSync(sp.dataDir, { recursive: true });
    fs.writeFileSync(sp.daemonFile, JSON.stringify(daemon), "utf8");
  }
}

test("sessions list: discovers data/auth dirs and reports state, number, port, startedAt", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "list-"));
  // Isolate this test: point the module root at a fresh subdir.
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  writeSessionFiles("sales", {
    state: { state: "ready", account: { number: "15551234567", pushname: "Sales" } },
  });
  fs.mkdirSync(path.join(sub, ".wwebjs_auth", "support"), { recursive: true });
  // The default session's own subdirectories are not sessions.
  fs.mkdirSync(path.join(sub, ".data", "media"), { recursive: true });
  fs.mkdirSync(path.join(sub, ".data", "webhooks"), { recursive: true });

  const rows = await listSessions();
  const names = rows.map((r) => r.name);
  assert.ok(names.includes("session"), "default session is always listed");
  assert.ok(names.includes("sales"));
  assert.ok(names.includes("support"));
  assert.equal(names.includes("media"), false);
  assert.equal(names.includes("webhooks"), false);

  const sales = rows.find((r) => r.name === "sales");
  assert.equal(sales.state, "stopped");
  assert.equal(sales.number, "15551234567");
  assert.equal(sales.port, null);
  assert.equal(sales.startedAt, null);

  const support = rows.find((r) => r.name === "support");
  assert.equal(support.state, "stopped");
  assert.equal(support.number, null);
});

test("sessions stop: SIGTERMs the recorded pid and removes the daemon file", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "stop-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch (_) {}
  });
  writeSessionFiles("sales", {
    daemon: { pid: child.pid, host: "127.0.0.1", port: 32123, startedAt: new Date().toISOString() },
  });

  const result = await stopSession("sales");
  assert.equal(result.ok, true);
  assert.equal(result.stopped, true);
  assert.equal(result.pid, child.pid);
  assert.equal(fs.existsSync(sessionPaths("sales").daemonFile), false);
  let childAlive = true;
  try {
    process.kill(child.pid, 0);
  } catch (_) {
    childAlive = false;
  }
  assert.equal(childAlive, false);

  const again = await stopSession("sales");
  assert.equal(again.ok, false);
  assert.match(again.error, /No daemon is recorded/);
});

test("sessions remove: needs confirmation, requires logged out, deletes auth+cache+data", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "remove-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  const sp = sessionPaths("sales");
  fs.mkdirSync(path.join(sp.authDir, "session"), { recursive: true });
  fs.writeFileSync(path.join(sp.authDir, "session", "session.json"), "{}", "utf8");
  fs.mkdirSync(sp.cacheDir, { recursive: true });
  writeSessionFiles("sales", {
    state: { state: "logged_out" },
    daemon: { pid: 999999, host: "127.0.0.1", port: 32124 },
  });
  fs.writeFileSync(path.join(sp.dataDir, "messages.jsonl"), "{}\n", "utf8");

  // Without --confirm: nothing is deleted, the paths are reported.
  const dry = removeSession("sales", { confirm: false });
  assert.equal(dry.ok, false);
  assert.equal(dry.needsConfirm, true);
  assert.ok(dry.wouldDelete.includes(sp.authDir));
  assert.ok(dry.wouldDelete.includes(sp.cacheDir));
  assert.ok(dry.wouldDelete.includes(sp.dataDir));
  assert.ok(fs.existsSync(sp.authDir));

  const done = removeSession("sales", { confirm: true });
  assert.equal(done.ok, true);
  assert.ok(done.deleted.includes(sp.authDir));
  assert.ok(done.deleted.includes(sp.dataDir));
  assert.equal(fs.existsSync(sp.authDir), false);
  assert.equal(fs.existsSync(sp.cacheDir), false);
  assert.equal(fs.existsSync(sp.dataDir), false);
});

test("sessions remove: refuses a still-linked session and the default session", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "remove-refuse-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  const sp = sessionPaths("sales");
  fs.mkdirSync(sp.authDir, { recursive: true });
  writeSessionFiles("sales", { state: { state: "ready", account: { number: "1555" } } });
  const linked = removeSession("sales", { confirm: true });
  assert.equal(linked.ok, false);
  assert.match(linked.error, /not logged out/);
  assert.ok(fs.existsSync(sp.authDir), "linked session must not be deleted");

  const def = removeSession("session", { confirm: true });
  assert.equal(def.ok, false);
  assert.match(def.error, /default session cannot be removed/);
});

test("sessions remove: refuses while the daemon is running", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "remove-running-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch (_) {}
  });
  const sp = sessionPaths("sales");
  fs.mkdirSync(sp.authDir, { recursive: true });
  writeSessionFiles("sales", {
    state: { state: "logged_out" },
    daemon: { pid: child.pid, host: "127.0.0.1", port: 32125 },
  });
  const res = removeSession("sales", { confirm: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /not logged out|daemon is still running/);
  assert.ok(fs.existsSync(sp.authDir));
});

test("sessionLoggedOut: no auth dir means nothing to log out from", () => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "loggedout-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  try {
    const res = sessionLoggedOut("fresh");
    assert.equal(res.loggedOut, true);
  } finally {
    process.env.WA_SESSIONS_ROOT = prev;
  }
});

// ---------------------------------------------------------------------------
// CLI: --session validation and sessions commands (spawned CLI)
// ---------------------------------------------------------------------------

test("CLI: malformed --session fails before any command runs", () => {
  const env = { ...process.env, WA_SESSIONS_ROOT: TMP_ROOT };
  delete env.WA_SESSION;
  let err = null;
  try {
    execFileSync(process.execPath, ["bin/wa.js", "status", "--session", "Bad Name!"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "expected a non-zero exit");
  assert.equal(err.status, 2);
  assert.match(err.stderr || err.stdout || "", /Invalid session name/);
});

test("CLI: wa sessions list shows scratch sessions", () => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "cli-list-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  try {
    writeSessionFiles("sales", {
      state: { state: "ready", account: { number: "15551234567" } },
    });
  } finally {
    process.env.WA_SESSIONS_ROOT = prev;
  }
  const env = { ...process.env, WA_SESSIONS_ROOT: sub };
  delete env.WA_SESSION;
  const out = execFileSync(process.execPath, ["bin/wa.js", "sessions", "list"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });
  assert.match(out, /sales/);
  assert.match(out, /15551234567/);
  assert.match(out, /session/);
});

test("CLI: wa sessions remove without --confirm reports and deletes nothing", () => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "cli-remove-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  const sp = sessionPaths("sales");
  fs.mkdirSync(path.join(sp.authDir, "session"), { recursive: true });
  writeSessionFiles("sales", { state: { state: "logged_out" } });
  process.env.WA_SESSIONS_ROOT = prev;

  const env = { ...process.env, WA_SESSIONS_ROOT: sub };
  delete env.WA_SESSION;
  let err = null;
  try {
    execFileSync(process.execPath, ["bin/wa.js", "sessions", "remove", "sales"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "expected a non-zero exit without --confirm");
  assert.equal(err.status, 1);
  assert.match(err.stdout || "", /permanently delete/);
  assert.ok(fs.existsSync(sp.authDir), "nothing deleted without --confirm");

  const out = execFileSync(
    process.execPath,
    ["bin/wa.js", "sessions", "remove", "sales", "--confirm"],
    { cwd: REPO_ROOT, env, encoding: "utf8", stdio: "pipe" }
  );
  assert.match(out, /Removed session/);
  assert.equal(fs.existsSync(sp.authDir), false);
});

// ---------------------------------------------------------------------------
// Transport: CLI requests name their session
// ---------------------------------------------------------------------------

test("transport request sends X-WA-Session for the active session", async (t) => {
  const prev = process.env.WA_SESSION;
  process.env.WA_SESSION = "sales";
  t.after(() => {
    if (prev === undefined) delete process.env.WA_SESSION;
    else process.env.WA_SESSION = prev;
  });
  const seen = {};
  const srv = http.createServer((req, res) => {
    seen.session = req.headers["x-wa-session"];
    seen.token = req.headers["x-wa-token"];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const { request } = require("../../src/cli/lib/transport");
  const port = srv.address().port;
  const res = await request(`http://127.0.0.1:${port}`, "tok123", "GET", "/health");
  assert.equal(res.ok, true);
  assert.equal(seen.session, "sales");
  assert.equal(seen.token, "tok123");
});

test("describeSession reports a live daemon's state from /status", async (t) => {
  const sub = fs.mkdtempSync(path.join(TMP_ROOT, "describe-"));
  const prev = process.env.WA_SESSIONS_ROOT;
  process.env.WA_SESSIONS_ROOT = sub;
  t.after(() => {
    process.env.WA_SESSIONS_ROOT = prev;
  });

  const { server, port } = await startTestServer(t, { sessionName: "sales" });
  writeSessionFiles("sales", {
    state: { state: "connecting" },
    daemon: {
      pid: process.pid,
      session: "sales",
      host: "127.0.0.1",
      port,
      token: server.token,
      startedAt: new Date().toISOString(),
    },
  });
  const row = await describeSession("sales");
  assert.equal(row.name, "sales");
  assert.equal(row.state, "ready");
  assert.equal(row.port, port);
  assert.ok(row.startedAt);
});
