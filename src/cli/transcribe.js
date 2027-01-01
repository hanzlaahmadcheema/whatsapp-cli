"use strict";

const { explainError } = require("./lib/errors");
const { pickItem } = require("./lib/lookup");

const { ensureDaemon, request } = require("./lib/transport");
const { ROUTES } = require("../ipc/protocol");
const { DEFAULT_MODEL_KEY, DEFAULT_MODEL_REPO } = require("../transcription/constants");
const { pc, EMOJI, header, section, pair, table } = require("./lib/theme");

async function getClient() {
  const daemon = await ensureDaemon();
  return { base: daemon.base, token: daemon.token };
}

/**
 * Main entry point for `wa transcribe <subcommand>`
 */
async function cmdTranscribe(argv) {
  const sub = argv.flags?.help || argv.flags?.h ? "help" : argv.positional[0] || "status";
  const restPositional = argv.positional.slice(1);
  const flags = argv.flags || {};

  switch (sub.toLowerCase()) {
    case "status":
      return transcribeStatus(flags);
    case "list":
    case "ls":
      return transcribeList(flags);
    case "show":
    case "get":
      return transcribeShow(restPositional[0], flags);
    case "retry":
      return transcribeRetry(restPositional[0], flags);
    case "run":
    case "enqueue":
      return transcribeRun(restPositional[0], flags);
    case "help":
      return transcribeHelp();
    default:
      // If the first argument looks like a message ID, treat as `show`
      if (sub.includes("_") || sub.includes("@") || restPositional.length === 0) {
        return transcribeShow(sub, flags);
      }
      return transcribeHelp();
  }
}

async function transcribeStatus(flags) {
  const { base, token } = await getClient();
  const res = await request(base, token, "GET", `${ROUTES.TRANSCRIPTION}/status`);

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to fetch transcription status", "Run wa transcribe list to find a voice note, or wa transcribe status to check setup."))}`);
    process.exit(1);
  }

  const s = res;
  console.log(`\n${header("Speech-to-Text Status")}\n`);

  console.log(pair("Service Enabled", s.enabled ? pc.green("yes") : pc.red("no")));
  console.log(pair("Model Name", pc.bold(s.model || s.modelKey || DEFAULT_MODEL_KEY)));
  console.log(pair("Model Repo", pc.cyan(s.modelRepo || DEFAULT_MODEL_REPO)));
  console.log(pair("Device", pc.bold(s.device || "cpu")));
  console.log(pair("Compute Type", pc.bold(s.computeType || "int8")));
  console.log(pair("Language Mode", pc.dim(s.language || "auto-detect (Urdu/English/Spanish/German)")));

  const modelStatusText = s.modelAvailable
    ? pc.green("cached & ready (offline)")
    : pc.red("not found locally");
  console.log(pair("Model Cache", modelStatusText));
  if (!s.modelAvailable && s.modelError) {
    console.log(pair("Setup Required", pc.yellow(s.modelError)));
  }
  if (s.resolvedModelPath) {
    console.log(pair("Model Cache Path", pc.dim(s.resolvedModelPath)));
  }

  const stats = s.stats || {};
  console.log(`\n${section("Queue & Storage Metrics")}`);
  console.log(`  ${pair("Active Jobs", pc.bold(String(s.activeJobs || 0)))}`);
  console.log(`  ${pair("Queued (In-Memory)", pc.bold(String(s.queueLength || 0)))}`);
  console.log(`  ${pair("Pending in Store", pc.yellow(String(stats.pending || 0)))}`);
  console.log(`  ${pair("Completed", pc.green(String(stats.completed || 0)))}`);
  console.log(`  ${pair("Failed", pc.red(String(stats.failed || 0)))}`);
  console.log(`  ${pair("Total Stored", pc.bold(String(stats.total || 0)))}`);
  console.log();
}

async function transcribeList(flags) {
  const { base, token } = await getClient();
  const limit = flags.limit || flags.n || 20;
  const status = flags.status || null;

  let url = `${ROUTES.TRANSCRIPTION}/list?limit=${encodeURIComponent(limit)}`;
  if (status) {
    url += `&status=${encodeURIComponent(status)}`;
  }

  const res = await request(base, token, "GET", url);
  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to list transcripts", "Run wa transcribe list to find a voice note, or wa transcribe status to check setup."))}`);
    process.exit(1);
  }

  const transcripts = res.transcripts || [];
  if (transcripts.length === 0) {
    console.log(`${pc.dim("No transcripts found.")} Incoming audio notes will be transcribed automatically.`);
    return;
  }

  console.log(`\n${pc.bold("Recent Audio Transcripts:")} (showing ${transcripts.length} of ${res.total || transcripts.length})\n`);

  const rows = [
    [
      pc.bold("MESSAGE ID"),
      pc.bold("STATUS"),
      pc.bold("LANG"),
      pc.bold("DURATION"),
      pc.bold("TIME"),
      pc.bold("TRANSCRIPT EXCERPT"),
    ],
  ];

  for (const t of transcripts) {
    let statusText;
    switch (t.status) {
      case "completed":
        statusText = pc.green("completed");
        break;
      case "processing":
        statusText = pc.yellow("processing");
        break;
      case "failed":
        statusText = pc.red("failed");
        break;
      default:
        statusText = pc.dim(t.status || "pending");
    }

    const shortId = t.messageId || "-";
    const lang = t.language || "-";
    const dur = t.duration ? `${Number(t.duration).toFixed(1)}s` : "-";
    const dateStr = t.createdAt ? new Date(t.createdAt).toLocaleTimeString() : "-";
    let textExcerpt = t.text ? t.text.replace(/\s+/g, " ").trim() : "";
    if (textExcerpt.length > 40) {
      textExcerpt = textExcerpt.slice(0, 37) + "...";
    }
    if (!textExcerpt && t.status === "failed") {
      textExcerpt = pc.red(t.error ? t.error.slice(0, 35) : "error");
    }

    rows.push([
      pc.cyan(shortId),
      statusText,
      pc.magenta(lang),
      pc.dim(dur),
      pc.dim(dateStr),
      textExcerpt || pc.dim("(empty)"),
    ]);
  }

  console.log(table(rows) + "\n");
}

async function transcribeShow(messageId, flags) {
  if (!messageId && process.stdin.isTTY && process.stdout.isTTY) {
    const { base, token } = await getClient();
    const recent = await request(base, token, "GET", `${ROUTES.TRANSCRIPTION}/list?limit=10`);
    if (!recent.ok) throw new Error("Could not read recent transcripts. Run wa transcribe status to check setup.");
    const item = await pickItem(recent.transcripts || [], "transcripts", (entry) =>
      (entry.text || (entry.status === "failed" ? "Transcription failed" : "Voice note")).slice(0, 80));
    if (!item) return;
    messageId = item.messageId;
  }
  if (!messageId) {
    console.error(`${EMOJI.fail} ${pc.red("Error:")} Message ID is required. Example: wa transcribe show <message-id>`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(
    base,
    token,
    "GET",
    `${ROUTES.TRANSCRIPTION}/${encodeURIComponent(messageId)}`
  );

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, `Transcript not found for "${messageId}"`, "Run wa transcribe list to find a voice note, or wa transcribe status to check setup."))}`);
    process.exit(1);
  }

  const t = res.transcript;
  console.log(`\n${header("Audio Transcript Details")}\n`);

  console.log(pair("Message ID", pc.cyan(t.messageId)));
  if (t.chatId) console.log(pair("Chat ID", pc.bold(t.chatId)));
  if (t.sender) console.log(pair("Sender", pc.bold(t.sender)));
  if (t.createdAt) console.log(pair("Created At", new Date(t.createdAt).toLocaleString()));

  let statusText = pc.green("completed");
  if (t.status === "processing") statusText = pc.yellow("processing");
  if (t.status === "pending") statusText = pc.dim("pending");
  if (t.status === "failed") statusText = pc.red("failed");
  console.log(pair("Status", statusText));

  if (t.duration) console.log(pair("Audio Duration", `${Number(t.duration).toFixed(2)}s`));
  if (t.language) {
    if (t.isMultilingual && Array.isArray(t.languages) && t.languages.length > 1) {
      console.log(
        pair(
          "Languages",
          `${pc.bold(t.languages.map((l) => l.toUpperCase()).join(", "))} ${pc.cyan("[Multilingual / Code-Switching]")}`
        )
      );
    } else {
      console.log(
        pair(
          "Language",
          `${pc.bold(t.language.toUpperCase())} ${t.isUrdu || t.isRtl ? pc.magenta("[RTL / Urdu Script]") : ""}`
        )
      );
    }
  }
  if (t.languageProbability !== undefined) {
    console.log(pair("Language Probability", `${(Number(t.languageProbability) * 100).toFixed(1)}%`));
  }
  if (t.processingTimeMs || t.processingTime) {
    const timeVal = t.processingTimeMs ? t.processingTimeMs / 1000 : t.processingTime;
    console.log(pair("Inference Time", `${Number(timeVal).toFixed(2)}s`));
  }
  if (t.audioPath || t.mediaPath) console.log(pair("Audio File", pc.dim(t.audioPath || t.mediaPath)));

  if (t.error) {
    console.log(`\n${section("Error Details")}`);
    console.log(pc.red(`  ${t.error}`));
    if (t.attempts) console.log(pair("Attempts", String(t.attempts)));
  }

  const textToDisplay = (t.isMultilingual && t.formattedText) ? t.formattedText : t.text;
  if (textToDisplay) {
    console.log(`\n${section("Transcript Text")}`);
    console.log();
    // Display indented text cleanly
    const lines = textToDisplay.split("\n");
    for (const line of lines) {
      console.log(`  ${pc.bold(line)}`);
    }
  }

  if (Array.isArray(t.segments) && t.segments.length > 0) {
    console.log(`\n${section("Segments & Timestamps")}\n`);
    const hasLangs = t.segments.some((s) => s.language);
    const segRows = [
      hasLangs
        ? [pc.bold("START"), pc.bold("END"), pc.bold("LANG"), pc.bold("TEXT")]
        : [pc.bold("START"), pc.bold("END"), pc.bold("TEXT")],
    ];
    for (const seg of t.segments) {
      const start = typeof seg.start === "number" ? `${seg.start.toFixed(2)}s` : "-";
      const end = typeof seg.end === "number" ? `${seg.end.toFixed(2)}s` : "-";
      const langCol = seg.language ? pc.magenta(seg.language.toUpperCase()) : "-";
      if (hasLangs) {
        segRows.push([pc.dim(start), pc.dim(end), langCol, seg.text || ""]);
      } else {
        segRows.push([pc.dim(start), pc.dim(end), seg.text || ""]);
      }
    }
    console.log(table(segRows));
  }

  console.log();
}

async function transcribeRetry(messageId, flags) {
  if (!messageId) {
    console.error(`${EMOJI.fail} ${pc.red("Error:")} Message ID is required. Example: wa transcribe retry <message-id>`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(base, token, "POST", `${ROUTES.TRANSCRIPTION}/retry`, {
    messageId,
  });

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to retry transcription", "Run wa transcribe list to find a voice note, or wa transcribe status to check setup."))}`);
    process.exit(1);
  }

  console.log(`${EMOJI.success} ${pc.green("Transcription re-enqueued successfully for")} ${pc.cyan(messageId)}`);
}

async function transcribeRun(messageId, flags) {
  if (!messageId) {
    console.error(`${EMOJI.fail} ${pc.red("Error:")} Message ID is required. Example: wa transcribe run <message-id>`);
    process.exit(1);
  }

  const { base, token } = await getClient();
  const res = await request(base, token, "POST", `${ROUTES.TRANSCRIPTION}/transcribe`, {
    messageId,
  });

  if (!res.ok) {
    console.error(`${EMOJI.fail} ${pc.red(explainError(res.error, "Failed to enqueue transcription", "Run wa transcribe list to find a voice note, or wa transcribe status to check setup."))}`);
    process.exit(1);
  }

  console.log(`${EMOJI.success} ${pc.green("Transcription enqueued for")} ${pc.cyan(messageId)}`);
}

function transcribeHelp() {
  console.log(`
${header("wa transcribe — Voice note transcripts")}

${pc.bold("USAGE")}
  ${pc.cyan("wa transcribe status")}                         Check if voice note transcription is ready
  ${pc.cyan("wa transcribe list [--limit <n>] [--status <s>]")} List recent audio transcription records
  ${pc.cyan("wa transcribe show <message-id>")}               View full transcript, segments, RTL formatting, and timestamps
  ${pc.cyan("wa transcribe retry <message-id>")}              Re-enqueue a failed transcription job
  ${pc.cyan("wa transcribe run <message-id>")}                Manually trigger transcription for an audio message

${pc.bold("OPTIONS")}
  ${pc.dim("--limit, -n <n>")}     Number of records to list (default: 20)
  ${pc.dim("--status <s>")}        Filter by status: pending, processing, completed, failed
`);
}

module.exports = {
  cmdTranscribe,
};
