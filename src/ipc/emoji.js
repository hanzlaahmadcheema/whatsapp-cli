"use strict";

// Single-emoji validation for reactions (Phase 1: POST /messages/:id/react).
// Accepts one emoji: a single pictographic character (with optional VS16
// and optional skin-tone modifier), a ZWJ-joined sequence (e.g. family /
// profession emoji), a flag (two regional indicators), or a keycap sequence
// (digit/#/* + VS16 + U+20E3). Anything else — plain text, two separate
// emoji, an empty string — is not a single emoji. The empty string is
// handled separately by the caller: it means "remove the reaction", not
// "react with nothing".
const SINGLE_EMOJI_RE =
  /^(?:\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?(?:\u200D\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F\u20E3)$/u;

function isSingleEmoji(value) {
  return typeof value === "string" && SINGLE_EMOJI_RE.test(value);
}

module.exports = { isSingleEmoji };
