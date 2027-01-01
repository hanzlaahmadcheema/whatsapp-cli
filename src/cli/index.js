"use strict";

const pc = require("picocolors");
const { parseArgs, COMMANDS } = require("./args");
const handlers = require("./commands");
const { explainError } = require("./lib/errors");

const USAGE = `${pc.bold(pc.cyan("wa"))} ${pc.dim("— WhatsApp CLI")}

${pc.bold("Commands:")}
  ${pc.cyan("setup")} <login|webhook> Follow the steps to link your number or connect a service
  ${pc.cyan("login")}                Link this device / show QR for first-time setup
  ${pc.cyan("status")}               Show current daemon and session state
  ${pc.cyan("send")} <to> <message>  Send a message to a contact or group
  ${pc.cyan("schedule")} <action>    Schedule, list, or cancel WhatsApp messages
  ${pc.cyan("send-image")} <to> <file> [caption]  Send an image (photo) with optional caption
  ${pc.cyan("send-file")} <to> <file> [caption]   Send a document or file with original name
  ${pc.cyan("media")} [--chat <to>]   List recently received images and documents
  ${pc.cyan("download-media")} <id> [--out <path>]  Download an incoming image or document
  ${pc.cyan("search")} <query>           Unified search across messages, media, contacts & chats
  ${pc.cyan("webhook")} <subcommand>     Manage webhook endpoints and delivery queue
  ${pc.cyan("chats")}                List recent chats
  ${pc.cyan("contacts")}             List contacts
  ${pc.cyan("history")} <to>         Show message history for a chat
  ${pc.cyan("chat")} <to>            Live stream a specific chat (incoming & outgoing)
  ${pc.cyan("receive")}               Stream incoming messages (Ctrl-C to stop)
  ${pc.cyan("logout")}               Force logout / unlink the device
  ${pc.cyan("transcribe")} <action>  View and manage voice note transcripts
  ${pc.cyan("daemon")} [--session <name>] [--host <ip>] [--port <port>]  Start the daemon, or show its state
  ${pc.cyan("token")} <show|rotate>   Manage the daemon API key (x-wa-token)
  ${pc.cyan("keys")} <create|list|revoke|rotate>  Manage scoped API keys (read/send/admin)
  ${pc.cyan("sessions")} <list|stop|remove>  Manage named sessions — one WhatsApp number each (Phase 5)
  ${pc.cyan("tui")}                  Launch interactive TUI
  ${pc.cyan("mcp")}                  Start MCP (Model Context Protocol) stdio server
  ${pc.cyan("tray")}                 Manage Linux system tray manager (--foreground, --stop, --status)
  ${pc.cyan("reconnect")}            Trigger controlled WhatsApp session recovery
  ${pc.cyan("stop")} / ${pc.cyan("restart")}       Stop or restart the background service
  ${pc.cyan("autostart")} [action]   Manage systemd user service autostart (enable, disable, status)

${pc.dim("Options:")}
  ${pc.dim("--session <name>")}      Use a named session instead of the default (Phase 5)
  ${pc.dim("WA_SESSION=<name>")}    Same, via environment
  ${pc.dim("--help / -h")}           Show this help
`;

async function run(argv) {
  const parsed = parseArgs(argv);

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(USAGE);
    return;
  }

  if (!parsed.command || !COMMANDS.has(parsed.command)) {
    process.stderr.write("Command not recognized. Run wa --help for the list, or wa setup login to get started.\n");
    process.exitCode = 2;
    return;
  }

  // Phase 5 — resolve the active session before any handler runs, so
  // every daemon-file/token/store path the handlers read is that
  // session's. A malformed --session / WA_SESSION fails here, before
  // any command can address the wrong number's session.
  const { resolveSessionName } = require("../config/sessions");
  try {
    process.env.WA_SESSION = resolveSessionName({
      flags: parsed.flags,
      env: process.env,
    });
  } catch (err) {
    process.stderr.write("Invalid session name. Use 1–32 lowercase letters, numbers, hyphens or underscores. Start with a letter or number. Run wa sessions list to see saved names.\n");
    process.exitCode = 2;
    return;
  }

  const handler = handlers[parsed.command];
  if (!handler) {
    process.stderr.write(`Unknown command: ${parsed.command}\n`);
    process.exit(2);
  }

  const { showHelp } = require("./lib/help");
  if ((parsed.flags.help || parsed.flags.h) && showHelp(parsed.command)) return;
  try {
    await handler(parsed);
  } catch (error) {
    const next = ["setup", "webhook", "webhooks"].includes(parsed.command)
      ? "Run wa setup --help or wa webhook --help."
      : `Run wa ${parsed.command} --help for the command format.`;
    process.stderr.write(`❌ ${explainError(error, "The command could not finish", next)}\n`);
    process.exitCode = error.code === "INPUT_CANCELLED" ? 130 : 1;
  }
}

module.exports = { run, USAGE };
