"use strict";

const path = require("path");
const { AUDIO_EXTENSIONS, AUDIO_MIMETYPES } = require("./constants");

/**
 * Checks if a message contains supported audio (voice note or audio attachment).
 * Explicitly rejects images, videos, and non-audio documents.
 *
 * @param {object} msg - WhatsApp message or message summary object
 * @returns {boolean} True if message contains supported audio
 */
function isAudioMessage(msg) {
  if (!msg || typeof msg !== "object") return false;

  // Must have media flag
  if (!msg.hasMedia && !msg.media) return false;

  const type = String(msg.type || "").toLowerCase();
  const mimetype = String(
    msg.mimetype || (msg.media && msg.media.mimetype) || ""
  ).toLowerCase();
  const filename = String(
    msg.filename || (msg.media && msg.media.filename) || ""
  ).toLowerCase();

  // Explicitly reject non-audio media types
  if (
    type === "image" ||
    type === "video" ||
    type === "sticker" ||
    type === "vcard" ||
    type === "location"
  ) {
    return false;
  }

  // 1. WhatsApp Voice Note (PTT)
  if (type === "ptt") return true;

  // 2. WhatsApp Audio Attachment
  if (type === "audio") return true;

  // 3. Audio MIME type check
  if (mimetype.startsWith("audio/")) return true;
  if (AUDIO_MIMETYPES.some((m) => mimetype.startsWith(m))) return true;

  // 4. Audio document by file extension
  if (type === "document" || !type || type === "media") {
    const ext = path.extname(filename).toLowerCase();
    if (ext && AUDIO_EXTENSIONS.includes(ext)) return true;
  }

  return false;
}

/**
 * Checks if a message is specifically a Push-To-Talk (PTT) voice note.
 *
 * @param {object} msg - WhatsApp message or message summary object
 * @returns {boolean} True if voice note
 */
function isVoiceNote(msg) {
  if (!msg || typeof msg !== "object") return false;
  const type = String(msg.type || "").toLowerCase();
  if (type === "ptt") return true;

  // Sometimes forwarded voice notes carry audio type but opus mimetype
  const mimetype = String(
    msg.mimetype || (msg.media && msg.media.mimetype) || ""
  ).toLowerCase();
  if (mimetype.includes("codecs=opus") && (type === "audio" || type === "ptt")) {
    return true;
  }

  return false;
}

/**
 * Extracts normalized audio metadata from a message object.
 *
 * @param {object} msg - WhatsApp message or message summary object
 * @returns {object} { isAudio, isVoiceNote, mimetype, filename, duration, size }
 */
function extractAudioInfo(msg) {
  if (!isAudioMessage(msg)) {
    return {
      isAudio: false,
      isVoiceNote: false,
      mimetype: null,
      filename: null,
      duration: null,
      size: null,
    };
  }

  const voiceNote = isVoiceNote(msg);
  const mimetype =
    msg.mimetype ||
    (msg.media && msg.media.mimetype) ||
    (voiceNote ? "audio/ogg; codecs=opus" : "audio/mpeg");
  const filename =
    msg.filename ||
    (msg.media && msg.media.filename) ||
    (voiceNote ? `voice_note_${msg.timestamp || Date.now()}.ogg` : `audio_${msg.timestamp || Date.now()}.mp3`);
  const duration =
    typeof msg.duration === "number"
      ? msg.duration
      : typeof msg.media?.duration === "number"
        ? msg.media.duration
        : null;
  const size =
    typeof msg.filesize === "number"
      ? msg.filesize
      : typeof msg.size === "number"
        ? msg.size
        : typeof msg.media?.filesize === "number"
          ? msg.media.filesize
          : null;

  return {
    isAudio: true,
    isVoiceNote: voiceNote,
    mimetype,
    filename,
    duration,
    size,
  };
}

module.exports = {
  isAudioMessage,
  isVoiceNote,
  extractAudioInfo,
};
