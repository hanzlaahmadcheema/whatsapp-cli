"use strict";

const { WEBHOOK_EVENTS } = require("./constants");
const { normalizePrivacy } = require("./types");
const defaultStore = require("./store");
const { CheckpointStore } = require("./checkpoint-store");
const { MessageRecoveryCoordinator } = require("./recovery");
const { WebhookRouter, resolveSelfChatDestinations } = require("./router");
const { isAudioMessage } = require("../transcription/detector");

/**
 * Converts numeric WhatsApp message ACK into standard human-readable name.
 * 0: pending, 1: sent, 2: delivered, 3: read, 4: played, -1: error
 */
function ackToName(ackCode) {
  switch (Number(ackCode)) {
    case 1:
      return "sent";
    case 2:
      return "delivered";
    case 3:
      return "read";
    case 4:
      return "played";
    case 0:
      return "pending";
    case -1:
      return "error";
    default:
      return "unknown";
  }
}

/**
 * Applies endpoint-specific privacy filtering to an outgoing event payload.
 * Returns a cloned and redacted payload preserving original structures.
 *
 * @param {object} payload - The canonical webhook payload
 * @param {object} [privacySettings] - Endpoint privacy configuration
 * @returns {object} Filtered payload
 */
function applyPrivacyFilter(payload, privacySettings = {}) {
  const privacy = normalizePrivacy(privacySettings);
  // Deep clone to prevent cross-endpoint data mutation
  const cloned = JSON.parse(JSON.stringify(payload));
  const data = cloned.data;
  if (!data || typeof data !== "object") return cloned;

  // 1. includeContent: false -> Redact text content (body, caption)
  if (!privacy.includeContent) {
    if ("body" in data) data.body = null;
    if ("caption" in data) data.caption = null;
    if ("selectedOptions" in data) { data.selectedOptions = []; data.contentRedacted = true; }
    if (data.quotedMsg && typeof data.quotedMsg === "object") {
      if ("body" in data.quotedMsg) data.quotedMsg.body = null;
      if ("caption" in data.quotedMsg) data.quotedMsg.caption = null;
    }
  }

  // 2. includeSenderName: false -> Redact senderName
  if (!privacy.includeSenderName) {
    if ("senderName" in data) data.senderName = null;
    if ("voter" in data) { data.voter = null; data.voterRedacted = true; }
    if (data.quotedMsg && typeof data.quotedMsg === "object") {
      if ("senderName" in data.quotedMsg) data.quotedMsg.senderName = null;
    }
  }

  // 3. includeMediaMetadata: false -> Redact media metadata (filename, mimetype, filesize, media object)
  if (!privacy.includeMediaMetadata) {
    if ("media" in data) data.media = null;
    if ("mimetype" in data) data.mimetype = null;
    if ("filename" in data) data.filename = null;
    if ("filesize" in data) data.filesize = null;
    if (data.quotedMsg && typeof data.quotedMsg === "object") {
      if ("media" in data.quotedMsg) data.quotedMsg.media = null;
      if ("mimetype" in data.quotedMsg) data.quotedMsg.mimetype = null;
      if ("filename" in data.quotedMsg) data.quotedMsg.filename = null;
      if ("filesize" in data.quotedMsg) data.quotedMsg.filesize = null;
    }
  }

  return cloned;
}

/**
 * Creates canonical webhook event payload format.
 */
function createEventPayload({
  event,
  data,
  account = null,
  eventId = null,
  timestamp = Math.floor(Date.now() / 1000),
}) {
  return {
    id: eventId || `evt_${event.replace(/\./g, "_")}_${Date.now()}`,
    event,
    timestamp,
    account: account
      ? {
          number: account.number || null,
          name: account.name || null,
          jid: account.jid || null,
          lid: account.lid || null,
        }
      : null,
    data,
  };
}

/**
 * Set of webhook event types that are strictly excluded from queue delivery.
 * Per specification: delivery receipts, read receipts, session/connection state,
 * edits/revocations, and outgoing messages must never reach the persistent queue.
 */
const EXCLUDED_WEBHOOK_EVENTS = new Set([
  "message.sent",
  "message.ack",
  "message.updated",
  "session.state",
  "session.qr",
]);

// Phase 3 — session health alerts. These are the only session.* events
// that may reach the webhook queue; they are allow-listed in
// isEventEligible below.
const SESSION_HEALTH_EVENTS = new Set([
  "session.disconnected",
  "session.qr_required",
  "session.reconnected",
  "session.auth_failure",
]);

/**
 * Checks whether an incoming message or broadcast event originated from or targets
 * a WhatsApp Channel (Newsletter), broadcast channel, or status broadcast.
 *
 * @param {object} summary - Message summary or raw event
 * @returns {boolean} True if identified as Channel or Broadcast
 */
function isChannelOrBroadcast(summary) {
  if (!summary || typeof summary !== "object") return false;

  // 1. Explicit boolean or type flags
  if (Boolean(summary.isNewsletter || summary._data?.isNewsletter)) return true;
  if (Boolean(summary.broadcast || summary._data?.broadcast)) return true;
  if (Boolean(summary.isStatus || summary.isStatusV3 || summary._data?.isStatusV3)) return true;
  if (summary.server === "newsletter" || summary._data?.server === "newsletter") return true;
  if (summary.type === "newsletter_notification") return true;

  // 2. Check JID fields for @newsletter or @broadcast
  const fieldsToCheck = [
    summary.chatId,
    summary.from,
    summary.to,
    summary.author,
    typeof summary.id === "object" ? summary.id?.remote : summary.id,
    summary._data?.id?.remote,
    summary.reaction?.parentMsgKey?.remote,
  ];

  for (const field of fieldsToCheck) {
    if (typeof field === "string") {
      const lower = field.toLowerCase();
      if (lower.includes("@newsletter") || lower.endsWith("@newsletter")) return true;
      if (lower.includes("@broadcast") || lower.endsWith("@broadcast") || lower === "status@broadcast") return true;
    }
  }

  // 3. Channel reactions: reaction where parent or target chat is newsletter
  if (summary.type === "reaction" && summary.reaction && typeof summary.reaction === "object") {
    const targetChat =
      summary.reaction.chatId ||
      summary.reaction.msgKey?.remote ||
      summary.reaction.parentMsgKey?.remote;
    if (typeof targetChat === "string" && targetChat.toLowerCase().includes("@newsletter")) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves all identifier forms for the authenticated WhatsApp account.
 *
 * @param {object} accountInfo - Account object
 * @returns {{ ids: Set<string>, numbers: Set<string> }} Sets of normalized IDs and numbers
 */
function getAccountIdentifiers(accountInfo) {
  const ids = new Set();
  const numbers = new Set();

  if (!accountInfo) return { ids, numbers };

  const addVal = (val) => {
    if (!val || typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed) return;
    ids.add(trimmed.toLowerCase());

    // Extract user/phone number if present
    const userPart = trimmed.split("@")[0].split(":")[0];
    if (userPart && /^\d+$/.test(userPart)) {
      numbers.add(userPart);
      ids.add(`${userPart}@c.us`);
      ids.add(`${userPart}@s.whatsapp.net`);
    } else if (/^\d+$/.test(trimmed)) {
      numbers.add(trimmed);
      ids.add(`${trimmed}@c.us`);
      ids.add(`${trimmed}@s.whatsapp.net`);
    }
  };

  addVal(accountInfo.number);
  addVal(accountInfo.phone);
  addVal(accountInfo.jid);
  addVal(accountInfo.me);
  addVal(accountInfo.lid);

  if (accountInfo.wid) {
    if (typeof accountInfo.wid === "object") {
      addVal(accountInfo.wid.user);
      addVal(accountInfo.wid._serialized);
      addVal(accountInfo.wid.lid);
    } else if (typeof accountInfo.wid === "string") {
      addVal(accountInfo.wid);
    }
  }

  return { ids, numbers };
}

/**
 * Checks whether the authenticated account is explicitly mentioned in structured mentions.
 *
 * @param {Array<string|object>} mentions - Structured mention list from WhatsApp metadata
 * @param {object} accountInfo - Authenticated account info
 * @returns {boolean} True if authenticated account is explicitly mentioned
 */
function isAccountMentioned(mentions, accountInfo) {
  if (!Array.isArray(mentions) || mentions.length === 0) return false;
  const { ids, numbers } = getAccountIdentifiers(accountInfo);
  if (ids.size === 0 && numbers.size === 0) return false;

  for (const m of mentions) {
    if (!m) continue;
    const raw = typeof m === "object" ? (m._serialized || m.user || m.id || String(m)) : String(m);
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) continue;

    // 1. Direct ID / JID / LID match
    if (ids.has(cleaned)) return true;

    // 2. Base JID match (without device suffix, e.g. 923124706501:1@c.us -> 923124706501@c.us)
    const baseJid = cleaned.replace(/:[0-9]+@/, "@");
    if (ids.has(baseJid)) return true;

    // 3. User / phone number match
    const userPart = cleaned.split("@")[0].split(":")[0];
    if (userPart && numbers.has(userPart)) return true;
  }

  return false;
}

/**
 * Centralized eligibility filter for incoming WhatsApp messages.
 * Evaluates whether a message qualifies to reach the persistent webhook queue.
 *
 * Requirements:
 * 1. Personal Chats: Dispatch every new incoming message in 1:1 conversations.
 *    Supports all message types (text, images, documents, audio/ptt, video, stickers).
 *    Never dispatch outgoing messages.
 * 2. Group Chats: Dispatch ONLY when the authenticated account is explicitly mentioned
 *    using structured WhatsApp mention metadata.
 * 3. Channels / Broadcasts: Never dispatch.
 *
 * @param {object} summary - Message summary or raw event
 * @param {object} [accountInfo] - Authenticated account info
 * @returns {boolean} True if message qualifies for delivery
 */
function isIncomingMessageEligible(summary, accountInfo, options = {}) {
  if (!summary || typeof summary !== "object") return false;

  // 1. Never dispatch outgoing messages
  const isFromMe = Boolean(
    summary.fromMe ||
    summary.from === "me" ||
    (summary.id && typeof summary.id === "object" && summary.id.fromMe)
  );
  if (isFromMe) return false;

  // 2. Never dispatch WhatsApp Channels, channel posts, channel reactions, or broadcasts
  if (isChannelOrBroadcast(summary)) return false;

  // 3. Never dispatch messages from blocked contacts, Meta AI, or bots
  const { isSenderBlocked } = require("./router");
  const dataDir = options?.dataDir || undefined;
  if (isSenderBlocked(summary, dataDir, options)) {
    return false;
  }

  // 4. Determine if group message
  const remoteId = summary.chatId || summary.from || (typeof summary.id === "object" ? summary.id?.remote : null);
  const isGroup = Boolean(
    summary.isGroup ||
    (typeof remoteId === "string" && remoteId.endsWith("@g.us")) ||
    (summary.author && !isFromMe)
  );

  // 5. Group Chat filtering: Must explicitly mention the bot account
  if (isGroup) {
    const rawMentions =
      summary.mentionedJidList ||
      summary.mentionedIds ||
      summary.mentions ||
      (summary._data && summary._data.mentionedJidList) ||
      [];
    const mentions = Array.isArray(rawMentions)
      ? rawMentions.map((item) =>
          typeof item === "object" && item !== null
            ? (item._serialized || item.user || String(item))
            : String(item)
        )
      : [];

    return isAccountMentioned(mentions, accountInfo);
  }

  // 6. Personal Chat (1:1): Allow all incoming message types
  return true;
}

/**
 * Centralized event eligibility filter before queue insertion.
 * Ensures excluded events never reach the webhook queue, even if subscribed to '*'.
 *
 * @param {string} eventType - The webhook event type
 * @param {object} payload - The event payload
 * @param {object} [accountInfo] - Authenticated account info
 * @param {object} [options] - Optional context options
 * @returns {boolean} True if event is eligible to be enqueued
 */
function isEventEligible(eventType, payload, accountInfo, options = {}) {
  // 1. Manual test/ping events are explicitly preserved
  if (eventType === "webhook.test") {
    return true;
  }

  // 2. Excluded events are strictly rejected
  if (EXCLUDED_WEBHOOK_EVENTS.has(eventType)) {
    return false;
  }

  // 2b. Phase 3 — session health alerts are eligible as-is: they carry no
  // message content, so no message-eligibility check applies. (The legacy
  // "session.state" / "session.qr" types stay excluded above.)
  if (SESSION_HEALTH_EVENTS.has(eventType)) {
    return true;
  }

  // 3. Message, media received, and transcribed events must pass message eligibility
  if (
    eventType === "message.received" ||
    eventType === "media.received" ||
    eventType === "message.transcribed"
  ) {
    const data = payload?.data;
    if (!data) return false;
    return isIncomingMessageEligible(data, accountInfo, options);
  }

  // 3b. Phase 7 — an interactive reply IS an incoming message (the raw
  // "2" reply, normalised), so it passes the same eligibility filter as
  // message.received: outgoing replies never match, and group replies
  // need the same mention rule as any other group message.
  if (eventType === "interactive_reply") {
    const data = payload?.data;
    if (!data) return false;
    return isIncomingMessageEligible(data, accountInfo);
  }
  if (eventType === "poll_vote") {
    const data = payload?.data;
    if (!data || typeof data.pollMessageId !== "string" || !data.pollMessageId || !Array.isArray(data.selectedOptions)) return false;
    if (data.voter !== null && data.voter !== undefined && typeof data.voter !== "string") return false;
    return data.selectedOptions.every((option) => option && typeof option === "object" && Number.isInteger(option.localId) && option.localId >= 0);
  }
  // 4. Default: reject unknown / unapproved event types
  return false;
}

/**
 * Resolves account info dynamically from bridge options, active service, or state store.
 *
 * @param {object} bridge - WebhookBridge instance
 * @param {object} [options] - Ingestion options
 * @returns {object|null} Resolved account info
 */
function resolveAccountInfo(bridge, options = {}) {
  const merged = Object.assign(
    {},
    bridge?.account || {},
    bridge?.service?.account || {},
    options && options.account ? options.account : {}
  );
  if (merged.number || merged.jid || merged.me || merged.lid) {
    return merged;
  }
  const clientInfo =
    bridge?.service?.client?.info ||
    bridge?.service?.controller?.client?.client?.info ||
    bridge?.service?.controller?.client?.info;
  if (clientInfo) {
    const widUser = clientInfo.wid?.user || clientInfo.me?.user;
    const widSerialized = clientInfo.wid?._serialized || clientInfo.me?._serialized;
    const lidSerialized = clientInfo.lid?._serialized;
    if (widUser || widSerialized || lidSerialized) {
      return {
        number: widUser || (widSerialized ? widSerialized.split("@")[0].split(":")[0] : null),
        jid: widSerialized || (widUser ? `${widUser}@c.us` : null),
        me: widSerialized || (widUser ? `${widUser}@c.us` : null),
        lid: lidSerialized || null,
        name: clientInfo.pushname || clientInfo.name || null,
      };
    }
  }
  try {
    const state = require("../store/state").get();
    if (state?.account) {
      return state.account;
    }
  } catch (_) {}
  return null;
}

/**
 * Webhook Event Bridge connecting Daemon/WhatsApp events to the Webhook Engine.
 */
class WebhookBridge {
  constructor(options = {}) {
    this.service = options.service || null;
    this.queue = options.queue || null;
    this.dataDir = options.dataDir || undefined;
    this.store = options.store || defaultStore;
    this.account = options.account || null;
    this.deferAudioToTranscription = Boolean(options.deferAudioToTranscription);

    // Deduplication cache
    this.seenEvents = new Map(); // key -> timestamp
    this.maxSeen = options.maxSeen || 5000;
    this.lastState = null;

    // Checkpoint store and offline recovery
    this.checkpointStore =
      options.checkpointStore ||
      new CheckpointStore({ dataDir: this.dataDir });
    this.recoveryCoordinator =
      options.recoveryCoordinator !== undefined
        ? options.recoveryCoordinator
        : new MessageRecoveryCoordinator({
            bridge: this,
            service: this.service,
            checkpointStore: this.checkpointStore,
            dataDir: this.dataDir,
          });

    // Router for contact-based webhook routing
    this.router =
      options.router ||
      new WebhookRouter({
        dataDir: this.dataDir,
        store: this.store,
      });

    // Subscriptions
    this._unsubService = null;
    this._selfChatListener = null;
    this._selfChatReadyListener = null;
    this._clientListeners = [];
    this._started = false;
  }

  setDeferAudioToTranscription(enabled) {
    this.deferAudioToTranscription = Boolean(enabled);
  }

  /**
   * Starts listening to daemon broadcaster and WhatsApp client events.
   */
  start() {
    if (this._started) return;
    this._started = true;

    // 0. Load recovery checkpoints and start recovery coordinator
    if (this.checkpointStore && typeof this.checkpointStore.load === "function") {
      try {
        this.checkpointStore.load();
      } catch (_) {}
    }
    if (this.recoveryCoordinator && typeof this.recoveryCoordinator.start === "function") {
      try {
        this.recoveryCoordinator.start();
      } catch (_) {}
    }

    // 1. Subscribe to WhatsAppService event broadcaster
    if (this.service && typeof this.service.subscribe === "function") {
      this._unsubService = this.service.subscribe((rawEvent) => {
        try {
          this.handleBroadcastEvent(rawEvent);
        } catch (_) {}
      });
    }
    if (typeof this.service?.prepareSelfChat === "function") {
      this._selfChatListener = (message, addresses, key) => {
        try { this.ingestSelfChat(message, addresses, key); } catch {}
      };
      this._selfChatReadyListener = () => {
        try {
          if (this.store.listEndpoints(this.dataDir).some((endpoint) => endpoint.guidedScope === "self")) {
            this.service.prepareSelfChat().catch(() => {});
          }
        } catch {}
      };
      this.service.on("self_chat_message", this._selfChatListener);
      this.service.on("ready", this._selfChatReadyListener);
      this._selfChatReadyListener();
    }

    // 2. Attach to client-level ack and update events if client is available
    this._attachClientEvents();
  }

  /**
   * Attaches listeners directly to client emitter for ack, edit, and revoke.
   */
  _attachClientEvents() {
    const client =
      this.service?.controller?.client?.client ||
      this.service?.controller?.client ||
      this.service?.client;

    if (client && typeof client.on === "function") {
      const onAck = (msg, ack) => {
        try {
          const msgId = msg?.id?._serialized || msg?.id || null;
          const chatId = msg?.to || msg?.chatId || msg?.from || null;
          if (msgId) {
            this.ingestAck({
              messageId: msgId,
              chatId,
              ack,
              timestamp: msg.timestamp || Math.floor(Date.now() / 1000),
            });
          }
        } catch (_) {}
      };

      const onEdit = (msg, newBody) => {
        try {
          const msgId = msg?.id?._serialized || msg?.id || null;
          const chatId = msg?.chatId || msg?.to || msg?.from || null;
          if (msgId) {
            this.ingestUpdate({
              messageId: msgId,
              chatId,
              updateType: "edit",
              body: newBody || msg.body || "",
              timestamp: Math.floor(Date.now() / 1000),
            });
          }
        } catch (_) {}
      };

      const onRevoke = (after, before) => {
        try {
          const msg = before || after;
          const msgId = msg?.id?._serialized || msg?.id || null;
          const chatId = msg?.chatId || msg?.to || msg?.from || null;
          if (msgId) {
            this.ingestUpdate({
              messageId: msgId,
              chatId,
              updateType: "revoke",
              body: null,
              timestamp: Math.floor(Date.now() / 1000),
            });
          }
        } catch (_) {}
      };

      client.on("message_ack", onAck);
      client.on("message_edit", onEdit);
      client.on("message_revoke_everyone", onRevoke);

      // Multi-device & LID change listener bridge:
      // In WhatsApp Web 2.3000+, incoming messages from Linked Identity (@lid) chats or
      // delayed decrypted payloads often trigger Backbone 'change' or 'change:type' rather
      // than 'add'. Injecting a safety hook ensures onAddMessageEvent is reliably dispatched.
      const installPageHooks = async () => {
        try {
          if (client.pupPage && !client.pupPage.isClosed()) {
            await client.pupPage.evaluate(() => {
              if (window._wwebjsLidPatchInstalled) return;
              window._wwebjsLidPatchInstalled = true;

              try {
                const { Msg } = window.require("WAWebCollections");
                window._wwebjsSeenIds = window._wwebjsSeenIds || new Set();

                if (Msg && Msg._models) {
                  for (const m of Msg._models) {
                    const id = m.id?._serialized || m.id;
                    if (id) window._wwebjsSeenIds.add(id);
                  }
                }

                const handleMsg = (m) => {
                  if (!m) return;
                  const id = m.id?._serialized || m.id;
                  if (!id || window._wwebjsSeenIds.has(id)) return;
                  if (m.type === "ciphertext") return;
                  if (!m.isNewMsg) return;

                  window._wwebjsSeenIds.add(id);
                  if (window._wwebjsSeenIds.size > 2000) {
                    const oldest = window._wwebjsSeenIds.values().next().value;
                    window._wwebjsSeenIds.delete(oldest);
                  }

                  if (typeof window.onAddMessageEvent === "function") {
                    try {
                      window.onAddMessageEvent(window.WWebJS.getMessageModel(m));
                    } catch (_) {}
                  }
                };

                Msg.on("add", handleMsg);
                Msg.on("change", handleMsg);
                Msg.on("change:type", handleMsg);
              } catch (_) {}
            });
          }
        } catch (_) {}
      };

      if (client.pupPage) {
        installPageHooks().catch(() => {});
      }
      client.on("ready", installPageHooks);

      this._clientListeners.push(
        { emitter: client, event: "message_ack", fn: onAck },
        { emitter: client, event: "message_edit", fn: onEdit },
        { emitter: client, event: "message_revoke_everyone", fn: onRevoke },
        { emitter: client, event: "ready", fn: installPageHooks }
      );
    }
  }

  /**
   * Stops listening and cleans up event handlers.
   */
  stop() {
    if (!this._started) return;
    this._started = false;

    if (this.recoveryCoordinator && typeof this.recoveryCoordinator.stop === "function") {
      try {
        this.recoveryCoordinator.stop();
      } catch (_) {}
    }

    if (this._unsubService) {
      this._unsubService();
      this._unsubService = null;
    }
    if (this._selfChatListener) {
      this.service.removeListener("self_chat_message", this._selfChatListener);
      this.service.removeListener("ready", this._selfChatReadyListener);
      this._selfChatListener = null;
      this._selfChatReadyListener = null;
    }

    for (const { emitter, event, fn } of this._clientListeners) {
      try {
        if (typeof emitter.removeListener === "function") {
          emitter.removeListener(event, fn);
        }
      } catch (_) {}
    }
    this._clientListeners = [];
  }

  /**
   * Handles incoming broadcast events from WhatsAppService.
   */
  handleBroadcastEvent(rawEvent) {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const type = rawEvent.event;

    // 1. Message event (incoming or outgoing)
    if (type === "message") {
      this.ingestMessage(rawEvent);
      return;
    }

    // 2. Session state events: update internal bridge state but never enqueue
    if (type === "state" || type === "logged_out") {
      const state = type === "logged_out" ? "logged_out" : rawEvent.state;
      this.ingestState(state, this.lastState, rawEvent.reason || null);
      return;
    }

    // 3. Message ACK: ignored per strict filtering specification
    if (type === "message_ack" || type === "message.ack") {
      this.ingestAck(rawEvent);
      return;
    }

    // 4. Message Updated: ignored per strict filtering specification
    if (type === "message_updated" || type === "message.updated") {
      this.ingestUpdate(rawEvent);
      return;
    }

    // 5. Phase 3 — session health alerts: dispatched to subscribed
    // webhook endpoints (and already broadcast to SSE subscribers by the
    // service). The payload keeps the broadcast shape
    // {state, lastError, timestamp, account} inside `data`.
    if (SESSION_HEALTH_EVENTS.has(type)) {
      const timestampMs =
        typeof rawEvent.timestamp === "number" ? rawEvent.timestamp : Date.now();
      const payload = createEventPayload({
        event: type,
        data: {
          state: rawEvent.state || null,
          lastError: rawEvent.lastError || null,
          timestamp: timestampMs,
        },
        account: rawEvent.account || null,
        timestamp: Math.floor(timestampMs / 1000),
      });
      this.dispatchToSubscribers(type, payload);
      return;
    }

    // Poll vote updates originate from whatsapp-web.js and are live-only at
    // the daemon boundary. Forward them through the durable, signed webhook
    // queue as well as SSE so subscribed CRM integrations can retain updates.
    if (type === "poll_vote") {
      const pollMessageId = typeof rawEvent.pollMessageId === "string" ? rawEvent.pollMessageId : "";
      const selectedOptions = Array.isArray(rawEvent.selectedOptions) ? rawEvent.selectedOptions : null;
      if (!pollMessageId || !selectedOptions || !selectedOptions.every((option) => option && typeof option === "object" && Number.isInteger(option.localId) && option.localId >= 0)) return;
      const voter = typeof rawEvent.voter === "string" && rawEvent.voter ? rawEvent.voter : null;
      const voteTimestamp = typeof rawEvent.timestamp === "number" ? rawEvent.timestamp : null;
      const duplicateKey = `poll_vote:${pollMessageId}:${voter ?? "unknown"}:${voteTimestamp ?? "unknown-time"}:${JSON.stringify(selectedOptions)}`;
      if (this.isDuplicate(duplicateKey)) return;
      this.markSeen(duplicateKey);
      const payload = createEventPayload({
        event: "poll_vote",
        data: { pollMessageId, voter, selectedOptions, timestamp: voteTimestamp },
        account: resolveAccountInfo(this, {}),
        eventId: `evt_${Buffer.from(duplicateKey).toString("base64url")}`,
        timestamp: Math.floor((voteTimestamp ?? Date.now()) / (voteTimestamp && voteTimestamp > 100_000_000_000 ? 1000 : 1)),
      });
      this.dispatchToSubscribers("poll_vote", payload);
      return;
    }

    // 6. Phase 7 — an inbound reply to an emulated buttons/lists
    // message, normalised by the service to an `interactive_reply`
    // broadcast ({optionId, label, originalMessageId} plus the message
    // summary fields). Dispatched as the webhook event of the same
    // name; eligibility is the same incoming-message filter as
    // message.received (see isEventEligible). The raw "2" reply itself
    // already went out as message.received via the `message` branch
    // above, so this event is the normalised convenience copy.
    if (type === "interactive_reply") {
      const messageId = rawEvent.messageId || rawEvent.id || null;
      if (!messageId) return;
      const dedupKey = `interactive_reply:${messageId}`;
      if (this.isDuplicate(dedupKey)) return;
      this.markSeen(dedupKey);
      const timestamp =
        typeof rawEvent.timestamp === "number"
          ? rawEvent.timestamp
          : Math.floor(Date.now() / 1000);
      const { event: _event, ...data } = rawEvent;
      const payload = createEventPayload({
        event: "interactive_reply",
        data: { ...data, messageId },
        account: resolveAccountInfo(this, {}),
        eventId: `evt_irl_${messageId}`,
        timestamp,
      });
      this.dispatchToSubscribers("interactive_reply", payload);
      return;
    }
  }

  /**
   * Ingests and maps a qualifying incoming WhatsApp message into message.received and media.received.
   * Strictly filters out outgoing messages, channels, broadcasts, and unmentioned group messages.
   */
  ingestMessage(summary, options = {}) {
    if (!summary || typeof summary !== "object") return;
    const messageId =
      typeof summary.id === "object" && summary.id !== null
        ? summary.id._serialized || summary.id.id
        : summary.id;
    if (!messageId) return;

    const eventType = "message.received";
    const dedupKey = `${eventType}:${messageId}`;

    if (
      this.isDuplicate(dedupKey) ||
      (this.checkpointStore && this.checkpointStore.isMessageProcessed(messageId))
    ) {
      return;
    }
    this.markSeen(dedupKey);

    const accountInfo = resolveAccountInfo(this, options);
    const timestamp = summary.timestamp || Math.floor(Date.now() / 1000);
    const chatId =
      summary.chatId ||
      summary.from ||
      (typeof summary.id === "object" ? summary.id?.remote : null);

    // Centralized eligibility filter before queue insertion
    if (!isIncomingMessageEligible(summary, accountInfo, { dataDir: this.dataDir, ...options })) {
      if (this.checkpointStore) {
        this.checkpointStore.markMessageProcessed(messageId, timestamp);
        if (chatId && !summary.fromMe) {
          this.checkpointStore.updateChatCheckpoint(chatId, {
            lastMessageId: messageId,
            lastTimestamp: timestamp,
          });
        }
      }
      return;
    }

    // Defer voice/audio messages to TranscriptionManager when enabled so only the
    // transcribed version is dispatched to agents (no raw message.received / media.received).
    if (this.deferAudioToTranscription && isAudioMessage(summary)) {
      if (this.checkpointStore) {
        this.checkpointStore.markMessageProcessed(messageId, timestamp);
        if (chatId) {
          this.checkpointStore.updateChatCheckpoint(chatId, {
            lastMessageId: messageId,
            lastTimestamp: timestamp,
          });
        }
      }
      return;
    }

    // Extract structured mentions
    const rawMentions =
      summary.mentionedJidList ||
      summary.mentionedIds ||
      summary.mentions ||
      (summary._data && summary._data.mentionedJidList) ||
      [];
    const mentionedJidList = Array.isArray(rawMentions)
      ? rawMentions.map((item) =>
          typeof item === "object" && item !== null
            ? (item._serialized || item.user || item.id || String(item))
            : String(item)
        )
      : [];

    // Build common message data structure preserving full metadata
    const messageData = {
      messageId,
      chatId: summary.chatId || summary.from || null,
      chatName: summary.chatName || null,
      from: summary.from || null,
      to: summary.to || null,
      author: summary.author || null,
      senderName: summary.senderName || null,
      body: summary.body || "",
      timestamp,
      isGroup: Boolean(summary.isGroup),
      fromMe: false,
      hasMedia: Boolean(summary.hasMedia),
      type: summary.type || (summary.hasMedia ? "media" : "chat"),
      media: summary.hasMedia
        ? {
            mimetype: summary.mimetype || null,
            filename: summary.filename || null,
            filesize: summary.filesize || null,
            caption: summary.caption || "",
          }
        : null,
      hasQuotedMsg: Boolean(summary.hasQuotedMsg || summary.quotedMsg),
      quotedMsg: summary.quotedMsg || null,
      mentionedJidList,
    };

    // 1. Dispatch message.received
    const eventId = `evt_rcv_${messageId}`;
    const payload = createEventPayload({
      event: eventType,
      data: messageData,
      account: accountInfo,
      eventId,
      timestamp,
    });

    this.dispatchToSubscribers(eventType, payload);

    // 2. If qualifying incoming message contains media, also trigger media.received
    if (summary.hasMedia) {
      const mediaDedupKey = `media.received:${messageId}`;
      if (!this.isDuplicate(mediaDedupKey)) {
        this.markSeen(mediaDedupKey);

        const mediaData = {
          messageId,
          chatId: messageData.chatId,
          chatName: messageData.chatName,
          from: messageData.from,
          senderName: messageData.senderName,
          timestamp,
          isGroup: messageData.isGroup,
          type: summary.type || "media",
          caption: summary.caption || "",
          media: {
            mimetype: summary.mimetype || null,
            filename: summary.filename || null,
            filesize: summary.filesize || null,
            hasMedia: true,
          },
          hasQuotedMsg: messageData.hasQuotedMsg,
          quotedMsg: messageData.quotedMsg,
          mentionedJidList,
        };

        const mediaPayload = createEventPayload({
          event: "media.received",
          data: mediaData,
          account: accountInfo,
          eventId: `evt_med_${messageId}`,
          timestamp,
        });

        this.dispatchToSubscribers("media.received", mediaPayload);
      }
    }

    // 3. Mark processed and update checkpoint
    if (this.checkpointStore) {
      this.checkpointStore.markMessageProcessed(messageId, timestamp);
      if (chatId) {
        this.checkpointStore.updateChatCheckpoint(chatId, {
          lastMessageId: messageId,
          lastTimestamp: timestamp,
        });
      }
    }
  }

  /**
   * Ingests a completed voice/audio transcription result.
   * Dispatches message.transcribed event to qualifying endpoints following routing policy.
   */
  ingestTranscript(transcriptRecord, options = {}) {
    if (!transcriptRecord || typeof transcriptRecord !== "object") return;
    const messageId = transcriptRecord.messageId;
    if (!messageId) return;

    const dedupKey = `message.transcribed:${messageId}`;
    if (this.isDuplicate(dedupKey)) {
      return;
    }
    this.markSeen(dedupKey);

    const accountInfo = resolveAccountInfo(this, options);
    const timestamp = transcriptRecord.timestamp || Math.floor(Date.now() / 1000);
    const chatId = transcriptRecord.chatId;

    const transcriptBody =
      transcriptRecord.isMultilingual && transcriptRecord.formattedText
        ? transcriptRecord.formattedText
        : transcriptRecord.text || "";

    const eventId = `evt_trc_${messageId}`;
    const payload = createEventPayload({
      event: "message.transcribed",
      data: {
        messageId,
        chatId,
        from: transcriptRecord.sender || chatId,
        senderName: transcriptRecord.senderName || null,
        timestamp,
        isVoiceNote: Boolean(transcriptRecord.isVoiceNote),
        mimetype: transcriptRecord.mimetype || null,
        filename: transcriptRecord.filename || null,
        duration: transcriptRecord.duration || null,
        text: transcriptRecord.text || "",
        formattedText: transcriptBody,
        language: transcriptRecord.language || "en",
        languages: transcriptRecord.languages || [transcriptRecord.language || "en"],
        isMultilingual: Boolean(transcriptRecord.isMultilingual),
        isUrdu: Boolean(transcriptRecord.isUrdu),
        processingTime: transcriptRecord.processingTime || 0,
        realTimeFactor: transcriptRecord.realTimeFactor || 0,
        segments: transcriptRecord.segments || [],
        model: transcriptRecord.model || "whisper-large-v3-turbo",
        device: transcriptRecord.device || "cpu",
      },
      account: accountInfo,
      eventId,
      timestamp,
    });

    this.dispatchToSubscribers("message.transcribed", payload);

    if ((this.deferAudioToTranscription || options.dispatchAsMessage) && transcriptBody) {
      const msgPayload = createEventPayload({
        event: "message.received",
        data: {
          messageId,
          chatId,
          chatName: transcriptRecord.chatName || null,
          from: transcriptRecord.sender || chatId,
          to: transcriptRecord.to || null,
          author: transcriptRecord.author || null,
          senderName: transcriptRecord.senderName || null,
          body: transcriptBody,
          timestamp,
          isGroup: Boolean(transcriptRecord.isGroup),
          fromMe: false,
          hasMedia: false,
          type: transcriptRecord.isVoiceNote ? "ptt" : "audio",
          media: null,
          hasQuotedMsg: Boolean(transcriptRecord.hasQuotedMsg || transcriptRecord.quotedMsg),
          quotedMsg: transcriptRecord.quotedMsg || null,
          mentionedJidList: Array.isArray(transcriptRecord.mentionedJidList)
            ? transcriptRecord.mentionedJidList
            : [],
          isVoiceNote: Boolean(transcriptRecord.isVoiceNote),
          transcript: {
            text: transcriptRecord.text || "",
            formattedText: transcriptBody,
            language: transcriptRecord.language || "en",
            languages: transcriptRecord.languages || [transcriptRecord.language || "en"],
            isMultilingual: Boolean(transcriptRecord.isMultilingual),
            isUrdu: Boolean(transcriptRecord.isUrdu),
            duration: transcriptRecord.duration || null,
          },
        },
        account: accountInfo,
        eventId: `evt_rcv_${messageId}`,
        timestamp,
      });

      this.dispatchToSubscribers("message.received", msgPayload);
    }
  }

  /**
   * Ingests session state changes. Updates bridge state; excluded from webhook queue.
   */
  ingestState(state, previousState = null, details = null) {
    if (!state) return;
    if (this.lastState === state) {
      return;
    }
    this.lastState = state;
    // Excluded from webhook delivery queue per strict filtering specification
  }

  /**
   * Ingests message ACK (sent, delivered, read, played). Excluded from webhook queue.
   */
  ingestAck(params = {}) {
    // Excluded from webhook delivery queue per strict filtering specification
  }

  /**
   * Ingests message edits and revokes. Excluded from webhook queue.
   */
  ingestUpdate(params = {}) {
    // Excluded from webhook delivery queue per strict filtering specification
  }

  /**
   * Dispatches an event payload to all matching, enabled endpoints.
   * Strictly enforces event eligibility before queue insertion.
   * Applies endpoint-specific privacy settings and enqueues asynchronously.
   */
  dispatchToSubscribers(eventType, payload, selfAddresses) {
    if (!this.queue) return;

    // Centralized eligibility check before queue insertion:
    // Excluded events (session.state, message.ack, message.updated, message.sent, etc.)
    // are rejected even when an endpoint subscribes to "*"
    const accountInfo = resolveAccountInfo(this, { account: payload?.account });
    if (!selfAddresses && !isEventEligible(eventType, payload, accountInfo, { dataDir: this.dataDir })) {
      return;
    }

    let endpoints = [];
    try {
      endpoints = this.store.findEndpointsForEvent(eventType, this.dataDir);
    } catch (_) {
      return;
    }

    if (!endpoints || endpoints.length === 0) return;

    // Apply Universal Contact-Based Webhook Routing
    let targetEndpoints = endpoints.filter((endpoint) => !endpoint.guidedScope);
    if (selfAddresses) {
      targetEndpoints = resolveSelfChatDestinations(payload, endpoints, selfAddresses, this.dataDir);
    } else if (this.router && typeof this.router.resolveDestinations === "function") {
      try {
        targetEndpoints = this.router.resolveDestinations(
          payload,
          endpoints,
          this.dataDir
        );
      } catch (_) {
        // Guided destinations require a successful sender check.
      }
    }

    if (!targetEndpoints || targetEndpoints.length === 0) return;

    for (const ep of targetEndpoints) {
      // 1. Strict boundary: Disabled endpoints receive nothing
      if (!ep.enabled) continue;
      if ((ep.guidedScope === "self") !== Boolean(selfAddresses)) continue;

      // 2. Strict boundary: Unsubscribed event types receive nothing
      const subscribed =
        ep.events.includes("*") || ep.events.includes(eventType);
      if (!subscribed) continue;

      try {
        // 3. Apply endpoint-specific privacy settings
        const filteredPayload = applyPrivacyFilter(payload, ep.privacy);

        // 4. Asynchronously enqueue to persistent delivery queue
        this.queue.enqueue({
          endpointId: ep.id,
          url: ep.url,
          eventType,
          payload: filteredPayload,
          eventId: payload.id,
        });
      } catch (_) {}
    }
  }

  ingestSelfChat(message, addresses, key) {
    if (!key || !addresses?.includes(message.chatId) || isChannelOrBroadcast(message)) return;
    const eventId = `evt_self_${key}`;
    if (this.isDuplicate(eventId) || this.checkpointStore?.isMessageProcessed(eventId)) return;
    const payload = createEventPayload({
      event: "message.received",
      eventId,
      account: resolveAccountInfo(this),
      timestamp: message.timestamp,
      data: {
        messageId: message.id,
        chatId: message.chatId,
        from: message.chatId,
        to: message.chatId,
        body: message.body,
        timestamp: message.timestamp,
        type: message.type,
        hasMedia: message.hasMedia,
        media: message.hasMedia ? { mimetype: message.mimetype, filename: message.filename,
          filesize: message.filesize, caption: message.caption } : null,
        hasQuotedMsg: message.hasQuotedMsg,
        quotedMsg: message.quotedMsg,
        isGroup: false,
        fromMe: false,
        isSelfChat: true,
      },
    });
    this.dispatchToSubscribers(payload.event, payload, addresses);
    this.markSeen(eventId);
    this.checkpointStore?.markMessageProcessed(eventId, payload.timestamp);
  }

  isDuplicate(key) {
    return this.seenEvents.has(key);
  }

  markSeen(key) {
    this.seenEvents.set(key, Date.now());
    if (this.seenEvents.size > this.maxSeen) {
      // Prune oldest 20%
      const entries = Array.from(this.seenEvents.entries());
      entries.sort((a, b) => a[1] - b[1]);
      const toRemove = entries.slice(0, Math.floor(this.maxSeen * 0.2));
      for (const [k] of toRemove) {
        this.seenEvents.delete(k);
      }
    }
  }

  clearSeen() {
    this.seenEvents.clear();
    this.lastState = null;
  }
}

module.exports = {
  ackToName,
  applyPrivacyFilter,
  createEventPayload,
  isChannelOrBroadcast,
  getAccountIdentifiers,
  isAccountMentioned,
  isIncomingMessageEligible,
  isEventEligible,
  resolveAccountInfo,
  SESSION_HEALTH_EVENTS,
  WebhookBridge,
  CheckpointStore,
  MessageRecoveryCoordinator,
  WebhookRouter,
};
