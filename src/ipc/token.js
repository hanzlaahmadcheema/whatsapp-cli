"use strict";

const crypto = require("crypto");
const { readJson, writeJson } = require("../store/json");
const { paths } = require("../config/paths");

const TOKEN_HEADER = "x-wa-token";

function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

function getOrCreateToken() {
  const d = readJson(paths.daemonFile, null);
  if (d && d.token) return d.token;
  const token = generateToken();
  const current = d || {};
  writeJson(paths.daemonFile, { ...current, token });
  return token;
}

// The token currently stored in .data/daemon.json, or null if none was ever
// generated. Does not generate one.
function getStoredToken() {
  const d = readJson(paths.daemonFile, null);
  return d && d.token ? d.token : null;
}

// Generate a fresh token, persist it to .data/daemon.json (keeping every
// other stored field), and return it. The running daemon keeps using the old
// token until it is restarted; a WA_API_KEY env var overrides the stored
// token entirely, so rotate only takes effect once that is unset.
function rotateStoredToken() {
  const token = generateToken();
  const current = readJson(paths.daemonFile, null) || {};
  writeJson(paths.daemonFile, { ...current, token });
  return token;
}

module.exports = { TOKEN_HEADER, generateToken, getOrCreateToken, getStoredToken, rotateStoredToken };