"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..", "extension", "src");

function harness(stored, decisions, options = {}) {
  let listener;
  const requests = [];
  const events = {};
  const alarms = [];
  const context = {
    AbortController, URL, console, performance: { now: () => 0 },
    setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout() {},
    browser: {
      runtime: { getManifest: () => ({ version: "test" }), onMessage: { addListener: fn => { listener = fn; } }, openOptionsPage: async () => {},
        onStartup: { addListener: fn => { events.startup = fn; } }, onInstalled: { addListener: fn => { events.installed = fn; } } },
      alarms: { create: async (name, value) => { alarms.push({ name, ...value }); }, onAlarm: { addListener: fn => { events.alarm = fn; } } },
      action: { onClicked: { addListener() {} } },
      tabs: { create: async () => ({}), onRemoved: { addListener() {} } },
      storage: { local: {
        get: async () => structuredClone(stored),
        set: async update => { Object.assign(stored, structuredClone(update)); }
      } }
    },
    fetch: async (url, request) => {
      requests.push({ url, request });
      if (url.endsWith("/decisions")) return { ok: true, json: async () => [] };
      if (url.endsWith("/author-decisions")) return options.oldRelay
        ? { ok: false, status: 404 }
        : { ok: true, json: async () => ({ batchId: "a".repeat(64), decisions }) };
      assert.ok(url.endsWith("/author-decisions/ack"));
      assert.equal(request.headers["X-NLC-Author-Relay"], "1");
      if (options.beforeAck) options.beforeAck(stored);
      return { ok: !options.ackFails };
    }
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["api-core.js", "shared.js", "background.js"]) vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  return { poll: () => listener({ type: "relay-poll" }), stored, requests, events, alarms, core: context.NexusCuratorCore };
}

const author = { username: "ExampleAuthor", userId: "123" };
const decision = { kind: "author", status: "blocked", author, queuedAt: "2026-10-15T20:00:00Z" };

test("author relay writes journal before acknowledgement and preserves all unrelated state", async () => {
  const stored = { blockedAuthors: [{ username: "Old", userId: "456" }], modDecisions: [{ game: "skyrimspecialedition", modId: "42", status: "skip" }], settings: { showPageStatus: false }, nexusApiKey: "private-test-value" };
  const before = structuredClone(stored);
  const h = harness(stored, [decision], { beforeAck: value => assert.equal(value["nlcAuthorDecision:id%3A123"].status, "blocked") });
  const result = await h.poll();
  assert.equal(result.authorApplied, 1);
  assert.ok(h.core.isAuthorBlocked(h.core.stateFromStorage(stored), author));
  for (const key of Object.keys(before)) assert.deepEqual(stored[key], before[key]);
  assert.equal(h.requests.length, 3);
});

test("newer owner unexclude and Keep authors veto stale queued exclusions", async () => {
  const included = { kind: "author", status: "included", author: { ...author, addedAt: "2026-10-15T21:00:00Z" } };
  const stored = { "nlcAuthorDecision:id%3A123": included, modDecisions: [{ game: "skyrimspecialedition", modId: "42", status: "keep", author: "Kept", authorUserId: "789" }] };
  const h = harness(stored, [decision, { ...decision, author: { username: "Kept", userId: "789" } }]);
  const result = await h.poll();
  assert.equal(result.authorApplied, 0);
  assert.deepEqual(stored["nlcAuthorDecision:id%3A123"], included);
  assert.equal(stored["nlcAuthorDecision:id%3A789"], undefined);
  assert.equal(JSON.parse(h.requests.at(-1).request.body).protected, 2);
});

test("failed acknowledgement retries idempotently without losing author or mod state", async () => {
  const stored = { blockedAuthors: [], modDecisions: [] };
  const h = harness(stored, [decision], { ackFails: true });
  await h.poll(); await h.poll();
  assert.equal(h.core.stateFromStorage(stored).blockedAuthors.length, 1);
  assert.deepEqual(stored.modDecisions, []);
  assert.equal(h.requests.filter(r => r.url.endsWith("/author-decisions/ack")).length, 2);
});

test("old relay and malformed identities do not affect mod polling or write arbitrary storage keys", async () => {
  const h = harness({}, [], { oldRelay: true });
  assert.equal((await h.poll()).ok, true);
  assert.equal(h.requests.length, 2);
  const invalid = harness({}, [{ ...decision, author: { username: "Bad", userId: "../bad" } }, { ...decision, queuedAt: "not-a-date" }]);
  assert.equal((await invalid.poll()).authorApplied, 0);
  assert.deepEqual(Object.keys(invalid.stored), []);
});

test("browser startup delivers without any Nexus tab and recreates its MV3 wake alarm", async () => {
  const h = harness({}, [decision]);
  await h.events.startup();
  assert.ok(h.core.isAuthorBlocked(h.core.stateFromStorage(h.stored), author));
  assert.equal(h.alarms.length, 1);
  assert.equal(h.alarms[0].periodInMinutes, 1);
  assert.equal(h.requests.at(-1).url.endsWith("/author-decisions/ack"), true);
});

test("persistent alarm wakes relay delivery without visible-page heartbeats", async () => {
  const h = harness({}, [decision]);
  await h.events.alarm({ name: "unrelated" });
  assert.equal(h.requests.length, 0);
  await h.events.alarm({ name: "nlc-curation-delivery" });
  assert.ok(h.core.isAuthorBlocked(h.core.stateFromStorage(h.stored), author));
});

test("overlapping tab and alarm polls share one delivery transaction", async () => {
  const h = harness({}, [decision]);
  await Promise.all([h.poll(), h.poll(), h.events.alarm({ name: "nlc-curation-delivery" })]);
  assert.equal(h.requests.filter(r => r.url.endsWith("/decisions")).length, 1);
  assert.equal(h.requests.filter(r => r.url.endsWith("/author-decisions/ack")).length, 1);
});
