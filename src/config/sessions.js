"use strict";

// Phase 5 — multi-number sessions.
//
// One host can serve several WhatsApp numbers, each with its own session.
// A session is named by `--session <name>` / `WA_SESSION=<name>`; the
// default session is `session` — the current default — and keeps the
// legacy flat layout (`.data/`, `.wwebjs_auth/`, `.wwebjs_cache/`), so an
// existing single-number setup is untouched. A named session is fully
// isolated:
//
//   auth dir   .wwebjs_auth/<name>/        (LocalAuth profile for the number)
//   cache dir  .wwebjs_cache/<name>/       (pinned WhatsApp Web build)
//   data dir   .data/<name>/               (daemon.json, token, api-keys.json,
//                                           state.json, contacts.json,
//                                           messages.jsonl, delivery.json,
//                                           media/, webhooks/)
//
// Each session runs its own daemon process on its own port; no session may
// read another session's auth or token file — the daemon only ever opens
// the paths for its own session, and the CLI resolves every path through
// the active session (see src/config/paths.js).

const fs = require("fs");
const http = require("http");
const path = require("path");

// WA_SESSIONS_ROOT is a test hook so list/stop/remove can be exercised
// against scratch directories; production always uses the repo root.
// Read on every call (not once at require time) so a test can point the
// module at a fresh scratch root per test.
function getRoot() {
  return process.env.WA_SESSIONS_ROOT
    ? path.resolve(process.env.WA_SESSIONS_ROOT)
    : path.join(__dirname, "..", "..");
}

const ROOT = path.join(__dirname, "..", "..");

const DEFAULT_SESSION = "session";

// Lowercase start, then lowercase/digits/_/-, max 32 chars. The pattern
// doubles as a path-safety guarantee: a valid name can never contain a
// separator, `..`, or anything that escapes its own directory.
const SESSION_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function isValidSessionName(name) {
  return typeof name === "string" && SESSION_NAME_RE.test(name);
}

function invalidSessionError(name) {
  const err = new Error(
    `Invalid session name "${name}": must match ${SESSION_NAME_RE} ` +
      `(lowercase letters, digits, _ and -, 1-32 characters, starting with a letter or digit).`
  );
  err.code = "INVALID_SESSION";
  return err;
}

// Resolve the active session: explicit --session flag wins over
// WA_SESSION, which wins over the default ("session"). Throws an
// INVALID_SESSION error for a malformed name instead of silently
// falling back, so a typo never addresses the wrong number's session.
function resolveSessionName({ flags = {}, env = process.env } = {}) {
  const raw = flags.session !== undefined && flags.session !== null
    ? flags.session
    : env.WA_SESSION;
  const name = raw === undefined || raw === null || String(raw).trim() === ""
    ? DEFAULT_SESSION
    : String(raw).trim();
  if (!isValidSessionName(name)) throw invalidSessionError(name);
  return name;
}

// Per-session filesystem layout. The default session keeps the legacy
// flat paths; a named session gets its own directories.
function sessionPaths(name) {
  if (!isValidSessionName(name)) throw invalidSessionError(name);
  const root = getRoot();
  const isDefault = name === DEFAULT_SESSION;
  const dataDir = isDefault ? path.join(root, ".data") : path.join(root, ".data", name);
  const authDir = isDefault
    ? path.join(root, ".wwebjs_auth")
    : path.join(root, ".wwebjs_auth", name);
  const cacheDir = isDefault
    ? path.join(root, ".wwebjs_cache")
    : path.join(root, ".wwebjs_cache", name);
  return {
    name,
    isDefault,
    root,
    dataDir,
    authDir,
    cacheDir,
    daemonFile: path.join(dataDir, "daemon.json"),
    apiKeysFile: path.join(dataDir, "api-keys.json"),
    stateFile: path.join(dataDir, "state.json"),
    contactsFile: path.join(dataDir, "contacts.json"),
    configFile: path.join(dataDir, "config.json"),
    mediaDir: path.join(dataDir, "media"),
    webhookDir: path.join(dataDir, "webhooks"),
  };
}

// Read a JSON file, returning null when it is missing or unparseable
// (a corrupt daemon/state file must not break `wa sessions list`).
function readJsonQuiet(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// GET /status from a running session daemon (short timeout, best effort).
// Returns the parsed payload or null when the daemon does not answer.
function fetchDaemonStatus(daemonRecord, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!daemonRecord || !daemonRecord.host || !daemonRecord.port || !daemonRecord.token) {
      resolve(null);
      return;
    }
    const scheme = daemonRecord.tls ? "https" : "http";
    const mod = scheme === "https" ? require("https") : http;
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    let req;
    try {
      req = mod.request(
        {
          hostname: daemonRecord.host,
          port: daemonRecord.port,
          path: "/status",
          method: "GET",
          // Phase 5: name the session this daemon file belongs to — a
          // named session's daemon 404s a header-less request as the
          // default session.
          headers: {
            "x-wa-token": daemonRecord.token,
            "x-wa-session": daemonRecord.session || "session",
          },
          timeout: timeoutMs,
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            try {
              finish(JSON.parse(data || "{}"));
            } catch (_) {
              finish(null);
            }
          });
        }
      );
    } catch (_) {
      finish(null);
      return;
    }
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

// Files whose presence marks a `.data/<name>/` directory as a session's
// data dir. Without this check, `.data/media` and `.data/webhooks`
// (the default session's own subdirectories) would be listed as sessions.
const SESSION_DATA_MARKERS = Object.freeze([
  "daemon.json",
  "state.json",
  "api-keys.json",
  "messages.jsonl",
  "delivery.json",
  "contacts.json",
  "config.json",
  "media_index.json",
]);

// Discover every session known on this host: the default session plus
// any valid name with a data dir (containing a session marker file) or
// an auth dir. A directory that is not a valid session name is never
// treated as a session.
function discoverSessionNames() {
  const names = new Set([DEFAULT_SESSION]);
  const root = getRoot();
  let dataEntries = [];
  try {
    dataEntries = fs.readdirSync(path.join(root, ".data"), { withFileTypes: true });
  } catch (_) {}
  for (const entry of dataEntries) {
    if (!entry.isDirectory() || !isValidSessionName(entry.name)) continue;
    const dir = path.join(root, ".data", entry.name);
    const isSessionData = SESSION_DATA_MARKERS.some((marker) => {
      try {
        fs.accessSync(path.join(dir, marker));
        return true;
      } catch (_) {
        return false;
      }
    });
    if (isSessionData) names.add(entry.name);
  }
  let authEntries = [];
  try {
    authEntries = fs.readdirSync(path.join(root, ".wwebjs_auth"), { withFileTypes: true });
  } catch (_) {}
  for (const entry of authEntries) {
    if (entry.isDirectory() && isValidSessionName(entry.name)) names.add(entry.name);
  }
  return [...names].sort();
}

// One row for `wa sessions list`: {name, state, number, port, startedAt}.
// A live daemon is asked for its real state/account over /status; a
// stopped session reports "stopped" with the last known number (if any)
// from its state file. `port`/`startedAt` come from daemon.json when the
// daemon has run at least once, and are null otherwise.
async function describeSession(name) {
  const sp = sessionPaths(name);
  const daemonRecord = readJsonQuiet(sp.daemonFile);
  const stateRecord = readJsonQuiet(sp.stateFile) || {};
  const account = stateRecord.account || null;
  const running = daemonRecord && isPidAlive(daemonRecord.pid);
  let state = "stopped";
  let number = (account && account.number) || null;
  let port = (daemonRecord && daemonRecord.port) || null;
  let startedAt = (daemonRecord && daemonRecord.startedAt) || null;
  if (running) {
    state = "running";
    const live = await fetchDaemonStatus(daemonRecord);
    if (live && live.ok) {
      state = live.state || "running";
      if (live.account && live.account.number) number = live.account.number;
    }
  }
  return { name, state, number, port, startedAt };
}

async function listSessions() {
  const rows = [];
  for (const name of discoverSessionNames()) {
    rows.push(await describeSession(name));
  }
  return rows;
}

// Stop one session's daemon: SIGTERM the pid recorded in its daemon.json,
// then remove the daemon file. Returns {ok, name, pid, stopped} or
// {ok: false, error} when no daemon is recorded/running for the session.
// Never touches another session's daemon file.
async function stopSession(name) {
  const sp = sessionPaths(name);
  const daemonRecord = readJsonQuiet(sp.daemonFile);
  if (!daemonRecord || !daemonRecord.pid) {
    return { ok: false, name, error: `No daemon is recorded for session "${name}".` };
  }
  const pid = daemonRecord.pid;
  if (!isPidAlive(pid)) {
    try {
      fs.unlinkSync(sp.daemonFile);
    } catch (_) {}
    return { ok: true, name, pid, stopped: false, note: "Daemon was not running; removed the stale daemon file." };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    return { ok: false, name, pid, error: `Failed to stop daemon (pid ${pid}): ${err.message}` };
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (_) {}
  }
  try {
    fs.unlinkSync(sp.daemonFile);
  } catch (_) {}
  return { ok: true, name, pid, stopped: true };
}

// Is this session logged out (safe to remove)? A session with no auth
// directory has nothing to log out from. Otherwise the recorded state
// (written by the daemon on ready/logout) must say logged_out/unlinked.
// Any other recorded state — or a running daemon — means the number is
// still linked and removal is refused.
function sessionLoggedOut(name) {
  const sp = sessionPaths(name);
  if (!fs.existsSync(sp.authDir)) return { loggedOut: true, reason: "no auth directory" };
  const daemonRecord = readJsonQuiet(sp.daemonFile);
  if (daemonRecord && isPidAlive(daemonRecord.pid)) {
    return { loggedOut: false, reason: "daemon is still running" };
  }
  const stateRecord = readJsonQuiet(sp.stateFile) || {};
  const state = stateRecord.state;
  if (state === "logged_out" || state === "unlinked") {
    return { loggedOut: true, reason: `recorded state is ${state}` };
  }
  return {
    loggedOut: false,
    reason: state
      ? `recorded state is ${state}`
      : "no recorded state — cannot confirm the session is logged out",
  };
}

// Paths that `wa sessions remove` deletes for a session. For a named
// session the whole data dir goes; for the default session only the flat
// legacy files go — `.data/<name>/` subdirectories belong to other
// sessions and are never touched.
function removeTargets(name) {
  const sp = sessionPaths(name);
  if (sp.isDefault) {
    const flat = [
      "daemon.json",
      "api-keys.json",
      "state.json",
      "contacts.json",
      "config.json",
      "messages.jsonl",
      "delivery.json",
      "media_index.json",
    ].map((f) => path.join(sp.dataDir, f));
    return [sp.authDir, sp.cacheDir, ...flat, sp.mediaDir, sp.webhookDir];
  }
  return [sp.authDir, sp.cacheDir, sp.dataDir];
}

// Remove a session. Requires the session to be logged out first and an
// explicit `--confirm` in the command; without confirmation it reports
// what would be deleted and deletes nothing. Returns
// {ok, name, deleted: [...]} on success, or {ok: false, error} /
// {ok: false, needsConfirm: true, wouldDelete: [...]}.
function removeSession(name, { confirm = false } = {}) {
  if (name === DEFAULT_SESSION) {
    return {
      ok: false,
      name,
      error:
        'The default session cannot be removed with `wa sessions remove` — ' +
        "it owns the shared .data/ directory. Unlink it with `wa logout` instead.",
    };
  }
  const check = sessionLoggedOut(name);
  if (!check.loggedOut) {
    return {
      ok: false,
      name,
      error:
        `Session "${name}" is not logged out (${check.reason}). ` +
        `Run \`wa logout --session ${name}\` first, then remove it.`,
    };
  }
  const targets = removeTargets(name).filter((p) => {
    try {
      fs.accessSync(p);
      return true;
    } catch (_) {
      return false;
    }
  });
  if (!confirm) {
    return { ok: false, name, needsConfirm: true, wouldDelete: targets };
  }
  const deleted = [];
  for (const target of targets) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      deleted.push(target);
    } catch (err) {
      return { ok: false, name, error: `Failed to delete ${target}: ${err.message}`, deleted };
    }
  }
  return { ok: true, name, deleted };
}

module.exports = {
  ROOT,
  DEFAULT_SESSION,
  SESSION_NAME_RE,
  isValidSessionName,
  invalidSessionError,
  resolveSessionName,
  sessionPaths,
  discoverSessionNames,
  describeSession,
  listSessions,
  stopSession,
  sessionLoggedOut,
  removeTargets,
  removeSession,
};
