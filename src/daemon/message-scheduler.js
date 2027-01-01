"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isContactJid, isGroupJid, isLidJid } = require("../ipc/jid");
const { ok, fail } = require("../ipc/protocol");

const PENDING = new Set(["scheduled", "sending", "queued"]);
const INTERRUPTED = "The daemon stopped during delivery. Check the WhatsApp chat before scheduling this message again.";
const UNCONFIRMED = "Could not confirm delivery. Check the WhatsApp chat before scheduling this message again.";

class MessageScheduler {
  constructor({ service, dataDir, now = Date.now }) {
    this.service = service;
    this.file = path.join(dataDir, "scheduled-messages.json");
    this.now = now;
    this.items = null;
    this.busy = false;
    this.timer = null;
  }

  load() {
    if (this.items) return this.items;
    let rows;
    try {
      rows = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      rows = [];
    }
    if (!Array.isArray(rows)) throw new Error("Invalid schedule storage");
    const recovered = rows.map((row) => ["sending", "queued"].includes(row.status)
      ? { ...row, status: "uncertain", detail: INTERRUPTED, updatedAt: this.now() }
      : row);
    if (rows.some((row, i) => row !== recovered[i])) this.save(recovered);
    else this.items = recovered;
    return this.items;
  }

  save(rows) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(rows, null, 2) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, this.file);
    } finally {
      try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    this.items = rows;
  }

  update(id, changes) {
    const rows = this.load().map((row) => row.id === id
      ? { ...row, ...changes, updatedAt: this.now() } : row);
    this.save(rows);
    return rows.find((row) => row.id === id);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Leave failed storage writes visible to the next schedule command;
      // do not start a delivery without a persisted in-progress record.
      this.tick().catch(() => {});
    }, 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  add({ to, message, scheduledAt } = {}) {
    const account = this.service.getScheduleAccount();
    if (!account) return fail("SCHEDULE_LOGIN_REQUIRED", "Link your number with wa setup login before scheduling a message.");
    if (to === "me") to = account;
    if (typeof to !== "string" || !(isContactJid(to) || isLidJid(to) || isGroupJid(to))) {
      return fail("BAD_REQUEST", "Choose a WhatsApp number, chat or group. Use the full number with its country code.");
    }
    if (typeof message !== "string" || !message.trim() || message.length > 65536) {
      return fail("BAD_REQUEST", "Enter a message between 1 and 65,536 characters.");
    }
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= this.now() || scheduledAt > 8.64e15) {
      return fail("BAD_REQUEST", "Choose a send time in the future.");
    }
    const createdAt = this.now();
    const item = { id: randomUUID(), to, message, scheduledAt, account, createdAt, updatedAt: createdAt, status: "scheduled" };
    this.save([...this.load(), item]);
    return ok({ item });
  }

  list(all = false) {
    return this.load().filter((row) => all || PENDING.has(row.status))
      .sort((a, b) => a.scheduledAt - b.scheduledAt || a.createdAt - b.createdAt);
  }

  get(id) {
    return this.load().find((row) => row.id === id) || null;
  }

  cancel(id) {
    const row = this.get(id);
    if (!row) return fail("SCHEDULE_NOT_FOUND", "No message has that schedule ID. Run wa schedule list --all.");
    if (row.status === "cancelled") return ok({ item: row });
    if (!["scheduled", "queued"].includes(row.status)) {
      return fail("SCHEDULE_TOO_LATE", "This message can no longer be cancelled. Run wa schedule show with its ID to check the result.");
    }
    if (row.status === "queued" && !this.service.cancelQueueItem(row.queueId).ok) {
      return fail("SCHEDULE_TOO_LATE", "This message has started sending or already finished. Run wa schedule show with its ID.");
    }
    return ok({ item: this.update(id, { status: "cancelled" }) });
  }

  reconcileQueue() {
    for (const row of this.load().filter((item) => item.status === "queued")) {
      const sent = this.service.getQueueItem(row.queueId);
      if (sent?.status === "queued" || sent?.status === "processing") continue;
      const status = !sent ? "uncertain" : sent.status === "failed" ? "uncertain" : sent.status;
      this.update(row.id, {
        status,
        messageId: sent?.messageId || null,
        detail: status === "uncertain" ? UNCONFIRMED : null,
      });
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.reconcileQueue();
      const account = this.service.getScheduleAccount();
      if (!account) return;
      const row = this.list().find((item) => item.status === "scheduled"
        && item.scheduledAt <= this.now() && item.account === account);
      if (!row) return;
      this.update(row.id, { status: "sending" });
      let result;
      try {
        result = await this.service.send({ to: row.to, body: row.message, scheduleAccount: row.account });
      } catch {
        this.update(row.id, { status: "uncertain", detail: UNCONFIRMED });
        return;
      }
      if (result?.ok && result.queued && result.queueId) {
        this.update(row.id, { status: "queued", queueId: result.queueId });
      } else if (result?.ok && result.messageId) {
        this.update(row.id, { status: "sent", messageId: result.messageId });
      } else if (result?.error?.code === "SCHEDULE_ACCOUNT_CHANGED") {
        this.update(row.id, { status: "scheduled" });
      } else if (result?.error?.code === "DAILY_CAP_REACHED") {
        this.update(row.id, { status: "failed", detail: "The daily send limit was reached. Schedule a new time if you still want to send this message." });
      } else {
        this.update(row.id, { status: "uncertain", detail: UNCONFIRMED });
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { MessageScheduler };
