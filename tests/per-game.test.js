"use strict";
// Exclusions, Keeps and Skips belong to one game. Every author is fictional.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const Core = require("../extension/src/shared.js");
const ApiCore = require("../extension/src/api-core.js");

const root = path.join(__dirname, "..", "extension", "src");
const source = Object.fromEntries(["api-core.js", "shared.js", "content.js", "options.js", "catalog.js", "background.js", "options.html", "catalog.html"]
  .map(name => [name, fs.readFileSync(path.join(root, name), "utf8")]));

const SSE = "skyrimspecialedition";
const SDTD = "7daystodie";
const alice = { username: "Alice", userId: "10" };
const bob = { username: "Bob", userId: "20" };
const sseJournal = author => `nlcAuthorDecision:id%3A${author.userId}`;
const gameJournal = (author, game = SDTD) => `nlcGameAuthorDecision:${encodeURIComponent(`${game}|id:${author.userId}`)}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("exclusions saved before schema 7 apply to Skyrim Special Edition only", () => {
  const state = Core.stateFromStorage({
    schemaVersion: 6,
    blockedAuthors: [alice],
    [sseJournal(bob)]: { kind: "author", status: "blocked", author: bob }
  });
  for (const author of [alice, bob]) {
    assert.equal(Core.isAuthorBlocked(state, author, SSE), true);
    for (const game of [SDTD, "skyrim", "fallout4"]) assert.equal(Core.isAuthorBlocked(state, author, game), false, game);
  }
  assert.equal(state.gameBlockedAuthors.length, 0);
  assert.equal(state.blockedAuthors.some(author => "game" in author), false, "the Skyrim SE list keeps its format");
});

test("excluding an author in one game leaves every other game alone", () => {
  let state = Core.blockAuthor(Core.defaultState(), alice, "manual", SDTD);
  assert.equal(Core.isAuthorBlocked(state, alice, SDTD), true);
  assert.equal(Core.isAuthorBlocked(state, alice, SSE), false);
  assert.deepEqual(state.blockedAuthors, [], "outside Skyrim tools read this list");
  assert.equal(state.gameBlockedAuthors[0].game, SDTD);

  state = Core.blockAuthor(state, alice, "manual", SSE);
  state = Core.blockAuthor(state, alice, "manual", "fallout4");
  assert.equal(Core.allBlockedAuthors(state).length, 3);
  state = Core.blockAuthor(state, { username: "ALICE" }, "manual", SDTD);
  assert.equal(Core.allBlockedAuthors(state).length, 3, "the same author and game stay one entry");
  assert.deepEqual(Core.savedGames(state), [SSE, SDTD, "fallout4"]);
});

test("a Keep protects its author and lifts a block only in its own game", () => {
  let state = Core.blockAuthor(Core.defaultState(), alice, "manual", SSE);
  state = Core.blockAuthor(state, alice, "manual", SDTD);
  state = Core.setDecision(state, { game: SDTD, modId: "5", title: "Guns", author: alice }, "keep");
  assert.equal(Core.isAuthorBlocked(state, alice, SDTD), false);
  assert.equal(Core.isAuthorBlocked(state, alice, SSE), true);
  assert.equal(Core.authorHasKeptMod(state, alice, SDTD), true);
  assert.equal(Core.authorHasKeptMod(state, alice, SSE), false);
  const reloaded = Core.normaliseState(JSON.parse(JSON.stringify(state)));
  assert.equal(Core.isAuthorBlocked(reloaded, alice, SSE), true);
  assert.equal(Core.isAuthorBlocked(reloaded, alice, SDTD), false);
});

test("journal entries of one game never change another", () => {
  assert.equal(Core.authorDecisionStorageKey(alice), sseJournal(alice));
  assert.equal(Core.authorDecisionStorageKey(alice, SDTD), gameJournal(alice));
  const state = Core.stateFromStorage({
    schemaVersion: 7,
    blockedAuthors: [alice],
    gameBlockedAuthors: [{ ...bob, game: SDTD }],
    [gameJournal(alice)]: { status: "included", author: { ...alice, game: SDTD } },
    [sseJournal(bob)]: { status: "included", author: bob },
    [gameJournal({ userId: "30" })]: { status: "blocked", author: { username: "Carol", userId: "30" } }
  });
  assert.equal(Core.isAuthorBlocked(state, alice, SSE), true, "a 7DTD Include leaves the Skyrim block");
  assert.equal(Core.isAuthorBlocked(state, bob, SDTD), true, "a Skyrim Include leaves the 7DTD block");
  assert.equal(Core.allBlockedAuthors(state).length, 2, "a game entry that names no game is ignored");
});

test("legacy decisions without a game count as Skyrim Special Edition", () => {
  const state = Core.normaliseState({ blockedMods: ["34"] });
  assert.equal(Core.decisionFor(state, { game: SSE, modId: "34" }).status, "skip");
  assert.equal(Core.decisionFor(state, { game: SDTD, modId: "34" }), undefined);
  assert.equal(Core.clearDecision(state, { game: SDTD, modId: "34" }).modDecisions.length, 1);
  assert.equal(Core.clearDecision(state, { game: SSE, modId: "34" }).modDecisions.length, 0);
});

test("CSV and JSON backups keep the game, and an old CSV imports as Skyrim SE", () => {
  let state = Core.blockAuthor(Core.defaultState(), alice, "manual", SSE);
  state = Core.blockAuthor(state, bob, "manual", SDTD);
  const csv = Core.stateToCsv(state);
  assert.match(csv, /blocked_author,Alice,10,skyrimspecialedition,/);
  assert.match(csv, /blocked_author,Bob,20,7daystodie,/);
  assert.match(Core.publicBlocklistCsv(state), /Bob,20,7daystodie/);
  for (const restored of [Core.csvToState(csv), Core.normaliseState(JSON.parse(JSON.stringify(state)))]) {
    assert.equal(Core.isAuthorBlocked(restored, bob, SDTD), true);
    assert.equal(Core.isAuthorBlocked(restored, bob, SSE), false);
    assert.equal(Core.isAuthorBlocked(restored, alice, SSE), true);
  }
  const old = Core.csvToState("record_type,username,user_id,game\r\nblocked_author,Alice,10,\r\n");
  assert.equal(Core.isAuthorBlocked(old, alice, SSE), true);
  assert.equal(Core.isAuthorBlocked(old, alice, SDTD), false);
});

test("API filters use only the requested game's lists", () => {
  const state = {
    blockedAuthors: [alice],
    gameBlockedAuthors: [{ ...bob, game: SDTD }],
    modDecisions: [{ game: "unknown", modId: "300", status: "skip" }, { game: SDTD, modId: "7", status: "skip" }]
  };
  const ids = (game, field) => (ApiCore.buildModsVariables({ gameDomainName: game, state }).filter[field] || []).map(item => item.value);
  assert.deepEqual(ids(SSE, "uploaderId"), ["10"]);
  assert.deepEqual(ids(SDTD, "uploaderId"), ["20"]);
  assert.deepEqual(ids("fallout4", "uploaderId"), []);
  assert.deepEqual(ids(SSE, "modId"), ["300"]);
  assert.deepEqual(ids(SDTD, "modId"), ["7"]);
});

function tile(game, id, author) {
  return `<div class="tile" data-e2eid="mod-tile"><div>
    <a data-e2eid="mod-tile-title" href="https://www.nexusmods.com/${game}/mods/${id}">Mod ${id}</a>
    <a data-e2eid="user-link" href="https://www.nexusmods.com/profile/${author.username}">
      <img src="https://avatars.nexusmods.com/${author.userId}/100"><span>${author.username}</span></a>
  </div></div>`;
}

async function page(t, url, body, stored, authorCounts = () => ({ ok: false })) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const messages = [];
  dom.window.browser = {
    storage: {
      local: { get: async () => structuredClone(stored), set: async value => { Object.assign(stored, structuredClone(value)); } },
      onChanged: { addListener() {} }
    },
    runtime: {
      getManifest: () => ({ version: "test" }),
      sendMessage: async message => {
        messages.push(structuredClone(message));
        if (message.type === "nexus-author-counts") return authorCounts(message);
        if (message.type === "persist-local-delta") stored[message.key] = structuredClone(message.value);
        return { ok: true, nodes: [], totalCount: 0 };
      }
    }
  };
  dom.window.eval(source["api-core.js"]);
  dom.window.eval(source["shared.js"]);
  dom.window.eval(source["content.js"]);
  await wait(160);
  const document = dom.window.document;
  return { document, messages, tiles: Array.from(document.querySelectorAll('[data-e2eid="mod-tile"]')), status: () => document.querySelector("#nlc-page-status").textContent };
}

test("a 7 Days to Die listing ignores Skyrim exclusions and starts its own list", async t => {
  const stored = { schemaVersion: 6, blockedAuthors: [alice], reviewedAuthors: [], modDecisions: [{ game: SSE, modId: "1", status: "skip" }], settings: { showPageStatus: true }, nexusApiKey: "test-key" };
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`, `<div class="grid">${tile(SDTD, 1, alice)}${tile(SDTD, 2, bob)}</div>`, stored);
  assert.deepEqual(view.tiles.map(item => item.classList.contains("nlc-hidden")), [false, false]);
  assert.equal(view.tiles[0].querySelector(".nlc-block-author").textContent, "Exclude");
  assert.match(view.status(), /0 excluded authors · 0 kept mods · 0 skipped mods/);
  await wait(850);
  assert.equal(view.messages.some(message => message.type === "nexus-api-batch"), false, "nothing to filter, so Nexus's page is left alone");

  view.tiles[1].querySelector('[data-nlc-action="block-author"]').click();
  await wait(140);
  assert.equal(view.tiles[1].classList.contains("nlc-hidden"), true);
  assert.match(view.status(), /1 excluded authors/);
  assert.equal(stored[gameJournal(bob)].author.game, SDTD);
  assert.equal(stored[sseJournal(bob)], undefined);
  const state = Core.stateFromStorage(stored);
  assert.deepEqual(state.blockedAuthors.map(author => author.username), ["Alice"]);
  assert.equal(Core.isAuthorBlocked(state, bob, SDTD), true);
});

test("the Skyrim SE listing still hides its excluded authors and ignores other games' lists", async t => {
  const stored = { schemaVersion: 7, blockedAuthors: [alice], gameBlockedAuthors: [{ ...bob, game: SDTD }], reviewedAuthors: [], modDecisions: [], settings: { showPageStatus: true } };
  const view = await page(t, `https://www.nexusmods.com/games/${SSE}/mods`, `<div class="grid">${tile(SSE, 1, alice)}${tile(SSE, 2, bob)}</div>`, stored);
  assert.deepEqual(view.tiles.map(item => item.classList.contains("nlc-hidden")), [true, false]);
  assert.match(view.status(), /1 excluded authors/);
});

test("on a profile opened without browsing a game, each card controls and names its own game", async t => {
  const stored = { schemaVersion: 7, blockedAuthors: [alice], gameBlockedAuthors: [], reviewedAuthors: [], modDecisions: [], settings: { showPageStatus: true } };
  const view = await page(t, "https://www.nexusmods.com/profile/Alice/mods", `<div class="grid">${tile(SSE, 1, alice)}${tile(SDTD, 2, alice)}</div>`, stored);
  const labels = () => view.tiles.map(item => item.querySelector(".nlc-block-author").textContent);
  const [sse, sdtd] = ["Skyrim Special Edition", "7 Days to Die"];
  assert.deepEqual(labels(), [`Include in ${sse}`, `Exclude in ${sdtd}`]);
  view.tiles[1].querySelector('[data-nlc-action="block-author"]').click();
  await wait(140);
  assert.deepEqual(labels(), [`Include in ${sse}`, `Include in ${sdtd}`]);
  view.tiles[0].querySelector('[data-nlc-action="unblock-author"]').click();
  await wait(140);
  assert.deepEqual(labels(), [`Exclude in ${sse}`, `Include in ${sdtd}`]);
  const state = Core.stateFromStorage(stored);
  assert.equal(Core.isAuthorBlocked(state, alice, SSE), false);
  assert.equal(Core.isAuthorBlocked(state, alice, SDTD), true);
});

test("Exclude on a profile means the game being browsed, whichever card is clicked", async t => {
  const stored = { schemaVersion: 7, blockedAuthors: [], gameBlockedAuthors: [], reviewedAuthors: [], modDecisions: [], settings: { showPageStatus: true } };
  await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`, tile(SDTD, 1, alice), stored);
  assert.equal(stored.browsedGame, SDTD, "a listing is remembered");

  const view = await page(t, "https://www.nexusmods.com/profile/Alice/mods", tile("fallout4", 5, alice) + tile(SDTD, 1, alice), stored);
  const labels = () => view.tiles.map(item => item.querySelector(".nlc-block-author").textContent);
  assert.deepEqual(labels(), ["Exclude in 7 Days to Die", "Exclude in 7 Days to Die"]);
  view.tiles[0].querySelector('[data-nlc-action="block-author"]').click();
  await wait(140);
  assert.deepEqual(labels(), ["Include in 7 Days to Die", "Include in 7 Days to Die"]);
  assert.equal(stored[gameJournal(alice)].status, "blocked");
  assert.equal(stored[gameJournal(alice, "fallout4")], undefined);

  // Keep and Skip are about one mod, so they stay with the card's game.
  view.tiles[0].querySelector('[data-nlc-action="skip"]').click();
  await wait(140);
  assert.equal(Core.decisionFor(Core.stateFromStorage(stored), { game: "fallout4", modId: "5" }).status, "skip");
  assert.equal(stored.browsedGame, SDTD, "a profile is not a listing");
});

test("a profile falls back to the card's game when the author has nothing in the browsed game", async t => {
  const stored = { schemaVersion: 7, browsedGame: SDTD, blockedAuthors: [], gameBlockedAuthors: [], reviewedAuthors: [], modDecisions: [], settings: {} };
  const counts = ({ request }) => ({ ok: true, counts: Object.fromEntries(request.authors.map(author => [`${request.gameDomainName}|id:${author.userId}`, { total: request.gameDomainName === SDTD ? 0 : 2, modIds: [] }])) });
  const view = await page(t, "https://www.nexusmods.com/profile/Alice/mods", tile("fallout4", 5, alice), stored, counts);
  assert.equal(view.tiles[0].querySelector(".nlc-block-author").textContent, "Exclude in Fallout 4");
  view.tiles[0].querySelector('[data-nlc-action="block-author"]').click();
  await wait(140);
  assert.equal(stored[gameJournal(alice, "fallout4")].status, "blocked");
  assert.equal(stored[gameJournal(alice)], undefined);
});

test("the Tracking Centre judges each row by that mod's game", async t => {
  const row = game => `<tr><td><a href="/${game}/mods/4">Mod</a></td><td><a href="https://www.nexusmods.com/profile/Alice">Alice</a></td></tr>`;
  const stored = { schemaVersion: 7, blockedAuthors: [alice], reviewedAuthors: [], modDecisions: [], settings: { showPageStatus: true } };
  const view = await page(t, `https://www.nexusmods.com/${SSE}/mods/trackingcentre`,
    `<table><thead><tr><th>Mod</th><th>Author</th></tr></thead><tbody>${row(SSE)}${row(SDTD)}</tbody></table>`, stored);
  assert.deepEqual(Array.from(view.document.querySelectorAll("tbody [data-nlc-tracking-status]"), cell => cell.textContent), ["Blocked", "Good"]);
});

function background(stored, { mods = [], authors = null, nodes = [] } = {}) {
  let listener;
  const requests = [];
  const context = {
    AbortController, URL, console, performance: { now: () => 0 },
    setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout() {},
    browser: {
      runtime: { getManifest: () => ({ version: "test" }), onMessage: { addListener: fn => { listener = fn; } }, openOptionsPage: async () => {} },
      action: { onClicked: { addListener() {} } },
      tabs: { create: async () => ({}), onRemoved: { addListener() {} } },
      storage: { local: { get: async () => structuredClone(stored), set: async update => { Object.assign(stored, structuredClone(update)); } } }
    },
    fetch: async (url, request) => {
      requests.push({ url, request });
      if (url.endsWith("/graphql")) {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: { mods: { nodes, totalCount: nodes.length } } }) };
      }
      if (url.endsWith("/author-decisions")) return { ok: true, json: async () => (authors ? { batchId: "c".repeat(64), decisions: authors } : { decisions: [] }) };
      if (url.endsWith("/decisions")) return { ok: true, json: async () => mods };
      return { ok: true };
    }
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["api-core.js", "shared.js", "background.js"]) vm.runInContext(source[file], context);
  return { send: message => listener(message, { tab: { id: 1 } }), poll: () => listener({ type: "relay-poll" }), requests };
}

test("the review stream of one game is not filtered by another game's lists", async () => {
  const stored = { schemaVersion: 7, nexusApiKey: "test-key", blockedAuthors: [alice], gameBlockedAuthors: [{ ...bob, game: SDTD }], modDecisions: [{ game: "unknown", modId: "3", status: "skip" }] };
  const run = async game => {
    const nodes = [[1, alice], [2, bob], [3, { username: "Carol", userId: "30" }]].map(([modId, author]) =>
      ({ modId, name: `Mod ${modId}`, uploader: { memberId: author.userId, name: author.username }, game: { domainName: game } }));
    const result = await background(stored, { nodes }).send({ type: "nexus-api-batch", request: { gameDomainName: game } });
    return Array.from(result.nodes, node => node.modId);
  };
  assert.deepEqual(await run(SSE), [2]);
  assert.deepEqual(await run(SDTD), [1, 3]);
  assert.deepEqual(await run("fallout4"), [1, 2, 3]);
});

test("a decision filed under the wrong game's key is refused", async () => {
  const stored = {};
  const h = background(stored);
  const save = (key, author) => h.send({ type: "persist-local-delta", key, value: { status: "blocked", author } });
  assert.equal((await save(sseJournal(alice), { ...alice, game: SDTD })).ok, false);
  assert.equal((await save(gameJournal(alice), alice)).ok, false);
  assert.equal((await save(gameJournal(alice), { ...alice, game: "bad game/.." })).ok, false);
  assert.deepEqual(stored, {});
  assert.equal((await save(gameJournal(alice), { ...alice, game: SDTD })).ok, true);
  assert.equal(stored[gameJournal(alice)].author.game, SDTD);
});

test("Manage removes only the chosen game's entry", async () => {
  const stored = { blockedAuthors: [alice], gameBlockedAuthors: [{ ...alice, game: SDTD }, { ...alice, game: "fallout4" }], modDecisions: [] };
  const h = background(stored);
  h.send({ type: "persist-manage-operation", entryType: "author", operation: "remove", entry: { ...alice, game: SDTD } });
  await wait(20);
  assert.deepEqual(stored.blockedAuthors, [alice]);
  assert.deepEqual(stored.gameBlockedAuthors.map(author => author.game), ["fallout4"]);
  h.send({ type: "persist-manage-operation", entryType: "author", operation: "restore", entry: { ...alice, game: SDTD } });
  await wait(20);
  assert.deepEqual(stored.gameBlockedAuthors.map(author => author.game), ["fallout4", SDTD]);
});

test("relay author rows default to Skyrim SE and honour an explicit game", async () => {
  const queuedAt = "2026-12-27T12:00:00Z";
  const stored = { blockedAuthors: [bob], gameBlockedAuthors: [{ ...bob, game: SDTD }] };
  const h = background(stored, { authors: [
    { status: "blocked", queuedAt, author: alice },
    { status: "blocked", queuedAt, author: { username: "Carol", userId: "30", game: SDTD } },
    { status: "included", queuedAt, author: { ...bob, game: SDTD } },
    { status: "blocked", queuedAt, author: { username: "Dave", userId: "40", game: "../x" } }
  ] });
  await h.poll();
  const state = Core.stateFromStorage(stored);
  assert.deepEqual([SSE, SDTD].map(game => Core.isAuthorBlocked(state, alice, game)), [true, false]);
  assert.deepEqual([SSE, SDTD].map(game => Core.isAuthorBlocked(state, { userId: "30" }, game)), [false, true]);
  assert.deepEqual([SSE, SDTD].map(game => Core.isAuthorBlocked(state, bob, game)), [true, false]);
  assert.equal(Core.allBlockedAuthors(state).some(author => author.userId === "40"), false);
});

test("a relay Keep in another game never lifts a Skyrim exclusion", async () => {
  const stored = { blockedAuthors: [alice], gameBlockedAuthors: [{ ...alice, game: SDTD }] };
  await background(stored, { mods: [{ status: "keep", mod: { game: SDTD, modId: "9", title: "Guns", author: alice } }] }).poll();
  const state = Core.stateFromStorage(stored);
  assert.equal(Core.decisionFor(state, { game: SDTD, modId: "9" }).status, "keep");
  assert.equal(Core.isAuthorBlocked(state, alice, SSE), true);
  assert.equal(Core.isAuthorBlocked(state, alice, SDTD), false);
  assert.equal(stored[gameJournal(alice)].status, "included");
  assert.equal(stored[sseJournal(alice)], undefined);
});

function extensionPage(t, html, script, stored, onMessage) {
  const dom = new JSDOM(source[html], { url: `moz-extension://nexus-local-curator/src/${html}`, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.browser = {
    storage: {
      local: { get: async () => structuredClone(stored), set: async value => { Object.assign(stored, structuredClone(value)); }, remove: async () => {} },
      onChanged: { addListener() {} }
    },
    runtime: { getManifest: () => ({ version: "test" }), openOptionsPage() {}, sendMessage: async message => onMessage ? onMessage(message) : { ok: true } }
  };
  dom.window.eval(source["shared.js"]);
  dom.window.eval(source["api-core.js"]);
  dom.window.eval(source[script]);
  return dom.window;
}

test("Manage shows one game at a time and excludes in the chosen game", async t => {
  const stored = {
    schemaVersion: 6, blockedAuthors: [alice], gameBlockedAuthors: [{ ...bob, game: SDTD }], reviewedAuthors: [],
    modDecisions: [{ game: SSE, modId: "1", status: "skip", title: "Snow mod" }, { game: SDTD, modId: "2", status: "skip", title: "Zombie mod" }], manageView: "all"
  };
  const window = extensionPage(t, "options.html", "options.js", stored);
  await wait(30);
  const byId = id => window.document.getElementById(id);
  const choose = value => { byId("manage-game").value = value; byId("manage-game").dispatchEvent(new window.Event("change")); };
  const shown = () => byId("authors-body").textContent + byId("mods-body").textContent;
  assert.equal(byId("manage-game").value, SSE);
  assert.deepEqual(Array.from(byId("manage-game").options, option => option.textContent), ["Skyrim Special Edition", "7 Days to Die", "All games"]);
  assert.match(shown(), /Alice.*Snow mod/s);
  assert.doesNotMatch(shown(), /Bob|Zombie mod/);
  assert.equal(byId("summary").textContent, "1 excluded · 0 keep · 1 skip");

  choose(SDTD);
  assert.match(shown(), /Bob.*Zombie mod/s);
  assert.doesNotMatch(shown(), /Alice|Snow mod/);
  const exclude = async name => {
    byId("author-name").value = name;
    byId("add-author-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await wait(20);
  };
  await exclude("Carol");
  assert.equal(stored.manageGame, SDTD);
  assert.deepEqual(stored.gameBlockedAuthors.map(author => [author.username, author.game]), [["Bob", SDTD], ["Carol", SDTD]]);
  assert.deepEqual(stored.blockedAuthors.map(author => author.username), ["Alice"]);

  choose("all");
  await exclude("Dave");
  assert.match(byId("status").textContent, /Choose one game first/);
  assert.match(shown(), /Alice.*Bob.*Carol/s);
  assert.equal(stored.blockedAuthors.length + stored.gameBlockedAuthors.length, 3);
});

test("the curated catalogue applies the lists of the selected game", async t => {
  const stored = { schemaVersion: 7, blockedAuthors: [alice], gameBlockedAuthors: [{ ...bob, game: "fallout4" }], reviewedAuthors: [], modDecisions: [], settings: {} };
  const window = extensionPage(t, "catalog.html", "catalog.js", stored, message => ({
    ok: true, totalCount: 1, nodes: [{ modId: 5, name: "Shared author mod", uploader: { memberId: "10", name: "Alice" }, game: { domainName: message.request.gameDomainName } }]
  }));
  await wait(30);
  const game = window.document.getElementById("game-domain");
  assert.equal(window.document.querySelectorAll(".mod-card").length, 0);
  assert.equal(Array.from(game.options).some(option => option.value === "fallout4"), true, "games with saved lists are offered");
  game.value = SDTD;
  game.dispatchEvent(new window.Event("change"));
  await wait(30);
  assert.equal(window.document.querySelectorAll(".mod-card").length, 1);
  window.document.querySelector('[data-action="exclude"]').click();
  await wait(30);
  assert.deepEqual(stored.gameBlockedAuthors.map(author => [author.username, author.game]), [["Bob", "fallout4"], ["Alice", SDTD]]);
  assert.deepEqual(stored.blockedAuthors.map(author => author.username), ["Alice"]);
});
