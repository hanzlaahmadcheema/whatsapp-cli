"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { readSecretFromFlags } = require("../../src/cli/webhook");

test("--secret-file accepts the secret value directly when no such file exists", () => {
  assert.strictEqual(
    readSecretFromFlags({ "secret-file": "whsec_directvalue123" }),
    "whsec_directvalue123"
  );
});

test("--secret-file still reads the secret from an existing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-secret-"));
  const file = path.join(dir, "secret.key");
  fs.writeFileSync(file, "whsec_fromfile456\n");
  try {
    assert.strictEqual(
      readSecretFromFlags({ "secret-file": file }),
      "whsec_fromfile456"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
