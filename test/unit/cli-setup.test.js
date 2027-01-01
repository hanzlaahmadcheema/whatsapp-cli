"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setupLogin, setupWebhook } = require("../../src/cli/setup");
const { resolveEndpoint } = require("../../src/cli/webhook");
const { guidedSetup } = require("../../src/daemon/webhook-routes");
const { createEndpoint, listEndpoints, listRules, resolveDestinations, updateRule } = require("../../src/webhook");

function mockPrompt(answers) {
  const questions = [];
  return { questions, ask: async (label, options) => {
    assert.ok(answers.length, "Unexpected question: " + label);
    questions.push({ label, options });
    return answers.shift();
  } };
}

test("webhook setup validates inputs and lets the user correct the profile and secret after a 401", async () => {
  const prompt = mockPrompt(["other", "1", "example.net", "https://example.net/hook",
    "123", "+1 555 123 4567", "wrong-secret", "custom", "new-secret"]);
  const requests = [];
  const output = [];
  await setupWebhook({
    prompt, write: (line) => output.push(line),
    connect: async () => async (body) => {
      requests.push(body);
      return requests.length === 1 ? { ok: true, delivered: false, statusCode: 401 } : { ok: true, delivered: true };
    },
  });
  assert.deepEqual(requests.map(({ profile, sender }) => [profile, sender]),
    [["openbot", "15551234567@c.us"], ["generic", "15551234567@c.us"]]);
  assert.equal(requests[1].secret, "new-secret");
  assert.equal(prompt.questions.filter((question) => question.options?.secret).length, 2);
  assert.match(output.join("\n"), /secret or profile is wrong/);
  assert.match(output.at(-1), /✅/);
  assert.doesNotMatch(output.join("\n"), /wrong-secret|new-secret/);
});

test("login setup starts linking on Enter and cancels before linking", async () => {
  let starts = 0;
  const link = async () => { starts++; };
  for (const answer of ["cancel", ""]) {
    await setupLogin({ prompt: mockPrompt([answer]), write: () => {}, link });
  }
  assert.equal(starts, 1);
});

test("webhook commands can use an HTTPS address or an existing ID", async () => {
  const list = async () => [{ id: "wh_demo", url: "https://example.net/" }];
  assert.equal(await resolveEndpoint("https://EXAMPLE.net", list), "wh_demo");
  assert.equal(await resolveEndpoint("wh_existing", () => assert.fail("No lookup for an ID")), "wh_existing");
  await assert.rejects(resolveEndpoint("https://example.net/other", list), /No webhook has that address/);
});

test("webhook setup stops after a non-authentication failure", async () => {
  const prompt = mockPrompt(["generic", "https://example.net", "all", "test-secret"]);
  const output = [];
  await assert.rejects(setupWebhook({
    prompt, write: (line) => output.push(line),
    connect: async () => async (body) => {
      assert.equal(body.sender, "all");
      return { ok: true, delivered: false, statusCode: 404 };
    },
  }), /Run wa setup webhook again/);
  assert.match(output.join("\n"), /could not find that address/);
});

test("guided webhook setup saves only after a successful test and scopes the sender without changing older destinations", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-guided-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const legacy = createEndpoint({ url: "https://example.net/legacy" }, dataDir);
  const service = {
    withClient: async (_label, run) => run(),
    client: { getContactLidAndPhone: async () => [{ pn: "15551234567@c.us", lid: "985551234567@lid" }] },
  };
  const queue = { dataDir, timeoutMs: 3000 };
  const input = { url: "https://example.net/new", sender: "15551234567@c.us", secret: "test-secret", profile: "openbot" };
  const rejection = await guidedSetup({ service }, queue, input, async () => ({ success: false, statusCode: 401 }));
  assert.equal(rejection.statusCode, 401);
  assert.equal(listEndpoints(dataDir).length, 1);
  assert.equal(listRules(dataDir).length, 0);
  const success = await guidedSetup({ service }, queue, input, async (request) => {
    assert.equal(request.profile, "openbot");
    assert.equal(request.payload.event, "webhook.test");
    assert.doesNotMatch(JSON.stringify(request.payload), /15551234567|test-secret/);
    return { success: true };
  });
  assert.deepEqual(success, { ok: true, delivered: true, phoneOnly: false });
  const endpoints = listEndpoints(dataDir);
  const guided = endpoints.find((endpoint) => endpoint.id !== legacy.id);
  const [rule] = listRules(dataDir);
  assert.deepEqual(guided.routing.allowlist, ["15551234567@c.us", "985551234567@lid"]);
  assert.equal(rule.endpointId, guided.id);
  const destinations = (from, additional = {}) =>
    resolveDestinations({ event: "message.received", data: { from, ...additional } }, endpoints, dataDir).map((ep) => ep.id);
  assert.deepEqual(destinations("15551234567@c.us"), [legacy.id, guided.id]);
  assert.deepEqual(destinations("985551234567@lid"), [legacy.id, guided.id]);
  assert.deepEqual(destinations("15551234567@lid"), [legacy.id]);
  assert.deepEqual(destinations("15559876543@c.us", { senderName: "15551234567" }), [legacy.id]);
  assert.deepEqual(destinations("15551234567@c.us", { isGroup: true }), [legacy.id]);
  updateRule(rule.id, { enabled: false }, dataDir);
  assert.deepEqual(destinations("15551234567@c.us"), [legacy.id]);
  const duplicate = await guidedSetup({ service }, queue, input, () => assert.fail("Already saved"));
  assert.equal(duplicate.error.code, "WEBHOOK_EXISTS");
});
