"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isContactJid, isLidJid } = require("../ipc/jid");
const { withTimeout } = require("../whatsapp/probe");

function accountAddress(value) {
  const wid = value?.user && value?.server ? `${value.user}@${value.server}` : null;
  const jid = String(value?._serialized || value?.$1 || wid || value || "")
    .toLowerCase().replace(/:\d+(?=@)/, "").replace(/@s\.whatsapp\.net$/, "@c.us");
  return isContactJid(jid) || isLidJid(jid) ? jid : null;
}

function messageKey(message) {
  if (typeof message?.id?.id === "string") return message.id.id;
  const id = message?.id?._serialized || message?.id;
  return typeof id === "string" ? id.match(/^(?:true|false)_[^_]+_([^_]+)/)?.[1] : null;
}

class SelfChat {
  constructor(dataDir) {
    this.file = path.join(dataDir, "self-chat-outbound.jsonl");
    this.pages = new WeakMap();
    this.ids = null;
    this.current = null;
  }

  reset() {
    this.current = null;
    this.preparing = null;
  }

  prepare(client) {
    const page = client?.pupPage;
    if (!page || typeof page.exposeFunction !== "function") return Promise.resolve(null);
    if (this.current?.client === client) return Promise.resolve(this.current.addresses);
    if (this.preparing?.client === client) return this.preparing.promise;
    const preparation = { client };
    this.preparing = preparation;
    preparation.promise = this.prepareClient(client, page).then((addresses) => {
      if (this.preparing !== preparation) return null;
      this.preparing = null;
      if (addresses?.length) this.current = { client, addresses };
      return addresses;
    }).catch(() => {
      if (this.preparing === preparation) this.preparing = null;
      return null;
    });
    return preparation.promise;
  }

  async prepareClient(client, page) {
    if (!await page.evaluate(() => window.WWebJS?.waCliOutboundHook === true)) return null;
    if (!this.ids) {
      let lines = [];
      try { lines = fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      this.ids = new Set(lines);
    }
    if (!this.pages.has(page)) {
      this.pages.set(page, page.exposeFunction("waCliRememberOutbound", (id, target) => {
        // While the account is being identified, keep IDs conservatively.
        const address = accountAddress(target);
        if (!this.current || !address || this.current.addresses.includes(address)) this.remember(id);
      }));
    }
    try { await this.pages.get(page); }
    catch (error) { this.pages.delete(page); throw error; }

    const wid = accountAddress(client.info?.wid || client.info?.me);
    const addresses = new Set([wid, accountAddress(client.info?.lid)].filter(Boolean));
    const [known] = addresses;
    if (known && typeof client.getContactLidAndPhone === "function") {
      try {
        const [pair] = await withTimeout(client.getContactLidAndPhone([known]), 5000);
        const pn = accountAddress(pair?.pn);
        const lid = accountAddress(pair?.lid);
        if (known === pn || known === lid) {
          if (pn) addresses.add(pn);
          if (lid) addresses.add(lid);
        }
      } catch { /* Use only the identity WhatsApp already confirmed. */ }
    }
    return [...addresses];
  }

  remember(id) {
    if (typeof id !== "string" || !/^[a-z0-9-]{8,128}$/i.test(id)) {
      throw new Error("Could not register the WhatsApp message ID before sending.");
    }
    if (this.ids.has(id)) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file, id + "\n", { mode: 0o600 });
    this.ids.add(id);
  }

  destination(client, message, summary) {
    const key = messageKey(message);
    if (!key || !this.current || this.current.client !== client || this.ids.has(key) || summary.isGroup) return null;
    const { addresses } = this.current;
    const chat = accountAddress(summary.chatId);
    const from = accountAddress(message.from);
    const to = accountAddress(message.to);
    const outgoing = message.fromMe === true || message.id?.fromMe === true;
    const ownMessage = outgoing ? addresses.includes(to)
      : addresses.includes(from) && (message.to == null || addresses.includes(to) || message.to === "me");
    return addresses.includes(chat) && ownMessage
      ? { chat, addresses, key } : null;
  }
}

module.exports = { SelfChat };
