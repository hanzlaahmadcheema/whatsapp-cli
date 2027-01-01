"use strict";

const { EventEmitter } = require("events");
const path = require("path");
const fs = require("fs");
const {
  TRANSCRIPTION_STATUS,
  DEFAULT_TRANSCRIPTION_CONFIG,
  TINYASR_MODEL_KEY,
  TINYASR_MODEL_REPO,
  TINYASR_CACHE_DIR,
  WHISPER_MODEL_KEY,
  WHISPER_MODEL_REPO,
  WHISPER_CACHE_DIR,
} = require("./constants");
const { TranscriptionStore } = require("./store");
const { TranscriptionRunner } = require("./runner");
const { isAudioMessage, isVoiceNote, extractAudioInfo } = require("./detector");

function getIngestion() {
  return require("../webhook/ingestion");
}

function getMediaStore() {
  return require("../media/store");
}

class TranscriptionManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.service = options.service || null;
    this.bridge = options.bridge || null;
    this.dataDir = options.dataDir || undefined;

    this.config = {
      ...DEFAULT_TRANSCRIPTION_CONFIG,
      ...options.config,
    };
    this.config.model = process.env.WA_TRANSCRIPTION_MODEL || this.config.model;
    if (this.config.model === TINYASR_MODEL_KEY) {
      this.config.modelRepo = options.config?.modelRepo || TINYASR_MODEL_REPO;
      this.config.modelDir = process.env.WA_TINYASR_MODEL_DIR || options.config?.modelDir || TINYASR_CACHE_DIR;
      this.config.device = "cpu";
      this.config.computeType = "int4";
    } else if (this.config.model === WHISPER_MODEL_KEY) {
      this.config.modelRepo = options.config?.modelRepo || WHISPER_MODEL_REPO;
      this.config.modelDir = options.config?.modelDir || WHISPER_CACHE_DIR;
      this.config.device = options.config?.device || "auto";
      this.config.computeType = options.config?.computeType || "auto";
    }

    if (process.env.WA_TRANSCRIPTION_ENABLED !== undefined) {
      this.config.enabled = process.env.WA_TRANSCRIPTION_ENABLED !== "false" && process.env.WA_TRANSCRIPTION_ENABLED !== "0";
    }

    this.store = options.store || new TranscriptionStore({ dataDir: this.dataDir });
    this.runner =
      options.runner ||
      new TranscriptionRunner({
        modelKey: this.config.model,
        modelRepo: this.config.modelRepo,
        modelDir: this.config.modelDir,
        device: this.config.device,
        computeType: this.config.computeType,
      });

    this._queue = []; // Array of messageIds
    this._activeJobs = new Set();
    this._enqueuedIds = new Set();
    this._started = false;
    this._unsubService = null;
    this._account = options.account || null;
  }

  /**
   * Starts the background transcription queue and subscribes to service events.
   */
  start() {
    if (this._started) return;
    this._started = true;

    // Defer voice/audio webhook dispatch until transcription completes
    if (
      this.config.enabled &&
      this.bridge &&
      typeof this.bridge.setDeferAudioToTranscription === "function"
    ) {
      this.bridge.setDeferAudioToTranscription(true);
    }

    // Load store and recover any stuck jobs from previous daemon runs
    this.store.load();
    const recovered = this.store.resetStuckJobs();

    // Subscribe to incoming messages on service
    if (this.service && typeof this.service.subscribe === "function") {
      this._unsubService = this.service.subscribe((rawEvent) => {
        try {
          if (rawEvent && rawEvent.event === "message") {
            this.handleIncomingMessage(rawEvent);
          }
        } catch (_) {}
      });
    }

    // Pick up any pending jobs in the store
    const { transcripts } = this.store.listTranscripts({
      status: TRANSCRIPTION_STATUS.PENDING,
      limit: 100,
    });
    for (const item of transcripts) {
      if (item && item.messageId && !this._enqueuedIds.has(item.messageId)) {
        this._enqueuedIds.add(item.messageId);
        this._queue.push(item.messageId);
      }
    }

    if (this._queue.length > 0) {
      this._processNext();
    }
  }

  stop() {
    this._started = false;
    if (
      this.bridge &&
      typeof this.bridge.setDeferAudioToTranscription === "function"
    ) {
      this.bridge.setDeferAudioToTranscription(false);
    }
    if (this._unsubService) {
      this._unsubService();
      this._unsubService = null;
    }
    if (this.runner && typeof this.runner.shutdown === "function") {
      this.runner.shutdown();
    }
    this._queue = [];
    this._activeJobs.clear();
    this._enqueuedIds.clear();
  }

  _getAccountInfo() {
    return (
      this._account ||
      this.service?.account ||
      (this.service?.controller?.account) ||
      null
    );
  }

  /**
   * Handles an incoming message event from the daemon.
   */
  handleIncomingMessage(summary) {
    if (!this.config.enabled) return null;
    if (!summary || typeof summary !== "object") return null;

    // 1. Audio detection
    if (!isAudioMessage(summary)) {
      return null;
    }

    // 2. Strict eligibility filtering
    const accountInfo = this._getAccountInfo();
    const isEligible = getIngestion().isIncomingMessageEligible(summary, accountInfo);
    if (!isEligible) {
      return null;
    }

    return this.enqueue(summary);
  }

  /**
   * Enqueues an audio message for background transcription.
   */
  enqueue(summary, options = {}) {
    if (!summary || typeof summary !== "object") return null;

    const messageId =
      summary.messageId ||
      summary.id?._serialized ||
      summary.id ||
      (typeof summary.id === "object" ? summary.id?.id : null);

    if (!messageId) return null;

    // Deduplication check
    const existing = this.store.getTranscript(messageId);
    if (
      existing &&
      (existing.status === TRANSCRIPTION_STATUS.COMPLETED ||
        existing.status === TRANSCRIPTION_STATUS.PROCESSING)
    ) {
      return existing;
    }

    if (this._enqueuedIds.has(messageId)) {
      return existing || null;
    }

    const audioInfo = extractAudioInfo(summary);
    const chatId =
      summary.chatId ||
      summary.from ||
      (typeof summary.id === "object" ? summary.id?.remote : null);

    const rawMentions =
      summary.mentionedJidList ||
      summary.mentionedIds ||
      summary.mentions ||
      (summary._data && summary._data.mentionedJidList) ||
      [];
    const mentionedJidList = Array.isArray(rawMentions)
      ? rawMentions.map((item) =>
          typeof item === "object" && item !== null
            ? item._serialized || item.user || item.id || String(item)
            : String(item)
        )
      : [];

    const record = {
      messageId,
      chatId,
      chatName: summary.chatName || null,
      sender: summary.from || null,
      to: summary.to || null,
      author: summary.author || null,
      senderName: summary.senderName || summary.chatName || null,
      isGroup: Boolean(summary.isGroup),
      hasQuotedMsg: Boolean(summary.hasQuotedMsg || summary.quotedMsg),
      quotedMsg: summary.quotedMsg || null,
      mentionedJidList,
      timestamp: summary.timestamp || Math.floor(Date.now() / 1000),
      isVoiceNote: audioInfo.isVoiceNote,
      mimetype: audioInfo.mimetype,
      filename: audioInfo.filename,
      duration: audioInfo.duration,
      size: audioInfo.size,
      mediaPath:
        summary.filePath ||
        summary.audioPath ||
        summary._testAudioPath ||
        options.audioPath ||
        options.filePath ||
        null,
      audioPath:
        summary.filePath ||
        summary.audioPath ||
        summary._testAudioPath ||
        options.audioPath ||
        options.filePath ||
        null,
      status: TRANSCRIPTION_STATUS.PENDING,
      text: "",
      language: options.language || this.config.language || "auto",
      isUrdu: false,
      processingTime: 0,
      realTimeFactor: 0,
      segments: [],
      model: this.config.model,
      device: this.config.device,
      attempts: (existing?.attempts || 0) + 1,
      error: null,
    };

    const saved = this.store.saveTranscript(record);
    this._enqueuedIds.add(messageId);
    this._queue.push(messageId);

    this.emit("queued", saved);

    // Trigger processing
    this._processNext();
    return saved;
  }

  /**
   * Retries a failed or requested transcription.
   */
  async retry(messageId, options = {}) {
    if (!messageId) {
      throw new Error("messageId is required to retry transcription.");
    }

    const existing = this.store.getTranscript(messageId);
    if (!existing) {
      throw new Error(`No transcript record found for messageId "${messageId}".`);
    }

    if (this._activeJobs.has(messageId)) {
      return existing;
    }

    const updated = this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.PENDING, {
      attempts: (existing.attempts || 0) + 1,
      error: null,
    });

    if (!this._enqueuedIds.has(messageId)) {
      this._enqueuedIds.add(messageId);
      this._queue.push(messageId);
    }

    this._processNext();
    return updated;
  }

  /**
   * Background queue worker loop.
   */
  async _processNext() {
    if (!this._started && !this.config.enabled) return;
    if (this._activeJobs.size >= (this.config.maxConcurrent || 1)) return;
    if (this._queue.length === 0) return;

    const messageId = this._queue.shift();
    this._enqueuedIds.delete(messageId);

    if (this._activeJobs.has(messageId)) return;
    this._activeJobs.add(messageId);

    try {
      await this._processJob(messageId);
    } catch (_) {
    } finally {
      this._activeJobs.delete(messageId);
      // Process next in queue
      setImmediate(() => this._processNext());
    }
  }

  /**
   * Executes transcription for a single message.
   */
  async _processJob(messageId) {
    const record = this.store.getTranscript(messageId);
    if (!record) return;

    this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.PROCESSING);
    this.emit("processing", { messageId });

    if (
      this.config.autoReply &&
      this.service &&
      typeof this.service.send === "function" &&
      record.chatId
    ) {
      this.service.send({
        to: record.chatId,
        body: "⏳ Transcribing voice note...",
      }).catch(() => {});
    }

    let mediaPath = record.mediaPath || record.audioPath || null;

    // 1. Resolve media file from cache or download from client
    if (!mediaPath || !fs.existsSync(mediaPath)) {
      const cached = getMediaStore().findCachedMedia(messageId, null, { purgeCorrupt: true });
      if (cached && cached.filePath && fs.existsSync(cached.filePath)) {
        mediaPath = cached.filePath;
      } else if (this.config.autoDownloadMedia && this.service) {
        try {
          if (typeof this.service.downloadMedia === "function") {
            const dlResult = await this.service.downloadMedia({ messageId });
            if (dlResult && dlResult.ok && dlResult.filePath && fs.existsSync(dlResult.filePath)) {
              mediaPath = dlResult.filePath;
            }
          }
        } catch (dlErr) {
          // Download failed
        }
      }
    }

    if (!mediaPath || !fs.existsSync(mediaPath)) {
      const err = new Error(
        `Audio media for message "${messageId}" could not be downloaded or found on disk.`
      );
      err.code = "MEDIA_NOT_FOUND";
      this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.FAILED, { error: err.message });
      this.emit("failed", { messageId, error: err });
      return;
    }

    // 2. Validate file size constraint
    const stat = fs.statSync(mediaPath);
    if (stat.size === 0) {
      const err = new Error(`Audio file for message "${messageId}" is empty (0 bytes).`);
      err.code = "EMPTY_AUDIO";
      this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.FAILED, { error: err.message });
      this.emit("failed", { messageId, error: err });
      return;
    }

    if (this.config.maxFileSizeBytes && stat.size > this.config.maxFileSizeBytes) {
      const err = new Error(
        `Audio file size (${(stat.size / 1024 / 1024).toFixed(1)} MB) exceeds maximum allowed limit (${(this.config.maxFileSizeBytes / 1024 / 1024).toFixed(1)} MB).`
      );
      err.code = "FILE_TOO_LARGE";
      this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.FAILED, { error: err.message });
      this.emit("failed", { messageId, error: err });
      return;
    }

    // 3. Run transcription with the selected local engine
    try {
      let reqLang = record.language || this.config.language || "auto";
      if (reqLang === "hi") reqLang = "ur";
      const result = await this.runner.transcribe(mediaPath, {
        language: reqLang,
      });

      const completedRecord = this.store.updateStatus(
        messageId,
        TRANSCRIPTION_STATUS.COMPLETED,
        {
          mediaPath,
          text: result.text || "",
          formattedText: result.formattedText || result.text || "",
          language: result.language || "en",
          languages: result.languages || [result.language || "en"],
          isMultilingual: Boolean(result.isMultilingual),
          isUrdu: Boolean(result.isUrdu),
          duration: result.duration || 0,
          processingTime: result.processingTime || 0,
          realTimeFactor: result.realTimeFactor || 0,
          segments: result.segments || [],
          model: result.model || this.config.model,
          device: result.device || "cpu",
          computeType: result.computeType || "int8",
        }
      );

      // Broadcast to daemon SSE subscribers
      if (this.service && typeof this.service.broadcast === "function") {
        this.service.broadcast({
          event: "transcript",
          ...completedRecord,
        });
      }

      // Ingest to WebhookBridge for message.transcribed dispatch
      if (this.bridge && typeof this.bridge.ingestTranscript === "function") {
        try {
          this.bridge.ingestTranscript(completedRecord);
        } catch (_) {}
      }

      this.emit("completed", completedRecord);
      this.emit("transcribed", completedRecord);

      // Send transcribed text back to sender on WhatsApp
      if (
        this.config.autoReply &&
        this.service &&
        typeof this.service.send === "function" &&
        record.chatId &&
        completedRecord.text
      ) {
        try {
          let replyBody;
          if (completedRecord.isMultilingual && Array.isArray(completedRecord.languages) && completedRecord.languages.length > 1) {
            const langsTag = completedRecord.languages.map((l) => l.toUpperCase()).join(", ");
            const bodyContent = completedRecord.formattedText || completedRecord.text;
            replyBody = `🎙️ *Voice Note Transcript* [Multilingual: ${langsTag}]:\n\n${bodyContent}`;
          } else {
            const langTag = completedRecord.isUrdu ? "UR" : (completedRecord.language || "EN").toUpperCase();
            replyBody = `🎙️ *Voice Note Transcript* [${langTag}]:\n\n"${completedRecord.text}"`;
          }
          await this.service.send({
            to: record.chatId,
            body: replyBody,
          });
        } catch (_) {}
      }
    } catch (transcribeErr) {
      this.store.updateStatus(messageId, TRANSCRIPTION_STATUS.FAILED, {
        error: transcribeErr.message || String(transcribeErr),
        mediaPath,
      });
      this.emit("failed", { messageId, error: transcribeErr });

      if (
        this.config.autoReply &&
        this.service &&
        typeof this.service.send === "function" &&
        record.chatId
      ) {
        try {
          await this.service.send({
            to: record.chatId,
            body: `⚠️ Could not transcribe voice note: ${transcribeErr.message || "Transcription failed"}`,
          });
        } catch (_) {}
      }
    }
  }

  /**
   * Retrieves transcription status and system diagnostics.
   */
  async getStatus() {
    const modelStatus = await this.runner.checkModelStatus();
    const stats = this.store.getStats();

    return {
      enabled: this.config.enabled,
      model: this.config.model,
      modelKey: this.config.model,
      modelRepo: this.config.modelRepo,
      modelDir: this.config.modelDir,
      modelAvailable: modelStatus.available,
      modelError: modelStatus.error || null,
      resolvedModelPath: modelStatus.resolved_path || null,
      device: this.config.device,
      computeType: this.config.computeType,
      maxConcurrent: this.config.maxConcurrent,
      activeJobs: this._activeJobs.size,
      queueLength: this._queue.length,
      stats,
    };
  }

  getTranscript(messageId) {
    return this.store.getTranscript(messageId);
  }

  listTranscripts(options = {}) {
    return this.store.listTranscripts(options);
  }
}

module.exports = {
  TranscriptionManager,
};
