"use strict";
// Owner Unexclude through the relay, Keep-implies-unblock, and unskip.
// Every author here is fictional.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..", "extension", "src");

const BATCH_ID = "b".repeat(64);
const GRAPHQL = "https://api.nexusmods.com/v2/graphql";

function harness(stored, { mods = [], authors = null, legacyNodes = [], version = "0.17.0" } = {}) {
  let listener;
  const events = {};
  const requests = [];
  const graphQl = [];
  const context = {
    AbortController, URL, console, performance: { now: () => 0 },
    setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout() {},
    browser: {
      runtime: { getManifest: () => ({ version }), onMessage: { addListener: fn => { listener = fn; } }, openOptionsPage: async () => {},
        onStartup: { addListener: fn => { events.startup = fn; } }, onInstalled: { addListener: fn => { events.installed = fn; } } },
      alarms: { create: async () => {}, onAlarm: { addListener: fn => { events.alarm = fn; } } },
      action: { onClicked: { addListener() {} } },
      tabs: { create: async () => ({}), onRemoved: { addListener() {} } },
      storage: { local: {
        get: async () => structuredClone(stored),
        set: async update => { Object.assign(stored, structuredClone(update)); }
      } }
    },
    fetch: async (url, request) => {
      requests.push({ url, request });
      if (url === GRAPHQL) {
        const body = JSON.parse(request.body);
        graphQl.push(body.query);
        const data = body.query.includes("keepProtectionGame")
          ? { game: { id: 1704 } }
          : { legacyMods: { nodes: legacyNodes } };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data }) };
      }
      if (url.endsWith("/decisions")) return { ok: true, json: async () => structuredClone(mods) };
      if (url.endsWith("/author-decisions")) {
        return { ok: true, json: async () => (authors ? { batchId: BATCH_ID, decisions: structuredClone(authors) } : { decisions: [] }) };
      }
      assert.ok(url.endsWith("/author-decisions/ack"), url);
      return { ok: true };
    }
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["api-core.js", "shared.js", "background.js"]) vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  const core = context.NexusCuratorCore;
  return {
    poll: () => listener({ type: "relay-poll" }),
    installed: () => events.installed(),
    reconcile: () => listener({ type: "reconcile-keep-protection" }),
    stored, requests, graphQl, core,
    blocked: author => core.isAuthorBlocked(core.stateFromStorage(stored), author),
    decision: mod => core.decisionFor(core.stateFromStorage(stored), mod),
    ack: () => {
      const sent = requests.find(r => r.url.endsWith("/author-decisions/ack"));
      return sent ? JSON.parse(sent.request.body) : null;
    }
  };
}

const exampleAuthor = { username: "ExampleAuthor", userId: "1001" };
const otherAuthor = { username: "OtherAuthor", userId: "2002" };
const include = (author, queuedAt = "2026-11-30T12:00:00Z") => ({ kind: "author", status: "included", queuedAt, author });
const blockedJournal = author => ({ kind: "author", status: "blocked", author: { ...author, addedAt: "2026-10-01T00:00:00Z" } });
const flushAll = () => new Promise(resolve => setTimeout(resolve, 0));

test("a relay Unexclude writes the Include-click journal entry and lifts the block", async () => {
  const stored = {
    blockedAuthors: [{ username: "ExampleAuthor", userId: "1001" }, otherAuthor],
    "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor)
  };
  const h = harness(stored, { authors: [include(exampleAuthor)] });
  assert.ok(h.blocked(exampleAuthor));
  const result = await h.poll();
  const entry = stored["nlcAuthorDecision:id%3A1001"];
  assert.equal(entry.kind, "author");
  assert.equal(entry.status, "included");
  assert.equal(entry.author.username, "ExampleAuthor");
  assert.equal(entry.author.userId, "1001");
  assert.ok(entry.author.addedAt);
  assert.equal(h.blocked(exampleAuthor), false);
  assert.equal(h.blocked(otherAuthor), true, "an unrelated block is untouched");
  assert.equal(result.authorIncluded, 1);
  assert.deepEqual(h.ack(), { batchId: BATCH_ID, applied: 1, protected: 0, included: 1, notBlocked: 0 });
});

test("an Unexclude for an author who is not blocked changes nothing and still acknowledges", async () => {
  const stored = { blockedAuthors: [otherAuthor] };
  const before = structuredClone(stored);
  const h = harness(stored, { authors: [include(exampleAuthor), include({ username: "NobodyAtAll", userId: "" })] });
  await h.poll();
  assert.deepEqual(stored, before);
  assert.equal(h.ack().included, 0);
  assert.equal(h.ack().notBlocked, 2);
});

test("repeating an Unexclude is idempotent", async () => {
  const stored = { "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor) };
  await harness(stored, { authors: [include(exampleAuthor)] }).poll();
  const first = structuredClone(stored);
  const again = harness(stored, { authors: [include(exampleAuthor)] });
  await again.poll();
  assert.deepEqual(stored, first);
  assert.equal(again.ack().notBlocked, 1);
});

test("an Unexclude by name alone resolves the member id from the block on record", async () => {
  const stored = { blockedAuthors: [{ username: "ExampleAuthor", userId: "1001" }] };
  const h = harness(stored, { authors: [include({ username: "exampleauthor", userId: "" })] });
  await h.poll();
  const entry = stored["nlcAuthorDecision:id%3A1001"];
  assert.equal(entry.status, "included");
  assert.equal(entry.author.userId, "1001");
  assert.equal(entry.author.username, "exampleauthor");
  assert.equal(h.blocked(exampleAuthor), false);
});

test("an Unexclude by id also clears a renamed, name-keyed legacy block", async () => {
  const stored = {
    "nlcAuthorDecision:name%3Aexampleauthor": blockedJournal({ username: "ExampleAuthor", userId: "" }),
    "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor)
  };
  const h = harness(stored, { authors: [include({ username: "", userId: "1001" })] });
  await h.poll();
  assert.equal(h.blocked({ username: "ExampleAuthor", userId: "" }), false);
  assert.equal(h.blocked(exampleAuthor), false);
});

test("an Unexclude reaches a block that a Keep was only masking", async () => {
  const stored = {
    "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor),
    modDecisions: [{ game: "skyrimspecialedition", modId: "42", status: "keep", author: "ExampleAuthor", authorUserId: "1001" }]
  };
  const h = harness(stored, { authors: [include(exampleAuthor)] });
  assert.equal(h.blocked(exampleAuthor), false, "masked by the Keep before");
  await h.poll();
  assert.equal(stored["nlcAuthorDecision:id%3A1001"].status, "included");
  assert.equal(h.ack().included, 1);
});

test("a stale block queued after an Unexclude in the same batch is vetoed", async () => {
  const stored = { "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor) };
  const h = harness(stored, { authors: [include(exampleAuthor), { kind: "author", status: "blocked", queuedAt: "2026-11-30T12:01:00Z", author: exampleAuthor }] });
  await h.poll();
  assert.equal(h.blocked(exampleAuthor), false);
  assert.equal(h.ack().protected, 1);
});

test("malformed Unexclude rows never write storage", async () => {
  const stored = { blockedAuthors: [exampleAuthor] };
  const before = structuredClone(stored);
  const h = harness(stored, { authors: [
    include({ username: "", userId: "" }),
    include({ username: "ExampleAuthor", userId: "../1001" }),
    include(exampleAuthor, "not-a-date"),
    include({ username: "x".repeat(201), userId: "" })
  ] });
  await h.poll();
  assert.deepEqual(stored, before);
});

test("the author poll announces protocol 2 and the extension version", async () => {
  const h = harness({}, { authors: [], version: "0.17.0" });
  await h.poll();
  const get = h.requests.find(r => r.url.endsWith("/author-decisions"));
  assert.equal(get.request.headers["X-NLC-Author-Relay"], "1");
  assert.equal(get.request.headers["X-NLC-Author-Protocol"], "2");
  assert.equal(get.request.headers["X-NLC-Extension-Version"], "0.17.0");
});

const keepRow = (modId, extra = {}) => ({ status: "keep", mod: { game: "skyrimspecialedition", modId: String(modId), title: `Mod ${modId}`, ...extra } });

test("a relay Keep carrying its uploader lifts that author's block like the Keep click", async () => {
  const stored = { "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor), blockedAuthors: [otherAuthor] };
  const h = harness(stored, { mods: [keepRow(42, { author: { username: "ExampleAuthor", userId: "1001" } })] });
  const result = await h.poll();
  assert.equal(stored["nlcAuthorDecision:id%3A1001"].status, "included");
  assert.equal(stored["nlcAuthorDecision:id%3A1001"].sourceId, "keep-protection");
  assert.equal(h.blocked(exampleAuthor), false);
  assert.equal(h.blocked(otherAuthor), true);
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "42" }).status, "keep");
  assert.equal(result.keepIncludedAuthors, 1);
  assert.equal(h.graphQl.length, 0, "no API call when the relay row names the uploader");
});

test("a relay Keep without an author is resolved through the Keep-protection lookup", async () => {
  const stored = {
    nexusApiKey: "test-key",
    "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor),
    "nlcAuthorDecision:id%3A2002": blockedJournal(otherAuthor)
  };
  const h = harness(stored, {
    mods: [keepRow(42)],
    legacyNodes: [{ modId: 42, author: "OtherAuthor", uploader: { memberId: 1001, name: "ExampleAuthor" } }]
  });
  await h.poll();
  const journal = stored["nlcModDecision:skyrimspecialedition%3A42"];
  assert.equal(journal.mod.author, "ExampleAuthor");
  assert.equal(journal.mod.authorUserId, "1001");
  assert.equal(h.blocked(exampleAuthor), false, "uploader");
  assert.equal(h.blocked(otherAuthor), false, "credited author");
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "42" }).status, "keep");
  assert.ok(h.graphQl.some(query => query.includes("legacyMods")));
});

test("a relay Keep by an author who is not blocked writes no author decision", async () => {
  const stored = { blockedAuthors: [otherAuthor] };
  const h = harness(stored, { mods: [keepRow(42, { author: exampleAuthor })] });
  await h.poll();
  assert.equal(Object.keys(stored).filter(key => key.startsWith("nlcAuthorDecision:")).length, 0);
  assert.equal(h.blocked(otherAuthor), true);
});

test("a relay Skip never lifts a block", async () => {
  const stored = { "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor) };
  const h = harness(stored, { mods: [{ status: "skip", mod: { game: "skyrimspecialedition", modId: "42", author: exampleAuthor } }] });
  await h.poll();
  assert.equal(h.blocked(exampleAuthor), true);
});

test("a queued Keep replaces a live Skip held in the journal and in the legacy list", async () => {
  const skip = { game: "skyrimspecialedition", modId: "42", status: "skip", author: "OtherAuthor", authorUserId: "2002" };
  const stored = {
    modDecisions: [skip, { game: "skyrimspecialedition", modId: "43", status: "skip" }],
    "nlcModDecision:skyrimspecialedition%3A42": { kind: "mod", status: "reviewed", mod: skip }
  };
  const h = harness(stored, { mods: [keepRow(42, { author: otherAuthor }), keepRow(43, { author: otherAuthor })] });
  await h.poll();
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "42" }).status, "keep");
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "43" }).status, "keep");
});

test("a queued unreviewed clears a live Skip from both the journal and the legacy list", async () => {
  const skip = { game: "skyrimspecialedition", modId: "42", status: "skip" };
  const stored = {
    modDecisions: [skip, { game: "unknown", modId: "43", status: "skip" }],
    "nlcModDecision:skyrimspecialedition%3A42": { kind: "mod", status: "reviewed", mod: skip }
  };
  const h = harness(stored, { mods: [
    { status: "unreviewed", mod: { game: "skyrimspecialedition", modId: "42" } },
    { status: "unreviewed", mod: { game: "skyrimspecialedition", modId: "43" } }
  ] });
  await h.poll();
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "42" }), undefined);
  assert.equal(h.decision({ game: "skyrimspecialedition", modId: "43" }), undefined, "legacy unknown-game Skip");
});

const journalKeep = modId => ({ kind: "mod", status: "reviewed", mod: { game: "skyrimspecialedition", modId: String(modId), status: "keep" }, sourceId: "curation-relay" });

test("the install-time pass enriches a journal Keep from its legacy copy when its author is not blocked", async () => {
  const stored = {
    modDecisions: [{ game: "skyrimspecialedition", modId: "42", status: "keep", author: "ExampleAuthor", authorUserId: "1001" }],
    "nlcModDecision:skyrimspecialedition%3A42": journalKeep(42),
    blockedAuthors: [otherAuthor]
  };
  const h = harness(stored);
  await h.reconcile();
  await flushAll();
  assert.equal(stored["nlcModDecision:skyrimspecialedition%3A42"].mod.authorUserId, "1001");
  assert.equal(stored["nlcModDecision:skyrimspecialedition%3A42"].sourceId, "curation-relay");
  assert.equal(h.blocked(otherAuthor), true);
  assert.equal(h.graphQl.length, 0);
  assert.equal(stored.keepProtectionReconciliation.enrichedKeepDecisions, 1);
  assert.equal(stored.keepProtectionReconciliation.heldForBlockedAuthors, 0);
});

test("the install-time pass leaves a deliberately excluded author blocked despite an old Keep", async () => {
  const stored = {
    nexusApiKey: "test-key",
    modDecisions: [{ game: "skyrimspecialedition", modId: "42", status: "keep", author: "ExampleAuthor", authorUserId: "1001" }],
    "nlcModDecision:skyrimspecialedition%3A42": journalKeep(42),
    "nlcModDecision:skyrimspecialedition%3A43": journalKeep(43),
    "nlcAuthorDecision:id%3A1001": blockedJournal(exampleAuthor),
    "nlcAuthorDecision:id%3A2002": blockedJournal(otherAuthor)
  };
  const h = harness(stored, { legacyNodes: [{ modId: 43, author: "OtherAuthor", uploader: { memberId: 3003, name: "ThirdAuthor" } }] });
  await h.installed();
  await flushAll(); await flushAll();
  for (const modId of ["42", "43"]) {
    const mod = stored[`nlcModDecision:skyrimspecialedition%3A${modId}`].mod;
    assert.equal(mod.author, undefined, `Keep ${modId} keeps no author`);
    assert.equal(mod.status, "keep");
  }
  assert.equal(h.blocked(exampleAuthor), true, "blocked uploader, from the legacy copy");
  assert.equal(h.blocked(otherAuthor), true, "blocked author credit, from the API");
  assert.equal(stored["nlcAuthorDecision:id%3A1001"].status, "blocked");
  assert.equal(stored.keepProtectionReconciliation.heldForBlockedAuthors, 2);
  assert.equal(stored.keepProtectionReconciliation.enrichedKeepDecisions, 0);
  assert.equal(h.graphQl.filter(query => query.includes("legacyMods")).length, 1, "the held legacy-copy Keep is not looked up again");
});
