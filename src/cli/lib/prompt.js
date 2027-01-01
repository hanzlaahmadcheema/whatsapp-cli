"use strict";

const readline = require("node:readline/promises");
const { Writable } = require("node:stream");

function terminalPrompt(input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY) {
    throw new Error("Open PowerShell, Windows Terminal, or a Linux terminal and run this command there.");
  }
  let hidden = false;
  const display = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) output.write(chunk, encoding);
      done();
    },
  });
  display.columns = output.columns;
  const reader = readline.createInterface({ input, output: display, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  reader.on("SIGINT", () => reader.close());
  reader.on("close", () => cancel.abort());
  return {
    async ask(label, { secret = false } = {}) {
      hidden = secret;
      if (secret) output.write(label);
      try {
        return (await reader.question(secret ? "" : label, { signal: cancel.signal })).trim();
      } catch (error) {
        if (cancel.signal.aborted) {
          const stopped = new Error("Setup cancelled. Run the command again when you’re ready.");
          stopped.code = "INPUT_CANCELLED";
          throw stopped;
        }
        throw error;
      } finally {
        hidden = false;
        if (secret) output.write("\n");
      }
    },
    close: () => reader.close(),
  };
}

module.exports = { terminalPrompt };
