"use strict";

const fs = require("fs");
const path = require("path");
const {
  DEFAULT_TRANSCRIPTION_DIR,
  DEFAULT_TRANSCRIPTS_FILE,
  TRANSCRIPTION_STATUS,
  PERMISSIONS,
} = require("./constants");

class TranscriptionStore {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || DEFAULT_TRANSCRIPTION_DIR);
    this.filePath = path.join(this.dataDir, DEFAULT_TRANSCRIPTS_FILE);
    this.data = {
      version: 1,
      transcripts: {},
    };
    this._loaded = false;
  }

  _ensureDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: PERMISSIONS.DIR_MODE });
    }
    try {
      fs.chmodSync(this.dataDir, PERMISSIONS.DIR_MODE);
    } catch (_) {}
  }

  load() {
    this._ensureDir();
    if (!fs.existsSync(this.filePath)) {
      this.data = { version: 1, transcripts: {} };
      this._loaded = true;
      return this.data;
    }

    try {
      const stat = fs.lstatSync(this.filePath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Security violation: transcripts file is a symbolic link: ${this.filePath}`
        );
      }

      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) {
        this.data = { version: 1, transcripts: {} };
        this._loaded = true;
        return this.data;
      }

      const parsed = JSON.parse(raw);
      this.data = {
        version: parsed.version || 1,
        transcripts:
          parsed.transcripts && typeof parsed.transcripts === "object"
            ? parsed.transcripts
            : {},
      };
      this._loaded = true;
      return this.data;
    } catch (err) {
      if (err.message && err.message.includes("Security violation")) throw err;
      this.data = { version: 1, transcripts: {} };
      this._loaded = true;
      return this.data;
    }
  }

  save() {
    this._ensureDir();
    const tempFile = path.join(
      this.dataDir,
      `.${DEFAULT_TRANSCRIPTS_FILE}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    );

    const payload = JSON.stringify(this.data, null, 2);
    fs.writeFileSync(tempFile, payload, { mode: PERMISSIONS.FILE_MODE });

    try {
      fs.chmodSync(tempFile, PERMISSIONS.FILE_MODE);
    } catch (_) {}

    fs.renameSync(tempFile, this.filePath);
  }

  getTranscript(messageId) {
    if (!messageId) return null;
    if (!this._loaded) this.load();
    return this.data.transcripts[messageId] || null;
  }

  saveTranscript(record) {
    if (!record || !record.messageId) {
      throw new Error("Cannot save transcript without messageId.");
    }
    if (!this._loaded) this.load();

    const now = new Date().toISOString();
    const existing = this.data.transcripts[record.messageId] || {};

    const updated = {
      ...existing,
      ...record,
      updatedAt: now,
      createdAt: existing.createdAt || record.createdAt || now,
    };

    this.data.transcripts[record.messageId] = updated;
    this.save();
    return updated;
  }

  updateStatus(messageId, status, updates = {}) {
    if (!messageId) return null;
    if (!this._loaded) this.load();

    const existing = this.data.transcripts[messageId];
    if (!existing) return null;

    const now = new Date().toISOString();
    const updated = {
      ...existing,
      ...updates,
      status,
      updatedAt: now,
    };

    if (status === TRANSCRIPTION_STATUS.COMPLETED) {
      updated.completedAt = now;
      updated.error = null;
    } else if (status === TRANSCRIPTION_STATUS.FAILED && updates.error) {
      updated.error = String(updates.error);
    }

    this.data.transcripts[messageId] = updated;
    this.save();
    return updated;
  }

  updateTranscript(messageId, updates = {}) {
    if (!messageId) return null;
    if (!this._loaded) this.load();
    const existing = this.data.transcripts[messageId];
    if (!existing) return null;
    const status = updates.status || existing.status;
    return this.updateStatus(messageId, status, updates);
  }

  listTranscripts({ limit = 50, status = null, chatId = null, offset = 0 } = {}) {
    if (!this._loaded) this.load();

    let list = Object.values(this.data.transcripts);

    if (status) {
      const s = String(status).toLowerCase();
      list = list.filter((t) => t.status === s);
    }

    if (chatId) {
      const c = String(chatId).toLowerCase();
      list = list.filter((t) => t.chatId && t.chatId.toLowerCase() === c);
    }

    // Sort by message timestamp or createdAt descending (newest first)
    list.sort((a, b) => {
      const tsA = Number(a.timestamp) || 0;
      const tsB = Number(b.timestamp) || 0;
      if (tsB !== tsA) return tsB - tsA;
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    });

    const total = list.length;
    const paginated = list.slice(offset, offset + limit);

    return {
      total,
      limit,
      offset,
      transcripts: paginated,
    };
  }

  deleteTranscript(messageId) {
    if (!messageId) return false;
    if (!this._loaded) this.load();

    if (this.data.transcripts[messageId]) {
      delete this.data.transcripts[messageId];
      this.save();
      return true;
    }
    return false;
  }

  resetStuckJobs() {
    if (!this._loaded) this.load();
    let resetCount = 0;

    for (const [id, item] of Object.entries(this.data.transcripts)) {
      if (item && item.status === TRANSCRIPTION_STATUS.PROCESSING) {
        item.status = TRANSCRIPTION_STATUS.PENDING;
        item.updatedAt = new Date().toISOString();
        item.attempts = (item.attempts || 1);
        resetCount++;
      }
    }

    if (resetCount > 0) {
      this.save();
    }
    return resetCount;
  }

  getStats() {
    if (!this._loaded) this.load();

    const counts = {
      total: 0,
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      languages: {},
    };

    for (const item of Object.values(this.data.transcripts)) {
      counts.total++;
      if (item.status === TRANSCRIPTION_STATUS.COMPLETED) counts.completed++;
      else if (item.status === TRANSCRIPTION_STATUS.PENDING) counts.pending++;
      else if (item.status === TRANSCRIPTION_STATUS.PROCESSING) counts.processing++;
      else if (item.status === TRANSCRIPTION_STATUS.FAILED) counts.failed++;

      if (item.language && item.status === TRANSCRIPTION_STATUS.COMPLETED) {
        counts.languages[item.language] = (counts.languages[item.language] || 0) + 1;
      }
    }

    return counts;
  }

  clear() {
    this.data = { version: 1, transcripts: {} };
    this.save();
    return this.data;
  }
}

module.exports = {
  TranscriptionStore,
};
