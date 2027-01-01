"use strict";

const path = require("path");
const { paths } = require("../config/paths");
const { WhatsAppService } = require("./service");
const { DaemonServer } = require("./server");
const daemonStore = require("../store/daemon");
const { DEFAULTS } = require("../config");
const { resolvePublicConfig } = require("./public-api");

function parseArgs(argv, env = process.env) {
  const idx = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  // Phase 5 — named sessions: --session / WA_SESSION (default "session").
  // A malformed name fails the daemon start loudly instead of addressing
  // the wrong number's session.
  const { resolveSessionName, sessionPaths } = require("../config/sessions");
  const session = resolveSessionName({
    flags: { session: idx("--session") },
    env,
  });
  const sp = sessionPaths(session);
  // Flags win over env vars, env vars win over the loopback defaults.
  const config = resolvePublicConfig({
    sessionName: session,
    flags: {
      host: idx("--host"),
      port: idx("--port"),
      "tls-cert": idx("--tls-cert"),
      "tls-key": idx("--tls-key"),
    },
    env,
  });
  // Phase 3 — send queue: --queue / WA_QUEUE_ENABLED=1 (default OFF),
  // with pacing env vars / flags (see src/daemon/send-queue.js).
  const { resolveQueueConfig } = require("./send-queue");
  const queueConfig = resolveQueueConfig({
    flags: {
      // --queue is a boolean flag with no --no-queue counterpart, so pass
      // undefined (not false) when it is absent: resolveQueueConfig treats
      // an explicit false as "flag wins" and would ignore WA_QUEUE_ENABLED.
      // Passing undefined lets the env var win, per the documented
      // precedence: explicit flag > env var > default OFF.
      queue: argv.includes("--queue") ? true : undefined,
      "send-delay-ms": idx("--send-delay-ms"),
      "send-jitter-ms": idx("--send-jitter-ms"),
      "per-contact-cooldown-ms": idx("--per-contact-cooldown-ms"),
      "daily-cap": idx("--daily-cap"),
    },
    env,
  });
  return {
    detach: argv.includes("--detach"),
    foreground: argv.includes("--foreground"),
    // Phase 5 — the session this daemon serves. Its auth, cache and data
    // dirs are the session-scoped ones; a named session never reads the
    // default session's auth or token file, or vice versa.
    session,
    sessionPaths: sp,
    host: config.host,
    port: config.port,
    tlsCert: config.tlsCert,
    tlsKey: config.tlsKey,
    tls: config.tls,
    token: config.token,
    rateLimitPerMin: config.rateLimitPerMin,
    bodyLimitBytes: config.bodyLimitBytes,
    corsOrigins: config.corsOrigins,
    queueConfig,
    readyTimeout: parseInt(idx("--ready-timeout") || String(DEFAULTS.readyTimeoutMs), 10),
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  // Phase 5: pin the active session for this process before any module
  // reads a session-scoped path, so the service, server, stores and
  // webhook bridge all use this session's directories.
  process.env.WA_SESSION = args.session;

  if (args.detach) {
    // Preserve the selected session and listener settings in the child.
    // Otherwise a named/custom-port daemon would silently detach as the
    // default session on its default port.
    spawnDetached(argv);
    return;
  }

  const existing = daemonStore.read();
  if (existing && existing.pid && existing.pid !== process.pid) {
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch (_) {}
    if (alive) {
      console.log(`wa daemon is already running on http://${existing.host || "127.0.0.1"}:${existing.port} (pid ${existing.pid})`);
      return;
    }
  }

  const { loadSettings } = require("../config/settings");
  const settings = loadSettings();

  const service = new WhatsAppService({
    autoReconnectOnResume: settings.autoReconnectOnResume,
    maxRecoveryAttempts: settings.maxRecoveryAttempts,
    networkTimeoutMs: settings.networkTimeoutMs,
    backoffBaseMs: settings.retryBackoffBaseMs,
    queueConfig: args.queueConfig,
    // Phase 5 — this daemon serves one session: its WhatsApp client
    // (auth/cache dirs) and its durable stores (messages, delivery,
    // media, webhooks) all live under that session's directories.
    sessionName: args.session,
    authDir: args.sessionPaths.authDir,
    cacheDir: args.sessionPaths.cacheDir,
    dataDir: args.sessionPaths.dataDir,
  });
  const { MessageScheduler } = require("./message-scheduler");
  const server = new DaemonServer({
    service,
    scheduler: new MessageScheduler({ service, dataDir: args.sessionPaths.dataDir }),
    host: args.host,
    port: args.port,
    sessionName: args.session,
    webhookDataDir: args.sessionPaths.webhookDir,
    // WA_API_KEY wins over the auto-generated token; undefined keeps the
    // existing auto-generation behaviour.
    token: args.token || undefined,
    tlsCert: args.tlsCert,
    tlsKey: args.tlsKey,
    rateLimitPerMin: args.rateLimitPerMin,
    bodyLimitBytes: args.bodyLimitBytes,
    corsOrigins: args.corsOrigins,
  });

  service.on("ready", () => {
    console.log("✓ WhatsApp daemon ready.");
  });
  service.on("state", (s) => {
    console.log(`[daemon] state -> ${s}`);
  });

  await server.start();
  daemonStore.write({
    pid: process.pid,
    session: args.session,
    host: args.host,
    port: server.port,
    token: server.token,
    tls: server.isHttps,
    startedAt: new Date().toISOString(),
  });

  const scheme = server.isHttps ? "https" : "http";
  console.log(`wa daemon (session "${args.session}") listening on ${scheme}://${args.host}:${server.port} (pid ${process.pid})`);
  if (args.queueConfig && args.queueConfig.enabled) {
    const q = args.queueConfig;
    console.log(
      `Send queue enabled: delay ${q.delayMs}ms + jitter 0-${q.jitterMs}ms, ` +
        `per-contact cooldown ${q.perContactCooldownMs}ms` +
        (q.dailyCap > 0 ? `, daily cap ${q.dailyCap}` : ", no daily cap")
    );
  }
  if (args.host === "0.0.0.0") {
    console.log(
      "WARNING: the API is reachable on all interfaces. Keep the API key secret, " +
        "serve it behind HTTPS, and firewall the port."
    );
  }

  service.start();

  const shutdown = () => {
    service.stop();
    server.stop();
    daemonStore.remove();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("unhandledRejection", (reason) => {
    const msg = String((reason && reason.message) || reason);
    if (/execution context was destroyed|detached frame|target closed|most likely because of a navigation/i.test(msg)) {
      console.warn(`[daemon] Handled transient Puppeteer navigation error: ${msg}`);
      return;
    }
    console.error("[daemon] Unhandled rejection:", reason);
  });
}

function detachedDaemonArgs(argv = []) {
  return argv.filter((arg) => arg !== "--detach");
}

function restartDaemonArgs(daemonState, sessionName = "session", env = process.env) {
  const args = [];
  if (sessionName !== "session") args.push("--session", sessionName);
  if (daemonState?.host) args.push("--host", String(daemonState.host));
  const port = daemonState?.port ?? env.WA_PORT;
  if (port !== undefined && port !== null && port !== "") args.push("--port", String(port));
  return args;
}

function spawnDetached(argv = []) {
  const { spawn } = require("child_process");
  const daemonIndex = path.join(paths.root, "src", "daemon", "index.js");
  const child = spawn(process.execPath, [daemonIndex, ...detachedDaemonArgs(argv)], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  console.log("spawned wa daemon (detached) pid=" + child.pid);
}

module.exports = { main, parseArgs, spawnDetached, detachedDaemonArgs, restartDaemonArgs };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
