"use strict";

const test = require("node:test");
const assert = require("node:assert");

const { parseArgs } = require("../../src/cli/args");

test("parses login without arguments", () => {
  const r = parseArgs(["login"]);
  assert.equal(r.command, "login");
  assert.deepEqual(r.positional, []);
});

test("parses send with number and message body", () => {
  const r = parseArgs(["send", "+15551234567", "hello", "there"]);
  assert.equal(r.command, "send");
  assert.deepEqual(r.positional, ["+15551234567", "hello", "there"]);
});

test("parses --flag value and --flag=value forms", () => {
  const r1 = parseArgs(["chats", "--limit", "5"]);
  assert.equal(r1.flags.limit, "5");
  const r2 = parseArgs(["history", "15551234567@c.us", "--limit=10"]);
  assert.equal(r2.flags.limit, "10");
});

test("treats unknown leading token as usage error context", () => {
  const r = parseArgs(["pizza"]);
  assert.equal(r.command, null);
  assert.deepEqual(r.positional, ["pizza"]);
});

test("courses the short dash flags", () => {
  const r = parseArgs(["send", "-g", "123@c.us", "hi"]);
  assert.equal(r.flags.g, "123@c.us");
});

test("parses chat and live commands with contact and flags", () => {
  const r1 = parseArgs(["chat", "923266900001", "--limit", "20"]);
  assert.equal(r1.command, "chat");
  assert.deepEqual(r1.positional, ["923266900001"]);
  assert.equal(r1.flags.limit, "20");

  const r2 = parseArgs(["live", "15551234567@c.us"]);
  assert.equal(r2.command, "live");
  assert.deepEqual(r2.positional, ["15551234567@c.us"]);
});

test("parses transcribe command with subcommands and flags", () => {
  const r1 = parseArgs(["transcribe", "status"]);
  assert.equal(r1.command, "transcribe");
  assert.deepEqual(r1.positional, ["status"]);

  const r2 = parseArgs(["transcribe", "list", "--limit", "10", "--status", "completed"]);
  assert.equal(r2.command, "transcribe");
  assert.deepEqual(r2.positional, ["list"]);
  assert.equal(r2.flags.limit, "10");
  assert.equal(r2.flags.status, "completed");

  const r3 = parseArgs(["transcribe", "show", "false_12345@c.us_ABCDEF"]);
  assert.equal(r3.command, "transcribe");
  assert.deepEqual(r3.positional, ["show", "false_12345@c.us_ABCDEF"]);
});