"use strict";

const qrcode = require("qrcode-terminal");
const { ensureDaemon, request, daemonUrl } = require("./lib/transport");
const { toJid, isGroupJid, shortJid } = require("../ipc/jid");
const { ROUTES } = require("../ipc/protocol");
const { pc, EMOJI, header, section, pair, table, delimiter } = require("./lib/theme");
const { cmdWebhook } = require("./webhook");
const { cmdTranscribe } = require("./transcribe");

async function getDaemon() {
  return ensureDaemon();
}

async function cmdLogin() {
  const { base, token } = await getDaemon();

  const res = await request(base, token, "GET", ROUTES.STATUS);
  if (res.ok && res.state === "ready") {
    console.log(`${EMOJI.ok} ${pc.green("Already linked and ready.")}`);
    return;
  }

  let initialQr = null;
  if (res.ok && res.qr) {
    initialQr = res.qr;
    console.log(`\n${pc.bold(pc.yellow("Scan this QR code with WhatsApp:"))}\n`);
    qrcode.generate(res.qr, { small: true });
  } else {
    process.stdout.write(pc.dim("Waiting for QR from daemon...\n"));
  }

  await streamLogin(base, token, initialQr);
}

function streamLogin(base, token, initialQr = null) {
  return new Promise((resolve, reject) => {
    let lastRenderedQr = initialQr;
    let loggedOutPrinted = false;
    const { get } = require("http");
    const url = new URL(ROUTES.LOGIN, base);
    const req = get(
      url,
      { headers: { "x-wa-token": token, "x-wa-session": process.env.WA_SESSION || "session" } },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error("login stream failed: HTTP " + res.statusCode));
          return;
        }
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          const parts = buf.split("\n\n");
          buf = parts.pop();
          for (const part of parts) {
            handleSSE(part);
          }
        });
        res.on("end", () => {
          if (buf) handleSSE(buf);
          resolve();
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);

    function handleSSE(block) {
      const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
      if (!dataLine) return;
      try {
        const data = JSON.parse(dataLine.slice(6));
        if (data.event === "state" && data.state === "ready") {
          console.log(`\n${EMOJI.ok} ${pc.green("Linked and ready.")}`);
          resolve();
        } else if (data.event === "qr" || (data.event === "state" && data.state === "linking")) {
          const qr = data.qr || (data.event === "qr" ? data.qr : null);
          if (qr && qr !== lastRenderedQr) {
            lastRenderedQr = qr;
            console.log(`\n${pc.bold(pc.yellow("Scan this QR code with WhatsApp:"))}\n`);
            qrcode.generate(qr, { small: true });
          }
        } else if (data.event === "logged_out") {
          if (!loggedOutPrinted) {
            loggedOutPrinted = true;
            console.log(`${EMOJI.fail} ${pc.red("Session logged out.")}`);
          }
        } else if (data.event === "auth_failure") {
          console.log(`${EMOJI.fail} ${pc.red("Authentication failed:")} ${data.message || ""}`);
        }
      } catch (_) {}
    }
  });
}

async function cmdStatus() {
  const { base, token } = await getDaemon();
  const res = await request(base, token, "GET", ROUTES.STATUS);
  if (!res.ok) {
    console.log(`${EMOJI.fail} ${pc.red("status: error")}`);
    return;
  }
  const { state, account, lastError } = res;
  const stateColor =
    state === "ready"
      ? pc.green
      : state === "connecting"
        ? pc.yellow
        : state === "logged_out"
          ? pc.red
          : pc.cyan;

  console.log(header("wa status"));
  console.log(pair("State", stateColor(state)));
  if (account) {
    console.log("");
    console.log(section("Account"));
    console.log(`  ${pair("number", pc.cyan(account.number))}`);
    if (account.pushname) console.log(`  ${pair("name", account.pushname)}`);
  }
  if (lastError) console.log(`\n${EMOJI.fail} ${pc.red("Last error:")} ${lastError}`);
  const d = require("../store/daemon").read();
  if (d) console.log(`\n${pc.dim("Daemon pid:")} ${pc.cyan(d.pid)} ${pc.dim("port:")} ${pc.cyan(d.port)}`);
}

async function cmdSend(argv) {
  const { base, token } = await getDaemon();
  let target = argv.positional[0];
  const message = argv.positional.slice(1).join(" ");
  if (!target || !message) {
    console.error("Usage: wa send <number|group|me> <message>");
    process.exit(2);
  }
  let jid;
  try {
    if (target === "me" || target === "self") {
      const status = await request(base, token, "GET", ROUTES.STATUS);
      if (!status.ok || status.state !== "ready" || !status.account || !status.account.number) {
        console.error(`${EMOJI.fail} ${pc.red("Cannot resolve self: daemon not ready or no account number.")}`);
        process.exit(1);
      }
      target = status.account.number;
    }
    jid = toJid(target);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const isGroup = isGroupJid(jid);

  const status = await request(base, token, "GET", ROUTES.STATUS);
  if (status.ok && status.state !== "ready") {
    console.error(`${EMOJI.fail} ${pc.red("Daemon is not ready.")} Run \`wa status\` to check.`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.arrow} ${pc.dim("Sending")} ${pc.bold(isGroup ? pc.yellow("group") : pc.cyan("contact"))} ${pc.bold(shortJid(jid))}...\n`);
  const res = await request(base, token, "POST", ROUTES.SEND, { to: jid, message });
  if (res.ok) {
    console.log(`${EMOJI.ok} ${pc.green("Sent.")} ${pc.dim("messageId:")} ${pc.cyan(res.messageId || "(unknown)")}`);
  } else {
    console.error(`${EMOJI.fail} ${pc.red("Failed:")} ${res.error && res.error.message}`);
    if (res.error && res.error.code === "NOT_READY") {
      console.error(`  ${pc.dim("Try:")} wa status`);
      console.error(`  ${pc.dim("The daemon may still be syncing, or the login session expired.")}`);
    }
    process.exit(1);
  }
}

async function cmdSendImage(argv) {
  const { base, token } = await getDaemon();
  let target = argv.positional[0];
  const filePath = argv.positional[1];
  const caption = argv.flags.caption || argv.flags.c || argv.positional.slice(2).join(" ");

  if (!target || !filePath) {
    console.error("Usage: wa send-image <number|group|me> <filePath> [caption]");
    process.exit(2);
  }

  const { validateFile } = require("../media");
  let valid;
  try {
    valid = validateFile(filePath, { isImage: true });
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(2);
  }

  let jid;
  try {
    if (target === "me" || target === "self") {
      const status = await request(base, token, "GET", ROUTES.STATUS);
      if (!status.ok || status.state !== "ready" || !status.account || !status.account.number) {
        console.error(`${EMOJI.fail} ${pc.red("Cannot resolve self: daemon not ready or no account number.")}`);
        process.exit(1);
      }
      target = status.account.number;
    }
    jid = toJid(target);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const isGroup = isGroupJid(jid);
  const status = await request(base, token, "GET", ROUTES.STATUS);
  if (status.ok && status.state !== "ready") {
    console.error(`${EMOJI.fail} ${pc.red("Daemon is not ready.")} Run \`wa status\` to check.`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.arrow} ${pc.dim("Sending image to")} ${pc.bold(isGroup ? pc.yellow("group") : pc.cyan("contact"))} ${pc.bold(shortJid(jid))} (${pc.dim(valid.filename)})...\n`);
  const res = await request(base, token, "POST", ROUTES.SEND_MEDIA, {
    to: jid,
    filePath: valid.resolvedPath,
    caption: caption || undefined,
    isImage: true,
    sendMediaAsDocument: false,
  });

  if (res.ok) {
    console.log(`${EMOJI.ok} ${pc.green("Sent.")} ${pc.dim("messageId:")} ${pc.cyan(res.messageId || "(unknown)")}`);
  } else {
    console.error(`${EMOJI.fail} ${pc.red("Failed:")} ${res.error && res.error.message}`);
    process.exit(1);
  }
}

async function cmdSendFile(argv) {
  const { base, token } = await getDaemon();
  let target = argv.positional[0];
  const filePath = argv.positional[1];
  const caption = argv.flags.caption || argv.flags.c || argv.positional.slice(2).join(" ");
  const customName = argv.flags.name || argv.flags.filename;

  if (!target || !filePath) {
    console.error("Usage: wa send-file <number|group|me> <filePath> [caption] [--name <filename>]");
    process.exit(2);
  }

  const { validateFile } = require("../media");
  let valid;
  try {
    valid = validateFile(filePath, { isDocument: true, filename: customName });
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(2);
  }

  let jid;
  try {
    if (target === "me" || target === "self") {
      const status = await request(base, token, "GET", ROUTES.STATUS);
      if (!status.ok || status.state !== "ready" || !status.account || !status.account.number) {
        console.error(`${EMOJI.fail} ${pc.red("Cannot resolve self: daemon not ready or no account number.")}`);
        process.exit(1);
      }
      target = status.account.number;
    }
    jid = toJid(target);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const isGroup = isGroupJid(jid);
  const status = await request(base, token, "GET", ROUTES.STATUS);
  if (status.ok && status.state !== "ready") {
    console.error(`${EMOJI.fail} ${pc.red("Daemon is not ready.")} Run \`wa status\` to check.`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.arrow} ${pc.dim("Sending document to")} ${pc.bold(isGroup ? pc.yellow("group") : pc.cyan("contact"))} ${pc.bold(shortJid(jid))} (${pc.dim(valid.filename)})...\n`);
  const res = await request(base, token, "POST", ROUTES.SEND_MEDIA, {
    to: jid,
    filePath: valid.resolvedPath,
    filename: valid.filename,
    caption: caption || undefined,
    isImage: false,
    sendMediaAsDocument: true,
  });

  if (res.ok) {
    console.log(`${EMOJI.ok} ${pc.green("Sent.")} ${pc.dim("messageId:")} ${pc.cyan(res.messageId || "(unknown)")}`);
  } else {
    console.error(`${EMOJI.fail} ${pc.red("Failed:")} ${res.error && res.error.message}`);
    process.exit(1);
  }
}

async function cmdChats(argv) {
  const { base, token } = await getDaemon();
  const limit = argv.flags.limit || "50";
  const res = await request(base, token, "GET", ROUTES.CHATS, null, {
    query: { limit },
  });
  const chats = (res.ok && res.chats) || [];
  if (chats.length === 0) {
    console.log(`${pc.dim("No chats.")}`);
    return;
  }
  console.log(header(`chats (${chats.length})`));
  const rows = chats.map((c) => [
    pc.cyan(c.id ? shortJid(c.id) : "?"),
    c.name || c.id || "",
    c.isGroup ? pc.yellow("group") : pc.dim("dm"),
  ]);
  console.log(table(rows) + "\n");
}

async function cmdContacts(argv) {
  const { base, token } = await getDaemon();
  const name = argv.flags.name || "";
  const res = await request(base, token, "GET", ROUTES.CONTACTS, null, {
    query: name ? { name } : {},
  });
  const contacts = (res.ok && res.contacts) || [];
  if (contacts.length === 0) {
    console.log(`${pc.dim("No contacts.")}`);
    return;
  }
  console.log(header(`contacts (${contacts.length})` + (name ? ` matching "${name}"` : "")));
  const rows = contacts.map((c) => [pc.cyan(c.number || "?"), c.name || pc.dim("—")]);
  console.log(table(rows) + "\n");
}

async function cmdHistory(argv) {
  if (argv && (argv.flags.follow || argv.flags.f || argv.flags.live)) {
    return cmdChat(argv);
  }
  const { base, token } = await getDaemon();
  const target = argv.positional[0];
  if (!target) {
    console.error(`${pc.red("Usage:")} wa history <contact|group>`);
    process.exit(2);
  }
  let jid;
  try {
    jid = toJid(target);
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(2);
  }
  const limit = argv.flags.limit || "50";
  const res = await request(base, token, "GET", ROUTES.HISTORY, null, {
    query: { chatId: jid, limit },
  });
  const messages = (res.ok && res.messages) || [];
  if (messages.length === 0) {
    console.log(`${pc.dim("No messages.")}`);
    return;
  }
  console.log(header(`history · ${shortJid(jid)} (last ${messages.length})`));
  const rows = messages.map((m) => {
    const d = m.timestamp ? new Date(m.timestamp * 1000).toLocaleString() : "";
    const who = m.from === "me" ? pc.green("me") : pc.cyan(shortJid(m.from) || "?");
    return [pc.dim(d), who, pc.bold(m.body || "")];
  });
  console.log(table(rows) + "\n");
}

async function cmdReceive(argv) {
  if (argv && argv.positional && argv.positional.length > 0) {
    return cmdChat(argv);
  }
  const { base, token } = await getDaemon();
  const oneShot = process.argv.includes("--once");
  process.stdout.write(`${pc.bold(pc.magenta("●"))} ${pc.dim("Watching for incoming messages...")} ${pc.dim("Ctrl-C to stop")}\n`);
  await new Promise((resolve) => {
    const { get } = require("http");
    const url = new URL(ROUTES.RECEIVE, base);
    const req = get(url, { headers: { "x-wa-token": token, "x-wa-session": process.env.WA_SESSION || "session" } }, (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk;
        const parts = buf.split("\n\n");
        buf = parts.pop();
        for (const part of parts) {
          const line = part.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            const data = JSON.parse(line.slice(6));
            if (data.event === "message") {
              const from = data.from || "?";
              const body = data.body || "";
              const d = data.timestamp ? new Date(data.timestamp * 1000).toLocaleString() : "";
              console.log(`${pc.dim(d)}  ${pc.cyan(shortJid(from))}: ${pc.bold(body)}`);
            }
          } catch (_) {}
        }
      });
      res.on("end", resolve);
    });
    req.on("error", resolve);
  });
}

async function cmdLogout() {
  const { base, token } = await getDaemon();
  await request(base, token, "POST", ROUTES.LOGOUT);
  console.log(`${EMOJI.y} ${pc.green("Logged out.")}`);
}

async function cmdDaemon(parsed) {
  const flags = (parsed && parsed.flags) || {};
  // `wa daemon` with no flags keeps its old meaning: show daemon state.
  // With --host/--port/--tls-cert/--tls-key/--foreground/--detach/--queue (or
  // `wa daemon start`) it starts the daemon in the foreground instead.
  const wantsStart =
    (parsed && parsed.positional && parsed.positional[0] === "start") ||
    flags.start ||
    flags.host ||
    flags.port ||
    flags["tls-cert"] ||
    flags["tls-key"] ||
    flags.foreground ||
    flags.detach ||
    flags.queue;
  if (wantsStart) {
    const argv = [];
    if (flags.host) argv.push("--host", String(flags.host));
    if (flags.port) argv.push("--port", String(flags.port));
    // Phase 5 — start the daemon for a named session.
    if (flags.session) argv.push("--session", String(flags.session));
    if (flags["tls-cert"]) argv.push("--tls-cert", String(flags["tls-cert"]));
    if (flags["tls-key"]) argv.push("--tls-key", String(flags["tls-key"]));
    if (flags.foreground) argv.push("--foreground");
    if (flags.detach) argv.push("--detach");
    // Phase 3 — send queue flags are forwarded to the daemon entry point.
    if (flags.queue) argv.push("--queue");
    if (flags["send-delay-ms"]) argv.push("--send-delay-ms", String(flags["send-delay-ms"]));
    if (flags["send-jitter-ms"]) argv.push("--send-jitter-ms", String(flags["send-jitter-ms"]));
    if (flags["per-contact-cooldown-ms"]) argv.push("--per-contact-cooldown-ms", String(flags["per-contact-cooldown-ms"]));
    if (flags["daily-cap"]) argv.push("--daily-cap", String(flags["daily-cap"]));
    const { main } = require("../daemon");
    await main(argv);
    return;
  }
  const { base, token } = await getDaemon();
  const res = await request(base, token, "GET", ROUTES.STATUS);
  const stateColor =
    res.ok ? pc.green : res.state === "connecting" ? pc.yellow : pc.red;
  console.log(pair("Daemon state", stateColor(res.ok ? res.state : "unknown")));
}

// API key management: `wa token show` / `wa token rotate`.
// The key is the daemon's x-wa-token. WA_API_KEY, when set in the
// environment, always wins over the stored key.
async function cmdToken(parsed) {
  const { getOrCreateToken, getStoredToken, rotateStoredToken } = require("../ipc/token");
  const daemonStore = require("../store/daemon");
  const sub = parsed && parsed.positional ? parsed.positional[0] : undefined;

  if (sub === "show") {
    const envKey = process.env.WA_API_KEY || null;
    const stored = getStoredToken();
    const token = envKey || stored || getOrCreateToken();
    const d = daemonStore.read();
    const scheme = d && d.tls ? "https" : process.env.WA_TLS_CERT ? "https" : "http";
    const host = (d && d.host) || process.env.WA_HOST || "127.0.0.1";
    const port = (d && d.port) || process.env.WA_PORT || "47310";
    console.log(pair("API key", token));
    console.log(pair("Base URL", `${scheme}://${host}:${port}`));
    if (envKey) console.log(pc.dim("Key comes from WA_API_KEY in the environment."));
    else if (!d) console.log(pc.dim("Daemon is not running; start it to get a stable base URL."));
    console.log(pc.yellow("Keep this key secret. Anyone with it can send WhatsApp messages as this account."));
    return;
  }

  if (sub === "rotate") {
    const token = rotateStoredToken();
    console.log(pair("New API key", token));
    console.log("Restart the daemon for the new key to take effect: wa stop && wa daemon start");
    if (process.env.WA_API_KEY) {
      console.log(
        pc.yellow(
          "Warning: WA_API_KEY is set in the environment and overrides the stored key. " +
            "Unset it for the rotated key to take effect."
        )
      );
    }
    console.log(pc.yellow("The old key stops working after the restart. Print this key once and store it safely."));
    return;
  }

  console.log("Usage: wa token <show|rotate>");
  console.log("  show    Print the current API key and the daemon base URL");
  console.log("  rotate  Generate a new API key (restart the daemon to apply it)");
  process.exit(2);
}

async function cmdKeys(parsed) {
  const { ApiKeyStore, SCOPES } = require("../daemon/api-keys");
  const store = new ApiKeyStore();
  const sub = parsed && parsed.positional ? parsed.positional[0] : undefined;
  const flags = (parsed && parsed.flags) || {};

  if (sub === "create") {
    const name = flags.name || flags.n;
    const scope = flags.scope || flags.s;
    if (!name || !scope) {
      console.error("Usage: wa keys create --name <name> --scope read|send|admin [--session <name>]");
      process.exit(2);
    }
    // Phase 5: a key created while operating on a named session is bound
    // to that session (recorded in the key, enforced by the daemon); a
    // key for the default session stays unbound, as before.
    const { resolveSessionName, DEFAULT_SESSION } = require("../config/sessions");
    let session = null;
    try {
      const active = resolveSessionName({ flags, env: process.env });
      if (active !== DEFAULT_SESSION) session = active;
    } catch (err) {
      console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
      process.exit(2);
    }
    try {
      const { key, plaintext } = store.create({ name, scope, session });
      console.log(pair("API key", plaintext));
      console.log(pair("Key id", key.id));
      console.log(pair("Name", key.name));
      console.log(pair("Scope", key.scope));
      if (key.session) console.log(pair("Session", key.session));
      console.log(
        pc.yellow(
          "This key is shown ONCE — it is stored only as a hash and cannot be retrieved again. " +
            "Copy it now and store it safely."
        )
      );
      console.log(pc.dim("The old key (if any) is unaffected; revoke this one with: wa keys revoke " + key.id));
    } catch (err) {
      console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
      process.exit(1);
    }
    return;
  }

  if (sub === "list") {
    const keys = store.list();
    if (keys.length === 0) {
      console.log(pc.dim("No scoped API keys. The default key (WA_API_KEY / stored daemon token) is still the admin key."));
      console.log(pc.dim("Create one with: wa keys create --name <name> --scope read|send|admin"));
      return;
    }
    console.log(header(`api keys (${keys.length})`));
    const rows = keys.map((k) => [
      pc.cyan(k.id),
      k.name,
      k.scope === "admin" ? pc.red(k.scope) : k.scope === "send" ? pc.yellow(k.scope) : pc.green(k.scope),
      // Phase 5: session binding, or — when unbound.
      k.session ? pc.cyan(k.session) : pc.dim("—"),
      k.createdAt ? k.createdAt.slice(0, 10) : pc.dim("—"),
      k.lastUsedAt ? k.lastUsedAt.slice(0, 19).replace("T", " ") : pc.dim("never"),
      k.revoked ? pc.red("revoked") : pc.dim("active"),
    ]);
    console.log(table(rows) + "\n");
    console.log(pc.dim("Key values are never shown here — a key is printed only once, at creation or rotation."));
    return;
  }

  if (sub === "revoke") {
    const id = parsed.positional[1];
    if (!id) {
      console.error("Usage: wa keys revoke <id>");
      process.exit(2);
    }
    const key = store.revoke(id);
    if (!key) {
      console.error(`${EMOJI.fail} ${pc.red(`No API key with id "${id}".`)}`);
      process.exit(1);
    }
    console.log(`${EMOJI.ok} ${pc.green("Revoked key")} ${pc.cyan(key.id)} (${key.name}, ${key.scope}). It stops working immediately.`);
    return;
  }

  if (sub === "rotate") {
    const id = parsed.positional[1];
    if (!id) {
      console.error("Usage: wa keys rotate <id>");
      process.exit(2);
    }
    try {
      const { key, plaintext } = store.rotate(id);
      console.log(pair("New API key", plaintext));
      console.log(pair("Key id", key.id));
      console.log(pair("Name", key.name));
      console.log(pair("Scope", key.scope));
      console.log(pc.yellow("The old key stops working immediately — no restart needed. This is the only time the new key is shown."));
    } catch (err) {
      console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
      process.exit(1);
    }
    return;
  }

  console.log("Usage: wa keys <create|list|revoke|rotate>");
  console.log("  create --name <name> --scope read|send|admin [--session <name>]  Create a scoped key (printed once)");
  console.log("  list                                            List keys (never shows key values)");
  console.log("  revoke <id>                                     Revoke a key immediately");
  console.log("  rotate <id>                                     Replace a key (old one stops working at once)");
  process.exit(2);
}

// Phase 5 — session management: `wa sessions list|stop|remove`.
// Each session is one WhatsApp number with its own daemon, auth dir and
// data dir; the default session is `session`.
async function cmdSessions(parsed) {
  const { listSessions, stopSession, removeSession, isValidSessionName } =
    require("../config/sessions");
  const sub = (parsed && parsed.positional && parsed.positional[0]) || "list";
  const flags = (parsed && parsed.flags) || {};

  if (sub === "list") {
    const rows = await listSessions();
    if (rows.length === 0) {
      console.log(pc.dim("No sessions."));
      return;
    }
    console.log(header(`sessions (${rows.length})`));
    const tableRows = rows.map((s) => [
      pc.cyan(s.name),
      s.state === "ready"
        ? pc.green(s.state)
        : s.state === "stopped"
          ? pc.dim(s.state)
          : pc.yellow(s.state),
      s.number ? pc.cyan(s.number) : pc.dim("—"),
      s.port !== null && s.port !== undefined ? String(s.port) : pc.dim("—"),
      s.startedAt ? s.startedAt.slice(0, 19).replace("T", " ") : pc.dim("—"),
    ]);
    console.log(table(tableRows) + "\n");
    console.log(pc.dim("Start a second session beside the default with: wa daemon --session <name> --host 127.0.0.1 --port 47312"));
    console.log(pc.dim("Link a number with: wa login --session <name>"));
    return;
  }

  if (sub === "stop") {
    const name = parsed.positional[1];
    if (!name) {
      console.error("Usage: wa sessions stop <name>");
      process.exit(2);
    }
    if (!isValidSessionName(name)) {
      console.error(`${EMOJI.fail} ${pc.red(`Invalid session name "${name}".`)}`);
      process.exit(2);
    }
    const result = await stopSession(name);
    if (!result.ok) {
      console.error(`${EMOJI.fail} ${pc.red(result.error)}`);
      process.exit(1);
    }
    if (result.stopped) {
      console.log(`${EMOJI.ok} ${pc.green("Stopped session")} ${pc.cyan(name)} ${pc.dim(`(daemon pid ${result.pid})`)}.`);
    } else {
      console.log(`${pc.dim(`Session "${name}" was not running. ${result.note || ""}`)}`);
    }
    return;
  }

  if (sub === "remove") {
    const name = parsed.positional[1];
    if (!name) {
      console.error("Usage: wa sessions remove <name> --confirm");
      process.exit(2);
    }
    if (!isValidSessionName(name)) {
      console.error(`${EMOJI.fail} ${pc.red(`Invalid session name "${name}".`)}`);
      process.exit(2);
    }
    const confirm = Boolean(flags.confirm);
    const result = removeSession(name, { confirm });
    if (result.needsConfirm) {
      console.log(`${pc.bold(pc.yellow("This will permanently delete session"))} ${pc.bold(pc.cyan(name))} ${pc.bold(pc.yellow(":"))}`);
      if (result.wouldDelete.length === 0) {
        console.log(`  ${pc.dim("(nothing on disk for this session)")}`);
      } else {
        for (const p of result.wouldDelete) console.log(`  ${pc.red("—")} ${p}`);
      }
      console.log(`\n${pc.dim("The session must be logged out first. To confirm, re-run with:")}`);
      console.log(`  wa sessions remove ${name} --confirm`);
      process.exit(1);
    }
    if (!result.ok) {
      console.error(`${EMOJI.fail} ${pc.red(result.error)}`);
      if (result.deleted && result.deleted.length > 0) {
        console.log(`${pc.dim("Deleted before the failure:")}`);
        for (const p of result.deleted) console.log(`  ${pc.dim(p)}`);
      }
      process.exit(1);
    }
    console.log(`${EMOJI.ok} ${pc.green("Removed session")} ${pc.cyan(name)}${pc.green(". Deleted:")}`);
    for (const p of result.deleted) console.log(`  ${pc.dim(p)}`);
    return;
  }

  console.log("Usage: wa sessions <list|stop|remove>");
  console.log("  list                List sessions (name, state, number, port, startedAt)");
  console.log("  stop <name>         Stop a session's daemon");
  console.log("  remove <name> --confirm  Delete a logged-out session's auth, cache and data dirs");
  process.exit(2);
}

async function cmdTui() {
  const { runTui } = require("../tui");
  await runTui();
}

async function cmdMcp() {
  const { startMcpServer } = require("../mcp");
  await startMcpServer();
}

async function cmdChat(argv) {
  const { base, token } = await getDaemon();
  let target = argv.positional[0];
  if (!target) {
    target = "923266900001";
  }
  let jid;
  try {
    jid = toJid(target);
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(2);
  }

  const matchJids = new Set([
    target,
    shortJid(target),
    jid,
    shortJid(jid),
  ]);
  const targetDigits = String(target).replace(/[^\d]/g, "");

  let contactName = "";
  try {
    const contactsRes = await request(base, token, "GET", ROUTES.CONTACTS);
    const contacts = (contactsRes.ok && contactsRes.contacts) || [];
    for (const c of contacts) {
      const cNumber = c.number ? String(c.number).replace(/[^\d]/g, "") : "";
      const cShort = shortJid(c.id);
      const isMatch =
        (cNumber && targetDigits && cNumber === targetDigits) ||
        cShort === target ||
        c.id === target ||
        c.id === jid;

      if (isMatch) {
        if (c.name && !contactName) contactName = c.name;
        if (c.id) {
          matchJids.add(c.id);
          matchJids.add(shortJid(c.id));
        }
        if (c.number) {
          matchJids.add(c.number);
          matchJids.add(`${c.number}@c.us`);
        }
      }
    }
  } catch (_) {}

  const seenIds = new Set();
  const displayTarget = contactName ? `${contactName} (${shortJid(jid)})` : shortJid(jid);
  process.stdout.write(
    `${pc.bold(pc.magenta("●"))} ${pc.dim(`Watching live chat for ${pc.bold(displayTarget)} (incoming & outgoing)...`)} ${pc.dim("Ctrl-C to stop")}\n`
  );

  await new Promise((resolve) => {
    const { get } = require("http");
    const url = new URL(ROUTES.RECEIVE, base);
    const req = get(url, { headers: { "x-wa-token": token } }, (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk;
        const parts = buf.split("\n\n");
        buf = parts.pop();
        for (const part of parts) {
          const line = part.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            const data = JSON.parse(line.slice(6));
            if (data.event === "message") {
              const dataChatId = data.chatId || "";
              const dataChatShort = dataChatId ? shortJid(dataChatId) : "";
              const dataFrom = data.from || "";
              const dataFromShort = dataFrom ? shortJid(dataFrom) : "";
              const dataTo = data.to || "";
              const dataToShort = dataTo ? shortJid(dataTo) : "";

              const matchesChat =
                (dataChatId && (matchJids.has(dataChatId) || matchJids.has(dataChatShort))) ||
                (dataFrom && (matchJids.has(dataFrom) || matchJids.has(dataFromShort))) ||
                (dataTo && (matchJids.has(dataTo) || matchJids.has(dataToShort)));

              if (!matchesChat) continue;

              if (data.id && seenIds.has(data.id)) continue;
              if (data.id) seenIds.add(data.id);

              const isMe = data.fromMe || data.from === "me";
              const d = data.timestamp ? new Date(data.timestamp * 1000).toLocaleString() : "";
              const who = isMe ? pc.green("me") : pc.cyan(contactName || shortJid(data.author || data.from) || "?");
              console.log(`${pc.dim(d)}  ${who}: ${pc.bold(data.body || "")}`);
            }
          } catch (_) {}
        }
      });
      res.on("end", resolve);
    });
    req.on("error", resolve);
  });
}

async function cmdReconnect() {
  const { base, token } = await getDaemon();
  process.stdout.write(`${pc.cyan("⟳")} Reconnecting WhatsApp session…\n`);
  try {
    const res = await request(base, token, "POST", ROUTES.RECONNECT);
    if (res.ok) {
      console.log(`${EMOJI.ok} Reconnected successfully. State: ${pc.green(res.state || "ready")}`);
    } else {
      console.error(`${EMOJI.fail} Reconnect failed: ${pc.red(res.error?.message || "Unknown error")}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`${EMOJI.fail} Reconnect request failed: ${pc.red(err.message)}`);
    process.exit(1);
  }
}

async function cmdStop() {
  const daemonStore = require("../store/daemon");
  const existing = daemonStore.read();
  if (!existing || !existing.pid) {
    console.log(`${pc.dim("WhatsApp daemon is not running.")}`);
    return;
  }
  let alive = false;
  try {
    process.kill(existing.pid, 0);
    alive = true;
  } catch (_) {}

  if (alive) {
    try {
      process.kill(existing.pid, "SIGTERM");
      console.log(`${EMOJI.ok} Sent stop signal to WhatsApp daemon (pid ${existing.pid}).`);
    } catch (err) {
      console.error(`${EMOJI.fail} Failed to stop daemon: ${err.message}`);
    }
  } else {
    console.log(`${pc.dim("WhatsApp daemon was not running.")}`);
  }
  daemonStore.remove();
}

async function cmdRestart() {
  const daemonState = require("../store/daemon").read();
  const session = process.env.WA_SESSION || daemonState?.session || "session";
  if (session !== "session" && !daemonState?.port && !process.env.WA_PORT) {
    console.error(`${EMOJI.fail} Cannot restart named session ${session}: its original port is unknown. Start it with --port <port>.`);
    return;
  }
  await cmdStop();
  await new Promise((r) => setTimeout(r, 1000));
  const { spawnDetached, restartDaemonArgs } = require("../daemon");
  spawnDetached(restartDaemonArgs(daemonState, session));
  console.log(`${EMOJI.ok} Restarted WhatsApp daemon.`);
}

async function cmdTray(argv) {
  const { startTrayManager, stopTrayManager, getTrayStatus } = require("../tray");
  if (argv && argv.flags && argv.flags.stop) {
    const res = stopTrayManager();
    if (res.stopped) {
      console.log(`${EMOJI.ok} WhatsApp tray manager stopped (pid ${res.pid}).`);
    } else {
      console.log(`${pc.dim("WhatsApp tray manager is not running.")}`);
    }
    return;
  }

  if (argv && argv.flags && argv.flags.status) {
    const status = getTrayStatus();
    if (status.running) {
      console.log(`${EMOJI.ok} WhatsApp tray manager is running (pid ${status.pid}).`);
    } else {
      console.log(`${pc.dim("WhatsApp tray manager is not running.")}`);
    }
    return;
  }

  const foreground = Boolean(argv && argv.flags && (argv.flags.foreground || argv.flags.f));
  const res = startTrayManager({ foreground });
  if (res.alreadyRunning) {
    console.log(`${EMOJI.ok} WhatsApp tray manager is already running (pid ${res.pid}).`);
  } else if (res.detached) {
    console.log(`${EMOJI.ok} WhatsApp tray manager started in background (pid ${res.pid}).`);
  }
}

async function cmdAutostart(argv) {
  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  const { execSync } = require("child_process");
  const { saveSettings, loadSettings } = require("../config/settings");
  const { paths } = require("../config/paths");

  const action = ((argv && argv.positional && argv.positional[0]) || "status").toLowerCase();

  if (process.platform === "win32") {
    // systemd does not exist on Windows; never write unit files there.
    console.log(`${EMOJI.warn} WhatsApp autostart is not set up automatically on Windows.`);
    console.log("  To start the daemon at logon, put this file in your Startup");
    console.log("  folder (Win+R, shell:startup) or run it from Task Scheduler");
    console.log("  at logon. It keeps the daemon on port 47310:");
    console.log(`    ${path.join(paths.root, "scripts", "start-daemon.bat")}`);
    return;
  }

  const systemdUserDir = path.join(os.homedir(), ".config", "systemd", "user");
  const trayServiceDest = path.join(systemdUserDir, "whatsapp-tray.service");
  const daemonServiceDest = path.join(systemdUserDir, "whatsapp-daemon.service");
  const trayServiceSrc = path.join(paths.root, "systemd", "whatsapp-tray.service");
  const daemonServiceSrc = path.join(paths.root, "systemd", "whatsapp-daemon.service");

  if (action === "enable") {
    fs.mkdirSync(systemdUserDir, { recursive: true });
    const daemonUnit = `[Unit]
Description=WhatsApp CLI Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${paths.root}
ExecStart=${process.execPath} ${path.join(paths.root, "src/daemon/index.js")} --foreground
Restart=on-failure
RestartSec=5s
Environment=NODE_ENV=production
Environment=WA_HOST=127.0.0.1
Environment=WA_PORT=47310

[Install]
WantedBy=default.target
`;
    const trayUnit = `[Unit]
Description=WhatsApp CLI System Tray Manager
After=graphical-session.target
PartOf=graphical-session.target

[Service]
Type=simple
WorkingDirectory=${paths.root}
ExecStart=/usr/bin/python3 ${path.join(paths.root, "src/tray/manager.py")}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=graphical-session.target
`;
    fs.writeFileSync(trayServiceDest, trayUnit, "utf8");
    fs.writeFileSync(daemonServiceDest, daemonUnit, "utf8");
    try {
      execSync("systemctl --user daemon-reload", { stdio: "ignore" });
      execSync("systemctl --user enable whatsapp-tray.service", { stdio: "ignore" });
      execSync("systemctl --user enable whatsapp-daemon.service", { stdio: "ignore" });
      saveSettings({ launchTrayOnLogin: true });
      console.log(`${EMOJI.ok} Enabled WhatsApp autostart services (systemd user unit).`);
    } catch (err) {
      console.error(`${EMOJI.fail} Failed to enable systemd autostart: ${err.message}`);
      process.exit(1);
    }
  } else if (action === "disable") {
    try {
      execSync("systemctl --user disable whatsapp-tray.service", { stdio: "ignore" });
      execSync("systemctl --user disable whatsapp-daemon.service", { stdio: "ignore" });
      if (fs.existsSync(trayServiceDest)) fs.unlinkSync(trayServiceDest);
      if (fs.existsSync(daemonServiceDest)) fs.unlinkSync(daemonServiceDest);
      execSync("systemctl --user daemon-reload", { stdio: "ignore" });
      saveSettings({ launchTrayOnLogin: false });
      console.log(`${EMOJI.ok} Disabled WhatsApp autostart services.`);
    } catch (err) {
      console.error(`${EMOJI.fail} Failed to disable systemd autostart: ${err.message}`);
      process.exit(1);
    }
  } else {
    // status
    const settings = loadSettings();
    let trayEnabled = false;
    let daemonEnabled = false;
    try {
      const out = execSync("systemctl --user is-enabled whatsapp-tray.service 2>/dev/null", { encoding: "utf8" }).trim();
      trayEnabled = out === "enabled";
    } catch (_) {}
    try {
      const out = execSync("systemctl --user is-enabled whatsapp-daemon.service 2>/dev/null", { encoding: "utf8" }).trim();
      daemonEnabled = out === "enabled";
    } catch (_) {}

    console.log(`${pc.bold("WhatsApp Autostart Status:")}`);
    console.log(`  Tray manager autostart: ${trayEnabled ? pc.green("enabled") : pc.dim("disabled")}`);
    console.log(`  Daemon autostart:       ${daemonEnabled ? pc.green("enabled") : pc.dim("disabled")}`);
    console.log(`  Config launchTrayOnLogin: ${settings.launchTrayOnLogin ? pc.green("true") : pc.dim("false")}`);
  }
}

async function cmdMediaStats(argv) {
  let stats;
  try {
    const { base, token } = await getDaemon();
    const res = await request(base, token, "GET", ROUTES.MEDIA_STATS);
    if (res.ok && res.stats) {
      stats = res.stats;
    }
  } catch (_) {}

  if (!stats) {
    const { getMediaStorageStats } = require("../media/store");
    stats = getMediaStorageStats();
  }

  console.log(`${pc.bold("───────────────")}`);
  console.log(`${pc.bold("Media Storage Statistics")}`);
  console.log(`${pc.bold("───────────────")}`);
  console.log(`Directory:     ${pc.cyan(stats.mediaDir)}`);
  console.log(`Total Files:   ${pc.bold(stats.totalFiles)} (${pc.green(stats.totalFormatted)})`);
  if (stats.pinnedFiles > 0) {
    console.log(`Pinned Files:  ${pc.yellow(stats.pinnedFiles)} (${pc.yellow(stats.pinnedFormatted)})`);
  }

  console.log(`\n${pc.bold("▸ Breakdown by Category:")}`);
  console.log(`  Images:    ${String(stats.categories.images.count).padStart(3)} files  (${stats.categories.images.formatted})`);
  console.log(`  Documents: ${String(stats.categories.documents.count).padStart(3)} files  (${stats.categories.documents.formatted})`);
  console.log(`  Audio:     ${String(stats.categories.audio.count).padStart(3)} files  (${stats.categories.audio.formatted})`);
  console.log(`  Videos:    ${String(stats.categories.videos.count).padStart(3)} files  (${stats.categories.videos.formatted})`);
  if (stats.categories.other.count > 0) {
    console.log(`  Other:     ${String(stats.categories.other.count).padStart(3)} files  (${stats.categories.other.formatted})`);
  }

  console.log(`\n${pc.bold("▸ File Age:")}`);
  if (stats.newestFile) {
    console.log(`  Newest:    ${stats.newestFile.filename} (${stats.newestFile.ageDays} days ago, ${stats.newestFile.formatted})`);
  } else {
    console.log(`  Newest:    ${pc.dim("none")}`);
  }
  if (stats.oldestFile) {
    console.log(`  Oldest:    ${stats.oldestFile.filename} (${stats.oldestFile.ageDays} days ago, ${stats.oldestFile.formatted})`);
  } else {
    console.log(`  Oldest:    ${pc.dim("none")}`);
  }

  console.log(`\n${pc.bold("▸ Cache & Integrity:")}`);
  console.log(`  Index Entries: ${stats.cache.totalEntries}`);
  console.log(`  Verified Disk: ${stats.cache.verifiedFiles}`);
  if (stats.cache.missingFiles > 0) {
    console.log(`  Missing:       ${pc.yellow(stats.cache.missingFiles)}`);
  }
  if (stats.cache.corruptedFiles > 0) {
    console.log(`  Corrupted:     ${pc.red(stats.cache.corruptedFiles)}`);
  }
}

async function cmdMediaClean(argv) {
  const flags = argv.flags || {};
  const olderThanDays = flags["older-than"] ? parseInt(flags["older-than"], 10) : undefined;
  const maxStorageMb = flags["max-size"] ? parseInt(flags["max-size"], 10) : undefined;
  const isApply = Boolean(flags.apply || flags.force);
  const dryRun = isApply ? false : flags["dry-run"] !== false;

  let cleanResult;
  try {
    const { base, token } = await getDaemon();
    const res = await request(base, token, "POST", ROUTES.MEDIA_CLEAN, {
      olderThanDays,
      maxStorageMb,
      dryRun,
      apply: isApply,
    });
    if (res.ok && res.result) {
      cleanResult = res.result;
    }
  } catch (_) {}

  if (!cleanResult) {
    const { cleanMediaStorage } = require("../media/store");
    cleanResult = cleanMediaStorage({
      olderThanDays,
      maxStorageMb,
      dryRun,
      apply: isApply,
    });
  }

  console.log(`${pc.bold("───────────────")}`);
  console.log(`${pc.bold("Media Retention & Cleanup")}`);
  console.log(`${pc.bold("───────────────")}`);

  if (cleanResult.dryRun) {
    console.log(`${pc.yellow("[DRY RUN]")} ${pc.dim("No files were deleted. Pass --apply to execute deletion.")}`);
  } else {
    console.log(`${pc.green("✓ [CLEANUP APPLIED]")} Files were deleted from disk and index updated.`);
  }

  console.log(`Eligible files: ${pc.bold(cleanResult.deletedCount)} (${cleanResult.deletedFormatted})`);
  console.log(`Remaining disk: ${pc.bold(cleanResult.remainingFiles)} files (${cleanResult.remainingFormatted})`);
  if (cleanResult.skippedPinnedCount > 0) {
    console.log(`Pinned (exempt): ${pc.yellow(cleanResult.skippedPinnedCount)} files protected`);
  }

  if (cleanResult.files && cleanResult.files.length > 0) {
    console.log(`\n${pc.bold(cleanResult.dryRun ? "Files to be pruned:" : "Pruned files:")}`);
    for (const f of cleanResult.files.slice(0, 10)) {
      console.log(`  • ${f.filename} (${f.formatted}, ${f.ageDays} days old)`);
    }
    if (cleanResult.files.length > 10) {
      console.log(`  ${pc.dim(`... and ${cleanResult.files.length - 10} more files`)}`);
    }
  } else {
    console.log(`\n${pc.dim("No media files match the cleanup criteria.")}`);
  }
}

async function cmdSearch(argv) {
  const query = argv.positional.join(" ") || argv.flags.query || argv.flags.q || "";
  const scope = argv.flags.scope || "all";
  const chat = argv.flags.chat || argv.flags.to || argv.flags.c || null;
  const sender = argv.flags.sender || argv.flags.s || null;
  const type = argv.flags.type || argv.flags.t || "all";
  const since = argv.flags.since || null;
  const until = argv.flags.until || null;
  const limit = argv.flags.limit || argv.flags.n || argv.flags.l || "20";
  const offset = argv.flags.offset || "0";

  let searchRes = null;
  try {
    const { base, token } = await getDaemon();
    const queryParams = {
      query,
      scope,
      type,
      limit,
      offset,
    };
    if (chat) queryParams.chat = chat;
    if (sender) queryParams.sender = sender;
    if (since) queryParams.since = since;
    if (until) queryParams.until = until;

    searchRes = await request(base, token, "GET", ROUTES.SEARCH, null, {
      query: queryParams,
    });
  } catch (_) {
    // If daemon is not running or unreachable, fallback to direct search engine execution
  }

  if (!searchRes || !searchRes.ok) {
    if (searchRes && searchRes.error && searchRes.error.code !== "NOT_FOUND") {
      console.error(`${EMOJI.fail} ${pc.red(searchRes.error.message || "Search failed")}`);
      process.exit(1);
    }
    // Direct engine fallback
    const { searchWhatsApp } = require("../search");
    try {
      searchRes = await searchWhatsApp({
        query,
        scope,
        chatId: chat,
        sender,
        type,
        since,
        until,
        limit: parseInt(limit, 10) || 20,
        offset: parseInt(offset, 10) || 0,
      });
    } catch (err) {
      console.error(`${EMOJI.fail} ${pc.red(err.message || "Search failed")}`);
      process.exit(1);
    }
  }

  if (argv.flags.json) {
    console.log(JSON.stringify(searchRes, null, 2));
    return;
  }

  const results = searchRes.results || [];
  if (results.length === 0) {
    console.log(`${pc.dim("No matches found for query:")} "${pc.bold(query || "*")}"`);
    return;
  }

  console.log(header(`search · "${query || "*"}" (${results.length} of ${searchRes.totalMatches || results.length} matches)`));

  const rows = results.map((r) => {
    const d = r.timestamp ? new Date(r.timestamp * 1000).toLocaleString() : pc.dim("—");
    const scoreBadge = pc.yellow(`[${r.relevanceScore}]`);
    const typeBadge = pc.magenta(`[${r.resultType}]`);
    const who = pc.cyan(r.senderName || r.chatName || shortJid(r.senderId || r.chatId) || "?");
    const snippet = r.filename
      ? `${pc.bold("📎 " + r.filename)} ${r.caption ? pc.dim("(" + r.caption + ")") : ""}`
      : pc.bold(r.content || "");
    return [scoreBadge, typeBadge, pc.dim(d), who, snippet];
  });

  console.log(table(rows) + "\n");
}

async function cmdMedia(argv) {
  const sub = argv && argv.positional && argv.positional[0];
  if (sub === "stats") {
    return cmdMediaStats(argv);
  }
  if (sub === "clean") {
    return cmdMediaClean(argv);
  }

  const { base, token } = await getDaemon();
  const limit = argv.flags.limit || "20";
  const type = argv.flags.type || "all";
  const chat = argv.flags.chat || (sub !== "stats" && sub !== "clean" ? sub : null);

  let chatId = undefined;
  if (chat) {
    try {
      chatId = toJid(chat);
    } catch (_) {
      chatId = chat;
    }
  }

  const query = { limit, type };
  if (chatId) query.chatId = chatId;

  const res = await request(base, token, "GET", ROUTES.RECENT_MEDIA, null, { query });
  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red((res.error && res.error.message) || "Failed to fetch media.")}`);
    process.exit(1);
  }

  const items = res.media || [];
  if (!items.length) {
    console.log(pc.dim("No incoming media found."));
    return;
  }

  const headers = [
    pc.bold("MESSAGE ID"),
    pc.bold("DATE"),
    pc.bold("FROM"),
    pc.bold("TYPE"),
    pc.bold("FILENAME / CAPTION"),
    pc.bold("STATUS"),
  ];

  const rows = [headers];
  for (const m of items) {
    const d = m.timestamp ? new Date(m.timestamp * 1000).toLocaleDateString() : "";
    const fromStr = m.fromMe ? pc.green("me") : pc.cyan(shortJid(m.chatId || m.from) || "?");
    const typeStr = m.type === "image" ? pc.magenta("📷 image") : pc.blue("📄 doc");
    const desc = m.filename ? (m.caption ? `${pc.bold(m.filename)} (${m.caption})` : pc.bold(m.filename)) : (m.caption || pc.dim("(no caption)"));
    const statusStr = m.downloaded ? pc.green("downloaded") : pc.dim("remote");

    rows.push([
      pc.dim((m.messageId || "").slice(-18)),
      pc.dim(d),
      fromStr,
      typeStr,
      desc.length > 40 ? desc.slice(0, 37) + "..." : desc,
      statusStr,
    ]);
  }

  console.log("\n" + table(rows) + "\n");
}

async function cmdDownloadMedia(argv) {
  const { base, token } = await getDaemon();
  const messageId = argv.positional[0];
  if (!messageId) {
    console.error(`${EMOJI.fail} ${pc.red("Usage: wa download-media <messageId> [--out <dir-or-file>]")}`);
    process.exit(2);
  }

  const out = argv.flags.out || argv.flags.o || undefined;
  let outputDir = undefined;
  let filename = undefined;

  if (out) {
    const fs = require("fs");
    const path = require("path");
    if (fs.existsSync(out) && fs.statSync(out).isDirectory()) {
      outputDir = path.resolve(out);
    } else {
      outputDir = path.dirname(path.resolve(out));
      filename = path.basename(out);
    }
  }

  console.log(`\n${EMOJI.arrow} ${pc.dim("Downloading media for")} ${pc.cyan(messageId)}...`);
  const res = await request(base, token, "POST", ROUTES.MEDIA_DOWNLOAD, {
    messageId,
    outputDir,
    filename,
  });

  if (res.ok) {
    const cachedBadge = res.cached ? pc.dim(" (cached)") : "";
    console.log(`${EMOJI.ok} ${pc.green("Downloaded:")} ${pc.bold(res.filename)}${cachedBadge}`);
    console.log(`  ${pc.dim("Location:")} ${pc.cyan(res.filePath)}`);
    console.log(`  ${pc.dim("Type:")}     ${res.mimetype} (${formatBytes(res.size)})`);
    if (res.caption) {
      console.log(`  ${pc.dim("Caption:")}  ${res.caption}`);
    }
    console.log("");
  } else {
    console.error(`${EMOJI.fail} ${pc.red("Download failed:")} ${(res.error && res.error.message) || "Unknown error"}\n`);
    process.exit(1);
  }
}

const handlers = {
  login: cmdLogin,
  status: cmdStatus,
  send: cmdSend,
  chats: cmdChats,
  contacts: cmdContacts,
  history: cmdHistory,
  receive: cmdReceive,
  logout: cmdLogout,
  daemon: cmdDaemon,
  token: cmdToken,
  keys: cmdKeys,
  sessions: cmdSessions,
  tui: cmdTui,
  mcp: cmdMcp,
  "send-image": cmdSendImage,
  sendimage: cmdSendImage,
  image: cmdSendImage,
  "send-file": cmdSendFile,
  sendfile: cmdSendFile,
  "send-doc": cmdSendFile,
  document: cmdSendFile,
  file: cmdSendFile,
  chat: cmdChat,
  live: cmdChat,
  media: cmdMedia,
  "download-media": cmdDownloadMedia,
  download: cmdDownloadMedia,
  search: cmdSearch,
  find: cmdSearch,
  webhook: cmdWebhook,
  webhooks: cmdWebhook,
  transcribe: cmdTranscribe,
  transcription: cmdTranscribe,
  tray: cmdTray,
  reconnect: cmdReconnect,
  autostart: cmdAutostart,
  stop: cmdStop,
  restart: cmdRestart,
};

module.exports = handlers;
