"use strict";

const COMMANDS = new Set([
  "login",
  "setup",
  "status",
  "send",
  "schedule",
  "chats",
  "contacts",
  "history",
  "chat",
  "live",
  "receive",
  "logout",
  "daemon",
  "tui",
  "mcp",
  "send-image",
  "sendimage",
  "image",
  "send-file",
  "sendfile",
  "send-doc",
  "document",
  "file",
  "media",
  "download-media",
  "download",
  "search",
  "webhook",
  "webhooks",
  "transcribe",
  "transcription",
  "tray",
  "reconnect",
  "autostart",
  "stop",
  "restart",
  "token",
  "keys",
  "sessions",
]);

function parseArgs(argv) {
  const result = {
    command: null,
    positional: [],
    flags: {},
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      result.positional.push(...argv.slice(i + 1));
      break;
    }
    if (!result.command && COMMANDS.has(arg)) {
      result.command = arg;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        result.flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          result.flags[key] = next;
          i++;
        } else {
          result.flags[key] = true;
        }
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        result.flags[key] = next;
        i++;
      } else {
        result.flags[key] = true;
      }
    } else {
      result.positional.push(arg);
    }
  }

  return result;
}

module.exports = { parseArgs, COMMANDS };
