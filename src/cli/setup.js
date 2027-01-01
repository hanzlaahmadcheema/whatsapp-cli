"use strict";

const { isValidNumber, toContactJid } = require("../ipc/jid");
const { ROUTES } = require("../ipc/protocol");
const { terminalPrompt } = require("./lib/prompt");
const { ensureDaemon, request } = require("./lib/transport");

async function askChoice(prompt, write, question, parse, hint) {
  for (;;) {
    const answer = parse(await prompt.ask(question));
    if (answer) return answer;
    write(hint);
  }
}

function chooseProfile(prompt, write) {
  write("1. Self-chat agent (OpenBot) — message your own number to talk to your agent");
  write("2. OpenBot · 3. Generic · 4. Custom (generic signing)");
  const profiles = { "": "openbot-self", "1": "openbot-self", "openbot-self": "openbot-self",
    "2": "openbot", openbot: "openbot", "3": "generic", generic: "generic", "4": "generic", custom: "generic" };
  return askChoice(prompt, write, "Choose a receiving service [1]: ",
    (value) => Object.hasOwn(profiles, value.toLowerCase()) && profiles[value.toLowerCase()],
    "Enter 1, 2, 3, or 4.");
}

function httpsAddress(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
  } catch {}
  return null;
}

function senderChoice(value) {
  if (value.toLowerCase() === "all") return "all";
  if (/^\+?[0-9 ()-]+$/.test(value) && isValidNumber(value)) return toContactJid(value);
  return null;
}

function deliveryProblem(status) {
  if (status === 401 || status === 403) return "The signing secret or profile is wrong.";
  if (status === 404) return "The receiving service could not find that address. Copy its webhook URL again.";
  if (status === 429) return "The receiving service is asking you to wait. Try again in a minute.";
  if (status >= 500) return "The receiving service reported a problem. Check that it is running.";
  if (status) return `The receiving service rejected the test (HTTP ${status}). Check its webhook settings.`;
  return "Could not reach the receiving service. Check the HTTPS address and that the service is online.";
}

async function setupWebhook({ prompt, write, connect }) {
  write("Connect incoming WhatsApp messages to a receiving service.");
  let profile = await chooseProfile(prompt, write);
  const url = await askChoice(prompt, write, "Paste the webhook address: ", httpsAddress,
    "Paste the full address starting with https://, without a username or password.");
  let sender;
  let send;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (profile !== "openbot-self" && !sender) {
      sender = await askChoice(prompt, write, "Which sender should trigger it? Enter a phone number with country code, or type all: ",
        senderChoice, "Enter a number like +15551234567, or type all.");
    }
    const secret = await prompt.ask("Paste the signing secret and press Enter (hidden): ", { secret: true });
    if (!secret) {
      write("The signing secret is empty. Copy it from your receiving service.");
      continue;
    }
    send ||= await connect();
    write("Sending a test without any WhatsApp message content…");
    const result = await testSetup(send, { profile, url, sender: profile === "openbot-self" ? undefined : sender, secret });
    if (result.delivered) {
      write(profile === "openbot-self" ? SELF_CHAT_DONE : "✅ Test accepted. Your webhook is on.");
      if (result.phoneOnly) write("Only the phone number could be verified. Send a message from that contact to check it reaches the webhook.");
      return;
    }
    write("❌ " + deliveryProblem(result.statusCode));
    if (![401, 403].includes(result.statusCode)) {
      throw new Error("Run wa setup webhook again after correcting the receiving service or address.");
    }
    if (attempt < 2) profile = await chooseProfile(prompt, write);
  }
  throw new Error("Run wa setup webhook again after copying the signing secret from the receiving service.");
}

const SELF_CHAT_DONE = "✅ Done. Open WhatsApp, message your own number, your agent will reply there.";

async function testSetup(send, input) {
  const result = await send(input);
  if (result.error?.code === "NOT_FOUND") {
    throw new Error("The running background service does not have guided setup yet. Run wa restart, then wa setup webhook.");
  }
  if (!result.ok) throw new Error(result.error?.message || "Setup could not finish. Run wa setup webhook to try again.");
  return result;
}

async function connectWebhook() {
  const { base, token } = await ensureDaemon({ leaveRunning: true });
  return (body) => request(base, token, "POST", `${ROUTES.WEBHOOKS}/guided-setup`, body);
}

async function setupLogin({ prompt, write, link }) {
  write("This connects one WhatsApp number and starts the background service if needed.");
  write("On your phone, open WhatsApp → Linked devices → Link a device.");
  const answer = await prompt.ask("Press Enter to start, or type cancel: ");
  if (answer) {
    write("Setup cancelled. Run wa setup login when you’re ready.");
    return;
  }
  await link();
  write("Run wa status to check the linked number, or wa setup webhook to connect a receiving service.");
}

const SETUP_HELP = "wa setup login     Connect your WhatsApp number\nwa setup webhook   Connect a service to incoming messages\nwa setup webhook --profile openbot-self --url <address> --secret-env <variable>";

async function cmdSetup(argv, link, { connect = connectWebhook, write = console.log } = {}) {
  const action = (argv.positional[0] || "help").toLowerCase();
  if (action === "help" || argv.flags.help || argv.flags.h) return console.log(SETUP_HELP);
  if (!["login", "start", "webhook"].includes(action)) {
    throw new Error("Choose wa setup login or wa setup webhook.");
  }
  if (action === "webhook" && argv.flags.profile) {
    if (argv.flags.profile !== "openbot-self") {
      throw new Error("Use --profile openbot-self for unattended self-chat setup, or run wa setup webhook to pick a different profile.");
    }
    const url = httpsAddress(argv.flags.url || "");
    const { readSecretFromFlags } = require("./webhook");
    if (!url) throw new Error("Paste the HTTPS webhook address after --url.");
    if (process.stdin.isTTY && (argv.flags["secret-stdin"] || argv.flags.stdin)) {
      throw new Error("For a hidden paste prompt, run wa setup webhook. For unattended setup, use --secret-env or pipe the secret.");
    }
    const secret = readSecretFromFlags(argv.flags);
    if (!secret) throw new Error("Provide your signing secret with --secret-env <variable>, --secret-file <file>, or piped --secret-stdin.");
    const send = await connect();
    const result = await testSetup(send, { url, profile: "openbot-self", secret });
    if (!result.delivered) throw new Error(`${deliveryProblem(result.statusCode)} Correct the details and try again.`);
    write(SELF_CHAT_DONE);
    return;
  }
  const prompt = terminalPrompt();
  try {
    if (action === "webhook") {
      await setupWebhook({ prompt, write, connect });
    } else {
      await setupLogin({ prompt, write, link: async () => {
        prompt.close();
        await link();
      } });
    }
  } finally {
    prompt.close();
  }
}

module.exports = { cmdSetup, setupLogin, setupWebhook, deliveryProblem, SETUP_HELP };
