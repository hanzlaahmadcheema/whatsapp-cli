"use strict";

const { explainError } = require("./lib/errors");

const fs = require("fs");
const path = require("path");
const { ensureDaemon, request } = require("./lib/transport");
const { ROUTES } = require("../ipc/protocol");
const { pc, EMOJI, header, section, pair, table, delimiter } = require("./lib/theme");
const { terminalPrompt } = require("./lib/prompt");
const { cmdSetup, deliveryProblem } = require("./setup");
const { normalizeContact } = require("../webhook/router");
const { listEndpoints, setEndpointSecret } = require("../webhook/store");
const { paths } = require("../config/paths");

/**
 * Reads a secret safely from stdin, file, or environment variable.
 * Preserve file-or-value input for existing scripts.
 */
function readSecretFromFlags(flags) {
  // 1. Standard Input (highest preference)
  if (flags["secret-stdin"] || flags.stdin) {
    try {
      return fs.readFileSync(0, "utf8").trim();
    } catch (err) {
      throw new Error(`Failed to read secret from stdin: ${err.message}`);
    }
  }

  // 2. Secret file, or the secret value itself:
  //    --secret-file <path> reads the file when it exists;
  //    --secret-file <secret> accepts the value directly (e.g. on Windows,
  //    where stdin EOF is awkward). Direct values can leak into shell
  //    history, so stdin/file remain the recommended routes.
  if (flags["secret-file"]) {
    if (typeof flags["secret-file"] !== "string") {
      throw new Error("After --secret-file, enter the file path. To paste securely instead, use --secret-stdin and press Enter after pasting.");
    }
    const filePath = path.resolve(flags["secret-file"]);
    if (!fs.existsSync(filePath)) {
      return String(flags["secret-file"]).trim();
    }
    try {
      return fs.readFileSync(filePath, "utf8").trim();
    } catch (err) {
      throw new Error(`Failed to read secret file "${filePath}": ${err.message}`);
    }
  }

  // 3. Environment variable (note: inspectable by root/same-UID processes via /proc/<pid>/environ)
  if (flags["secret-env"]) {
    const varName = flags["secret-env"];
    const val = process.env[varName];
    if (!val) {
      throw new Error(`Environment variable "${varName}" is empty or not set.`);
    }
    return val.trim();
  }

  return null;
}

async function readSecret(flags, promptWhenMissing = false) {
  const explicit = flags["secret-file"] || flags["secret-env"];
  if (process.stdin.isTTY && (flags["secret-stdin"] || flags.stdin || (promptWhenMissing && !explicit))) {
    const prompt = terminalPrompt();
    try {
      return await prompt.ask("Paste the signing secret and press Enter (hidden): ", { secret: true });
    } finally {
      prompt.close();
    }
  }
  return readSecretFromFlags(flags);
}

function address(value) {
  try {
    const parsed = new URL(value);
    if (["https:", "http:"].includes(parsed.protocol)) return parsed.href;
  } catch {}
  return null;
}

async function resolveEndpoint(reference, list) {
  const url = address(reference);
  if (!url) {
    if (/^[a-z][\w+.-]*:\/\//i.test(reference)) {
      throw new Error("Use a webhook address starting with https:// or an existing webhook ID. Run wa webhook list to see your destinations.");
    }
    return reference;
  }
  const endpoints = await list();
  const match = endpoints.find((endpoint) => address(endpoint.url) === url);
  if (!match) throw new Error("No webhook has that address. Run wa webhook list to check the saved addresses, or wa setup webhook to add one.");
  return match.id;
}

function endpointId(base, token, reference) {
  return resolveEndpoint(reference, async () => {
    const result = await request(base, token, "GET", ROUTES.WEBHOOKS);
    if (!result.ok) throw new Error("Could not read the webhook list. Run wa status, then try again.");
    return result.endpoints || [];
  });
}

async function ruleId(base, token, reference) {
  const url = address(reference);
  const contact = normalizeContact(reference);
  // Known route IDs still go directly to the API.
  if (!url && !["phone", "jid", "lid", "group"].includes(contact?.type)) return reference;
  const result = await request(base, token, "GET", `${ROUTES.WEBHOOKS}/routes`);
  if (!result.ok) throw new Error("Could not read sender rules. Try wa webhook route list.");
  const target = url ? await endpointId(base, token, reference) : null;
  const rules = (result.rules || []).filter((rule) => target
    ? rule.endpointId === target
    : normalizeContact(rule.contact)?.canonicalJid === contact.canonicalJid);
  if (rules.length === 1) return rules[0].id;
  throw new Error(rules.length > 1
    ? "More than one rule matches. Run wa webhook route list and use the ID of the rule you want."
    : "No sender rule matches. Run wa webhook route list to check the saved rules.");
}

/**
 * Main entry point for `wa webhook <subcommand>`
 */
async function cmdWebhook(argv) {
  const sub = argv.flags?.help || argv.flags?.h ? "help" : argv.positional[0] || "help";
  const restPositional = argv.positional.slice(1);
  const flags = argv.flags || {};

  switch (sub.toLowerCase()) {
    case "list":
    case "ls":
      return webhookList(flags);
    case "add":
    case "create":
      return webhookAdd(restPositional, flags);
    case "get":
    case "show":
      return webhookGet(restPositional[0], flags);
    case "update":
      return webhookUpdate(restPositional[0], flags);
    case "delete":
    case "rm":
    case "remove":
      return webhookDelete(restPositional[0], flags);
    case "set-secret":
      return webhookSetSecret(restPositional[0], flags);
    case "rotate":
    case "rotate-secret":
      return webhookRotateSecret(restPositional[0], flags);
    case "test":
      return webhookTest(restPositional[0], flags);
    case "deliveries":
    case "logs":
    case "history":
      return webhookDeliveries(flags);
    case "retry":
      return webhookRetry(restPositional[0], flags);
    case "stats":
      return webhookStats(flags);
    case "clean":
    case "prune":
      return webhookClean(flags);
    case "block":
      return webhookBlock(restPositional, flags);
    case "unblock":
      return webhookUnblock(restPositional[0], flags);
    case "blocked":
      return webhookBlocked(flags);
    case "block-bots":
      return webhookBlockBots(restPositional[0], flags);
    case "route":
    case "routes":
      return webhookRoute(restPositional, flags);
    case "help":
      return webhookHelp();
    default:
      console.error("Unknown webhook action. Run wa webhook --help to see the choices.");
      process.exitCode = 2;
      return webhookHelp();
  }
}

async function getClient() {
  const daemon = await ensureDaemon();
  return { base: daemon.base, token: daemon.token };
}

async function webhookList(flags) {
  const { base, token } = await getClient();
  const res = await request(base, token, "GET", ROUTES.WEBHOOKS);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to list webhooks", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const endpoints = res.endpoints || [];
  if (endpoints.length === 0) {
    console.log(`${pc.dim("No webhooks set up.")} Run ${pc.cyan("wa setup webhook")} to connect one.`);
    return;
  }

  console.log(`\n${pc.bold("Registered Webhook Endpoints:")} (${endpoints.length})\n`);
  const rows = [
    [pc.bold("ID"), pc.bold("NAME"), pc.bold("PROFILE"), pc.bold("STATUS"), pc.bold("EVENTS"), pc.bold("URL")],
  ];

  for (const ep of endpoints) {
    const statusText = ep.enabled ? pc.green("enabled") : pc.red("disabled");
    const eventsText = ep.events.includes("*") ? "*" : ep.events.join(", ");
    rows.push([
      pc.cyan(ep.id),
      ep.name || pc.dim("(none)"),
      ep.guidedScope === "self" ? "openbot-self" : ep.profile || "generic",
      statusText,
      eventsText,
      ep.url,
    ]);
  }

  console.log(table(rows) + "\n");
}

async function webhookAdd(positional, flags) {
  const url = positional[0] || flags.url;
  if (flags.profile === "openbot-self") {
    return cmdSetup({ positional: ["webhook"], flags: { ...flags, url } });
  }
  if (!url) {
    console.error(`${EMOJI.fail} ${pc.red("Webhook destination URL is required.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook add <url> [--profile <generic|openbot>] [--name <name>] [--events <events>]")}`);
    process.exit(1);
  }

  let secret;
  try {
    secret = await readSecret(flags);
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(1);
  }

  if (!address(url)) throw new Error("Paste the full webhook address starting with https://. For an existing webhook, use wa webhook update.");
  const { base, token } = await getClient();

  const events = flags.events ? flags.events.split(",").map((s) => s.trim()) : ["*"];
  const name = flags.name || flags.n || null;
  const enabled = flags.disabled ? false : true;
  const profile = flags.profile === "custom" ? "generic" : flags.profile || "generic";

  const security = {};
  if (flags["allow-localhost"] || flags.localhost) security.allowLocalhost = true;
  if (flags["allow-lan"] || flags.lan) security.allowLan = true;
  if (flags["insecure-http"] || flags["no-https"]) security.requireHttps = false;

  const payload = {
    url,
    name,
    events,
    enabled,
    profile,
    security,
  };
  if (secret) payload.secret = secret;

  const res = await request(base, token, "POST", ROUTES.WEBHOOKS, payload);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to create webhook", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const ep = res.endpoint;
  console.log(`\n${EMOJI.ok} ${pc.green("Webhook endpoint registered successfully!")}\n`);
  console.log(pair("ID", pc.cyan(ep.id)));
  if (ep.name) console.log(pair("Name", ep.name));
  console.log(pair("Profile", ep.guidedScope === "self" ? "openbot-self" : ep.profile || "generic"));
  console.log(pair("URL", ep.url));
  console.log(pair("Status", ep.enabled ? pc.green("enabled") : pc.red("disabled")));
  console.log(pair("Events", ep.events.join(", ")));
  console.log("");
  if (secret) {
    console.log(`${pc.bold(pc.green("Secret Configured:"))} Existing secret securely linked to endpoint.\n`);
  } else {
    console.log(`${pc.bold(pc.yellow("Generated Secret:"))} ${pc.bold(pc.cyan(ep.secret))}`);
    console.log(
      `${pc.yellow("⚠ IMPORTANT:")} Save this signing secret now. It is used to verify signatures and ${pc.bold("will not be shown again.")}\n`
    );
  }
}

async function webhookGet(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Paste the webhook address or ID. Run wa webhook list to find it.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook get <id>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  id = encodeURIComponent(await endpointId(base, token, id));
  const res = await request(base, token, "GET", `${ROUTES.WEBHOOKS}/${id}`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Endpoint "${id}" not found`, "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const ep = res.endpoint;
  console.log(`\n${pc.bold("Webhook Endpoint Details:")}\n`);
  console.log(pair("ID", pc.cyan(ep.id)));
  console.log(pair("Name", ep.name || pc.dim("(none)")));
  console.log(pair("Profile", ep.guidedScope === "self" ? "openbot-self" : ep.profile || "generic"));
  console.log(pair("URL", ep.url));
  console.log(pair("Status", ep.enabled ? pc.green("enabled") : pc.red("disabled")));
  console.log(pair("Secret", pc.dim(ep.secret)));
  console.log(pair("Events", ep.events.join(", ")));
  console.log(pair("Created", ep.createdAt));
  console.log(pair("Updated", ep.updatedAt));
  console.log("");
}

async function webhookUpdate(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Paste the webhook address or ID. Run wa webhook list to find it.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook update <id> [--url <url>] [--profile <generic|openbot>] [--enable|--disable]")}`);
    process.exit(1);
  }

  const updates = {};
  if (flags.url) updates.url = flags.url;
  if (flags.name !== undefined) updates.name = flags.name;
  if (flags.profile) updates.profile = flags.profile === "custom" ? "generic" : flags.profile;
  if (flags.events) updates.events = flags.events.split(",").map((s) => s.trim());
  if (flags.enable) updates.enabled = true;
  if (flags.disable) updates.enabled = false;
  const { base, token } = await getClient();
  id = encodeURIComponent(await endpointId(base, token, id));
  const res = await request(base, token, "PATCH", `${ROUTES.WEBHOOKS}/${id}`, updates);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Failed to update endpoint "${id}"`, "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Webhook endpoint "${id}" updated successfully.`)}\n`);
}

async function webhookDelete(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Paste the webhook address or ID. Run wa webhook list to find it.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook delete <id>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  id = encodeURIComponent(await endpointId(base, token, id));
  const res = await request(base, token, "DELETE", `${ROUTES.WEBHOOKS}/${id}`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Failed to delete endpoint "${id}"`, "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Webhook endpoint "${id}" deleted.`)}\n`);
}

async function webhookRotateSecret(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Paste the webhook address or ID. Run wa webhook list to find it.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook rotate <id>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  id = encodeURIComponent(await endpointId(base, token, id));
  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/${id}/rotate-secret`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Failed to rotate secret for "${id}"`, "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Secret successfully rotated for endpoint "${id}"!`)}\n`);
  console.log(`${pc.bold(pc.yellow("New Signing Secret:"))} ${pc.bold(pc.cyan(res.newSecret))}`);
  console.log(
    `${pc.yellow("⚠ IMPORTANT:")} Update your receiver with this new secret. It ${pc.bold("will not be shown again.")}\n`
  );
}

async function webhookTest(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Paste the webhook address or ID. Run wa webhook list to find it.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook test <id>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  id = encodeURIComponent(await endpointId(base, token, id));
  process.stdout.write(pc.dim("Sending a test to the webhook…\n"));

  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/${id}/test`);

  if (!res.ok) {
    console.error(`\n${EMOJI.fail} ${pc.red(explainError(res.error, "Test dispatch failed", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const attempt = res.attempt || {};
  if (res.delivered) {
    console.log(
      `\n${EMOJI.ok} ${pc.green(`Test event delivered successfully!`)} ${pc.dim(`(HTTP ${attempt.statusCode}, ${attempt.durationMs}ms)`)}\n`
    );
  } else {
    console.log(
      `\n${EMOJI.fail} ${pc.red(deliveryProblem(attempt.statusCode))} Run wa webhook test again after correcting it.\n`
    );
  }
}

async function webhookDeliveries(flags) {
  const { base, token } = await getClient();
  const query = {};
  if (flags.endpoint || flags.endpointId) query.endpointId = await endpointId(base, token, flags.endpoint || flags.endpointId);
  if (flags.status) query.status = flags.status;
  if (flags.event || flags.eventType) query.eventType = flags.event || flags.eventType;
  if (flags.limit) query.limit = flags.limit;
  if (flags.offset) query.offset = flags.offset;

  const res = await request(base, token, "GET", `${ROUTES.WEBHOOKS}/deliveries`, null, { query });

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to query deliveries", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const deliveries = res.deliveries || [];
  if (deliveries.length === 0) {
    console.log(`\n${pc.dim("No delivery records found matching criteria.")}\n`);
    return;
  }

  console.log(`\n${pc.bold("Webhook Deliveries:")} (Total: ${res.total}, Showing: ${deliveries.length})\n`);
  const rows = [
    [pc.bold("DELIVERY ID"), pc.bold("EVENT"), pc.bold("STATUS"), pc.bold("ATTEMPTS"), pc.bold("TIME / CODE"), pc.bold("ERROR")],
  ];

  for (const d of deliveries) {
    let statusText = d.status;
    if (d.status === "succeeded") statusText = pc.green("succeeded");
    else if (d.status === "pending" || d.status === "delivering") statusText = pc.yellow(d.status);
    else if (d.status === "failed") statusText = pc.red("failed (retrying)");
    else if (d.status === "dead_letter") statusText = pc.bold(pc.red("dead_letter"));

    const codeText = d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : pc.dim("-");
    const errorText = d.lastError ? pc.red(d.lastError.slice(0, 32)) : pc.dim("-");

    rows.push([
      pc.cyan(d.id),
      d.eventType,
      statusText,
      `${d.attempts}/${d.maxAttempts}`,
      codeText,
      errorText,
    ]);
  }

  console.log(table(rows) + "\n");
}

async function webhookRetry(deliveryId, flags) {
  if (!deliveryId) {
    console.error(`${EMOJI.fail} ${pc.red("Delivery ID is required.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook retry <deliveryId>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/deliveries/${deliveryId}/retry`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Failed to retry delivery "${deliveryId}"`, "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Delivery "${deliveryId}" re-enqueued for delivery.`)}\n`);
}

async function webhookStats(flags) {
  const { base, token } = await getClient();
  const res = await request(base, token, "GET", `${ROUTES.WEBHOOKS}/stats`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to fetch stats", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${pc.bold("Webhook Queue & Delivery Statistics:")}\n`);
  console.log(pair("Active In-Flight", pc.cyan(res.activeDeliveries)));
  console.log(pair("Pending Queue", pc.yellow(res.pending)));
  console.log(pair("Delivering", pc.yellow(res.delivering)));
  console.log(pair("Failed (Scheduled)", pc.red(res.failed)));
  console.log(pair("Succeeded (History)", pc.green(res.succeeded)));
  console.log(pair("Dead-Letter (Exhausted)", pc.bold(pc.red(res.deadLetter))));
  console.log(pair("Total History Entries", res.historyCount));
  console.log("");
}

async function webhookClean(flags) {
  const { base, token } = await getClient();
  const body = {};
  if (flags["max-entries"]) body.maxEntries = Number(flags["max-entries"]);
  if (flags["retention-days"]) body.retentionDays = Number(flags["retention-days"]);

  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/clean`, body);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Cleanup failed", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green("Webhook delivery history cleaned successfully.")}`);
  console.log(pair("Remaining Entries", res.remaining));
  console.log("");
}

async function webhookSetSecret(id, flags) {
  if (!id) {
    console.error(`${EMOJI.fail} ${pc.red("Endpoint ID is required.")}`);
    console.error(
      `Usage: ${pc.cyan("wa webhook set-secret <id> <--secret-stdin | --secret-file <path> | --secret-env <var>>")}`
    );
    process.exit(1);
  }

  let secret;
  try {
    secret = await readSecret(flags, true);
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(1);
  }

  if (!secret) {
    console.error(`${EMOJI.fail} ${pc.red("No signing secret provided.")}`);
    console.error(
      `Provide secret using ${pc.cyan("--secret-stdin")} (recommended), ${pc.cyan("--secret-file <path>")}, or ${pc.cyan("--secret-env <var>")}.`
    );
    process.exit(1);
  }

  try {
    const dir = path.join(paths.dataDir, "webhooks");
    const resolved = await resolveEndpoint(id, () => listEndpoints(dir));
    const updated = setEndpointSecret(resolved, secret, dir);
    console.log(`\n${EMOJI.ok} ${pc.green(`Signing secret successfully updated for endpoint "${id}".`)}\n`);
    console.log(pair("ID", pc.cyan(updated.id)));
    console.log(pair("Profile", updated.profile || "generic"));
    console.log(pair("Masked Secret", pc.dim(updated.secret)));
    console.log("");
  } catch (err) {
    console.error(`${EMOJI.fail} ${pc.red(err.message)}`);
    process.exit(1);
  }
}

async function webhookRoute(positional, flags) {
  const action = (positional[0] || "list").toLowerCase();
  const rest = positional.slice(1);
  const { base, token } = await getClient();
  const routesUrl = `${ROUTES.WEBHOOKS}/routes`;

  if (action === "list" || action === "ls") {
    const res = await request(base, token, "GET", routesUrl);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to list routing rules", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    console.log(header("Universal Webhook Routing Configuration"));

    // 1. Explicit contact rules
    const rules = res.rules || [];
    console.log(section("Explicit Contact Rules"));
    if (rules.length === 0) {
      console.log(pc.dim("  No explicit contact rules defined.\n"));
    } else {
      const rows = [
        [
          pc.bold("RULE ID"),
          pc.bold("CONTACT"),
          pc.bold("TARGET ENDPOINT"),
          pc.bold("PRIORITY"),
          pc.bold("EVENTS"),
          pc.bold("STATUS"),
          pc.bold("NAME"),
        ],
      ];
      for (const r of rules) {
        rows.push([
          pc.cyan(r.id),
          r.rawContact || r.contact,
          r.endpointId,
          String(r.priority || 0),
          Array.isArray(r.events) ? r.events.join(", ") : "all",
          r.enabled ? pc.green("enabled") : pc.dim("disabled"),
          r.name || pc.dim("-"),
        ]);
      }
      console.log(table(rows) + "\n");
    }

    // 2. Per-endpoint allowlists and exclusions
    const endpointRules = res.endpointRules || {};
    const epKeys = Object.keys(endpointRules);
    console.log(section("Endpoint Allow & Exclusion Rules"));
    if (epKeys.length === 0) {
      console.log(pc.dim("  No per-endpoint allow/exclusion rules defined.\n"));
    } else {
      for (const epId of epKeys) {
        const er = endpointRules[epId];
        console.log(`  ${pc.cyan(epId)}:`);
        if (er.allowlist && er.allowlist.length > 0) {
          console.log(`    Allowlist: ${er.allowlist.join(", ")}`);
        }
        if (er.exclusion && er.exclusion.length > 0) {
          console.log(`    Exclusion: ${pc.red(er.exclusion.join(", "))}`);
        }
      }
      console.log("");
    }

    // 3. Fallback configuration
    const fallback = res.fallback || {};
    console.log(section("Fallback Configuration"));
    console.log(pair("Fallback Endpoint", fallback.endpointId ? pc.cyan(fallback.endpointId) : pc.dim("None configured")));
    console.log(pair("Status", fallback.enabled ? pc.green("enabled") : pc.dim("disabled")));
    console.log("");

    // 4. Blocked Contacts & Bot Protection
    const blockedContacts = res.blockedContacts || [];
    console.log(section("Blocked Contacts & Bot Protection"));
    console.log(pair("Bot Auto-Block (@bot, Meta AI)", res.blockBots !== false ? pc.green("enabled") : pc.red("disabled")));
    if (blockedContacts.length === 0) {
      console.log(pc.dim("  No additional contacts explicitly blocked.\n"));
    } else {
      console.log(`  Blocked: ${pc.red(blockedContacts.join(", "))}\n`);
    }
    return;
  }

  if (action === "add" || action === "create") {
    const contact = rest[0] || flags.contact;
    const destination = rest[1] || flags.endpoint || flags.endpointId;

    if (!contact || !destination) {
      console.error(`${EMOJI.fail} ${pc.red("Contact and endpointId are required.")}`);
      console.error(`Usage: ${pc.cyan("wa webhook route add <contact> <endpointId> [--events <event,event>] [--priority <n>] [--name <str>]")}`);
      process.exit(1);
    }

    const payload = {
      contact,
      endpointId: await endpointId(base, token, destination),
      priority: flags.priority ? parseInt(flags.priority, 10) : 0,
      name: flags.name || null,
      enabled: flags.disabled ? false : true,
    };
    if (flags.events) payload.events = flags.events.split(",").map((event) => event.trim()).filter(Boolean);

    const res = await request(base, token, "POST", routesUrl, payload);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to add routing rule", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    const rule = res.rule;
    console.log(`\n${EMOJI.ok} ${pc.green("Routing rule added successfully!")}\n`);
    console.log(pair("Rule ID", pc.cyan(rule.id)));
    console.log(pair("Contact", rule.rawContact || rule.contact));
    console.log(pair("Endpoint ID", rule.endpointId));
    console.log(pair("Events", Array.isArray(rule.events) ? rule.events.join(", ") : "all"));
    console.log(pair("Priority", String(rule.priority)));
    console.log(pair("Status", rule.enabled ? pc.green("enabled") : pc.dim("disabled")));
    console.log("");
    return;
  }

  if (action === "update") {
    const id = rest[0];
    if (!id) {
      console.error(`${EMOJI.fail} ${pc.red("Rule ID is required.")}`);
      console.error(`Usage: ${pc.cyan("wa webhook route update <id> [--contact <contact>] [--endpoint <id>] [--events <event,event|all>] [--priority <n>] [--enable|--disable]")}`);
      process.exit(1);
    }

    const payload = {};
    if (flags.contact) payload.contact = flags.contact;
    if (flags.endpoint || flags.endpointId) payload.endpointId = await endpointId(base, token, flags.endpoint || flags.endpointId);
    if (flags.priority !== undefined) payload.priority = parseInt(flags.priority, 10);
    if (flags.name !== undefined) payload.name = flags.name;
    if (flags.events !== undefined) payload.events = flags.events.toLowerCase() === "all" ? null : flags.events.split(",").map((event) => event.trim()).filter(Boolean);
    if (flags.enable) payload.enabled = true;
    if (flags.disable || flags.disabled) payload.enabled = false;

    const res = await request(base, token, "PATCH", `${routesUrl}/${encodeURIComponent(await ruleId(base, token, id))}`, payload);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to update routing rule", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    console.log(`\n${EMOJI.ok} ${pc.green("Routing rule updated successfully!")}\n`);
    return;
  }

  if (action === "delete" || action === "rm" || action === "remove") {
    const id = rest[0];
    if (!id) {
      console.error(`${EMOJI.fail} ${pc.red("Rule ID is required.")}`);
      console.error(`Usage: ${pc.cyan("wa webhook route delete <id>")}`);
      process.exit(1);
    }

    const res = await request(base, token, "DELETE", `${routesUrl}/${encodeURIComponent(await ruleId(base, token, id))}`);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to delete routing rule", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    console.log(`\n${EMOJI.ok} ${pc.green(`Routing rule "${id}" deleted.`)}\n`);
    return;
  }

  if (action === "fallback") {
    const destination = rest[0];
    const enabled = flags.disable ? false : true;

    if (!destination && !flags.disable) {
      console.error(`${EMOJI.fail} ${pc.red("Endpoint ID is required for fallback.")}`);
      console.error(`Usage: ${pc.cyan("wa webhook route fallback <endpointId> [--disable]")}`);
      process.exit(1);
    }

    const payload = {
      endpointId: destination ? await endpointId(base, token, destination) : null,
      enabled: destination ? enabled : false,
    };

    const res = await request(base, token, "POST", `${routesUrl}/fallback`, payload);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to configure fallback endpoint", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    console.log(`\n${EMOJI.ok} ${pc.green("Fallback endpoint configured successfully!")}\n`);
    console.log(pair("Fallback Endpoint", res.fallback?.endpointId ? pc.cyan(res.fallback.endpointId) : pc.dim("None")));
    console.log(pair("Status", res.fallback?.enabled ? pc.green("enabled") : pc.dim("disabled")));
    console.log("");
    return;
  }

  if (action === "endpoint") {
    const destination = rest[0];
    if (!destination) {
      console.error(`${EMOJI.fail} ${pc.red("Endpoint ID is required.")}`);
      console.error(`Usage: ${pc.cyan("wa webhook route endpoint <endpointId> [--allow <contacts>] [--exclude <contacts>]")}`);
      process.exit(1);
    }

    const payload = {};
    if (flags.allow) {
      payload.allowlist = flags.allow.split(",").map((s) => s.trim()).filter(Boolean);
    }
    if (flags.exclude) {
      payload.exclusion = flags.exclude.split(",").map((s) => s.trim()).filter(Boolean);
    }

    const resolved = await endpointId(base, token, destination);
    const res = await request(base, token, "POST", `${routesUrl}/endpoints/${encodeURIComponent(resolved)}`, payload);
    if (!res.ok) {
      console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to configure endpoint rules", "Run wa webhook --help for the command format."))}`);
      process.exit(1);
    }

    console.log(`\n${EMOJI.ok} ${pc.green(`Rules updated for webhook "${resolved}".`)}\n`);
    if (res.allowlist) console.log(pair("Allowlist", res.allowlist.join(", ") || pc.dim("Empty")));
    if (res.exclusion) console.log(pair("Exclusion", pc.red(res.exclusion.join(", ")) || pc.dim("Empty")));
    console.log("");
    return;
  }

  if (action === "block") {
    return webhookBlock(rest, flags);
  }

  if (action === "unblock") {
    return webhookUnblock(rest[0], flags);
  }

  if (action === "blocked") {
    return webhookBlocked(flags);
  }

  if (action === "block-bots") {
    return webhookBlockBots(rest[0], flags);
  }

  console.error(`${EMOJI.fail} ${pc.red(`Unknown route action: "${action}"`)}`);
  console.error(`Supported actions: list, add, update, delete, fallback, endpoint, block, unblock, blocked, block-bots`);
  process.exit(1);
}

async function webhookBlock(positional, flags) {
  const contact = positional[0] || flags.contact;
  if (!contact) {
    console.error(`${EMOJI.fail} ${pc.red("Contact identifier, name, or pattern is required.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook block <contact>")} (e.g. "1807055946647697@bot", "Meta AI", "Muse", or "923001234567")`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/routes/blocked`, { contact });

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to block contact", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Blocked contact from triggering webhooks:`)} ${pc.bold(pc.red(contact))}\n`);
  if (res.blockedContacts && res.blockedContacts.length > 0) {
    console.log(pair("All Blocked Contacts", res.blockedContacts.join(", ")));
  }
  console.log(pair("Bot Auto-Block (@bot, Meta AI)", res.blockBots !== false ? pc.green("enabled") : pc.red("disabled")));
  console.log("");
}

async function webhookUnblock(contactArg, flags) {
  const contact = contactArg || flags.contact;
  if (!contact) {
    console.error(`${EMOJI.fail} ${pc.red("Contact identifier to unblock is required.")}`);
    console.error(`Usage: ${pc.cyan("wa webhook unblock <contact>")}`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(
    base,
    token,
    "DELETE",
    `${ROUTES.WEBHOOKS}/routes/blocked/${encodeURIComponent(contact)}`
  );

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to unblock contact", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green(`Unblocked contact:`)} ${pc.bold(contact)}\n`);
  if (res.blockedContacts && res.blockedContacts.length > 0) {
    console.log(pair("Remaining Blocked Contacts", res.blockedContacts.join(", ")));
  } else {
    console.log(pc.dim("No remaining blocked contacts."));
  }
  console.log("");
}

async function webhookBlocked(flags) {
  const { base, token } = await getClient();
  const res = await request(base, token, "GET", `${ROUTES.WEBHOOKS}/routes/blocked`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to retrieve blocked contacts", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  const blocked = res.blockedContacts || [];
  console.log(`\n${header("Webhook Blocked Contacts & Bot Protection")}\n`);
  console.log(pair("Bot Auto-Block (@bot, Meta AI)", res.blockBots !== false ? pc.green("enabled") : pc.red("disabled")));

  if (blocked.length === 0) {
    console.log(`\n${pc.dim("No specific contacts blocked.")} Use ${pc.cyan("wa webhook block <contact>")} to block one.\n`);
    return;
  }

  console.log(`\n${pc.bold("Blocked Senders / Contacts:")} (${blocked.length})\n`);
  for (const c of blocked) {
    console.log(`  ${pc.red("✖")} ${pc.bold(c)}`);
  }
  console.log("");
}

async function webhookBlockBots(arg, flags) {
  let enabled = true;
  if (flags.disable || arg === "disable" || arg === "off" || arg === "false") {
    enabled = false;
  }

  const { base, token } = await getClient();
  const res = await request(base, token, "POST", `${ROUTES.WEBHOOKS}/routes/block-bots`, { enabled });

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to update bot auto-blocking", "Run wa webhook --help for the command format."))}`);
    process.exit(1);
  }

  console.log(`\n${EMOJI.ok} ${pc.green("Bot auto-blocking updated:")} ${enabled ? pc.green("ENABLED") : pc.red("DISABLED")}\n`);
  if (enabled) {
    console.log(pc.dim("Messages from WhatsApp bots (ending in @bot, e.g. Meta AI / Muse) will NOT trigger webhooks."));
  } else {
    console.log(pc.yellow("Warning: Messages from WhatsApp bots (@bot) are now eligible to trigger webhooks."));
  }
  console.log("");
}

function webhookHelp() {
  console.log(`
${pc.bold("Usage:")} wa webhook <command> [options]

${pc.bold("Commands:")}
  ${pc.cyan("list")}                  List all registered webhook endpoints
  ${pc.cyan("add")} <url>             Register a new webhook endpoint (shows secret once)
  ${pc.cyan("get")} <id>              Show endpoint configuration details
  ${pc.cyan("update")} <id>           Update an existing endpoint
  ${pc.cyan("delete")} <id>           Delete a webhook endpoint
  ${pc.cyan("set-secret")} <id>       Configure signing secret via stdin, file, or env var
  ${pc.cyan("rotate")} <id>           Rotate signing secret (shows new secret once)
  ${pc.cyan("test")} <id>             Send an immediate test event to an endpoint
  ${pc.cyan("deliveries")}            View delivery history and queue records
  ${pc.cyan("retry")} <deliveryId>    Manually retry a failed or dead-letter delivery
  ${pc.cyan("stats")}                 View queue throughput and health statistics
  ${pc.cyan("clean")}                 Prune old delivery history records
  ${pc.cyan("block")} <contact>       Block a contact/bot from triggering webhooks (e.g. Meta AI)
  ${pc.cyan("unblock")} <contact>     Unblock a contact from webhooks
  ${pc.cyan("blocked")}               List all blocked contacts and bot auto-blocking status
  ${pc.cyan("block-bots")} [options]  Toggle automatic bot blocking (@bot, Meta AI, Muse)
  ${pc.cyan("route")} <action>        Manage contact-based webhook routing rules

Use wa setup webhook for guided setup. Wherever an endpoint ID is requested, you can paste its address instead.

${pc.bold("Route Actions:")}
  wa webhook route list                      List all contact rules, endpoint filters, and fallback
  wa webhook route add <contact> <epId> [--events <list>] Add contact route (optional event filter)
  wa webhook route update <id> [options]     Update route; --events all removes event filter
  wa webhook route delete <id>               Delete a routing rule
  wa webhook route fallback <epId>           Configure default fallback endpoint
  wa webhook route endpoint <epId>           Configure per-endpoint allowlist & exclusion rules
  wa webhook route block <contact>           Block a contact or bot from triggering webhooks
  wa webhook route unblock <contact>         Unblock a contact
  wa webhook route blocked                   List all blocked contacts and bot protection status
  wa webhook route block-bots [opts]         Toggle bot auto-blocking (@bot, Meta AI)

${pc.bold("Options:")}
  --profile <profile> Choose "generic", "openbot", or "openbot-self" when adding a webhook
  --name <str>        Human-readable endpoint label
  --events <list>     Comma-separated event names (default: "*")
  --allow-localhost   Permit loopback / localhost destinations
  --allow-lan         Permit private RFC1918 LAN destinations
  --secret-stdin      Paste a hidden secret and press Enter, or pipe a secret from a file
  --secret-file <path|secret> Read signing secret from file, or accept the secret value directly
  --secret-env <var>  Read signing secret from environment variable (inspectable via /proc)
  --status <status>   Filter deliveries by status (pending, failed, succeeded, dead_letter)
  --limit <n>         Pagination limit
  --offset <n>        Pagination offset
`);
}

module.exports = {
  cmdWebhook,
  readSecretFromFlags,
  resolveEndpoint,
};
