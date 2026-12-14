"use strict";

// Public API mode for the wa daemon.
//
// Everything in this module is about exposing the daemon's existing REST API
// to the open internet behind an API key, without touching the loopback-only
// defaults: with no flags and no env vars the daemon binds to loopback on
// reserved port 47310 and uses an auto-generated token.
//
//   WA_HOST / WA_PORT            listen address (default 127.0.0.1 / 47310;
//                                 named sessions may use their own high port)
//   WA_API_KEY                   daemon token, overrides the auto-generated one
//   WA_TLS_CERT / WA_TLS_KEY     PEM files -> serve HTTPS instead of HTTP
//   WA_RATE_LIMIT_PER_MIN        requests per IP+key per minute (default 60)
//   WA_BODY_LIMIT                JSON body cap, e.g. "1mb" (default 1 MB)
//   WA_CORS_ORIGINS              comma-separated allowed origins (default: none)

const DEFAULTS = Object.freeze({
  host: "127.0.0.1",
  port: 47310,
  rateLimitPerMin: 60,
  bodyLimitBytes: 1024 * 1024, // 1 MB
  corsOrigins: [],
});

const BYTE_UNITS = Object.freeze({ b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 });

function parseByteSize(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  const match = String(value)
    .trim()
    .toLowerCase()
    .match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/);
  if (!match) {
    throw new Error(
      `Invalid byte size "${value}": expected a number of bytes or a size like "512kb", "1mb", "2gb".`
    );
  }
  return Math.floor(parseFloat(match[1]) * BYTE_UNITS[match[2] || "b"]);
}

function parsePort(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${value}": expected an integer between 0 and 65535.`);
  }
  return port;
}

function parsePositiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${name} "${value}": expected a positive integer.`);
  }
  return n;
}

// Resolve the daemon's listen/API configuration.
// Precedence: explicit flags > environment variables > defaults.
function resolvePublicConfig({ flags = {}, env = process.env, sessionName = "session" } = {}) {
  const host = flags.host || env.WA_HOST || DEFAULTS.host;
  const port = parsePort(
    flags.port !== undefined && flags.port !== null ? flags.port : env.WA_PORT,
    DEFAULTS.port
  );
  if (port !== DEFAULTS.port) {
    if (sessionName === "session") {
      throw new Error(`The default WhatsApp CLI session is fixed to reserved port ${DEFAULTS.port}; custom ports require a named session.`);
    }
    if (port < 1024 || [3000, 3001, 47311].includes(port)) {
      throw new Error(`Port ${port} is reserved for another service or is too low for a named WhatsApp CLI session. Choose a free port from 1024–65535; 3000, 3001, 47310, and 47311 are reserved.`);
    }
  }
  const token = env.WA_API_KEY && String(env.WA_API_KEY).trim() !== ""
    ? String(env.WA_API_KEY)
    : null;
  const tlsCert = flags["tls-cert"] || env.WA_TLS_CERT || null;
  const tlsKey = flags["tls-key"] || env.WA_TLS_KEY || null;
  const rateLimitPerMin = parsePositiveInt(
    env.WA_RATE_LIMIT_PER_MIN,
    DEFAULTS.rateLimitPerMin,
    "WA_RATE_LIMIT_PER_MIN"
  );
  const bodyLimitBytes = parseByteSize(env.WA_BODY_LIMIT, DEFAULTS.bodyLimitBytes);
  const corsOrigins = (env.WA_CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const config = {
    host,
    port,
    token,
    tlsCert,
    tlsKey,
    tls: Boolean(tlsCert && tlsKey),
    rateLimitPerMin,
    bodyLimitBytes,
    corsOrigins,
  };
  validateTlsConfig(config);
  return config;
}

function validateTlsConfig({ tlsCert, tlsKey, host }) {
  if ((tlsCert && !tlsKey) || (!tlsCert && tlsKey)) {
    throw new Error(
      "TLS misconfiguration: WA_TLS_CERT and WA_TLS_KEY (or --tls-cert and --tls-key) " +
        "must be set together; only one was provided."
    );
  }
  if (host === "0.0.0.0" && (!tlsCert || !tlsKey)) {
    throw new Error("Public bind on 0.0.0.0 requires TLS; set WA_TLS_CERT and WA_TLS_KEY or their --tls-* flags.");
  }
}

// Fixed-window rate limiter, bucketed per client key (IP + API key).
// Unauthenticated requests share one bucket per IP; each API key gets its
// own bucket per IP, so one abusive key cannot starve the others.
class RateLimiter {
  constructor(perMin) {
    this.perMin = perMin;
    this.windowMs = 60 * 1000;
    this.buckets = new Map();
  }

  check(key) {
    const now = Date.now();
    if (this.buckets.size > 5000) this.prune(now);
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      bucket = { windowStart: now, count: 1 };
      this.buckets.set(key, bucket);
      return { allowed: true, remaining: this.perMin - 1, retryAfterSec: 0 };
    }
    if (bucket.count < this.perMin) {
      bucket.count += 1;
      return { allowed: true, remaining: this.perMin - bucket.count, retryAfterSec: 0 };
    }
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000)),
    };
  }

  prune(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) this.buckets.delete(key);
    }
  }
}

// CORS headers for a request origin, or null when the origin is not on the
// allowlist. Default policy is deny-all: with no allowlist configured, no
// CORS headers are ever emitted.
function corsHeadersFor(origin, allowlist) {
  if (!origin || !Array.isArray(allowlist) || allowlist.length === 0) return null;
  if (!allowlist.includes(origin)) return null;
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "x-wa-token, authorization, content-type, x-wa-session",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

module.exports = {
  DEFAULTS,
  parseByteSize,
  parsePort,
  resolvePublicConfig,
  validateTlsConfig,
  RateLimiter,
  corsHeadersFor,
};
