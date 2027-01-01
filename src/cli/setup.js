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
  const profiles = { "1": "openbot", openbot: "openbot", "2": "generic", generic: "generic",
    "3": "generic", custom: "generic" };
  return askChoice(prompt, write, "Receiving service [1 OpenBot, 2 Generic, 3 Custom (generic signing)]: ",
    (value) => Object.hasOwn(profiles, value.toLowerCase()) && profiles[value.toLowerCase()],
    "Enter 1, 2, or 3.");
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
  const sender = await askChoice(prompt, write, "Which sender should trigger it? Enter a phone number with country code, or type all: ",
    senderChoice, "Enter a number like +15551234567, or type all.");
  const send = await connect();
  for (let attempt = 0; attempt < 3; attempt++) {
    const secret = await prompt.ask("Paste the signing secret and press Enter (hidden): ", { secret: true });
    if (!secret) {
      write("The signing secret is empty. Copy it from your receiving service.");
      continue;
    }
    write("Sending a test without any WhatsApp message content…");
    const result = await send({ profile, url, sender, secret });
    if (result.error?.code === "NOT_FOUND") {
      throw new Error("The running background service does not have guided setup yet. Run wa restart, then wa setup webhook.");
    }
    if (!result.ok) throw new Error(result.error?.message || "Setup could not finish. Run wa setup webhook to try again.");
    if (result.delivered) {
      write("✅ Test accepted. Your webhook is on.");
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

const SETUP_HELP = "wa setup login     Connect your WhatsApp number\nwa setup webhook   Connect a service to incoming messages";

async function cmdSetup(argv, link) {
  const action = (argv.positional[0] || "help").toLowerCase();
  if (action === "help" || argv.flags.help || argv.flags.h) return console.log(SETUP_HELP);
  if (!["login", "start", "webhook"].includes(action)) {
    throw new Error("Choose wa setup login or wa setup webhook.");
  }
  const prompt = terminalPrompt();
  const write = (line) => console.log(line);
  try {
    if (action === "webhook") {
      await setupWebhook({ prompt, write, connect: async () => {
        const { base, token } = await ensureDaemon({ leaveRunning: true });
        return (body) => request(base, token, "POST", `${ROUTES.WEBHOOKS}/guided-setup`, body);
      } });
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
