"use strict";

const path = require("path");
const os = require("os");
const { paths } = require("../config/paths");

const DEFAULT_TRANSCRIPTION_DIR = path.join(paths.dataDir, "transcription");
const DEFAULT_TRANSCRIPTS_FILE = "transcripts.json";

const TRANSCRIPTION_STATUS = Object.freeze({
  PENDING: "pending",
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed",
});

const DEFAULT_MODEL_KEY = "whisper-large-v3-turbo";
const DEFAULT_MODEL_REPO = "deepdml/faster-whisper-large-v3-turbo-ct2";
const DEFAULT_CACHE_DIR = path.join(os.homedir(), ".cache", "local_voice_studio", "models");
const FALLBACK_CACHE_DIR = path.join(os.homedir(), ".cache", "whatsapp-cli", "models");

const AUDIO_EXTENSIONS = Object.freeze([
  ".ogg",
  ".opus",
  ".mp3",
  ".m4a",
  ".aac",
  ".wav",
  ".flac",
  ".amr",
  ".wma",
  ".webm",
]);

const AUDIO_MIMETYPES = Object.freeze([
  "audio/ogg",
  "audio/ogg; codecs=opus",
  "audio/opus",
  "audio/mp4",
  "audio/mpeg",
  "audio/mp3",
  "audio/aac",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/x-flac",
  "audio/amr",
  "audio/x-m4a",
  "audio/webm",
]);

const PERMISSIONS = Object.freeze({
  DIR_MODE: 0o700,
  FILE_MODE: 0o600,
});

const DEFAULT_TRANSCRIPTION_CONFIG = Object.freeze({
  enabled: true,
  model: DEFAULT_MODEL_KEY,
  modelRepo: DEFAULT_MODEL_REPO,
  modelDir: DEFAULT_CACHE_DIR,
  device: "auto",
  computeType: "auto",
  language: "auto",
  maxConcurrent: 1,
  maxFileSizeBytes: 50 * 1024 * 1024, // 50 MiB
  autoDownloadMedia: true,
  autoReply: true,
  offline: true,
});

module.exports = {
  DEFAULT_TRANSCRIPTION_DIR,
  DEFAULT_TRANSCRIPTS_FILE,
  TRANSCRIPTION_STATUS,
  DEFAULT_MODEL_KEY,
  DEFAULT_MODEL_REPO,
  DEFAULT_CACHE_DIR,
  FALLBACK_CACHE_DIR,
  AUDIO_EXTENSIONS,
  AUDIO_MIMETYPES,
  PERMISSIONS,
  DEFAULT_TRANSCRIPTION_CONFIG,
};
