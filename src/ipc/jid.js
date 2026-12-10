"use strict";

const CONTACT_SUFFIX = "@c.us";
const GROUP_SUFFIX = "@g.us";
const LID_SUFFIX = "@lid";

function stripDigits(input) {
  return String(input).replace(/[^\d]/g, "");
}

function isValidNumber(input) {
  const digits = stripDigits(input);
  return /^[1-9]\d{6,14}$/.test(digits);
}

function isContactJid(input) {
  return /^[1-9]\d{6,14}@c\.us$/.test(input);
}

function isGroupJid(input) {
  return /^[\w-]+@g\.us$/.test(input);
}

function isLidJid(input) {
  return /^[1-9]\d{6,14}@lid$/.test(input);
}

function toContactJid(input) {
  const digits = stripDigits(input);
  if (!isValidNumber(digits)) {
    throw new Error(
      `Invalid WhatsApp number: "${input}". Use an international number like 15551234567.`
    );
  }
  return `${digits}${CONTACT_SUFFIX}`;
}

function toJid(input) {
  if (isContactJid(input)) return input;
  if (isGroupJid(input)) return input;
  // TC-14a: a Linked Identity (@lid) is a distinct chat identity, not a
  // phone number — never rewrite it to @c.us. WhatsApp now routes many
  // 1:1 chats by LID, so rewriting it loses the chat the reply arrives in.
  if (isLidJid(input)) return input;
  return toContactJid(input);
}

// Canonical chat keys for a JID: the JID itself plus, for a 1:1 chat,
// the same digits under the other 1:1 suffix (@c.us <-> @lid). WhatsApp
// may report the same conversation under either suffix, and a reply
// under either form must find the pending entry. This covers the
// same-digits case only: the live TC-14a first attempt had different
// digits (options registered under 923124706501@c.us, the "1" reply
// arrived in 244410113613956@lid), so that case is covered by the
// sent-message-id alias in service.js, not by these keys. Group
// JIDs have no equivalent form.
function canonicalChatKeys(input) {
  if (!input) return [];
  const str = String(input);
  const keys = [str];
  const digits = stripDigits(str);
  if (
    (str.endsWith(CONTACT_SUFFIX) || str.endsWith(LID_SUFFIX)) &&
    /^[1-9]\d{6,14}$/.test(digits)
  ) {
    for (const suffix of [CONTACT_SUFFIX, LID_SUFFIX]) {
      const key = `${digits}${suffix}`;
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function shortJid(jid) {
  return String(jid).split("@")[0] || "";
}

module.exports = {
  CONTACT_SUFFIX,
  GROUP_SUFFIX,
  LID_SUFFIX,
  isValidNumber,
  toContactJid,
  isContactJid,
  isGroupJid,
  isLidJid,
  canonicalChatKeys,
  toJid,
  shortJid,
};