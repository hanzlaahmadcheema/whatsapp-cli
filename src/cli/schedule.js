"use strict";

const { ROUTES } = require("../ipc/protocol");
const { ensureDaemon, request } = require("./lib/transport");
const { resolveChat } = require("./lib/lookup");
const { table } = require("./lib/theme");

const HELP = `Schedule a text message
  wa schedule <number|chat name|me> "<message>" --at "YYYY-MM-DD HH:mm"
  wa schedule <number|chat name|me> "<message>" --in 30m
  wa schedule list [--all] [--json]
  wa schedule show <ID> [--json]
  wa schedule cancel <ID>

Use your computer's local time, or include a time zone such as +05:00.
The daemon sends once the scheduled time has passed and the original account is ready.`;

function parseSendTime({ at, after, now = Date.now() }) {
  if ((at === undefined) === (after === undefined)) {
    throw new Error('Choose one send time with --at "YYYY-MM-DD HH:mm" or --in 30m.');
  }
  let when;
  if (after !== undefined) {
    const match = typeof after === "string" && /^(\d+)(s|m|h|d)$/i.exec(after.trim());
    if (!match) throw new Error("Enter a delay such as --in 30m, --in 2h, or --in 1d.");
    const seconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2].toLowerCase()];
    when = now + Number(match[1]) * seconds * 1000;
  } else {
    const match = typeof at === "string" && /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/i.exec(at.trim());
    if (!match) throw new Error('Enter a date and time like --at "2027-02-05 18:00", or include a time zone such as +05:00.');
    const [, day, hour, minute, second = "00", zone = ""] = match;
    const clock = `${day}T${hour}:${minute}:${second}`;
    const calendar = new Date(clock + "Z");
    if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== clock) {
      throw new Error("That date or time does not exist. Check the month, day and hour.");
    }
    const date = new Date(clock + zone.toUpperCase());
    when = date.getTime();
    if (!Number.isFinite(when) || (!zone && (date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute)))) {
      throw new Error("That time or time zone does not exist on this date. Try an explicit offset such as +05:00.");
    }
  }
  if (!Number.isSafeInteger(when) || when <= now || when > 8.64e15) {
    throw new Error("Choose a send time in the future.");
  }
  return when;
}

function displayTime(ms) {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  }).format(ms);
}

function checked(result) {
  if (result.ok) return result;
  const message = result.error?.code === "NOT_FOUND"
    ? "This running daemon does not support scheduling yet. Run wa restart after updating the CLI."
    : result.error?.message || "Could not access scheduled messages. Run wa status and try again.";
  throw new Error(message);
}

async function cmdSchedule({ positional, flags }) {
  const [action, ...args] = positional;
  if (flags.help || flags.h || action === "help") return console.log(HELP);
  if (!action || action === "list") {
    const { base, token } = await ensureDaemon({ leaveRunning: true });
    const { items } = checked(await request(base, token, "GET", ROUTES.SCHEDULE, null,
      { query: { all: Boolean(flags.all) } }));
    if (flags.json) return console.log(JSON.stringify(items, null, 2));
    if (!items.length) return console.log("No scheduled messages. Run wa schedule --help to add one.");
    console.log(table([["SCHEDULE ID", "TO", "SEND AT", "STATUS"], ...items.map((item) =>
      [item.id, item.to, displayTime(item.scheduledAt), item.status])]));
    return;
  }
  if (action === "show" || action === "cancel") {
    const [id] = args;
    if (!id || args.length !== 1) throw new Error(`Run wa schedule list to get the ID, then wa schedule ${action} <ID>.`);
    const { base, token } = await ensureDaemon({ leaveRunning: true });
    const cancel = action === "cancel";
    const endpoint = `${ROUTES.SCHEDULE}/${encodeURIComponent(id)}${cancel ? "/cancel" : ""}`;
    const { item } = checked(await request(base, token, cancel ? "POST" : "GET", endpoint));
    if (flags.json) return console.log(JSON.stringify(item, null, 2));
    if (cancel) return console.log("✓ Scheduled message cancelled.");
    console.log(`${item.status} · ${displayTime(item.scheduledAt)} · ${item.to}\n${item.message}`);
    if (item.messageId) console.log(`WhatsApp message ID: ${item.messageId}`);
    if (item.detail) console.log(item.detail);
    return;
  }

  const [target, ...text] = action === "add" ? args : positional;
  const message = text.join(" ");
  if (!target || !message.trim()) throw new Error('Enter a recipient and message. Run wa schedule --help to see an example.');
  const scheduledAt = parseSendTime({ at: flags.at, after: flags.in });
  const { base, token } = await ensureDaemon({ leaveRunning: true });
  const to = /^(?:me|self)$/i.test(target) ? "me" : await resolveChat(base, token, target);
  const { item } = checked(await request(base, token, "POST", ROUTES.SCHEDULE, { to, message, scheduledAt }));
  if (flags.json) return console.log(JSON.stringify(item, null, 2));
  console.log(`✓ Scheduled for ${displayTime(item.scheduledAt)}.\nTo cancel: wa schedule cancel ${item.id}`);
}

module.exports = { cmdSchedule, parseSendTime };
