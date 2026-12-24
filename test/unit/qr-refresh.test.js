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
  let state = "UNPAIRED_IDLE";
  raw.pupPage = { evaluate: fn => {
    const window = { require: () => ({ Socket: { state }, Cmd: { refreshQR: () => refreshes++ } }) };
    return Promise.resolve(require("node:vm").runInNewContext("("+fn+")()", { window }));
  } };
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
  state = "CONNECTED";
  now += 20000;
  await service.refreshStaleQr();
  assert.equal(refreshes, 8);
  assert.equal(login.filter(e => e.qr).length, 8);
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
