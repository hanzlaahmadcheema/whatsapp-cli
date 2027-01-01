"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { WhatsAppService } = require("../../src/daemon/service");
const { SelfChat } = require("../../src/daemon/self-chat");
const { guidedSetup } = require("../../src/daemon/webhook-routes");
const { WebhookBridge, createEndpoint, listEndpoints, listRules } = require("../../src/webhook");
const { patchOutboundRegistration } = require("../../scripts/wwebjs-patch");

const phone = "15551234567@c.us";
const lid = "987654123456@lid";
const other = "15550001111@c.us";
const input = { profile: "openbot-self", url: "https://example.net/self", secret: "test-secret" };

test("self-chat setup guides unlinked users before testing a webhook", async () => {
  const result = await guidedSetup({ service: { state: "linking" } }, {}, input,
    () => assert.fail("Should not send a test while unlinked"));
  assert.equal(result.error.code, "SELF_CHAT_LOGIN_REQUIRED");
  assert.match(result.error.message, /wa setup login/);
});

test("self-chat delivers both own addresses and suppresses a reply emitted before send resolves, including after restart", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-self-chat-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const service = new WhatsAppService({ dataDir, persistentMessages: false });
  t.after(() => service.stop());
  const client = new EventEmitter();
  const makeMessage = (to, from, key, fromMe, remote = fromMe ? to : from) => ({
    id: { id: key, _serialized: `${fromMe}_${remote}_${key}`, fromMe, remote },
    fromMe, from, to, body: "A message", type: "chat",
  });
  const replyId = "AGENTREPLY1234";
  const window = {
    WWebJS: {},
    require: () => ({ newId: () => replyId }),
  };
  const fixture = `
    window.WWebJS.sendMessage = async (chat, content, options = {}) => {
        const newId = await window.require('WAWebMsgKey').newId();
        return emit(chat.id._serialized, content, newId);
    };`;
  const patched = patchOutboundRegistration(fixture);
  assert.equal(patchOutboundRegistration(patched), patched);
  vm.runInNewContext(patched, {
    window,
    emit(to, content, id) {
      const msg = makeMessage(to, lid, id, true);
      msg.body = content;
      client.emit("message_create", msg);
      return msg;
    },
  });
  client.info = { wid: { _serialized: phone } };
  client.pupPage = {
    evaluate: async () => window.WWebJS.waCliOutboundHook,
    exposeFunction: async (name, fn) => { window[name] = fn; },
  };
  client.getContactLidAndPhone = async () => [{ pn: phone, lid }];
  client.sendMessage = (target, body, options) =>
    window.WWebJS.sendMessage({ id: { _serialized: target } }, body, options);
  service.controller.client.client = client;
  service.controller.client.attachEvents(client);
  service.state = "ready";
  service.account = { number: "15551234567", me: phone };

  const legacy = createEndpoint({ url: "https://example.net/legacy" }, dataDir);
  const result = await guidedSetup({ service }, { dataDir }, input, async (attempt) => {
    assert.equal(attempt.profile, "openbot");
    assert.equal(attempt.payload.event, "webhook.test");
    return { success: true };
  });
  assert.equal(result.delivered, true);
  const self = listEndpoints(dataDir).find((ep) => ep.guidedScope === "self");
  assert.deepEqual(self.routing.allowlist, [phone, lid]);
  assert.equal(listRules(dataDir)[0].endpointId, self.id);

  const deliveries = [];
  const bridge = new WebhookBridge({ service, dataDir, recoveryCoordinator: null,
    queue: { enqueue: (delivery) => deliveries.push(delivery) } });
  bridge.start();
  t.after(() => bridge.stop());

  client.emit("message_create", makeMessage(phone, lid, "HUMANPHONE123", true));
  client.emit("message_create", makeMessage(lid, lid, "HUMANLID1234", false));
  client.emit("message_create", makeMessage(phone, lid, "HUMANLID1234", true));
  client.emit("message_create", makeMessage(phone, other, "OTHERSENDER123", false));
  client.emit("message_create", makeMessage(other, phone, "OTHERCHAT123", true));
  client.emit("message_create", makeMessage(phone, "15551234567@lid", "UNVERIFIED123", false));

  const agentSend = await service.send({ to: lid, body: "The agent reply" });
  assert.equal(agentSend.ok, true);
  const delivered = deliveries.filter((item) => item.endpointId === self.id);
  assert.deepEqual(delivered.map((item) => item.payload.data.chatId), [phone, lid]);
  assert.ok(delivered.every((item) => item.payload.data.from === item.payload.data.chatId));
  assert.ok(delivered.every((item) => item.payload.data.isSelfChat && !item.payload.data.fromMe));
  assert.ok(deliveries.some((item) => item.endpointId === legacy.id && item.payload.data.from === other));
  assert.ok(!deliveries.some((item) => item.payload.data.body === "The agent reply"));

  const restarted = new SelfChat(dataDir);
  await restarted.prepare(client);
  const migratedReply = makeMessage(phone, lid, replyId, true);
  assert.equal(restarted.destination(client, migratedReply, { chatId: phone }), null);
});
