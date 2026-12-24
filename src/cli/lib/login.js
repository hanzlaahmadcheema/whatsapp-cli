"use strict";

const qrcode = require("qrcode-terminal");
const { ROUTES } = require("../../ipc/protocol");
const { TOKEN_HEADER } = require("../../ipc/token");

const REFRESHING = "Refreshing QR code… Wait for the new square before scanning.";

function loginDisplay(write, render = qrcode.generate.bind(qrcode)) {
  let generation = 0;
  let timer;
  function clear(message = REFRESHING) {
    clearTimeout(timer);
    generation++;
    write(message);
  }
  function accept(data) {
    if (data.event === "qr" && data.qr) {
      clear();
      const ms = Math.min(20_000, data.remainingMs ?? 20_000,
        (data.expiresAt ?? Date.now() + 20_000) - Date.now());
      if (!Number.isFinite(ms) || ms <= 0) return;
      const deadline = Date.now() + ms;
      const current = generation;
      timer = setTimeout(() => clear(), ms);
      render(data.qr, { small: true }, (square) => {
        if (generation === current && Date.now() < deadline) {
          write("Scan in WhatsApp → Linked devices → Link a device. Refreshes automatically.\n" + square);
        }
      });
    } else if (data.event === "state" && data.state !== "linking") {
      clear(data.state === "ready" ? "Linked and ready." : "Connecting to WhatsApp…");
    } else if (["logged_out", "auth_failure", "session.disconnected", "error", "qr_refreshing"].includes(data.event)) {
      clear();
    }
  }
  return { accept, clear };
}

async function streamLogin(base, token) {
  const out = process.stdout;
  // Alternate screen keeps replaced codes out of terminal scrollback.
  if (!out.isTTY) throw new Error("Open wa login in an interactive terminal to display the private QR code.");
  out.write("\x1b[?1049h");
  const display = loginDisplay((text) => out.write("\x1b[2J\x1b[H" + text + "\n"));
  const leave = () => out.write("\x1b[?1049l");
  const interrupt = () => { leave(); process.exit(130); };
  process.once("SIGINT", interrupt);
  try {
    display.clear();
    for (;;) {
      const controller = new AbortController();
      let timer;
      let linked = false;
      const watchdog = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 30_000);
      };
      try {
        watchdog();
        const response = await fetch(new URL(ROUTES.LOGIN, base), {
          headers: { [TOKEN_HEADER]: token, "x-wa-session": process.env.WA_SESSION || "session" },
          signal: controller.signal, redirect: "error",
        });
        if (!response.ok) throw new Error("Login stream failed: HTTP " + response.status);
        let buffer = "";
        const decoder = new TextDecoder();
        for await (const chunk of response.body) {
          watchdog();
          buffer += decoder.decode(chunk, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop();
          for (const block of blocks) {
            const line = block.split(/\r?\n/).find((l) => l.startsWith("data:"));
            if (!line) continue;
            let data;
            try { data = JSON.parse(line.slice(5)); } catch { continue; }
            display.accept(data);
            if (data.event === "state" && data.state === "ready") {
              linked = true;
              return;
            }
          }
        }
      } catch (err) {
        if (/^Login stream failed: HTTP 4(?!29)/.test(err.message)) throw err;
      } finally {
        clearTimeout(timer);
        controller.abort();
        if (!linked) display.clear("Reconnecting to WhatsApp…");
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } finally {
    leave();
    process.removeListener("SIGINT", interrupt);
  }
}

module.exports = { loginDisplay, streamLogin };
