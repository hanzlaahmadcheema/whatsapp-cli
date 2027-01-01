"use strict";

const usage = {
  login: "wa setup login\nwa login [--session <name>]",
  status: "wa status [--session <name>]",
  send: 'wa send <international-number|group|me> "Your message"',
  "send-image": 'wa send-image <number|group|me> "<photo path>" [caption] [--caption <text>]',
  "send-file": 'wa send-file <number|group|me> "<file path>" [caption] [--caption <text>] [--name <filename>]',
  chats: "wa chats [--limit <count>]",
  contacts: 'wa contacts [--name "Contact name"]',
  history: "wa history <number|group> [--limit <count>] [--follow]",
  chat: "wa chat <number|group>",
  receive: "wa receive [number|group]\nPress Ctrl+C to stop watching.",
  logout: "wa logout [--session <name>]\nRun wa setup login when you want to link the number again.",
  daemon: "wa daemon\nwa daemon start [--foreground|--detach] [--host <address>] [--port <port>] [--session <name>] [--tls-cert <file>] [--tls-key <file>] [--queue]",
  token: "wa token show\nwa token rotate",
  keys: "wa keys create --name <label> --scope read|send|admin\nwa keys list\nwa keys revoke <key-id>\nwa keys rotate <key-id>",
  sessions: "wa sessions list\nwa sessions stop <name>\nwa sessions remove <name> --confirm",
  tui: "wa tui",
  mcp: "wa mcp\nStart this command from your assistant’s tool settings.",
  tray: "wa tray [--foreground|--stop|--status]\nAvailable on Linux.",
  reconnect: "wa reconnect\nThen run wa status to check the connection.",
  autostart: "wa autostart <enable|disable|status>\nAvailable on Linux with systemd.",
  stop: "wa stop [--session <name>]",
  restart: "wa restart [--session <name>]",
  media: "wa media [number|group] [--chat <number|group>] [--type <type>] [--limit <count>]\nwa media stats\nwa media clean [--older-than <days>] [--max-size <MiB>] [--apply]",
  "download-media": 'wa download-media <message-id> [--out "<path>"]\nRun wa media to find the message ID.',
  search: 'wa search "words to find" [--scope <scope>] [--chat <number|group>] [--sender <number>] [--type <type>] [--since <date>] [--until <date>] [--limit <count>] [--offset <count>] [--json]',
};
const aliases = {
  sendimage: "send-image", image: "send-image", sendfile: "send-file", "send-doc": "send-file",
  document: "send-file", file: "send-file", live: "chat", download: "download-media",
};

function showHelp(command) {
  const text = usage[aliases[command] || command];
  if (!text) return false;
  console.log(text);
  return true;
}

module.exports = { showHelp };
