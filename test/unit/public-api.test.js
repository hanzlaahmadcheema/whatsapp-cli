"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { STATE } = require("../../src/ipc/protocol");
const { TOKEN_HEADER, getStoredToken, rotateStoredToken } = require("../../src/ipc/token");
const { paths } = require("../../src/config/paths");
const { parseArgs, detachedDaemonArgs, restartDaemonArgs } = require("../../src/daemon/index");
const {
  DEFAULTS,
  parseByteSize,
  parsePort,
  resolvePublicConfig,
  validateTlsConfig,
  RateLimiter,
  corsHeadersFor,
} = require("../../src/daemon/public-api");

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
  return { server, port, base: `http://127.0.0.1:${port}` };
}

function authHeaders(server) {
  return { [TOKEN_HEADER]: server.token };
}

// Raw HTTP request (fetch strips the forbidden `Origin` header, so CORS
// tests need the real thing).
function rawRequest(base, pathname, { method = "GET", headers = {} } = {}) {
  const http = require("http");
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method, headers },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

test("public-api config: defaults preserve loopback-only behaviour", () => {
  const cfg = resolvePublicConfig({ flags: {}, env: {} });
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 47310);
  assert.equal(cfg.token, null);
  assert.equal(cfg.tls, false);
  assert.equal(cfg.rateLimitPerMin, 60);
  assert.equal(cfg.bodyLimitBytes, 1024 * 1024);
  assert.deepEqual(cfg.corsOrigins, []);
});

test("public-api config: flags beat env, env beats defaults", () => {
  const env = {
    WA_HOST: "0.0.0.0",
    WA_PORT: "47310",
    WA_TLS_CERT: "/x/cert.pem",
    WA_TLS_KEY: "/x/key.pem",
    WA_API_KEY: "env-key",
    WA_RATE_LIMIT_PER_MIN: "120",
    WA_BODY_LIMIT: "512kb",
    WA_CORS_ORIGINS: "https://a.example.com, https://b.example.com",
  };
  const cfg = resolvePublicConfig({ flags: { host: "127.0.0.2", port: "47310" }, env });
  assert.equal(cfg.host, "127.0.0.2");
  assert.equal(cfg.port, 47310);
  assert.equal(cfg.token, "env-key");
  assert.equal(cfg.rateLimitPerMin, 120);
  assert.equal(cfg.bodyLimitBytes, 512 * 1024);
  assert.deepEqual(cfg.corsOrigins, ["https://a.example.com", "https://b.example.com"]);

  const envOnly = resolvePublicConfig({ flags: {}, env });
  assert.equal(envOnly.host, "0.0.0.0");
  assert.equal(envOnly.port, 47310);
  assert.equal(envOnly.tls, true);
});

test("named sessions may use a dedicated high port while the default stays on 47310", () => {
  const args = parseArgs(["--session", "crmtest2", "--host", "127.0.0.1", "--port", "47312"], {});
  assert.equal(args.session, "crmtest2");
  assert.equal(args.port, 47312);
  assert.equal(parseArgs(["--session", "crmtest2"], {}).port, 47310);
  assert.throws(() => parseArgs(["--port", "47312"], {}), /default WhatsApp CLI session.*47310/);
  assert.throws(() => parseArgs(["--session", "crmtest2", "--port", "47311"], {}), /47311.*reserved/);
  assert.throws(() => parseArgs(["--session", "crmtest2", "--port", "3000"], {}), /3000.*reserved/);
  assert.throws(() => parseArgs(["--session", "crmtest2", "--port", "0"], {}), /0.*reserved/);
  assert.deepEqual(detachedDaemonArgs(["--session", "crmtest2", "--host", "127.0.0.1", "--port", "47312", "--detach"]), ["--session", "crmtest2", "--host", "127.0.0.1", "--port", "47312"]);
  assert.deepEqual(restartDaemonArgs({ session: "crmtest2", host: "127.0.0.1", port: 47312 }, "crmtest2"), ["--session", "crmtest2", "--host", "127.0.0.1", "--port", "47312"]);
  assert.deepEqual(restartDaemonArgs({ session: "session", host: "127.0.0.1", port: 47310 }, "session"), ["--host", "127.0.0.1", "--port", "47310"]);
  assert.deepEqual(restartDaemonArgs(null, "crmtest2", { WA_PORT: "47312" }), ["--session", "crmtest2", "--port", "47312"]);
});

test("public-api config: invalid values fail loudly", () => {
  assert.throws(() => resolvePublicConfig({ flags: {}, env: { WA_PORT: "abc" } }), /Invalid port/);
  assert.throws(() => resolvePublicConfig({ flags: {}, env: { WA_PORT: "70000" } }), /Invalid port/);
  assert.throws(() => resolvePublicConfig({ flags: {}, env: { WA_PORT: "3000" } }), /reserved port 47310/);
  assert.throws(() => resolvePublicConfig({ flags: { port: "0" }, env: {} }), /reserved port 47310/);
  assert.throws(
    () => resolvePublicConfig({ flags: {}, env: { WA_HOST: "0.0.0.0" } }),
    /Public bind on 0\.0\.0\.0 requires TLS/
  );
  assert.throws(
    () => resolvePublicConfig({ flags: {}, env: { WA_RATE_LIMIT_PER_MIN: "0" } }),
    /WA_RATE_LIMIT_PER_MIN/
  );
  assert.throws(
    () => resolvePublicConfig({ flags: {}, env: { WA_BODY_LIMIT: "huge" } }),
    /Invalid byte size/
  );
  assert.throws(() => parsePort("12.5", 0), /Invalid port/);
});

test("parseByteSize understands plain bytes and kb/mb/gb suffixes", () => {
  assert.equal(parseByteSize(undefined, 7), 7);
  assert.equal(parseByteSize("1024", 0), 1024);
  assert.equal(parseByteSize("512kb", 0), 512 * 1024);
  assert.equal(parseByteSize("1MB", 0), 1024 * 1024);
  assert.equal(parseByteSize("1.5mb", 0), Math.floor(1.5 * 1024 * 1024));
  assert.equal(parseByteSize("2gb", 0), 2 * 1024 ** 3);
  assert.throws(() => parseByteSize("10tb", 0), /Invalid byte size/);
});

test("TLS config: half a pair fails loudly, a full pair passes", () => {
  assert.throws(() => validateTlsConfig({ tlsCert: "/x/cert.pem", tlsKey: null }), /must be set together/);
  assert.throws(() => validateTlsConfig({ tlsCert: null, tlsKey: "/x/key.pem" }), /must be set together/);
  assert.doesNotThrow(() => validateTlsConfig({ tlsCert: null, tlsKey: null }));
  assert.doesNotThrow(() => validateTlsConfig({ tlsCert: "/x/cert.pem", tlsKey: "/x/key.pem" }));
  assert.throws(
    () => validateTlsConfig({ host: "0.0.0.0", tlsCert: null, tlsKey: null }),
    /Public bind on 0\.0\.0\.0 requires TLS/
  );
  assert.doesNotThrow(
    () => validateTlsConfig({ host: "0.0.0.0", tlsCert: "/x/cert.pem", tlsKey: "/x/key.pem" })
  );
  assert.throws(
    () => new DaemonServer({ service: {}, tlsCert: "/x/cert.pem" }),
    /must be set together/
  );
  assert.throws(
    () => new DaemonServer({ service: {}, host: "0.0.0.0" }),
    /Public bind on 0\.0\.0\.0 requires TLS/
  );
});

// ---------------------------------------------------------------------------
// Rate limiter (unit level)
// ---------------------------------------------------------------------------

test("RateLimiter allows up to the limit, then blocks with retry-after", () => {
  const limiter = new RateLimiter(3);
  assert.equal(limiter.check("a").allowed, true);
  assert.equal(limiter.check("a").allowed, true);
  assert.equal(limiter.check("a").allowed, true);
  const blocked = limiter.check("a");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  // A different key has its own bucket.
  assert.equal(limiter.check("b").allowed, true);
});

// ---------------------------------------------------------------------------
// CORS helper
// ---------------------------------------------------------------------------

test("corsHeadersFor reflects only listed origins, denies by default", () => {
  assert.equal(corsHeadersFor("https://a.example.com", []), null);
  assert.equal(corsHeadersFor("https://a.example.com", undefined), null);
  assert.equal(corsHeadersFor(undefined, ["https://a.example.com"]), null);
  const headers = corsHeadersFor("https://a.example.com", ["https://a.example.com"]);
  assert.equal(headers["access-control-allow-origin"], "https://a.example.com");
  assert.ok(headers["access-control-allow-headers"].includes("x-wa-token"));
  assert.equal(corsHeadersFor("https://evil.example.com", ["https://a.example.com"]), null);
});

// ---------------------------------------------------------------------------
// Token storage: rotate
// ---------------------------------------------------------------------------

test("token rotate writes a new key and preserves other stored fields", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-token-"));
  const tmpFile = path.join(tmpDir, "daemon.json");
  const originalDaemonFile = paths.daemonFile;
  paths.daemonFile = tmpFile;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({ pid: 1234, host: "127.0.0.1", port: 9999 }));
    const first = rotateStoredToken();
    assert.match(first, /^[0-9a-f]{64}$/);
    const stored = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
    assert.equal(stored.token, first);
    assert.equal(stored.pid, 1234);
    assert.equal(stored.port, 9999);
    assert.equal(getStoredToken(), first);
    const second = rotateStoredToken();
    assert.notEqual(second, first);
    assert.equal(getStoredToken(), second);
  } finally {
    paths.daemonFile = originalDaemonFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Live server: API key auth, rate limiting, CORS, body cap, TLS
// ---------------------------------------------------------------------------

test("WA_API_KEY is honoured as the daemon token", async (t) => {
  const cfg = resolvePublicConfig({ flags: {}, env: { WA_API_KEY: "test-api-key-123" } });
  const { server, base } = await startTestServer(t, { token: cfg.token });
  assert.equal(server.token, "test-api-key-123");

  const noToken = await fetch(base + "/status");
  assert.equal(noToken.status, 401);
  const badToken = await fetch(base + "/status", { headers: { [TOKEN_HEADER]: "wrong" } });
  assert.equal(badToken.status, 401);
  const good = await fetch(base + "/status", { headers: authHeaders(server) }).then((r) => r.json());
  assert.equal(good.ok, true);
});

test("rate limiting returns 429 in the standard fail() format", async (t) => {
  const { server, base } = await startTestServer(t, { rateLimitPerMin: 3 });
  const h = authHeaders(server);
  for (let i = 0; i < 3; i++) {
    const res = await fetch(base + "/health", { headers: h });
    assert.equal(res.status, 200);
  }
  const limited = await fetch(base + "/health", { headers: h });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  const body = await limited.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "RATE_LIMITED");
});

test("CORS: listed origin is reflected, others get no headers", async (t) => {
  const { server, base } = await startTestServer(t, { corsOrigins: ["https://app.example.com"] });
  const h = authHeaders(server);

  const allowed = await rawRequest(base, "/status", {
    headers: { ...h, origin: "https://app.example.com" },
  });
  assert.equal(allowed.headers["access-control-allow-origin"], "https://app.example.com");

  const denied = await rawRequest(base, "/status", {
    headers: { ...h, origin: "https://evil.example.com" },
  });
  assert.equal(denied.headers["access-control-allow-origin"], undefined);

  const preflight = await rawRequest(base, "/status", {
    method: "OPTIONS",
    headers: { origin: "https://app.example.com", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "https://app.example.com");
});

test("CORS: no allowlist means no CORS headers at all", async (t) => {
  const { server, base } = await startTestServer(t, {});
  const res = await rawRequest(base, "/status", {
    headers: { ...authHeaders(server), origin: "https://app.example.com" },
  });
  assert.equal(res.headers["access-control-allow-origin"], undefined);
});

test("body-size cap returns 413 for oversized JSON, small bodies pass", async (t) => {
  const { server, base } = await startTestServer(t, { bodyLimitBytes: 1024 });
  const h = { ...authHeaders(server), "content-type": "application/json" };

  const big = await fetch(base + "/send", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ to: "15551234567@c.us", message: "x".repeat(2048) }),
  });
  assert.equal(big.status, 413);
  const body = await big.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "BODY_TOO_LARGE");

  const small = await fetch(base + "/send", {
    method: "POST",
    headers: h,
    body: JSON.stringify({ to: "15551234567@c.us", message: "hi" }),
  }).then((r) => r.json());
  assert.equal(small.ok, true);
});

test("TLS: daemon serves HTTPS with a generated self-signed cert", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-tls-"));
  const cert = path.join(tmpDir, "cert.pem");
  const key = path.join(tmpDir, "key.pem");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", key, "-out", cert, "-days", "1", "-nodes",
      "-subj", "/CN=localhost",
    ], { stdio: "ignore" });

    const https = require("https");
    const { server, port } = await startTestServer(t, { tlsCert: cert, tlsKey: key });
    assert.equal(server.isHttps, true);

    const get = (pathname) =>
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: "127.0.0.1",
            port,
            path: pathname,
            method: "GET",
            headers: authHeaders(server),
            rejectUnauthorized: false,
          },
          (res) => {
            let data = "";
            res.on("data", (c) => (data += c));
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        req.end();
      });

    const health = await get("/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TLS: unreadable cert/key files fail loudly at startup", async (t) => {
  const { setClientFactory } = require("../../src/whatsapp/client");
  setClientFactory(() => makeMockClient());
  const service = new WhatsAppService({});
  const server = new DaemonServer({
    service,
    tlsCert: "/nonexistent/cert.pem",
    tlsKey: "/nonexistent/key.pem",
  });
  t.after(() => service.stop());
  assert.throws(() => server.start(), /TLS (certificate|key) file could not be read/);
});
