"use strict";

// Filesystem layout for the active session (Phase 5).
//
// Every path below is a lazy getter resolved from the active session
// (`--session` / `WA_SESSION`, default `session` — see
// src/config/sessions.js), so the value is read at the moment it is used,
// not at require time. That is what makes one process serve exactly one
// session: the CLI and the daemon resolve the session first, then every
// module that reads `paths.*` gets that session's directories.
//
// The default session keeps the legacy flat layout (`.data/daemon.json`,
// `.wwebjs_auth/`, …) so an existing single-number setup is untouched; a
// named session gets `.data/<name>/`, `.wwebjs_auth/<name>/` and
// `.wwebjs_cache/<name>/`. When WA_SESSION holds a malformed name the
// getters fall back to the default session — the CLI and daemon validate
// the name up front and refuse to start, so the fallback is only a
// safety net for direct module use.

const path = require("path");
const { sessionPaths, resolveSessionName } = require("./sessions");

const ROOT = path.join(__dirname, "..", "..");

// Test hook (used by the existing daemon/token/tray tests): assigning to
// a path overrides the session-computed value for this process, exactly
// as the old plain-object `paths` allowed. Production code never assigns.
const overrides = {};

function currentSessionPaths() {
  let name;
  try {
    name = resolveSessionName({ env: process.env });
  } catch (_) {
    name = "session";
  }
  return sessionPaths(name);
}

function definePath(key) {
  Object.defineProperty(paths, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      return currentSessionPaths()[key];
    },
    set(value) {
      overrides[key] = value;
    },
  });
}

const paths = {
  get root() {
    return ROOT;
  },
};

for (const key of [
  "dataDir",
  "authDir",
  "cacheDir",
  "daemonFile",
  "apiKeysFile",
  "stateFile",
  "contactsFile",
  "configFile",
]) {
  definePath(key);
}

module.exports = { paths };
