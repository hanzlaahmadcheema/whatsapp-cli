"use strict";

const { isContactJid, isGroupJid, isLidJid, toJid } = require("../../ipc/jid");
const { ROUTES } = require("../../ipc/protocol");
const { request } = require("./transport");
const { terminalPrompt } = require("./prompt");

async function resolveChat(base, token, target) {
  if (isContactJid(target) || isGroupJid(target) || isLidJid(target) || /^[+\d ().-]+$/.test(target)) {
    return toJid(target);
  }
  const [contacts, chats] = await Promise.all([
    request(base, token, "GET", ROUTES.CONTACTS, null, { query: { name: target } }),
    request(base, token, "GET", ROUTES.CHATS, null, { query: { limit: 200 } }),
  ]);
  const name = target.trim().toLowerCase();
  const matches = new Set();
  for (const entry of [...(contacts.contacts || []), ...(chats.chats || [])]) {
    if (entry?.name?.trim().toLowerCase() === name
        && (isContactJid(entry.id) || isGroupJid(entry.id) || isLidJid(entry.id))) matches.add(entry.id);
  }
  if (matches.size === 1) return matches.values().next().value;
  if (matches.size > 1) throw new Error("More than one chat has that name. Use the full phone number or run wa chats to find the group address.");
  throw new Error("Could not find a chat with that name. Run wa contacts or wa chats, then use its exact name or full phone number.");
}

async function pickItem(items, label, describe) {
  if (!items.length) throw new Error(`There are no recent ${label} to choose from. Receive one on WhatsApp and try again.`);
  const prompt = terminalPrompt();
  try {
    for (let i = 0; i < items.length; i++) {
      const text = String(describe(items[i])).replace(/[\u0000-\u001f\u007f]/g, " ");
      console.log(`${i + 1}. ${text}`);
    }
    for (;;) {
      const answer = await prompt.ask("Choose a number, or press Enter to cancel: ");
      if (!answer) return null;
      const index = Number(answer) - 1;
      if (Number.isInteger(index) && items[index]) return items[index];
      console.log(`Enter a number from 1 to ${items.length}.`);
    }
  } finally {
    prompt.close();
  }
}

module.exports = { resolveChat, pickItem };
