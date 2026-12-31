"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { WhatsAppService } = require("../../src/daemon/service");
const { DaemonServer } = require("../../src/daemon/server");
const { loginDisplay } = require("../../src/cli/lib/login");

function fixture(t) {
  const service = new WhatsAppService({ persistentMessages: false });
  t.after(() => service.stop());
  const wrapper = service.controller.client;
  const raw = new EventEmitter();
  wrapper.client = raw;
  wrapper.attachEvents(raw);
  wrapper.setState("connecting");
  return { service, wrapper, raw };
}

function subscribe(t, service, route) {
  const res = new EventEmitter();
  const events = [];
  res.writeHead = () => {};
  res.write = (frame) => {
    const line = frame.split("\n").find(l => l.startsWith("data: "));
    if (line) events.push(JSON.parse(line.slice(6)));
  };
  new DaemonServer({ service }).sse(res, route);
  t.after(() => res.emit("close"));
  return events;
}

test("rotations reach login only, stale pages and cached codes cannot replace the current QR", t => {
  const { service, wrapper, raw } = fixture(t);
  const receive = subscribe(t, service, "/receive");
  const states = [];
  service.on("state", state => states.push(state));
  raw.emit("qr", "first");
  const login = subscribe(t, service, "/login");
  raw.emit("qr", "second");
  raw.emit("qr", "second");
  const current = wrapper.client = new EventEmitter();
  wrapper.attachEvents(current);
  current.emit("qr", "third");
  raw.emit("qr", "obsolete");
  raw.emit("authenticated");
  assert.equal(service.currentQrEvent().qr, "third");
  assert.deepEqual(login.filter(e => e.qr).map(e => e.qr), ["first", "second", "third"]);
  assert.equal(receive.some(e => e.qr), false);
  service.lastQrAt -= 21_000;
  assert.equal(subscribe(t, service, "/login").some(e => e.qr), false);
  current.emit("qr", "fourth");
  current.emit("authenticated");
  assert.deepEqual(states, ["linking", "syncing"]);
  assert.equal(wrapper.latestQr, null);
  assert.equal(service.currentQrEvent(), null);
  assert.equal(subscribe(t, service, "/login").some(e => e.qr), false);
});

test("an in-flight readiness probe cannot override a newer linking request", async t => {
  const { service, raw } = fixture(t);
  let finish;
  raw.getChats = () => new Promise(resolve => { finish = resolve; });
  raw.getContactById = async () => ({});
  const pending = service.controller.handleReadinessProbe();
  raw.emit("qr", "scan");
  finish([]);
  assert.equal(await pending, false);
  assert.equal(service.state, "linking");
  assert.equal(service.currentQrEvent().qr, "scan");
});

test("over two minutes of rotations, expired codes stay hidden while an idle page refreshes", async t => {
  const { service, raw } = fixture(t);
  const login = subscribe(t, service, "/login");
  let refreshes = 0;
  mockPage(raw, "UNPAIRED_IDLE", () => refreshes++);
  let now = 1000000;
  t.mock.method(Date, "now", () => now);
  for (let rotation = 0; rotation < 8; rotation++) {
    raw.emit("qr", "code-" + rotation);
    assert.equal(service.currentQrEvent().qr, "code-" + rotation);
    await service.refreshStaleQr();
    now += 20000;
    assert.equal(service.currentQrEvent(), null);
    await Promise.all([service.refreshStaleQr(), service.refreshStaleQr()]);
    assert.equal(refreshes, rotation + 1);
  }
  mockPage(raw, "CONNECTED", () => refreshes++);
  now += 20000;
  await service.refreshStaleQr();
  assert.equal(refreshes, 8);
  assert.equal(login.filter(e => e.qr).length, 8);
});

function mockPage(raw, state, refreshQR) {
  raw.pupPage = {
    evaluate(fn, ...args) {
      const window = { require: () => ({ Socket: { state }, Cmd: { refreshQR } }) };
      return require("node:vm").runInNewContext("(" + fn + ")(...args)", { window, args });
    },
  };
}

for (const state of ["PAIRING", "UNPAIRED", "UNPAIRED_IDLE"]) {
  test("a stale login QR refreshes in " + state + " without replacing the page", async t => {
    const { service, raw } = fixture(t);
    const recover = t.mock.method(service, "recoverFromFrameFailure", async () => {});
    const refresh = t.mock.fn();
    mockPage(raw, state, refresh);
    raw.emit("qr", "old");
    service.lastQrAt -= 21_000;
    const login = subscribe(t, service, "/login");
    await new Promise(resolve => setImmediate(resolve));
    await service.refreshStaleQr();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(recover.mock.callCount(), 0);
    assert.equal(login.some(e => e.qr), false);
    raw.emit("qr", "rotated");
    assert.deepEqual(login.filter(e => e.qr).map(e => e.qr), ["rotated"]);
  });
}

test("linking recovers if a pairing page never produces a new code", async t => {
  const { service, raw } = fixture(t);
  const recover = t.mock.method(service, "recoverFromFrameFailure", async () => {});
  let now = 1000000;
  t.mock.method(Date, "now", () => now);
  raw.emit("qr", "old");
  now += 20_000;
  mockPage(raw, "PAIRING", () => {});
  await service.refreshStaleQr();
  now += 20_000;
  subscribe(t, service, "/login");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recover.mock.calls.map(call => call.arguments), [["login_requested"]]);
});

test("a closed page recovers once across simultaneous login streams", async t => {
  const { service, raw } = fixture(t);
  const recover = t.mock.method(service, "recoverFromFrameFailure", async () => {});
  raw.emit("qr", "old");
  service.lastQrAt -= 21_000;
  raw.pupPage = { isClosed: () => true };
  subscribe(t, service, "/login");
  subscribe(t, service, "/login");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recover.mock.callCount(), 1);
});

test("late refresh failure cannot interrupt authentication", async t => {
  const { service, raw } = fixture(t);
  const recover = t.mock.method(service, "recoverFromFrameFailure", async () => {});
  raw.emit("qr", "old");
  service.lastQrAt -= 21_000;
  raw.pupPage = { evaluate: async () => { throw new Error("navigation"); } };
  subscribe(t, service, "/login");
  raw.emit("authenticated");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.state, "syncing");
  assert.equal(recover.mock.callCount(), 0);
});

test("QR diagnostics distinguish drops, evaluation errors and timeout without logging payloads", async t => {
  const { service, wrapper, raw } = fixture(t);
  const logs = [];
  t.mock.method(console, "info", (...args) => logs.push(args.join(" ")));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  raw.emit("qr", "private-fixture");
  raw.emit("qr", "private-fixture");
  raw.emit("qr", "");
  t.mock.timers.tick(20_000);
  raw.pupPage = { evaluate: async () => { throw new Error("private-fixture"); } };
  assert.equal(await service.refreshStaleQr(), "recover");
  await service.refreshStaleQr();
  t.mock.timers.tick(10_000);
  raw.pupPage.evaluate = () => new Promise(() => {});
  const pending = service.refreshStaleQr();
  t.mock.timers.tick(5000);
  assert.equal(await pending, "recover");
  wrapper.client = new EventEmitter();
  raw.emit("qr", "private-fixture");
  for (const condition of ["duplicate", "empty", "obsolete", "throttled", "page open", "evaluation threw", "evaluation timeout"]) {
    assert.ok(logs.some(line => line.includes(condition)), condition);
  }
  assert.doesNotMatch(logs.join("\n"), /private-fixture/);
});

test("terminal clears old QR on rotation, expiry, authentication and disconnect", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let screen;
  const display = loginDisplay(text => { screen = text; }, (value, _, done) => done(value));
  const show = qr => display.accept({ event: "qr", qr, remainingMs: 3000 });
  show("first");
  t.mock.timers.tick(1000);
  show("second");
  t.mock.timers.tick(2000);
  assert.match(screen, /second/);
  assert.doesNotMatch(screen, /first/);
  t.mock.timers.tick(1000);
  assert.match(screen, /Refreshing/);
  display.accept({event: "qr", qr: "stale", expiresAt: Date.now()});
  assert.doesNotMatch(screen, /stale/);
  show("third");
  display.accept({event:"state", state:"syncing"});
  assert.doesNotMatch(screen, /third/);
  show("fourth");
  display.accept({event:"session.disconnected"});
  assert.doesNotMatch(screen, /fourth/);
});
