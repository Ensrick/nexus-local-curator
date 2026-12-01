"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const Core = require("../extension/src/shared.js");

test("parses Nexus mod URLs", () => {
  assert.deepEqual(Core.parseModUrl("https://www.nexusmods.com/skyrimspecialedition/mods/170344?tab=files"), {
    game: "skyrimspecialedition",
    modId: "170344",
    sourceUrl: "https://www.nexusmods.com/skyrimspecialedition/mods/170344?tab=files"
  });
  assert.equal(Core.parseModUrl("https://www.nexusmods.com/profile/example"), null);
});

test("reads author and mod identity from a Nexus tile", () => {
  const dom = new JSDOM(`
    <div data-e2eid="mod-tile">
      <a data-e2eid="mod-tile-title" href="https://www.nexusmods.com/skyrimspecialedition/mods/42">Useful Mod</a>
      <a data-e2eid="user-link" href="https://www.nexusmods.com/profile/SomeAuthor">
        <img src="https://avatars.nexusmods.com/123456/100"><span>SomeAuthor</span>
      </a>
    </div>`, { url: "https://www.nexusmods.com/skyrimspecialedition/mods" });
  const result = Core.readModTile(dom.window.document.querySelector("[data-e2eid=mod-tile]"));
  assert.equal(result.key, "skyrimspecialedition:42");
  assert.equal(result.author.username, "SomeAuthor");
  assert.equal(result.author.userId, "123456");
});

test("migrates the prototype string arrays", () => {
  const state = Core.normaliseState({
    blockedAuthors: ["Alice", "alice", "Bob"],
    blockedMods: ["https://www.nexusmods.com/skyrimspecialedition/mods/12", "34"]
  });
  assert.equal(state.schemaVersion, 6);
  assert.equal(state.blockedAuthors.length, 2);
  assert.equal(state.modDecisions.length, 2);
  assert.equal(state.modDecisions.find(item => item.modId === "12").status, "skip");
});

test("matches blocked authors by ID or case-insensitive username", () => {
  const state = Core.normaliseState({
    blockedAuthors: [{ username: "OldName", userId: "99" }]
  });
  assert.equal(Core.isAuthorBlocked(state, { username: "oldname" }), true);
  assert.equal(Core.isAuthorBlocked(state, { username: "NewName", userId: "99" }), true);
  assert.equal(Core.isAuthorBlocked(state, { username: "Other", userId: "100" }), false);
});

test("indexes large author lists by either public ID or username", () => {
  const index = Core.createAuthorIndex([
    { username: "OldName", userId: "99" },
    { username: "NameOnly" }
  ]);
  assert.equal(Core.authorIndexHas(index, { username: "NewName", userId: "99" }), true);
  assert.equal(Core.authorIndexHas(index, { username: "oldname" }), true);
  assert.equal(Core.authorIndexHas(index, { username: "NAMEONLY" }), true);
  assert.equal(Core.authorIndexHas(index, { username: "Other", userId: "100" }), false);
});

test("replays per-author and per-mod storage decisions over the legacy arrays", () => {
  const blocked = { username: "QueuedBlock", userId: "20", addedAt: "2026-01-01T00:00:00.000Z" };
  const reviewed = { username: "WasBlocked", userId: "10", addedAt: "2026-01-01T00:00:00.000Z" };
  const mod = { game: "skyrimspecialedition", modId: "42", status: "keep", title: "Queued Mod" };
  const stored = {
    schemaVersion: Core.SCHEMA_VERSION,
    blockedAuthors: [{ username: "WasBlocked", userId: "10" }],
    reviewedAuthors: [],
    modDecisions: [],
    [Core.authorDecisionStorageKey(blocked)]: { status: "blocked", author: blocked },
    [Core.authorDecisionStorageKey(reviewed)]: { status: "reviewed", author: reviewed },
    [Core.modDecisionStorageKey(mod)]: { mod }
  };
  const state = Core.stateFromStorage(stored);
  assert.equal(Core.isAuthorBlocked(state, blocked), true);
  assert.equal(Core.isAuthorBlocked(state, reviewed), false);
  assert.equal(state.reviewedAuthors.length, 0);
  assert.equal(Core.decisionFor(state, mod).status, "keep");
});

test("an unreviewed journal decision clears an accidental Keep", () => {
  const kept = { game: "skyrimspecialedition", modId: "42", status: "keep", title: "Accidental Keep" };
  const other = { game: "skyrimspecialedition", modId: "43", status: "keep", title: "Intentional Keep" };
  const stored = {
    schemaVersion: Core.SCHEMA_VERSION,
    blockedAuthors: [],
    reviewedAuthors: [],
    modDecisions: [kept, other],
    [Core.modDecisionStorageKey(kept)]: { kind: "mod", status: "unreviewed", mod: kept }
  };

  const state = Core.stateFromStorage(stored);
  assert.equal(Core.decisionFor(state, kept), undefined);
  assert.equal(Core.decisionFor(state, other).status, "keep");
});

test("included decisions and retired hidden-author data never suppress authors", () => {
  const included = { username: "RestoredAuthor", userId: "30" };
  const stored = {
    schemaVersion: Core.SCHEMA_VERSION,
    blockedAuthors: [included],
    reviewedAuthors: [{ username: "HiddenLegacy", userId: "40" }],
    modDecisions: [],
    [Core.authorDecisionStorageKey(included)]: { status: "included", author: included },
    [Core.authorDecisionStorageKey({ username: "HiddenLegacy", userId: "40" })]: {
      status: "included",
      author: { username: "HiddenLegacy", userId: "40" }
    }
  };
  const state = Core.stateFromStorage(stored);
  assert.equal(Core.isAuthorBlocked(state, included), false);
  assert.equal(state.reviewedAuthors.length, 0);
});

test("Keep always wins over Exclude and protects the author from future exclusion", () => {
  const author = { username: "ProtectedAuthor", userId: "99" };
  const keptMod = {
    game: "skyrimspecialedition",
    modId: "42",
    title: "Protected Mod",
    author
  };

  let state = Core.blockAuthor(Core.defaultState(), author, "manual");
  assert.equal(Core.isAuthorBlocked(state, author), true);
  state = Core.setDecision(state, keptMod, "keep");
  assert.equal(Core.isAuthorBlocked(state, author), false);
  assert.equal(Core.authorHasKeptMod(state, author), true);
  assert.equal(state.modDecisions[0].authorUserId, "99");

  state = Core.blockAuthor(state, author, "manual");
  assert.equal(Core.isAuthorBlocked(state, author), false);

  const conflicted = Core.normaliseState({
    blockedAuthors: [author],
    modDecisions: [{ ...keptMod, author: "ProtectedAuthor", authorUserId: "99", status: "keep" }]
  });
  assert.equal(Core.isAuthorBlocked(conflicted, author), false);
});

test("retires the legacy hidden-author list without changing excluded authors", () => {
  const state = Core.normaliseState({
    blockedAuthors: [{ username: "Alice", userId: "10" }],
    reviewedAuthors: [{ username: "HiddenLegacy", userId: "20" }]
  });
  assert.equal(Core.isAuthorBlocked(state, { username: "Alice" }), true);
  assert.equal(Core.isAuthorBlocked(state, { username: "HiddenLegacy" }), false);
  assert.equal(state.reviewedAuthors.length, 0);
});

test("CSV export and import preserve quoted values and decisions", () => {
  let state = Core.blockAuthor(Core.defaultState(), { username: 'Comma, "Name"', userId: "7" }, "manual");
  state = Core.setDecision(state, {
    game: "skyrimspecialedition",
    modId: "55",
    title: "A Mod, Revised",
    author: { username: "Author", userId: "123" },
    sourceUrl: "https://www.nexusmods.com/skyrimspecialedition/mods/55"
  }, "keep");
  const restored = Core.csvToState(Core.stateToCsv(state));
  assert.equal(restored.blockedAuthors[0].username, 'Comma, "Name"');
  assert.equal(restored.modDecisions[0].title, "A Mod, Revised");
  assert.equal(restored.modDecisions[0].author, "Author");
  assert.equal(restored.modDecisions[0].authorUserId, "123");
  assert.equal(restored.modDecisions[0].status, "keep");
  assert.equal(restored.reviewedAuthors.length, 0);
});

test("legacy Trim and Maybe decisions migrate to Keep", () => {
  const mod = {
    game: "skyrimspecialedition",
    modId: "77",
    title: "Partly Useful Mod",
    author: { username: "Author" },
    sourceUrl: "https://www.nexusmods.com/skyrimspecialedition/mods/77"
  };
  assert.equal(Core.VALID_STATUSES.has("trim"), false);
  const fromJson = Core.normaliseState({ modDecisions: [{ ...mod, status: "trim" }] });
  assert.equal(Core.decisionFor(fromJson, mod).status, "keep");

  const csv = "record_type,username,user_id,game,mod_id,status,title,author,added_at,source_url\r\n" +
    "mod_decision,,,skyrimspecialedition,77,maybe,Partly Useful Mod,Author,,https://www.nexusmods.com/skyrimspecialedition/mods/77\r\n";
  const fromCsv = Core.csvToState(csv);
  assert.equal(Core.decisionFor(fromCsv, mod).status, "keep");
  assert.equal(Core.decisionFor(fromCsv, mod).title, "Partly Useful Mod");
});

test("legacy Trim journal rows migrate to Keep and can still be cleared", () => {
  const trimmed = { game: "skyrimspecialedition", modId: "78", status: "trim", title: "Trimmed Mod" };
  const state = Core.stateFromStorage({
    schemaVersion: Core.SCHEMA_VERSION,
    blockedAuthors: [],
    reviewedAuthors: [],
    modDecisions: [],
    [Core.modDecisionStorageKey(trimmed)]: { kind: "mod", status: "reviewed", mod: trimmed }
  });
  assert.equal(Core.decisionFor(state, trimmed).status, "keep");

  const cleared = Core.stateFromStorage({
    schemaVersion: Core.SCHEMA_VERSION,
    blockedAuthors: [],
    reviewedAuthors: [],
    modDecisions: [trimmed],
    [Core.modDecisionStorageKey(trimmed)]: { kind: "mod", status: "unreviewed", mod: trimmed }
  });
  assert.equal(Core.decisionFor(cleared, trimmed), undefined);
});

test("public blocklist export cannot contain private lists, decisions, or API keys", () => {
  const csv = Core.publicBlocklistCsv({
    nexusApiKey: "DO-NOT-EXPORT-THIS-KEY",
    blockedAuthors: [{ username: "PublicExcluded", userId: "7" }],
    reviewedAuthors: [{ username: "PrivateHidden", userId: "8" }],
    modDecisions: [{ game: "skyrimspecialedition", modId: "9", status: "keep", title: "Private Keep" }]
  });
  assert.match(csv, /blocked_author,PublicExcluded,7/);
  assert.doesNotMatch(csv, /DO-NOT-EXPORT|PrivateHidden|Private Keep|reviewed_author|mod_decision/);
});
