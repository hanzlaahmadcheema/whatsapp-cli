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
  // Flags win over env vars, env vars win over the loopback defaults.
  const config = resolvePublicConfig({
    flags: {
      host: idx("--host"),
      port: idx("--port"),
      "tls-cert": idx("--tls-cert"),
      "tls-key": idx("--tls-key"),
    },
    env,
  });
  return {
    detach: argv.includes("--detach"),
    foreground: argv.includes("--foreground"),
    host: config.host,
    port: config.port,
    tlsCert: config.tlsCert,
    tlsKey: config.tlsKey,
    tls: config.tls,
    token: config.token,
    rateLimitPerMin: config.rateLimitPerMin,
    bodyLimitBytes: config.bodyLimitBytes,
    corsOrigins: config.corsOrigins,
    readyTimeout: parseInt(idx("--ready-timeout") || String(DEFAULTS.readyTimeoutMs), 10),
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.detach) {
    spawnDetached();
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
  });
  const server = new DaemonServer({
    service,
    host: args.host,
    port: args.port,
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
    if (args.foreground) console.log(`[daemon] state -> ${s}`);
  });

  await server.start();
  daemonStore.write({
    pid: process.pid,
    host: args.host,
    port: server.port,
    token: server.token,
    tls: server.isHttps,
    startedAt: new Date().toISOString(),
  });

  const scheme = server.isHttps ? "https" : "http";
  console.log(`wa daemon listening on ${scheme}://${args.host}:${server.port} (pid ${process.pid})`);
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
}

function spawnDetached() {
  const { spawn } = require("child_process");
  const daemonIndex = path.join(paths.root, "src", "daemon", "index.js");
  const child = spawn(process.execPath, [daemonIndex], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  console.log("spawned wa daemon (detached) pid=" + child.pid);
}

module.exports = { main, parseArgs, spawnDetached };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}