"use strict";

const fs = require("fs");
const path = require("path");
const { paths } = require("./paths");

const DEFAULTS = Object.freeze({
  sessionName: "session",
  host: "127.0.0.1",
  port: 0,
  healthTimeoutMs: 1000,
  readyTimeoutMs: 120000,
  reconnectBaseMs: 2000,
  reconnectMaxMs: 30000,
  chatsLimit: 50,
  historyLimit: 50,
  sendAckTimeoutMs: 60000,
});

const PINNED_WHATSWEBJS_VERSION = require("../../package.json").dependencies["whatsapp-web.js"];

const WEB_VERSION_PIN = Object.freeze({
  version: "2.3000.1052208262",
  source: "https://github.com/wppconnect-team/wa-version/raw/main/html/:version.html",
  versionsApi: "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json",
});

function buildPuppeteerConfig() {
  return {
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  };
}

// Resolve which web build to serve. Preference:
//   1. An explicitly requested version that exists in the local cache.
//   2. The newest *.html build already sitting in .wwebjs_cache (the machine's
//      proven-working build; survives pruned pin versions upstream).
//   3. The pinned version (fetch script populates it).
function resolveWebVersion(cacheDir = paths.cacheDir, requested) {
  if (requested && fs.existsSync(path.join(cacheDir, `${requested}.html`))) {
    return requested;
  }
  const builds = listCachedBuilds(cacheDir);
  if (builds.length > 0) return builds[builds.length - 1];
  return requested || WEB_VERSION_PIN.version;
}

function listCachedBuilds(cacheDir = paths.cacheDir) {
  let names = [];
  try {
    names = fs.readdirSync(cacheDir);
  } catch (_) {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".html"))
    .map((n) => n.slice(0, -".html".length))
    .sort();
}

function buildClientOptions(overrides = {}) {
  const sessionName = overrides.sessionName || DEFAULTS.sessionName;
  // Phase 5: the auth/cache dirs are already session-scoped when the
  // caller passes them (the daemon does); otherwise resolve them from the
  // session name so a named session never shares the default profile.
  const { sessionPaths } = require("./sessions");
  const sp = sessionPaths(sessionName);
  const cacheDir = overrides.cacheDir || sp.cacheDir;
  const webVersion = resolveWebVersion(cacheDir, overrides.webVersion);

  return {
    authStrategy: buildAuthStrategy(overrides.authDir || sp.authDir, sessionName),
    puppeteer: buildPuppeteerConfig(),
    webVersion,
    webVersionCache: { type: "local", path: cacheDir },
    authTimeoutMs: overrides.authTimeoutMs || 90000,
    takeoverOnConflict: false,
    takeoverTimeoutMs: 10000,
    userAgent: overrides.userAgent || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  };
}

function buildAuthStrategy(authDir, sessionName) {
  const { LocalAuth } = require("whatsapp-web.js");
  // Phase 5: the auth dir is already session-scoped
  // (`.wwebjs_auth/` for the default session, `.wwebjs_auth/<name>/` for
  // a named one), so no clientId is ever set — LocalAuth's default
  // clientId ("session") stores under `<authDir>/session` in both cases.
  // (Before Phase 5 a custom name set clientId, which stored the profile
  // as `.wwebjs_auth/session-<name>`; that layout is superseded.)
  const opts = { dataPath: authDir, rmMaxRetries: 2 };
  return new LocalAuth(opts);
}

function resolveClientVersion() {
  let installed = null;
  try {
    installed = require(path.join("whatsapp-web.js", "package.json")).version;
  } catch (_) {}
  return {
    pinned: PINNED_WHATSWEBJS_VERSION,
    installed,
    match: installed === PINNED_WHATSWEBJS_VERSION,
  };
}

module.exports = {
  DEFAULTS,
  WEB_VERSION_PIN,
  PINNED_WHATSWEBJS_VERSION,
  buildClientOptions,
  buildAuthStrategy,
  resolveClientVersion,
  resolveWebVersion,
  listCachedBuilds,
};