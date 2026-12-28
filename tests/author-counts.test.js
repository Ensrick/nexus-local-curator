"use strict";
// The "(4/6)" beside an author's name: mods not skipped, out of all they have
// in that game. Every author is fictional.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const Core = require("../extension/src/shared.js");
const ApiCore = require("../extension/src/api-core.js");

const root = path.join(__dirname, "..", "extension", "src");
const source = Object.fromEntries(["api-core.js", "shared.js", "content.js", "catalog.js", "background.js", "catalog.html"]
  .map(name => [name, fs.readFileSync(path.join(root, name), "utf8")]));
const SSE = "skyrimspecialedition";
const SDTD = "7daystodie";
const alice = { username: "Alice", userId: "10" };
const bob = { username: "Bob", userId: "20" };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// Same author, different mods in each game.
const range = (first, count) => Array.from({ length: count }, (_, index) => first + index);
const catalogue = { [`${SDTD} Alice`]: range(1, 1234), [`${SDTD} Bob`]: [2000], [`${SSE} Alice`]: range(1, 7) };
const answer = ({ gameDomainName, authors }) => ({
  ok: true,
  counts: Object.fromEntries(authors.map(author => {
    const modIds = catalogue[`${gameDomainName} ${author.username}`] || [];
    return [Core.authorEntryKey({ ...author, game: gameDomainName }), { total: modIds.length, modIds }];
  }))
});
const big = (1234).toLocaleString();

test("one request lists several authors' mods in one game, by id or else by name", () => {
  const { query, variables } = ApiCore.buildAuthorModsRequest(SDTD, [{ author: alice, offset: 0 }, { author: { username: "Name Only", userId: "" }, offset: 80 }]);
  assert.match(query, /page0: mods\([^)]*filter: \$author0, sort: \$sort, offset: 0, count: 80\) \{ totalCount nodes \{ modId \} \}/);
  assert.match(query, /page1: mods\([^)]*offset: 80,/);
  assert.deepEqual(variables, {
    sort: [{ createdAt: { direction: "DESC" } }],
    author0: { op: "AND", gameDomainName: [{ value: SDTD, op: "EQUALS" }], uploaderId: [{ value: "10", op: "EQUALS" }] },
    author1: { op: "AND", gameDomainName: [{ value: SDTD, op: "EQUALS" }], uploader: [{ value: "Name Only", op: "EQUALS" }] }
  });
});

test("lookups are grouped by game, twenty at a time, and never repeated", async () => {
  const calls = [];
  const counts = Core.createAuthorModCounts(async (game, authors) => {
    calls.push([game, authors.length]);
    return { ok: true, counts: Object.fromEntries(authors.map(author => [Core.authorEntryKey({ ...author, game }), { total: 3, modIds: [] }])) };
  }, () => {});
  const people = Array.from({ length: 45 }, (_, index) => ({ username: `A${index}`, userId: String(index + 1) }));
  for (const person of [...people, ...people]) counts.get(person, SDTD);
  counts.get(alice, SSE);
  assert.equal(counts.get({}, SDTD), undefined);
  assert.equal(counts.get(alice, "../x"), undefined);
  await wait(20);
  assert.deepEqual(calls, [[SDTD, 20], [SDTD, 20], [SDTD, 5], [SSE, 1]]);
  assert.equal(counts.get(people[44], SDTD).total, 3);
  await wait(10);
  assert.equal(calls.length, 4);
});

test("a failed lookup stops and is not hammered", async () => {
  let calls = 0;
  const counts = Core.createAuthorModCounts(async () => { calls += 1; throw new Error("offline"); }, () => assert.fail("nothing to show"));
  for (let index = 1; index <= 60; index += 1) counts.get({ userId: String(index) }, SDTD);
  await wait(10);
  assert.equal(counts.get(alice, SDTD), undefined);
  await wait(10);
  assert.equal(calls, 1);
});

function tile(game, id, author, href = `https://www.nexusmods.com/profile/${author.username}`) {
  return `<div class="tile" data-e2eid="mod-tile"><div>
    <a data-e2eid="mod-tile-title" href="https://www.nexusmods.com/${game}/mods/${id}">Mod ${id}</a>
    <a data-e2eid="user-link" href="${href}"><img src="https://avatars.nexusmods.com/${author.userId}/100"><span>${author.username}</span></a>
  </div></div>`;
}

async function page(t, url, body, stored, onMessage = message => answer(message.request)) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const asked = [];
  dom.window.browser = {
    storage: {
      local: { get: async () => structuredClone(stored), set: async value => { Object.assign(stored, structuredClone(value)); } },
      onChanged: { addListener() {} }
    },
    runtime: {
      getManifest: () => ({ version: "test" }),
      sendMessage: async message => {
        if (message.type === "persist-local-delta") stored[message.key] = structuredClone(message.value);
        if (message.type === "nexus-api-batch") {
          return { ok: true, totalCount: 1, streamEndPage: 1, nodes: [{ modId: 9, name: "Streamed", updatedAt: "2024-06-20T12:00:00Z", createdAt: "2021-08-15T12:00:00Z", uploader: { memberId: "10", name: "Alice" }, game: { domainName: message.request.gameDomainName } }] };
        }
        if (message.type !== "nexus-author-counts") return { ok: true };
        asked.push(structuredClone(message.request));
        return onMessage(message);
      }
    }
  };
  for (const file of ["api-core.js", "shared.js", "content.js"]) dom.window.eval(source[file]);
  await wait(160);
  const document = dom.window.document;
  return { document, asked, badges: () => Array.from(document.querySelectorAll('[data-e2eid="mod-tile"]'), item => item.querySelector(".nlc-author-count")?.textContent || "") };
}
const lists = extra => ({ schemaVersion: 7, blockedAuthors: [], gameBlockedAuthors: [], reviewedAuthors: [], modDecisions: [], settings: { showPageStatus: true }, ...extra });

test("skipped mods are found by id and game, whatever the skip remembers about its author", () => {
  const index = Core.createSkippedModIndex(Core.normaliseState({ modDecisions: [
    { game: SSE, modId: "1", status: "skip" },
    { game: SSE, modId: "2", status: "keep" },
    { game: SDTD, modId: "3", status: "skip" },
    { game: "unknown", modId: "4", status: "skip" },
    { game: "unknown", modId: "2", status: "skip" }
  ] }));
  assert.deepEqual(Array.from(index.get(SSE)).sort(), ["1", "4"], "a later Keep for the named game outranks an old skip");
  assert.deepEqual(Array.from(index.get(SDTD)), ["3"]);
});

test("kept and undecided mods count as not skipped, and the numbers follow each click", async t => {
  const stored = lists({ modDecisions: [
    { game: SSE, modId: "3", status: "skip" }, { game: SSE, modId: "4", status: "skip", author: "Alice", authorUserId: "10" },
    { game: SSE, modId: "5", status: "keep", author: "Alice", authorUserId: "10" },
    { game: SSE, modId: "999", status: "skip", author: "Alice", authorUserId: "10" },
    { game: SDTD, modId: "6", status: "skip" }
  ] });
  const view = await page(t, `https://www.nexusmods.com/games/${SSE}/mods`, tile(SSE, 1, alice) + tile(SSE, 2, alice), stored);
  assert.deepEqual(view.badges(), ["(5/7)", "(5/7)"], "a removed mod and another game's skip do not count");
  assert.equal(view.document.querySelector(".nlc-author-count").title, "5 not skipped, out of 7 mods for Skyrim Special Edition");
  const press = async (card, action) => {
    view.document.querySelectorAll('[data-e2eid="mod-tile"]')[card].querySelector(`[data-nlc-action="${action}"]`).click();
    await wait(330);
  };
  await press(0, "skip");
  assert.equal(view.badges()[1], "(4/7)");
  view.document.querySelector('[data-nlc-action="toggle-skipped"]').click();
  await wait(60);
  await press(0, "unskip");
  assert.deepEqual(view.badges(), ["(5/7)", "(5/7)"]);
  view.document.querySelector('[data-nlc-action="toggle-kept"]').click();
  await wait(60);
  await press(1, "keep");
  assert.deepEqual(view.badges(), ["(5/7)", "(5/7)"], "Keep does not change the number");
  assert.equal(view.asked.length, 1, "clicks need no new lookup");
});

test("cards show each author's numbers for the browsed game beside the name", async t => {
  const stored = lists();
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`,
    tile(SDTD, 1, alice) + tile(SDTD, 2, bob) + tile(SDTD, 3, alice) + tile(SDTD, 4, { username: "Carol", userId: "30" }), stored);
  assert.deepEqual(view.badges(), [`(${big}/${big})`, "(1/1)", `(${big}/${big})`, ""], "an unknown number shows nothing");
  assert.equal(view.asked.length, 1);
  assert.equal(view.asked[0].gameDomainName, SDTD);
  assert.deepEqual(view.asked[0].authors.map(author => author.userId), ["10", "20", "30"]);
  const badge = view.document.querySelector(".nlc-author-count");
  assert.equal(badge.previousElementSibling.textContent, "Alice");
  assert.match(badge.title, /mods for 7 Days to Die$/);
  assert.equal(view.document.querySelectorAll(".nlc-author-count")[1].title, "1 not skipped, out of 1 mod for 7 Days to Die");
});

test("a profile page counts each card in its own game", async t => {
  const view = await page(t, "https://www.nexusmods.com/profile/Alice/mods", tile(SSE, 1, alice) + tile(SDTD, 2, alice), lists());
  assert.deepEqual(view.badges(), ["(7/7)", `(${big}/${big})`]);
});

test("hidden cards are not looked up, and the number never becomes part of the name", async t => {
  const stored = lists({ gameBlockedAuthors: [{ ...bob, game: SDTD }] });
  // A link that is not a /profile/ address makes the visible text the name.
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`,
    tile(SDTD, 1, alice, "https://www.nexusmods.com/users/10") + tile(SDTD, 2, bob), stored);
  assert.deepEqual(view.asked.flatMap(request => request.authors.map(author => author.username)), ["Alice"]);
  const card = view.document.querySelector('[data-e2eid="mod-tile"]');
  assert.equal(card.querySelector('[data-e2eid="user-link"]').textContent, `Alice(${big}/${big})`);
  assert.equal(Core.readModTile(card).author.username, "Alice");
  card.querySelector('[data-nlc-action="block-author"]').click();
  await wait(140);
  assert.equal(Core.stateFromStorage(stored).gameBlockedAuthors.find(author => author.userId === "10").username, "Alice");
});

test("review stream cards show the count after the name", async t => {
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`, `<div>${tile(SDTD, 1, alice)}</div>`,
    lists({ nexusApiKey: "test-key", gameBlockedAuthors: [{ ...bob, game: SDTD }] }));
  await wait(900);
  const line = view.document.querySelector("[data-nlc-api-tile] .nlc-api-author");
  assert.deepEqual(Array.from(line.children, item => item.textContent), ["by", "Alice", `(${big}/${big})`]);
  assert.equal(view.document.querySelector("[data-nlc-api-tile] .nlc-mod-dates").textContent, "Updated 20 Jun 2024Uploaded 15 Aug 2021");
  assert.equal(view.asked.length, 1, "the same author is not looked up again");
});

test("cards the extension builds show the updated and uploaded dates, and leave unknown ones out", () => {
  const { document } = new JSDOM("").window;
  const dates = mod => Array.from(Core.modDatesLine(document, mod).children, item => [item.textContent, item.dateTime]);
  assert.deepEqual(dates({ updatedAt: "2024-06-20T12:00:00Z", createdAt: "2021-08-15T12:00:00Z" }), [
    ["Updated 20 Jun 2024", "2024-06-20T12:00:00.000Z"], ["Uploaded 15 Aug 2021", "2021-08-15T12:00:00.000Z"]
  ]);
  assert.deepEqual(dates({ updatedAt: "", createdAt: "not a date" }), []);
});

test("cards still work when Nexus does not answer", async t => {
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`, tile(SDTD, 1, alice), lists(), () => ({ ok: false, error: "down" }));
  assert.deepEqual(view.badges(), [""]);
  assert.equal(view.document.querySelector(".nlc-block-author").textContent, "Exclude");
});

function background({ session = {}, respond } = {}) {
  let listener;
  const requests = [];
  const start = () => {
    const context = {
      AbortController, URL, console, performance, setTimeout: () => 1, clearTimeout() {},
      browser: {
        runtime: { getManifest: () => ({ version: "test" }), onMessage: { addListener: fn => { listener = fn; } }, openOptionsPage() {} },
        action: { onClicked: { addListener() {} } },
        tabs: { create: async () => ({}), onRemoved: { addListener() {} } },
        storage: {
          local: { get: async () => ({ nexusApiKey: "test-key" }), set: async () => {} },
          session: { get: async key => structuredClone({ [key]: session[key] }), set: async value => { Object.assign(session, structuredClone(value)); } }
        }
      },
      fetch: async (url, request) => {
        const body = JSON.parse(request.body);
        requests.push({ url, request, body });
        return respond ? respond(body) : {
          ok: true, status: 200,
          json: async () => ({ data: Object.fromEntries(Object.keys(body.variables).filter(name => name !== "sort")
            .map((_, index) => [`page${index}`, { totalCount: index + 1, nodes: range(100, index + 1).map(modId => ({ modId })) }])) })
        };
      }
    };
    context.globalThis = context;
    vm.createContext(context);
    for (const file of ["api-core.js", "shared.js", "background.js"]) vm.runInContext(source[file], context);
  };
  start();
  const ask = async (gameDomainName, authors) => JSON.parse(JSON.stringify(await listener({ type: "nexus-author-counts", request: { gameDomainName, authors } }, {})));
  return { ask, requests, restart: start, session };
}

test("the count request sends no API key or cookies and is remembered", async () => {
  const h = background();
  const expected = { ok: true, counts: { [`${SDTD}|id:10`]: { total: 1, modIds: [100] }, [`${SDTD}|id:20`]: { total: 2, modIds: [100, 101] } } };
  assert.deepEqual(await h.ask(SDTD, [alice, bob]), expected);
  const { request, url } = h.requests[0];
  assert.equal(url, "https://api.nexusmods.com/v2/graphql");
  assert.equal(request.credentials, "omit");
  assert.equal(Object.keys(request.headers).some(name => name.toLowerCase() === "apikey"), false);
  assert.equal(JSON.stringify(request).includes("test-key"), false);

  assert.deepEqual(await h.ask(SDTD, [bob, alice]), expected);
  h.restart();
  assert.deepEqual(await h.ask(SDTD, [alice, bob]), expected);
  assert.equal(h.requests.length, 1, "still remembered after the background page unloads");
  await h.ask(SSE, [alice]);
  assert.equal(h.requests.length, 2, "another game is another number");
  for (const entry of h.session.authorMods) entry[1].at -= 7 * 60 * 60 * 1000;
  h.restart();
  await h.ask(SDTD, [alice]);
  assert.equal(h.requests.length, 3, "old numbers are looked up again");
});

test("authors with more than one page are read to the end, and only them", async () => {
  const sizes = { 10: 170, 20: 80, 30: 81 };
  const h = background({ respond: body => {
    const offsets = Array.from(body.query.matchAll(/offset: (\d+)/g), match => Number(match[1]));
    return { ok: true, status: 200, json: async () => ({ data: Object.fromEntries(offsets.map((offset, index) => {
      const total = sizes[body.variables[`author${index}`].uploaderId[0].value];
      return [`page${index}`, { totalCount: total, nodes: range(offset, Math.min(80, total - offset)).map(modId => ({ modId })) }];
    })) }) };
  } });
  const { counts } = await h.ask(SSE, [alice, bob, { username: "Carol", userId: "30" }]);
  assert.deepEqual(Object.values(counts).map(item => [item.total, item.modIds.length]), [[170, 170], [80, 80], [81, 81]]);
  assert.deepEqual(h.requests.map(({ body }) => Object.keys(body.variables).length - 1), [3, 3], "three first pages, then three more");
});

test("bad input is dropped and a refusal pauses further requests", async () => {
  const h = background({ respond: () => ({ ok: false, status: 429 }) });
  assert.equal((await h.ask("../x", [alice])).ok, false);
  assert.deepEqual(await h.ask(SDTD, [{ userId: "1 or 1" }, { username: "" }, null]), { ok: true, counts: {} });
  assert.equal(h.requests.length, 0);
  const refused = await h.ask(SDTD, [alice]);
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterMs, 600000);
  assert.equal((await h.ask(SDTD, [bob])).ok, false);
  assert.equal(h.requests.length, 1);
});

test("the curated catalogue shows the count after the byline name", async t => {
  const dom = new JSDOM(source["catalog.html"], { url: "moz-extension://nexus-local-curator/src/catalog.html", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const stored = lists();
  dom.window.browser = {
    storage: { local: { get: async () => structuredClone(stored), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: {
      getManifest: () => ({ version: "test" }), openOptionsPage() {},
      sendMessage: async message => message.type === "nexus-author-counts" ? answer(message.request) : {
        ok: true, totalCount: 1, nodes: [{ modId: 5, name: "Mod", updatedAt: "2024-06-20T12:00:00Z", createdAt: "2021-08-15T12:00:00Z", uploader: { memberId: "10", name: "Alice" }, game: { domainName: message.request.gameDomainName } }]
      }
    }
  };
  for (const file of ["shared.js", "api-core.js", "catalog.js"]) dom.window.eval(source[file]);
  await wait(40);
  assert.equal(dom.window.document.querySelector(".byline").textContent, "by Alice(7/7)");
  assert.equal(dom.window.document.querySelector(".mod-card .nlc-mod-dates").textContent, "Updated 20 Jun 2024Uploaded 15 Aug 2021");
});
