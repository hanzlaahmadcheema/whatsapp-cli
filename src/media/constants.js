"use strict";

const MAX_IMAGE_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB
const MAX_DOCUMENT_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB
// Phase 6 — audio (incl. voice notes): WhatsApp caps non-document audio
// at 16 MB, the same as images. whatsapp-web.js 1.34.7 enforces no size
// limit itself; the daemon enforces this one so an oversized file fails
// fast with INVALID_MEDIA instead of failing mid-upload.
const MAX_AUDIO_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB
const DEFAULT_MAX_STORAGE_MB = 500;
const DEFAULT_RETENTION_DAYS = 30;

const EXT_TO_IMAGE_MIME = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
});

module.exports = {
  MAX_IMAGE_SIZE_BYTES,
  MAX_DOCUMENT_SIZE_BYTES,
  MAX_AUDIO_SIZE_BYTES,
  DEFAULT_MAX_STORAGE_MB,
  DEFAULT_RETENTION_DAYS,
  EXT_TO_IMAGE_MIME,
};
