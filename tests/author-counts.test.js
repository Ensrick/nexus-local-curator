"use strict";
// The "(12)" beside an author's name. Every author is fictional.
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
// Same author, different number in each game.
const total = (game, author) => ({ [`${SDTD} Alice`]: 1234, [`${SDTD} Bob`]: 1, [`${SSE} Alice`]: 7 })[`${game} ${author.username}`] || 0;
const answer = ({ gameDomainName, authors }) => ({
  ok: true,
  counts: Object.fromEntries(authors.map(author => [Core.authorEntryKey({ ...author, game: gameDomainName }), total(gameDomainName, author)]))
});

test("one request counts every author in one game, by id or else by name", () => {
  const { query, variables } = ApiCore.buildAuthorCountsRequest(SDTD, [alice, { username: "Name Only", userId: "" }]);
  assert.match(query, /count0: mods\([^)]*filter: \$author0, count: 1\) \{ totalCount \}/);
  assert.match(query, /count1: mods/);
  assert.deepEqual(variables, {
    author0: { op: "AND", gameDomainName: [{ value: SDTD, op: "EQUALS" }], uploaderId: [{ value: "10", op: "EQUALS" }] },
    author1: { op: "AND", gameDomainName: [{ value: SDTD, op: "EQUALS" }], uploader: [{ value: "Name Only", op: "EQUALS" }] }
  });
});

test("lookups are grouped by game, twenty at a time, and never repeated", async () => {
  const calls = [];
  const counts = Core.createAuthorModCounts(async (game, authors) => {
    calls.push([game, authors.length]);
    return { ok: true, counts: Object.fromEntries(authors.map(author => [Core.authorEntryKey({ ...author, game }), 3])) };
  }, () => {});
  const people = Array.from({ length: 45 }, (_, index) => ({ username: `A${index}`, userId: String(index + 1) }));
  for (const person of [...people, ...people]) counts.get(person, SDTD);
  counts.get(alice, SSE);
  assert.equal(counts.get({}, SDTD), undefined);
  assert.equal(counts.get(alice, "../x"), undefined);
  await wait(20);
  assert.deepEqual(calls, [[SDTD, 20], [SDTD, 20], [SDTD, 5], [SSE, 1]]);
  assert.equal(counts.get(people[44], SDTD), 3);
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
          return { ok: true, totalCount: 1, streamEndPage: 1, nodes: [{ modId: 9, name: "Streamed", uploader: { memberId: "10", name: "Alice" }, game: { domainName: message.request.gameDomainName } }] };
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

test("cards show each author's count for the browsed game beside the name", async t => {
  const stored = lists();
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`,
    tile(SDTD, 1, alice) + tile(SDTD, 2, bob) + tile(SDTD, 3, alice) + tile(SDTD, 4, { username: "Carol", userId: "30" }), stored);
  assert.deepEqual(view.badges(), [`(${(1234).toLocaleString()})`, "(1)", `(${(1234).toLocaleString()})`, ""], "an unknown number shows nothing");
  assert.equal(view.asked.length, 1);
  assert.equal(view.asked[0].gameDomainName, SDTD);
  assert.deepEqual(view.asked[0].authors.map(author => author.userId), ["10", "20", "30"]);
  const badge = view.document.querySelector(".nlc-author-count");
  assert.equal(badge.previousElementSibling.textContent, "Alice");
  assert.match(badge.title, /mods for 7 Days to Die$/);
  assert.equal(view.document.querySelectorAll(".nlc-author-count")[1].title, "1 mod for 7 Days to Die");
});

test("a profile page counts each card in its own game", async t => {
  const view = await page(t, "https://www.nexusmods.com/profile/Alice/mods", tile(SSE, 1, alice) + tile(SDTD, 2, alice), lists());
  assert.deepEqual(view.badges(), ["(7)", `(${(1234).toLocaleString()})`]);
});

test("hidden cards are not looked up, and the number never becomes part of the name", async t => {
  const stored = lists({ gameBlockedAuthors: [{ ...bob, game: SDTD }] });
  // A link that is not a /profile/ address makes the visible text the name.
  const view = await page(t, `https://www.nexusmods.com/games/${SDTD}/mods`,
    tile(SDTD, 1, alice, "https://www.nexusmods.com/users/10") + tile(SDTD, 2, bob), stored);
  assert.deepEqual(view.asked.flatMap(request => request.authors.map(author => author.username)), ["Alice"]);
  const card = view.document.querySelector('[data-e2eid="mod-tile"]');
  assert.equal(card.querySelector('[data-e2eid="user-link"]').textContent, `Alice(${(1234).toLocaleString()})`);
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
  assert.deepEqual(Array.from(line.children, item => item.textContent), ["by", "Alice", `(${(1234).toLocaleString()})`]);
  assert.equal(view.asked.length, 1, "the same author is not looked up again");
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
          json: async () => ({ data: Object.fromEntries(Object.keys(body.variables).map((_, index) => [`count${index}`, { totalCount: index + 5 }])) })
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
  const expected = { ok: true, counts: { [`${SDTD}|id:10`]: 5, [`${SDTD}|id:20`]: 6 } };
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
  for (const entry of h.session.authorModCounts) entry[1].at -= 7 * 60 * 60 * 1000;
  h.restart();
  await h.ask(SDTD, [alice]);
  assert.equal(h.requests.length, 3, "old numbers are looked up again");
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
        ok: true, totalCount: 1, nodes: [{ modId: 5, name: "Mod", uploader: { memberId: "10", name: "Alice" }, game: { domainName: message.request.gameDomainName } }]
      }
    }
  };
  for (const file of ["shared.js", "api-core.js", "catalog.js"]) dom.window.eval(source[file]);
  await wait(40);
  assert.equal(dom.window.document.querySelector(".byline").textContent, "by Alice(7)");
});
