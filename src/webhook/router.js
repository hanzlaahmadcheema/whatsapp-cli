"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  DEFAULT_WEBHOOK_DIR,
  DEFAULT_ROUTES_FILE,
  WEBHOOK_EVENTS,
  PERMISSIONS,
} = require("./constants");
const { loadEndpoints } = require("./store");

/**
 * Strips non-digit characters from a string.
 */
function stripDigits(input) {
  if (input === null || input === undefined) return "";
  return String(input).replace(/[^\d]/g, "");
}

/**
 * Validates whether a digit string looks like a valid international phone number (7-15 digits, non-zero leading).
 */
function isValidPhoneNumber(digits) {
  return /^[1-9]\d{6,14}$/.test(digits);
}

/**
 * Normalizes a contact string (phone number, JID, LID, or raw identifier).
 *
 * @param {string} input - Raw contact identifier
 * @returns {object|null} { raw, canonicalJid, phone, type }
 */
function normalizeContact(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  const lower = raw.toLowerCase();

  // 1. Group JID (@g.us)
  if (lower.endsWith("@g.us")) {
    return {
      raw,
      canonicalJid: lower,
      phone: null,
      type: "group",
    };
  }

  // 2. Newsletter/Channel JID (@newsletter)
  if (lower.endsWith("@newsletter")) {
    return {
      raw,
      canonicalJid: lower,
      phone: null,
      type: "channel",
    };
  }

  // 3. WhatsApp LID (@lid)
  if (lower.endsWith("@lid")) {
    const userPart = lower.split("@")[0];
    const digits = stripDigits(userPart);
    return {
      raw,
      canonicalJid: lower,
      phone: digits || null,
      type: "lid",
    };
  }

  // 4. WhatsApp Bot JID (@bot) or bot wildcard pattern
  if (lower.endsWith("@bot")) {
    const userPart = lower.split("@")[0];
    const digits = stripDigits(userPart);
    return {
      raw,
      canonicalJid: lower,
      phone: digits || null,
      type: "bot",
    };
  }
  if (lower === "@bot" || lower === "*@bot") {
    return {
      raw,
      canonicalJid: "@bot",
      phone: null,
      type: "bot_wildcard",
    };
  }

  // 5. Contact JID (@c.us or @s.whatsapp.net)
  if (lower.endsWith("@c.us") || lower.endsWith("@s.whatsapp.net")) {
    const userPart = lower.split("@")[0];
    const digits = stripDigits(userPart);
    const canonicalJid = digits ? `${digits}@c.us` : lower;
    return {
      raw,
      canonicalJid,
      phone: digits || null,
      type: "jid",
    };
  }

  // 6. Phone number format (digits, with or without leading '+', hyphens, spaces, parentheses)
  const digits = stripDigits(raw);
  if (digits && isValidPhoneNumber(digits)) {
    return {
      raw,
      canonicalJid: `${digits}@c.us`,
      phone: digits,
      type: "phone",
    };
  }

  // 7. Non-standard identifier or raw token
  return {
    raw,
    canonicalJid: lower,
    phone: digits || null,
    type: "unknown",
  };
}

/**
 * Extracts all candidate sender identifiers from an incoming message payload or summary.
 * Collects normalized JIDs, phone digits, domain flags, and contact/sender names.
 *
 * @param {object} payload - Canonical webhook event payload or message summary
 * @returns {Set<string>} Set of candidate match strings
 */
function extractSenderIdentifiers(payload) {
  const identifiers = new Set();
  if (!payload || typeof payload !== "object") return identifiers;

  const data = payload.data || payload;
  const candidates = [
    data.from,
    data.author,
    data.chatId,
    data.sender,
    data.voter,
  ];

  for (const item of candidates) {
    if (!item) continue;
    const norm = normalizeContact(item);
    if (!norm) continue;

    if (norm.canonicalJid) {
      const cJid = norm.canonicalJid.toLowerCase();
      identifiers.add(cJid);
      if (cJid.endsWith("@bot")) {
        identifiers.add("@bot");
      }
    }
    if (norm.phone) identifiers.add(norm.phone);
    if (norm.raw) {
      const rawLower = norm.raw.toLowerCase().trim();
      identifiers.add(rawLower);
      if (rawLower.endsWith("@bot")) {
        identifiers.add("@bot");
      }
    }

    // Also strip non-digits if phone digits present
    const digits = stripDigits(norm.raw);
    if (digits) identifiers.add(digits);
  }

  // Also include sender / contact names for name-based rules and blocking
  const nameCandidates = [
    data.senderName,
    data.chatName,
    data.pushname,
    data.name,
    data.verifiedName,
  ];

  for (const name of nameCandidates) {
    if (typeof name === "string" && name.trim()) {
      identifiers.add(name.trim().toLowerCase());
    }
  }

  return identifiers;
}

/**
 * Checks whether a rule's target contact matches any candidate sender identifier.
 * Supports exact JIDs, phone numbers, wildcard bot patterns (@bot), and contact names.
 *
 * @param {string} ruleContact - The contact specified in the routing rule
 * @param {Set<string>} candidateIdentifiers - Set of sender identifiers from message
 * @returns {boolean} True if matched
 */
function matchesContact(ruleContact, candidateIdentifiers) {
  if (!ruleContact || !candidateIdentifiers || candidateIdentifiers.size === 0) {
    return false;
  }

  const trimmedRule = String(ruleContact).trim();
  const lowerRule = trimmedRule.toLowerCase();

  // Wildcard match for bots
  if (lowerRule === "@bot" || lowerRule === "*@bot") {
    if (candidateIdentifiers.has("@bot")) return true;
    for (const id of candidateIdentifiers) {
      if (id.endsWith("@bot")) return true;
    }
  }

  // Exact name or token match (e.g. "Meta AI", "Muse")
  if (candidateIdentifiers.has(lowerRule)) {
    return true;
  }

  const norm = normalizeContact(trimmedRule);
  if (!norm) return false;

  if (norm.canonicalJid && candidateIdentifiers.has(norm.canonicalJid.toLowerCase())) {
    return true;
  }
  if (norm.phone && candidateIdentifiers.has(norm.phone)) {
    return true;
  }
  if (norm.raw && candidateIdentifiers.has(norm.raw.toLowerCase().trim())) {
    return true;
  }
  const digits = stripDigits(norm.raw);
  if (digits && candidateIdentifiers.has(digits)) {
    return true;
  }

  return false;
}

/**
 * Creates an empty default routing configuration.
 */
function createEmptyRoutingConfig() {
  return {
    version: 1,
    fallback: {
      endpointId: null,
      enabled: false,
    },
    rules: [],
    endpointRules: {},
    blockedContacts: [],
    blockBots: true,
    multiDestination: false,
  };
}

function normalizeRuleEvents(events) {
  if (events === undefined || events === null) return undefined;
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error("Rule events must be a non-empty array of supported webhook events.");
  }
  const normalized = [...new Set(events.map((event) => typeof event === "string" ? event.trim() : ""))];
  if (normalized.some((event) => !WEBHOOK_EVENTS.includes(event))) {
    throw new Error(`Rule events must use supported webhook events: ${WEBHOOK_EVENTS.join(", ")}`);
  }
  return normalized;
}

/**
 * Returns absolute path to routes.json with directory creation and symlink protection.
 */
function getRoutesFilePath(customDir) {
  const dir = customDir || DEFAULT_WEBHOOK_DIR;
  const resolvedDir = path.resolve(dir);

  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true, mode: PERMISSIONS.DIR_MODE });
  }

  const filePath = path.join(resolvedDir, DEFAULT_ROUTES_FILE);
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Security violation: routes file is a symbolic link: ${filePath}`);
    }
  }

  return filePath;
}

/**
 * Loads routing configuration from disk.
 *
 * @param {string} [customDir]
 * @returns {object} Routing configuration object
 */
function loadRoutingConfig(customDir) {
  const filePath = getRoutesFilePath(customDir);
  if (!fs.existsSync(filePath)) {
    return createEmptyRoutingConfig();
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return createEmptyRoutingConfig();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return createEmptyRoutingConfig();

    return {
      version: parsed.version || 1,
      fallback: parsed.fallback || { endpointId: null, enabled: false },
      rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      endpointRules:
        parsed.endpointRules && typeof parsed.endpointRules === "object"
          ? parsed.endpointRules
          : {},
      blockedContacts: Array.isArray(parsed.blockedContacts)
        ? parsed.blockedContacts
        : [],
      blockBots: parsed.blockBots !== undefined ? Boolean(parsed.blockBots) : true,
      multiDestination: Boolean(parsed.multiDestination),
    };
  } catch (err) {
    throw new Error(`Failed to read webhook routes: ${err.message}`);
  }
}

/**
 * Atomically saves routing configuration to disk with 0600 permissions and fsync.
 *
 * @param {object} config
 * @param {string} [customDir]
 */
function saveRoutingConfig(config, customDir) {
  const dir = path.resolve(customDir || DEFAULT_WEBHOOK_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: PERMISSIONS.DIR_MODE });
  }

  const targetFile = getRoutesFilePath(customDir);
  const tmpFile = path.join(
    dir,
    `.${DEFAULT_ROUTES_FILE}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`
  );

  const payload = JSON.stringify(config, null, 2);

  const fd = fs.openSync(tmpFile, "w", PERMISSIONS.FILE_MODE);
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  try {
    fs.chmodSync(tmpFile, PERMISSIONS.FILE_MODE);
  } catch (_) {}

  fs.renameSync(tmpFile, targetFile);

  try {
    fs.chmodSync(targetFile, PERMISSIONS.FILE_MODE);
  } catch (_) {}
}

/**
 * Generates a unique route rule identifier.
 */
function generateRuleId() {
  return `route_${crypto.randomBytes(8).toString("hex")}`;
}

/**
 * Extracts exclusion list for an endpoint from both endpointRules and endpoint object.
 */
function getEndpointExclusions(endpoint, config) {
  const exclusions = [];
  if (!endpoint) return exclusions;

  // 1. From routes.json endpointRules
  const er = config?.endpointRules?.[endpoint.id];
  if (er && Array.isArray(er.exclusion)) {
    exclusions.push(...er.exclusion);
  }

  // 2. From endpoint definition
  if (Array.isArray(endpoint.exclusion)) {
    exclusions.push(...endpoint.exclusion);
  }
  if (endpoint.routing && Array.isArray(endpoint.routing.exclusion)) {
    exclusions.push(...endpoint.routing.exclusion);
  }

  return exclusions;
}

/**
 * Extracts allowlist for an endpoint from both endpointRules and endpoint object.
 */
function getEndpointAllowlist(endpoint, config) {
  const allowlist = [];
  if (!endpoint) return allowlist;

  // 1. From routes.json endpointRules
  const er = config?.endpointRules?.[endpoint.id];
  if (er && Array.isArray(er.allowlist)) {
    allowlist.push(...er.allowlist);
  }

  // 2. From endpoint definition
  if (Array.isArray(endpoint.allowlist)) {
    allowlist.push(...endpoint.allowlist);
  }
  if (endpoint.routing && Array.isArray(endpoint.routing.allowlist)) {
    allowlist.push(...endpoint.routing.allowlist);
  }

  return allowlist;
}

/**
 * Checks whether an incoming message or webhook event payload originates from a blocked contact or bot.
 *
 * @param {object} messageOrPayload - Raw message summary or webhook event payload
 * @param {string} [customDir] - Custom storage directory
 * @param {object} [options] - Injected options or routingConfig
 * @returns {boolean} True if sender is blocked
 */
function isSenderBlocked(messageOrPayload, customDir, options = {}) {
  if (!messageOrPayload) return false;
  const config = options.routingConfig || loadRoutingConfig(customDir);
  const candidateIdentifiers = extractSenderIdentifiers(messageOrPayload);
  if (candidateIdentifiers.size === 0) return false;

  // 1. Automatic bot blocking (default true)
  if (config.blockBots !== false) {
    for (const id of candidateIdentifiers) {
      if (id.endsWith("@bot") || id === "@bot") {
        return true;
      }
      if (id === "meta ai" || id === "muse" || id.includes("meta ai")) {
        return true;
      }
    }
  }

  // 2. Explicitly blocked contacts / patterns / names
  if (Array.isArray(config.blockedContacts) && config.blockedContacts.length > 0) {
    for (const blocked of config.blockedContacts) {
      if (matchesContact(blocked, candidateIdentifiers)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Resolves destination endpoints for a webhook event payload based on the 5-step precedence policy:
 *
 * 1. Explicit contact-to-endpoint mapping.
 * 2. Endpoint exclusion rules.
 * 3. Endpoint allowlist matching.
 * 4. Configured fallback endpoint.
 * 5. No delivery when no eligible destination exists and fallback is disabled.
 *
 * Preserves backward compatibility when routing is not configured.
 *
 * @param {object} payload - Webhook event payload
 * @param {Array<object>} availableEndpoints - Active endpoints subscribed to event
 * @param {string} [customDir] - Custom storage directory
 * @param {object} [options] - Optional overrides (e.g. injected routingConfig)
 * @returns {Array<object>} Resolved destination endpoints (single endpoint by default to prevent fan-out)
 */
function resolveDestinations(payload, availableEndpoints, customDir, options = {}) {
  if (!availableEndpoints?.length) return [];
  const config = options.routingConfig || loadRoutingConfig(customDir);
  const guided = availableEndpoints.filter((endpoint) => endpoint.guidedScope && endpoint.guidedScope !== "self");
  const regular = availableEndpoints.filter((endpoint) => !endpoint.guidedScope);
  const rules = config.rules || [];
  const destinations = resolveLegacyDestinations(payload, regular, customDir, {
    routingConfig: { ...config, rules: rules.filter((rule) => !rule.guided) },
  });
  if (!guided.length || isSenderBlocked(payload, customDir, { routingConfig: config })) {
    return destinations;
  }
  const sender = extractSenderIdentifiers(payload);
  if (!sender.size) return destinations;
  const data = payload.data || payload;
  const directSender = !data.isGroup && !data.chatId?.endsWith?.("@g.us")
    ? normalizeContact(data.from || data.chatId)?.canonicalJid
    : null;
  const isDirectSender = (value) => directSender && normalizeContact(value)?.canonicalJid === directSender;
  for (const endpoint of guided) {
    const excluded = getEndpointExclusions(endpoint, config).some((c) => matchesContact(c, sender));
    if (excluded) continue;
    const allowed = getEndpointAllowlist(endpoint, config).some(isDirectSender);
    const routed = rules.some((rule) => rule.enabled !== false && rule.endpointId === endpoint.id
      && (!rule.events || rule.events.includes(payload.event))
      && (isDirectSender(rule.contact) || rule.aliases?.some(isDirectSender)));
    if (endpoint.guidedScope === "all" || (allowed && routed)) destinations.push(endpoint);
  }
  return destinations;
}

function resolveLegacyDestinations(payload, availableEndpoints, customDir, options = {}) {
  if (!Array.isArray(availableEndpoints) || availableEndpoints.length === 0) {
    return [];
  }

  const config = options.routingConfig || loadRoutingConfig(customDir);

  // Precedence 0: Blocked contacts & bots strictly receive NO delivery to any endpoint
  if (isSenderBlocked(payload, customDir, { routingConfig: config })) {
    return [];
  }

  // Check if routing is configured
  const hasExplicitRules =
    Array.isArray(config.rules) && config.rules.some((r) => r.enabled !== false);
  const hasEndpointRules = Object.keys(config.endpointRules || {}).some((k) => {
    const er = config.endpointRules[k];
    if (er.guided) return false;
    return (
      (Array.isArray(er.allowlist) && er.allowlist.length > 0) ||
      (Array.isArray(er.exclusion) && er.exclusion.length > 0)
    );
  });
  const hasEndpointInlineRules = availableEndpoints.some((ep) => {
    const r = ep.routing || {};
    return (
      (Array.isArray(r.allowlist) && r.allowlist.length > 0) ||
      (Array.isArray(r.exclusion) && r.exclusion.length > 0) ||
      (Array.isArray(ep.allowlist) && ep.allowlist.length > 0) ||
      (Array.isArray(ep.exclusion) && ep.exclusion.length > 0)
    );
  });
  const hasFallback = Boolean(
    config.fallback &&
      config.fallback.endpointId &&
      typeof config.fallback.endpointId === "string"
  );

  // Backward compatibility: If no routing configuration exists, preserve existing broadcast
  if (!hasExplicitRules && !hasEndpointRules && !hasEndpointInlineRules && !hasFallback) {
    return availableEndpoints;
  }

  // Extract candidate sender identifiers from payload
  const candidateIdentifiers = extractSenderIdentifiers(payload);

  // If sender identifiers cannot be determined (malformed/unknown identity)
  if (candidateIdentifiers.size === 0) {
    if (config.fallback && config.fallback.enabled && config.fallback.endpointId) {
      const fallbackEp = availableEndpoints.find(
        (ep) => ep.id === config.fallback.endpointId
      );
      return fallbackEp ? [fallbackEp] : [];
    }
    return [];
  }

  // Precedence 1: Explicit contact-to-endpoint mapping
  if (hasExplicitRules) {
    const eventName = typeof payload?.event === "string" ? payload.event : null;
    const matchingRules = config.rules.filter((rule) => {
      if (rule.enabled === false) return false;
      if (Array.isArray(rule.events) && (!eventName || !rule.events.includes(eventName))) return false;
      return matchesContact(rule.contact, candidateIdentifiers);
    });

    if (matchingRules.length > 0) {
      // Event-specific rules take precedence; then priority, age, and ID break ties.
      matchingRules.sort((a, b) => {
        const specificity = Number(Array.isArray(b.events)) - Number(Array.isArray(a.events));
        if (specificity !== 0) return specificity;
        const pDiff = (b.priority || 0) - (a.priority || 0);
        if (pDiff !== 0) return pDiff;
        const aDate = a.createdAt || "";
        const bDate = b.createdAt || "";
        const dDiff = aDate.localeCompare(bDate);
        if (dDiff !== 0) return dDiff;
        return (a.id || "").localeCompare(b.id || "");
      });

      const matchedEndpoints = [];
      for (const rule of matchingRules) {
        const ep = availableEndpoints.find((e) => e.id === rule.endpointId);
        if (ep) {
          if (config.multiDestination) {
            if (!matchedEndpoints.some((e) => e.id === ep.id)) {
              matchedEndpoints.push(ep);
            }
          } else {
            return [ep];
          }
        }
      }

      if (matchedEndpoints.length > 0) {
        return matchedEndpoints;
      }
    }
  }

  // Precedence 2 & 3: Endpoint exclusion and allowlist matching
  const nonExcludedEndpoints = [];

  for (const ep of availableEndpoints) {
    const exclusions = getEndpointExclusions(ep, config);
    let isExcluded = false;

    for (const excl of exclusions) {
      if (matchesContact(excl, candidateIdentifiers)) {
        isExcluded = true;
        break;
      }
    }

    if (!isExcluded) {
      nonExcludedEndpoints.push(ep);
    }
  }

  // Check allowlist matches among non-excluded endpoints
  const allowlistMatches = [];
  for (const ep of nonExcludedEndpoints) {
    const allowlist = getEndpointAllowlist(ep, config);
    if (allowlist.length > 0) {
      for (const allowed of allowlist) {
        if (matchesContact(allowed, candidateIdentifiers)) {
          allowlistMatches.push(ep);
          break;
        }
      }
    }
  }

  if (allowlistMatches.length > 0) {
    if (config.multiDestination) {
      return allowlistMatches;
    }
    // Deterministic tie-breaking: priority desc, createdAt asc, id asc
    allowlistMatches.sort((a, b) => {
      const pDiff = (b.priority || 0) - (a.priority || 0);
      if (pDiff !== 0) return pDiff;
      const aDate = a.createdAt || "";
      const bDate = b.createdAt || "";
      const dDiff = aDate.localeCompare(bDate);
      if (dDiff !== 0) return dDiff;
      return (a.id || "").localeCompare(b.id || "");
    });
    return [allowlistMatches[0]];
  }

  // Precedence 4: Configured fallback endpoint
  if (
    config.fallback &&
    config.fallback.enabled &&
    config.fallback.endpointId
  ) {
    const fallbackEp = availableEndpoints.find(
      (ep) => ep.id === config.fallback.endpointId
    );
    if (fallbackEp) {
      // Check if fallback endpoint explicitly excludes this sender
      const fallbackExclusions = getEndpointExclusions(fallbackEp, config);
      const isFallbackExcluded = fallbackExclusions.some((excl) =>
        matchesContact(excl, candidateIdentifiers)
      );
      if (!isFallbackExcluded) {
        return [fallbackEp];
      }
    }
  }

  // Precedence 5: No delivery when no eligible destination exists and fallback is disabled
  return [];
}

function resolveSelfChatDestinations(payload, endpoints, addresses, dataDir) {
  const config = loadRoutingConfig(dataDir);
  if (addresses.some((from) => isSenderBlocked({ from }, dataDir, { routingConfig: config }))) return [];
  const matches = (value) => addresses.includes(normalizeContact(value)?.canonicalJid);
  return endpoints.filter((endpoint) => endpoint.guidedScope === "self"
    && getEndpointAllowlist(endpoint, config).some(matches)
    && !getEndpointExclusions(endpoint, config).some(matches)
    && config.rules.some((rule) => rule.endpointId === endpoint.id && rule.enabled !== false
      && (!rule.events || rule.events.includes(payload.event))
      && (matches(rule.contact) || rule.aliases?.some(matches))));
}

/**
 * Validates endpoint existence against registered endpoints.
 */
function validateEndpointReference(endpointId, customDir) {
  if (!endpointId || typeof endpointId !== "string") {
    throw new Error("endpointId is required.");
  }
  const endpoints = loadEndpoints(customDir);
  if (!endpoints[endpointId]) {
    throw new Error(`Referenced webhook endpoint does not exist: "${endpointId}"`);
  }
  return endpoints[endpointId];
}

/**
 * Adds an explicit contact-to-endpoint routing rule.
 *
 * @param {object} ruleData
 * @param {string} ruleData.contact - Target contact phone or JID
 * @param {string} ruleData.endpointId - ID of destination endpoint
 * @param {number} [ruleData.priority=0] - Priority integer
 * @param {string} [ruleData.name] - Friendly name
 * @param {boolean} [ruleData.enabled=true] - Status
 * @param {string} [customDir]
 * @returns {object} Created rule
 */
function addRule(ruleData = {}, customDir, options = {}) {
  if (!ruleData.contact || typeof ruleData.contact !== "string" || !ruleData.contact.trim()) {
    throw new Error("A valid contact (phone number or JID) is required.");
  }
  const endpoint = validateEndpointReference(ruleData.endpointId, customDir);

  const norm = normalizeContact(ruleData.contact);
  if (!norm) {
    throw new Error(`Invalid contact identifier: "${ruleData.contact}"`);
  }

  const config = loadRoutingConfig(customDir);
  const id = generateRuleId();
  const now = new Date().toISOString();

  const rule = {
    id,
    contact: norm.canonicalJid || norm.raw,
    rawContact: ruleData.contact.trim(),
    endpointId: endpoint.id,
    priority: Number.isInteger(ruleData.priority) ? ruleData.priority : 0,
    name: typeof ruleData.name === "string" ? ruleData.name.trim() : null,
    enabled: ruleData.enabled !== undefined ? Boolean(ruleData.enabled) : true,
    createdAt: now,
    updatedAt: now,
  };
  const events = normalizeRuleEvents(ruleData.events);
  if (events) rule.events = events;
  if (endpoint.guidedScope) {
    rule.guided = true;
    rule.aliases = options.aliases || [];
  }

  config.rules.push(rule);
  saveRoutingConfig(config, customDir);

  return rule;
}

/**
 * Updates an existing routing rule.
 *
 * @param {string} id
 * @param {object} updates
 * @param {string} [customDir]
 * @returns {object} Updated rule
 */
function updateRule(id, updates = {}, customDir) {
  if (!id) throw new Error("Rule ID is required.");
  const config = loadRoutingConfig(customDir);
  const rule = config.rules.find((r) => r.id === id);
  if (!rule) {
    throw new Error(`Routing rule not found: "${id}"`);
  }

  if (updates.contact !== undefined) {
    if (!updates.contact || typeof updates.contact !== "string" || !updates.contact.trim()) {
      throw new Error("Contact must be a non-empty string.");
    }
    const norm = normalizeContact(updates.contact);
    rule.contact = norm.canonicalJid || norm.raw;
    rule.rawContact = updates.contact.trim();
    if (rule.aliases) rule.aliases = [];
  }

  if (updates.endpointId !== undefined) {
    const endpoint = validateEndpointReference(updates.endpointId, customDir);
    if (rule.endpointId !== endpoint.id) {
      if (endpoint.guidedScope) rule.guided = true;
      else delete rule.guided;
      delete rule.aliases;
    }
    rule.endpointId = endpoint.id;
  }

  if (updates.priority !== undefined) {
    rule.priority = Number.isInteger(updates.priority) ? updates.priority : rule.priority;
  }

  if (updates.name !== undefined) {
    rule.name = typeof updates.name === "string" ? updates.name.trim() : null;
  }

  if (updates.enabled !== undefined) {
    rule.enabled = Boolean(updates.enabled);
  }

  if (Object.prototype.hasOwnProperty.call(updates, "events")) {
    const events = normalizeRuleEvents(updates.events);
    if (events) rule.events = events;
    else delete rule.events;
  }

  rule.updatedAt = new Date().toISOString();
  saveRoutingConfig(config, customDir);

  return rule;
}

/**
 * Deletes a routing rule by ID.
 *
 * @param {string} id
 * @param {string} [customDir]
 * @returns {{ ok: boolean, id: string }}
 */
function deleteRule(id, customDir) {
  if (!id) throw new Error("Rule ID is required.");
  const config = loadRoutingConfig(customDir);
  const idx = config.rules.findIndex((r) => r.id === id);
  if (idx === -1) {
    throw new Error(`Routing rule not found: "${id}"`);
  }

  config.rules.splice(idx, 1);
  saveRoutingConfig(config, customDir);

  return { ok: true, id };
}

/**
 * Retrieves a rule by ID.
 */
function getRule(id, customDir) {
  if (!id) return null;
  const config = loadRoutingConfig(customDir);
  return config.rules.find((r) => r.id === id) || null;
}

/**
 * Lists all explicit routing rules.
 */
function listRules(customDir) {
  const config = loadRoutingConfig(customDir);
  return [...config.rules];
}

/**
 * Configures the fallback endpoint for unmatched contacts.
 *
 * @param {object} params
 * @param {string|null} params.endpointId - Endpoint ID or null to clear
 * @param {boolean} [params.enabled=true] - Whether fallback is active
 * @param {string} [customDir]
 * @returns {object} Fallback configuration
 */
function setFallback({ endpointId, enabled = true } = {}, customDir) {
  const config = loadRoutingConfig(customDir);

  if (endpointId) {
    const endpoint = validateEndpointReference(endpointId, customDir);
    if (endpoint.guidedScope && enabled) throw new Error("This webhook has its own sender setting. Use wa setup webhook and choose all for a new address.");
    config.fallback = {
      endpointId: endpoint.id,
      enabled: Boolean(enabled),
    };
  } else {
    config.fallback = {
      endpointId: null,
      enabled: false,
    };
  }

  saveRoutingConfig(config, customDir);
  return { ...config.fallback };
}

/**
 * Retrieves current fallback configuration.
 */
function getFallback(customDir) {
  const config = loadRoutingConfig(customDir);
  return { ...config.fallback };
}

/**
 * Sets per-endpoint allowlist and exclusion rules.
 *
 * @param {string} endpointId
 * @param {object} rules
 * @param {string[]} [rules.allowlist]
 * @param {string[]} [rules.exclusion]
 * @param {string} [customDir]
 * @returns {object} Endpoint rules
 */
function setEndpointRules(endpointId, { allowlist, exclusion } = {}, customDir) {
  const endpoint = validateEndpointReference(endpointId, customDir);
  const config = loadRoutingConfig(customDir);

  const cleanList = (list) => {
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => {
        if (!item || typeof item !== "string") return null;
        const norm = normalizeContact(item);
        return norm ? norm.canonicalJid || norm.raw : null;
      })
      .filter(Boolean);
  };

  const current = config.endpointRules[endpoint.id] || { allowlist: [], exclusion: [] };
  const updated = {
    allowlist: allowlist !== undefined ? cleanList(allowlist) : current.allowlist || [],
    exclusion: exclusion !== undefined ? cleanList(exclusion) : current.exclusion || [],
  };

  config.endpointRules[endpoint.id] = endpoint.guidedScope ? { ...updated, guided: true } : updated;
  saveRoutingConfig(config, customDir);

  return { endpointId: endpoint.id, ...updated };
}

/**
 * Retrieves per-endpoint routing rules.
 */
function getEndpointRules(endpointId, customDir) {
  if (!endpointId) return { allowlist: [], exclusion: [] };
  const config = loadRoutingConfig(customDir);
  return config.endpointRules[endpointId] || { allowlist: [], exclusion: [] };
}

/**
 * Adds a contact, phone number, JID, pattern, or name to the global webhook blocklist.
 *
 * @param {string} contact - Contact identifier or name to block
 * @param {string} [customDir]
 * @returns {object} { blockedContacts, blockBots }
 */
function addBlockedContact(contact, customDir) {
  if (!contact || typeof contact !== "string" || !contact.trim()) {
    throw new Error("Contact to block must be a non-empty string.");
  }
  const trimmed = contact.trim();
  const config = loadRoutingConfig(customDir);
  if (!Array.isArray(config.blockedContacts)) {
    config.blockedContacts = [];
  }

  const exists = config.blockedContacts.some(
    (c) => c.toLowerCase() === trimmed.toLowerCase()
  );
  if (!exists) {
    config.blockedContacts.push(trimmed);
    saveRoutingConfig(config, customDir);
  }

  return {
    blockedContacts: config.blockedContacts,
    blockBots: config.blockBots !== false,
  };
}

/**
 * Removes a contact from the global webhook blocklist.
 *
 * @param {string} contact - Contact identifier or name to unblock
 * @param {string} [customDir]
 * @returns {object} { blockedContacts, blockBots }
 */
function removeBlockedContact(contact, customDir) {
  if (!contact || typeof contact !== "string" || !contact.trim()) {
    throw new Error("Contact to unblock must be a non-empty string.");
  }
  const trimmed = contact.trim().toLowerCase();
  const config = loadRoutingConfig(customDir);
  if (!Array.isArray(config.blockedContacts) || config.blockedContacts.length === 0) {
    return {
      blockedContacts: [],
      blockBots: config.blockBots !== false,
    };
  }

  config.blockedContacts = config.blockedContacts.filter(
    (c) => c.toLowerCase() !== trimmed
  );
  saveRoutingConfig(config, customDir);

  return {
    blockedContacts: config.blockedContacts,
    blockBots: config.blockBots !== false,
  };
}

/**
 * Lists all currently blocked contacts and bot-blocking status.
 *
 * @param {string} [customDir]
 * @returns {object} { blockedContacts, blockBots }
 */
function listBlockedContacts(customDir) {
  const config = loadRoutingConfig(customDir);
  return {
    blockedContacts: Array.isArray(config.blockedContacts) ? config.blockedContacts : [],
    blockBots: config.blockBots !== false,
  };
}

/**
 * Toggles automatic bot blocking (@bot, Meta AI, Muse).
 *
 * @param {boolean} enabled
 * @param {string} [customDir]
 * @returns {object} { blockedContacts, blockBots }
 */
function setBlockBots(enabled, customDir) {
  const config = loadRoutingConfig(customDir);
  config.blockBots = Boolean(enabled);
  saveRoutingConfig(config, customDir);
  return {
    blockedContacts: Array.isArray(config.blockedContacts) ? config.blockedContacts : [],
    blockBots: config.blockBots,
  };
}

/**
 * Clears all routing configuration (rules, endpointRules, fallback).
 */
function clearRoutingConfig(customDir) {
  const empty = createEmptyRoutingConfig();
  saveRoutingConfig(empty, customDir);
  return empty;
}

/**
 * Object-oriented coordinator for webhook routing.
 */
class WebhookRouter {
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.store = options.store || null;
  }

  isSenderBlocked(messageOrPayload, customDir = null, options = {}) {
    return isSenderBlocked(messageOrPayload, customDir || this.dataDir, options);
  }

  addBlockedContact(contact, customDir = null) {
    return addBlockedContact(contact, customDir || this.dataDir);
  }

  removeBlockedContact(contact, customDir = null) {
    return removeBlockedContact(contact, customDir || this.dataDir);
  }

  listBlockedContacts(customDir = null) {
    return listBlockedContacts(customDir || this.dataDir);
  }

  setBlockBots(enabled, customDir = null) {
    return setBlockBots(enabled, customDir || this.dataDir);
  }

  resolveDestinations(payload, availableEndpoints, customDir = null, options = {}) {
    return resolveDestinations(
      payload,
      availableEndpoints,
      customDir || this.dataDir,
      options
    );
  }

  addRule(ruleData, customDir = null) {
    return addRule(ruleData, customDir || this.dataDir);
  }

  updateRule(id, updates, customDir = null) {
    return updateRule(id, updates, customDir || this.dataDir);
  }

  deleteRule(id, customDir = null) {
    return deleteRule(id, customDir || this.dataDir);
  }

  getRule(id, customDir = null) {
    return getRule(id, customDir || this.dataDir);
  }

  listRules(customDir = null) {
    return listRules(customDir || this.dataDir);
  }

  setFallback(params, customDir = null) {
    return setFallback(params, customDir || this.dataDir);
  }

  getFallback(customDir = null) {
    return getFallback(customDir || this.dataDir);
  }

  setEndpointRules(endpointId, rules, customDir = null) {
    return setEndpointRules(endpointId, rules, customDir || this.dataDir);
  }

  getEndpointRules(endpointId, customDir = null) {
    return getEndpointRules(endpointId, customDir || this.dataDir);
  }

  clear(customDir = null) {
    return clearRoutingConfig(customDir || this.dataDir);
  }

  getConfig(customDir = null) {
    return loadRoutingConfig(customDir || this.dataDir);
  }
}

module.exports = {
  stripDigits,
  isValidPhoneNumber,
  normalizeContact,
  extractSenderIdentifiers,
  matchesContact,
  isSenderBlocked,
  createEmptyRoutingConfig,
  getRoutesFilePath,
  loadRoutingConfig,
  saveRoutingConfig,
  resolveDestinations,
  resolveSelfChatDestinations,
  validateEndpointReference,
  addRule,
  updateRule,
  deleteRule,
  getRule,
  listRules,
  setFallback,
  getFallback,
  setEndpointRules,
  getEndpointRules,
  addBlockedContact,
  removeBlockedContact,
  listBlockedContacts,
  setBlockBots,
  clearRoutingConfig,
  WebhookRouter,
};
