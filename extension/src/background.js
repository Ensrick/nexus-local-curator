"use strict";

const ApiCore = globalThis.NexusCuratorApiCore;
const Core = globalThis.NexusCuratorCore;
const API_URL = "https://api.nexusmods.com";
const GRAPHQL_URL = `${API_URL}/v2/graphql`;
const API_PROTOCOL_VERSION = "1.7.1";
const REQUEST_TIMEOUT_MS = 15000;
const MAX_STREAM_SOURCE_PAGES = 50;
const MAX_STREAM_SCAN_MS = 120000;
const APP_VERSION = browser.runtime.getManifest().version;
const MOD_DECISION_PREFIX = Core.MOD_DECISION_PREFIX;
let pendingLocalPersistence = new Map();
let pendingLocalPersistenceWaiters = [];
let localPersistenceTimer = null;
let cursorPersistenceTail = Promise.resolve();
let performanceDiagnostics = [];
let performanceDiagnosticsTimer = null;
const activeBatchJobs = new Map();
let batchJobSequence = 0;
let pendingManageOperations = [];
let managePersistenceTimer = null;
let managePersistenceInFlight = false;
const MODS_QUERY = `query mods(
  $viewUploaderHidden: Boolean,
  $viewUserBlockedContent: Boolean,
  $facets: ModsFacet,
  $filter: ModsFilter,
  $sort: [ModsSort!],
  $offset: Int,
  $count: Int
) {
  mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $facets,
    filter: $filter,
    sort: $sort,
    offset: $offset,
    count: $count
  ) {
    nodes {
      modId
      name
      summary
      category
      author
      downloads
      endorsements
      createdAt
      updatedAt
      thumbnailUrl
      uploader { memberId name }
      game { domainName }
    }
    nodesCount
    totalCount
  }
}`;
function statsQuery(languageCount) {
  const facetVariables = Array.from({ length: languageCount }, (_, index) => `$languageFacet${index}: ModsFacet`).join(",\n  ");
  const languageFields = Array.from({ length: languageCount }, (_, index) => `
  language${index}: mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $languageFacet${index},
    filter: $filter,
    count: 1
  ) { totalCount }`).join("");
  return `query filterStats(
  $viewUploaderHidden: Boolean,
  $viewUserBlockedContent: Boolean,
  $facets: ModsFacet,
  $filter: ModsFilter,
  $excludedOnlyFilter: ModsFilter,
  $baseFilter: ModsFilter${facetVariables ? `,\n  ${facetVariables}` : ""}
) {
  visible: mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $facets,
    filter: $filter,
    count: 1
  ) { totalCount }
  afterExcluded: mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $facets,
    filter: $excludedOnlyFilter,
    count: 1
  ) { totalCount }
  beforeAuthorFilters: mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $facets,
    filter: $baseFilter,
    count: 1
  ) { totalCount }${languageFields}
}`;
}

function languageCountsQuery(languageCount) {
  const facetVariables = Array.from({ length: languageCount }, (_, index) => `$languageFacet${index}: ModsFacet`).join(",\n  ");
  const fields = Array.from({ length: languageCount }, (_, index) => `
  language${index}: mods(
    viewUploaderHidden: $viewUploaderHidden,
    viewUserBlockedContent: $viewUserBlockedContent,
    facets: $languageFacet${index},
    filter: $filter,
    count: 1
  ) { totalCount }`).join("");
  return `query languageCounts(
  $viewUploaderHidden: Boolean,
  $viewUserBlockedContent: Boolean,
  $filter: ModsFilter${facetVariables ? `,\n  ${facetVariables}` : ""}
) {${fields}
}`;
}

function apiHeaders(apiKey) {
  return {
    apikey: apiKey,
    "Application-Name": "Nexus Local Curator",
    "Application-Version": APP_VERSION,
    "Protocol-Version": API_PROTOCOL_VERSION,
    "Content-Type": "application/json"
  };
}

async function timedFetch(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error(`Nexus did not respond within ${Math.round(timeoutMs / 1000)} seconds.`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function readApiKey() {
  const stored = await browser.storage.local.get("nexusApiKey");
  return String(stored.nexusApiKey || "").trim();
}

async function validateApiKey(value) {
  const apiKey = String(value || "").trim();
  if (!apiKey) return { ok: false, error: "No API key was provided." };
  const response = await fetch(`${API_URL}/v1/users/validate.json`, { headers: apiHeaders(apiKey) });
  if (!response.ok) return { ok: false, status: response.status, error: `Nexus rejected the API key (${response.status}).` };
  return {
    ok: true,
    limits: {
      dailyRemaining: response.headers.get("x-rl-daily-remaining"),
      hourlyRemaining: response.headers.get("x-rl-hourly-remaining")
    }
  };
}

async function fetchCuratedMods(request, apiKeyOverride) {
  const startedAt = performance.now();
  const apiKey = apiKeyOverride || await readApiKey();
  if (!apiKey) return { ok: false, error: "Import your Nexus API key in Manage first." };
  const built = request && request.mode === "stream"
    ? ApiCore.buildStreamVariables(request)
    : ApiCore.buildModsVariables(request);
  const variables = {
    viewUploaderHidden: built.viewUploaderHidden,
    viewUserBlockedContent: built.viewUserBlockedContent,
    facets: built.facets,
    filter: built.filter,
    sort: built.sort,
    offset: built.offset,
    count: built.count
  };
  const body = JSON.stringify({ query: MODS_QUERY, variables });
  let response;
  try {
    response = await timedFetch(GRAPHQL_URL, {
      method: "POST",
      headers: apiHeaders(apiKey),
      body
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error.message || "Network error.",
      diagnostics: {
        durationMs: Math.round(performance.now() - startedAt),
        requestBytes: body.length,
        failureType: /within \d+ seconds/i.test(error.message || "") ? "timeout" : "network"
      }
    };
  }
  const diagnostics = {
    durationMs: Math.round(performance.now() - startedAt),
    requestBytes: body.length,
    status: response.status,
    hourlyRemaining: response.headers.get("x-rl-hourly-remaining"),
    dailyRemaining: response.headers.get("x-rl-daily-remaining")
  };
  if (response.status === 429) return { ok: false, status: 429, diagnostics, error: "Nexus rate-limited this request. Wait for the API allowance to reset, then try again." };
  if (!response.ok) return { ok: false, status: response.status, diagnostics, error: `Nexus API request failed (${response.status}).` };
  const payload = await response.json();
  diagnostics.durationMs = Math.round(performance.now() - startedAt);
  if (payload.errors && payload.errors.length) return { ok: false, diagnostics, error: payload.errors[0].message || "Nexus returned a GraphQL error." };
  const page = payload.data && payload.data.mods;
  if (!page) return { ok: false, diagnostics, error: "Nexus returned no mod catalogue data." };
  const visibleTotal = Number(page.totalCount || page.nodesCount || 0);
  return {
    ok: true,
    nodes: Array.isArray(page.nodes) ? page.nodes : [],
    totalCount: visibleTotal,
    diagnostics
  };
}

function combineLocalStorageSnapshot(stored) {
  return { ...stored, ...Object.fromEntries(pendingLocalPersistence) };
}

async function readLocalFilterSnapshot() {
  const stored = combineLocalStorageSnapshot(await browser.storage.local.get(null));
  const localState = Core.stateFromStorage(stored);
  const blockedIndexes = Core.createGameAuthorIndexes(Core.allBlockedAuthors(localState));
  const modStatuses = new Map();
  for (const mod of localState.modDecisions) {
    const key = `${String(mod.game || "unknown").trim().toLocaleLowerCase()}:${String(mod.modId || "").trim()}`;
    const status = String(mod.status || "").toLocaleLowerCase();
    modStatuses.set(key, status === "skip" ? "skip" : "keep");
  }
  return { blockedIndexes, modStatuses };
}

function backgroundModStatus(snapshot, mod) {
  const exact = `${String(mod.game || "unknown").trim().toLocaleLowerCase()}:${String(mod.modId || "").trim()}`;
  const legacy = Core.decisionGame(mod) === Core.DEFAULT_GAME ? `unknown:${String(mod.modId || "").trim()}` : "";
  return snapshot.modStatuses.get(exact) || snapshot.modStatuses.get(legacy) || "";
}

function batchJobKey(sender) {
  if (sender && sender.tab && Number.isInteger(sender.tab.id)) return `tab:${sender.tab.id}`;
  return `document:${String(sender && (sender.documentId || sender.url) || "unknown")}`;
}

async function fetchCuratedBatch(request, sender) {
  const apiKey = await readApiKey();
  if (!apiKey) return { ok: false, error: "Import your Nexus API key in Manage first." };
  const filterSnapshot = await readLocalFilterSnapshot();
  const cursor = request && request.cursor && typeof request.cursor === "object" ? request.cursor : {};
  const batchNumber = Math.max(1, Number.parseInt(cursor.batch, 10) || 1);
  let sourcePage = Math.max(1, Number.parseInt(cursor.page, 10) || 1);
  let sourceIndex = Math.max(0, Number.parseInt(cursor.index, 10) || 0);
  const startPage = sourcePage;
  const collected = [];
  let lastResponse = null;
  let pageCount = 0;
  let scannedSourcePages = 0;
  const scanStartedAt = performance.now();
  const jobKey = batchJobKey(sender);
  const jobToken = ++batchJobSequence;
  activeBatchJobs.set(jobKey, jobToken);

  try {
    while (true) {
      if (activeBatchJobs.get(jobKey) !== jobToken) return { ok: false, cancelled: true, error: "Catalogue scan was replaced." };
      const response = await fetchCuratedMods({ ...request, mode: "stream", page: sourcePage }, apiKey);
      if (!response || !response.ok) return response || { ok: false, error: "Nexus returned no catalogue data." };
      lastResponse = response;
      scannedSourcePages += 1;
      pageCount = response.totalCount ? Math.ceil(Number(response.totalCount) / ApiCore.API_BATCH_SIZE) : 0;
      if (pageCount && sourcePage > pageCount) {
        sourcePage = pageCount;
        sourceIndex = 0;
        continue;
      }

      const sourceNodes = Array.isArray(response.nodes) ? response.nodes.slice(0, ApiCore.API_BATCH_SIZE) : [];
      let index = Math.min(sourceIndex, sourceNodes.length);
      for (; index < sourceNodes.length; index += 1) {
        const node = sourceNodes[index];
        const mod = ApiCore.normaliseApiMod(node, request.gameDomainName);
        const blocked = Core.gameAuthorIndexHas(filterSnapshot.blockedIndexes, mod.author, mod.game);
        const modStatus = backgroundModStatus(filterSnapshot, mod);
        const modVisible = !modStatus || (request.showSkipped && modStatus === "skip") || (request.showKept && modStatus === "keep");
        if ((request.showBlocked || !blocked) && modVisible) {
          collected.push(node);
        }
      }

      if (collected.length) {
        const nextCursor = sourcePage < pageCount
          ? { page: sourcePage + 1, index: 0, batch: batchNumber + 1 }
          : null;
        return {
          ...lastResponse,
          nodes: collected,
          streamStartPage: startPage,
          streamEndPage: sourcePage,
          nextCursor
        };
      }
      if (!pageCount || sourcePage >= pageCount) {
        return {
          ...lastResponse,
          nodes: collected,
          streamStartPage: startPage,
          streamEndPage: sourcePage,
          nextCursor: null
        };
      }
      const nextPage = sourcePage + 1;
      if (scannedSourcePages >= MAX_STREAM_SOURCE_PAGES || performance.now() - scanStartedAt >= MAX_STREAM_SCAN_MS) {
        return {
          ...lastResponse,
          nodes: [],
          streamStartPage: startPage,
          streamEndPage: sourcePage,
          scannedSourcePages,
          scanPaused: true,
          nextCursor: { page: nextPage, index: 0, batch: batchNumber + 1 }
        };
      }
      sourcePage = nextPage;
      sourceIndex = 0;
    }
  } finally {
    if (activeBatchJobs.get(jobKey) === jobToken) activeBatchJobs.delete(jobKey);
  }
}

async function fetchFilterStats(request) {
  const apiKey = await readApiKey();
  if (!apiKey) return { ok: false, error: "Import your Nexus API key in Manage first." };
  const built = ApiCore.buildModsVariables(request);
  const languageNames = Array.from(new Set((Array.isArray(request && request.languageFacetNames) ? request.languageFacetNames : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))).slice(0, 32);
  const variables = {
    viewUploaderHidden: built.viewUploaderHidden,
    viewUserBlockedContent: built.viewUserBlockedContent,
    facets: built.facets,
    filter: built.filter,
    excludedOnlyFilter: built.excludedOnlyFilter,
    baseFilter: built.baseFilter
  };
  languageNames.forEach((name, index) => {
    variables[`languageFacet${index}`] = {
      languageName: [name],
      categoryName: built.facets.categoryName
    };
  });
  const response = await timedFetch(GRAPHQL_URL, {
    method: "POST",
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ query: statsQuery(languageNames.length), variables })
  }, 60000);
  if (!response.ok) return { ok: false, status: response.status, error: `Nexus statistics request failed (${response.status}).` };
  const payload = await response.json();
  if (payload.errors && payload.errors.length) return { ok: false, error: payload.errors[0].message || "Nexus returned a statistics error." };
  const visible = Number(payload.data && payload.data.visible && payload.data.visible.totalCount || 0);
  const afterExcluded = Number(payload.data && payload.data.afterExcluded && payload.data.afterExcluded.totalCount || visible);
  const beforeAuthorFilters = Number(payload.data && payload.data.beforeAuthorFilters && payload.data.beforeAuthorFilters.totalCount || afterExcluded);
  const languageCounts = {};
  languageNames.forEach((name, index) => {
    languageCounts[name] = Number(payload.data && payload.data[`language${index}`] && payload.data[`language${index}`].totalCount || 0);
  });
  return {
    ok: true,
    hiddenModCount: Math.max(0, afterExcluded - visible),
    excludedModCount: Math.max(0, beforeAuthorFilters - afterExcluded),
    languageCounts
  };
}

async function fetchLanguageCounts(request) {
  const apiKey = await readApiKey();
  if (!apiKey) return { ok: false, error: "Import your Nexus API key in Manage first." };
  const languageNames = Array.from(new Set((Array.isArray(request && request.languageFacetNames) ? request.languageFacetNames : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))).slice(0, 8);
  if (!languageNames.length) return { ok: true, languageCounts: {} };
  const built = ApiCore.buildModsVariables(request);
  const variables = {
    viewUploaderHidden: built.viewUploaderHidden,
    viewUserBlockedContent: built.viewUserBlockedContent,
    filter: built.filter
  };
  languageNames.forEach((name, index) => {
    variables[`languageFacet${index}`] = {
      languageName: [name],
      categoryName: built.facets.categoryName
    };
  });
  const response = await timedFetch(GRAPHQL_URL, {
    method: "POST",
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ query: languageCountsQuery(languageNames.length), variables })
  }, 60000);
  if (!response.ok) return { ok: false, status: response.status, error: `Nexus language-count request failed (${response.status}).` };
  const payload = await response.json();
  if (payload.errors && payload.errors.length) return { ok: false, error: payload.errors[0].message || "Nexus returned a language-count error." };
  const languageCounts = {};
  languageNames.forEach((name, index) => {
    languageCounts[name] = Number(payload.data && payload.data[`language${index}`] && payload.data[`language${index}`].totalCount || 0);
  });
  return { ok: true, languageCounts };
}

async function fetchCategoryCounts(request) {
  const apiKey = await readApiKey();
  if (!apiKey) return { ok: false, error: "Import your Nexus API key in Manage first." };
  const categoryNames = Array.from(new Set((Array.isArray(request && request.categoryFacetNames) ? request.categoryFacetNames : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))).slice(0, 8);
  if (!categoryNames.length) return { ok: true, categoryCounts: {} };
  const built = ApiCore.buildModsVariables(request);
  const variables = {
    viewUploaderHidden: built.viewUploaderHidden,
    viewUserBlockedContent: built.viewUserBlockedContent,
    filter: built.filter
  };
  categoryNames.forEach((name, index) => {
    variables[`languageFacet${index}`] = {
      languageName: built.facets.languageName,
      categoryName: [name]
    };
  });
  const response = await timedFetch(GRAPHQL_URL, {
    method: "POST",
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ query: languageCountsQuery(categoryNames.length), variables })
  }, 30000);
  if (!response.ok) return { ok: false, status: response.status, error: `Nexus category-count request failed (${response.status}).` };
  const payload = await response.json();
  if (payload.errors && payload.errors.length) return { ok: false, error: payload.errors[0].message || "Nexus returned a category-count error." };
  const categoryCounts = {};
  categoryNames.forEach((name, index) => {
    categoryCounts[name] = Number(payload.data && payload.data[`language${index}`] && payload.data[`language${index}`].totalCount || 0);
  });
  return { ok: true, categoryCounts };
}

// The mods of each author on the page, for the numbers beside their name. The
// skipped ones are counted in the page, so no saved list is ever sent. Needs no
// API key, so none is sent either. Answers are kept in memory-only session
// storage because this page unloads between events.
const AUTHOR_MODS_CACHE_KEY = "authorMods";
const AUTHOR_MODS_TTL_MS = 6 * 60 * 60 * 1000;
const AUTHOR_MODS_CACHE_LIMIT = 1500;
const AUTHOR_MODS_MAX_AUTHORS = 40;
const AUTHOR_MODS_PAGES_PER_REQUEST = 20;
const AUTHOR_MODS_MAX_PAGES = 50;
let authorModsCache = null;
let authorModsBackoffUntil = 0;
let authorModsTail = Promise.resolve();

async function readAuthorModsCache() {
  if (authorModsCache) return authorModsCache;
  let saved = null;
  try {
    saved = (await browser.storage.session.get(AUTHOR_MODS_CACHE_KEY))[AUTHOR_MODS_CACHE_KEY];
  } catch (_error) {
    // Without session storage the authors are simply looked up again.
  }
  authorModsCache = new Map(Array.isArray(saved) ? saved : []);
  return authorModsCache;
}

async function saveAuthorModsCache() {
  const oldest = Date.now() - AUTHOR_MODS_TTL_MS;
  authorModsCache = new Map(Array.from(authorModsCache)
    .filter(([, entry]) => entry.at > oldest)
    .slice(-AUTHOR_MODS_CACHE_LIMIT));
  try {
    await browser.storage.session.set({ [AUTHOR_MODS_CACHE_KEY]: Array.from(authorModsCache) });
  } catch (_error) {
    // The in-memory copy still serves this wake-up.
  }
}

async function requestAuthorModPages(game, pages) {
  const refused = (retryAfterMs, message) => Object.assign(new Error(message), { retryAfterMs });
  const headers = apiHeaders("");
  delete headers.apikey;
  const response = await timedFetch(GRAPHQL_URL, {
    method: "POST",
    credentials: "omit",
    headers,
    body: JSON.stringify(ApiCore.buildAuthorModsRequest(game, pages))
  }, 30000);
  if (!response.ok) {
    const limited = response.status === 429 || response.status === 403;
    throw refused(limited ? 10 * 60000 : 60000, `Nexus author request failed (${response.status}).`);
  }
  const payload = await response.json();
  if (payload.errors && payload.errors.length) throw refused(10 * 60000, payload.errors[0].message || "Nexus returned a GraphQL error.");
  return pages.map((page, index) => {
    const answer = payload.data && payload.data[`page${index}`];
    const total = Number(answer && answer.totalCount);
    if (!answer || !Number.isSafeInteger(total) || total < 0) return null;
    const modIds = (Array.isArray(answer.nodes) ? answer.nodes : [])
      .map(node => Number(node && node.modId))
      .filter(Number.isSafeInteger);
    return { key: page.key, total, modIds };
  }).filter(Boolean);
}

async function lookUpAuthorMods(game, authors) {
  const cache = await readAuthorModsCache();
  const counts = {};
  const missing = new Map();
  for (const author of authors) {
    const key = Core.authorEntryKey({ ...author, game });
    const entry = cache.get(key);
    if (entry && Date.now() - entry.at < AUTHOR_MODS_TTL_MS) counts[key] = { total: entry.total, modIds: entry.modIds };
    else missing.set(key, author);
  }
  if (!missing.size) return { ok: true, counts };
  const waitMs = authorModsBackoffUntil - Date.now();
  if (waitMs > 0) return { ok: false, retryAfterMs: waitMs, error: "Nexus author lookups are paused." };

  const found = new Map();
  try {
    // The first page of everyone tells who has more than one page.
    let pages = Array.from(missing, ([key, author]) => ({ key, author, offset: 0 }));
    while (pages.length) {
      const batch = pages.splice(0, AUTHOR_MODS_PAGES_PER_REQUEST);
      for (const answer of await requestAuthorModPages(game, batch)) {
        if (found.has(answer.key)) {
          for (const modId of answer.modIds) found.get(answer.key).modIds.add(modId);
          continue;
        }
        found.set(answer.key, { total: answer.total, modIds: new Set(answer.modIds) });
        const pageCount = Math.min(AUTHOR_MODS_MAX_PAGES, Math.ceil(answer.total / ApiCore.API_BATCH_SIZE));
        for (let page = 1; page < pageCount; page += 1) {
          pages.push({ key: answer.key, author: missing.get(answer.key), offset: page * ApiCore.API_BATCH_SIZE });
        }
      }
    }
  } catch (error) {
    const retryAfterMs = Number(error && error.retryAfterMs) || 60000;
    authorModsBackoffUntil = Date.now() + retryAfterMs;
    return { ok: false, retryAfterMs, error: error && error.message || "Network error." };
  }
  for (const [key, { total, modIds }] of found) {
    const entry = { total, modIds: Array.from(modIds) };
    counts[key] = entry;
    cache.delete(key);
    cache.set(key, { ...entry, at: Date.now() });
  }
  await saveAuthorModsCache();
  return { ok: true, counts };
}

function fetchAuthorModCounts(request) {
  const game = Core.normaliseGame(request && request.gameDomainName);
  const authors = (Array.isArray(request && request.authors) ? request.authors : [])
    .map(author => ({ username: String(author && author.username || "").trim(), userId: String(author && author.userId || "").trim() }))
    .filter(author => author.userId ? /^\d{1,12}$/.test(author.userId) : author.username && author.username.length <= 100)
    .slice(0, AUTHOR_MODS_MAX_AUTHORS);
  if (!Core.isGameSlug(game)) return Promise.resolve({ ok: false, error: "Unknown game." });
  // One request at a time, whichever tab asks.
  const result = authorModsTail.then(() => lookUpAuthorMods(game, authors));
  authorModsTail = result.catch(() => {});
  return result;
}

const LEGACY_AUTHOR_BATCH_SIZE = 20;

async function graphQlRequest(query, variables, apiKey) {
  const response = await timedFetch(GRAPHQL_URL, {
    method: "POST",
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ query, variables: variables || {} })
  });
  if (response.status === 429) throw new Error("Nexus rate-limited the Keep-protection repair. Try again after the API allowance resets.");
  if (!response.ok) throw new Error(`Nexus API request failed (${response.status}).`);
  const payload = await response.json();
  if (payload.errors && payload.errors.length) throw new Error(payload.errors[0].message || "Nexus returned a GraphQL error.");
  return payload.data || {};
}

async function gameIdForDomain(domainName, apiKey) {
  const data = await graphQlRequest(
    "query keepProtectionGame($domain: String!) { game(domainName: $domain) { id } }",
    { domain: domainName },
    apiKey
  );
  const gameId = Number.parseInt(data.game && data.game.id, 10);
  return Number.isSafeInteger(gameId) && gameId > 0 ? gameId : 0;
}

async function fetchLegacyModAuthors(decisions, apiKey) {
  const found = new Map();
  const failures = [];
  const byGame = new Map();
  for (const decision of decisions) {
    const game = String(decision.game || "").trim().toLocaleLowerCase();
    const modId = Number.parseInt(decision.modId, 10);
    if (!/^[a-z0-9-]+$/.test(game) || !Number.isSafeInteger(modId) || modId <= 0) continue;
    if (!byGame.has(game)) byGame.set(game, []);
    byGame.get(game).push({ decision, modId });
  }

  for (const [game, entries] of byGame) {
    try {
      const gameId = await gameIdForDomain(game, apiKey);
      if (!gameId) throw new Error(`Nexus did not resolve the game ${game}.`);
      for (let offset = 0; offset < entries.length; offset += LEGACY_AUTHOR_BATCH_SIZE) {
        const batch = entries.slice(offset, offset + LEGACY_AUTHOR_BATCH_SIZE);
        const ids = batch.map(item => `{gameId: ${gameId}, modId: ${item.modId}}`).join(", ");
        const query = `query keepProtectionAuthors { legacyMods(ids: [${ids}]) { nodes { modId author uploader { memberId name } } } }`;
        const data = await graphQlRequest(query, {}, apiKey);
        const nodes = data.legacyMods && Array.isArray(data.legacyMods.nodes) ? data.legacyMods.nodes : [];
        for (const node of nodes) {
          const modId = String(node && node.modId || "").trim();
          const uploader = node && node.uploader || {};
          const username = String(uploader.name || node && node.author || "").trim();
          const userId = String(uploader.memberId || "").trim();
          if (!modId || (!username && !userId)) continue;
          // The page's free-text author credit can name a different member
          // than the uploader; Keep protection checks both.
          found.set(`${game}:${modId}`, { username, userId, credit: String(node && node.author || "").trim() });
        }
        if (offset + LEGACY_AUTHOR_BATCH_SIZE < entries.length) {
          await new Promise(resolve => setTimeout(resolve, 75));
        }
      }
    } catch (error) {
      failures.push(String(error && error.message || error));
    }
  }
  return { found, failures };
}

function keepAuthorProfileUrl(author) {
  if (author.userId) return `https://www.nexusmods.com/users/${encodeURIComponent(author.userId)}?tab=user+files`;
  return author.username ? `https://www.nexusmods.com/profile/${encodeURIComponent(author.username)}/mods` : "";
}

function enrichKeepDecision(decision, author) {
  return {
    ...decision,
    author: author.username,
    authorUserId: author.userId,
    authorProfileUrl: keepAuthorProfileUrl(author)
  };
}

// A Keep's author lives in the per-mod journal as well as the legacy list,
// and the journal wins on read. Enriching only the list left relay Keeps
// without an author, so their blocked authors stayed blocked.
function persistEnrichedKeepJournals(stored, authors) {
  const writes = [];
  for (const [key, value] of Object.entries(stored)) {
    if (!key.startsWith(MOD_DECISION_PREFIX) || !value || !value.mod || value.status === "unreviewed") continue;
    const decision = Core.normaliseState({ modDecisions: [value.mod] }).modDecisions[0];
    if (!decision || decision.status !== "keep" || decision.author || decision.authorUserId) continue;
    const author = authors.get(decision.key);
    if (!author) continue;
    const enriched = enrichKeepDecision(value.mod, author);
    writes.push(persistLocalDelta({ key, value: { kind: "mod", status: "reviewed", mod: enriched, sourceId: String(value.sourceId || "keep-protection") } }));
  }
  return writes;
}

// The owner's Include click, as data: one `included` journal entry under the
// author's key. Null when no block is on record, so repeats change nothing.
// `records` are the blocks of `game` only, so other games are never touched.
function includeDecisionFor(records, requested, game) {
  const matches = records.filter(record => Core.authorsMatch(record, requested));
  if (!matches.length) return null;
  const userId = String(requested.userId || (matches.find(record => record.userId) || {}).userId || "").trim();
  const username = String(requested.username ||
    (matches.find(record => userId && record.userId === userId && record.username) || matches.find(record => record.username) || {}).username || "").trim();
  const author = {
    username,
    userId,
    addedAt: new Date().toISOString(),
    sourceUrl: userId ? `https://www.nexusmods.com/users/${encodeURIComponent(userId)}` : keepAuthorProfileUrl({ username, userId }),
    ...gameField(game)
  };
  return { key: Core.authorDecisionStorageKey(author), author };
}

// Skyrim SE rows carry no game, like every exclusion saved before schema 7.
function gameField(game) {
  return Core.normaliseGame(game) && Core.normaliseGame(game) !== Core.DEFAULT_GAME ? { game: Core.normaliseGame(game) } : {};
}

// The author blocks on record per game, read once per game and then edited in
// memory as decisions of the same batch are applied.
function blockRecordsByGame(stored) {
  const byGame = new Map();
  return {
    get(game) {
      if (!byGame.has(game)) byGame.set(game, Core.recordedAuthorBlocks(stored, game));
      return byGame.get(game);
    },
    add(game, author) {
      this.get(game).push(author);
    },
    remove(game, author) {
      byGame.set(game, this.get(game).filter(record => !Core.authorsMatch(record, author)));
    }
  };
}

// Keep protection. Without options it is the install-time pass over every
// Keep that lacks author metadata. With `modKeys` it covers just those Keeps
// (relay Keeps) and also lifts their authors' blocks: a Keep is the owner's
// decision to use that author's work, the same as his Keep click in a tile.
async function reconcileKeepProtection(options = {}) {
  const scope = options.modKeys instanceof Set ? options.modKeys : null;
  const stored = combineLocalStorageSnapshot(await browser.storage.local.get(null));
  const rawBlockedCount = Core.allBlockedAuthors(stored).length;
  let state = Core.stateFromStorage(stored);
  const inScope = decision => decision.status === "keep" && (!scope || scope.has(decision.key));
  const lacksAuthor = decision => inScope(decision) && !decision.author && !decision.authorUserId;
  let resolved = 0;
  let failures = [];
  const lookedUp = new Map();
  const blockRecords = blockRecordsByGame(stored);
  // The install pass must not surface a deliberately excluded author's whole
  // catalogue: Keep protection unblocks the entire author, so a historical
  // Keep whose author still has a block on record stays without an author and
  // the block stands. Only a newly applied Keep (scoped pass) lifts a block.
  const held = new Set();
  const applyAuthors = found => {
    const enriched = state.modDecisions.map(decision => {
      if (!lacksAuthor(decision) || held.has(decision.key)) return decision;
      const author = found.get(decision.key);
      if (!author) return decision;
      if (!scope && blockRecords.get(Core.decisionGame(decision)).some(record => Core.authorsMatch(record, author) ||
        (author.credit && Core.authorsMatch(record, { username: author.credit, userId: "" })))) {
        held.add(decision.key);
        return decision;
      }
      resolved += 1;
      lookedUp.set(decision.key, author);
      return enrichKeepDecision(decision, author);
    });
    state = Core.normaliseState({ ...state, modDecisions: enriched });
  };

  // A legacy-list copy of the same Keep often still carries its author.
  const listed = new Map(Core.normaliseState({ modDecisions: stored.modDecisions }).modDecisions
    .filter(decision => decision.status === "keep" && (decision.author || decision.authorUserId))
    .map(decision => [decision.key, { username: decision.author, userId: decision.authorUserId }]));
  if (listed.size) applyAuthors(listed);

  const missing = state.modDecisions.filter(decision => lacksAuthor(decision) && !held.has(decision.key));
  if (missing.length) {
    const apiKey = await readApiKey();
    if (apiKey) {
      const lookup = await fetchLegacyModAuthors(missing, apiKey);
      failures = lookup.failures;
      applyAuthors(lookup.found);
    } else {
      failures = ["No Nexus API key is configured for older Keep records without author metadata."];
    }
  }

  const writes = persistEnrichedKeepJournals(stored, lookedUp);
  let includedAuthors = 0;
  if (scope) {
    for (const decision of state.modDecisions) {
      if (!inScope(decision)) continue;
      const game = Core.decisionGame(decision);
      const uploader = Core.decisionAuthor(decision);
      const credit = String(lookedUp.get(decision.key) && lookedUp.get(decision.key).credit || "").trim();
      const candidates = [uploader];
      if (credit && !Core.authorsMatch({ username: credit }, uploader)) candidates.push({ username: credit, userId: "" });
      for (const candidate of candidates) {
        if (!candidate.username && !candidate.userId) continue;
        const include = includeDecisionFor(blockRecords.get(game), candidate, game);
        if (!include) continue;
        blockRecords.remove(game, include.author);
        includedAuthors += 1;
        writes.push(persistLocalDelta({ key: include.key, value: { kind: "author", status: "included", author: include.author, sourceId: "keep-protection" } }));
      }
    }
  }
  const results = await Promise.all(writes);
  if (results.some(result => !result.ok)) failures.push("A Keep-protection journal write failed.");

  const report = {
    schemaVersion: Core.SCHEMA_VERSION,
    completedAt: new Date().toISOString(),
    removedExcludedAuthors: Math.max(0, rawBlockedCount - Core.allBlockedAuthors(state).length),
    enrichedKeepDecisions: resolved,
    includedAuthors,
    heldForBlockedAuthors: held.size,
    unresolvedKeepDecisions: state.modDecisions.filter(decision =>
      inScope(decision) && !decision.author && !decision.authorUserId
    ).length,
    failures: failures.slice(0, 3)
  };
  // The full pass also compacts the legacy lists; a scoped relay pass only
  // writes journal entries so it never rewrites the whole author list.
  if (scope) await browser.storage.local.set({ keepProtectionReconciliation: report });
  else await browser.storage.local.set({ ...state, keepProtectionReconciliation: report });
  return { ok: failures.length === 0, ...report, error: failures[0] || "" };
}

function openCatalog() {
  return browser.tabs.create({ url: browser.runtime.getURL("src/catalog.html") });
}

function recordPerformanceDiagnostic(value) {
  const input = value && typeof value === "object" ? value : {};
  const safe = {
    capturedAt: new Date().toISOString(),
    phase: String(input.phase || "unknown").slice(0, 40),
    action: String(input.action || "").slice(0, 24),
    durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
    clickToPaintMs: Math.max(0, Math.round(Number(input.clickToPaintMs) || 0)),
    stateUpdateMs: Math.max(0, Math.round(Number(input.stateUpdateMs) || 0)),
    tileCount: Math.max(0, Math.round(Number(input.tileCount) || 0))
  };
  performanceDiagnostics.push(safe);
  performanceDiagnostics = performanceDiagnostics.slice(-20);
  if (performanceDiagnosticsTimer) clearTimeout(performanceDiagnosticsTimer);
  performanceDiagnosticsTimer = setTimeout(() => {
    performanceDiagnosticsTimer = null;
    browser.storage.local.set({ performanceDiagnostics }).catch(() => {});
  }, 1000);
  return { ok: true };
}

function persistLocalDelta(message) {
  const key = String(message && message.key || "");
  const value = message && message.value;
  const isAuthor = Core.isAuthorDecisionKey(key);
  const authorGame = Core.authorGame(value && value.author);
  // An author entry must be stored under its own game, or the exclusion would
  // silently apply to a different one.
  const gameMatches = !isAuthor ||
    (key.startsWith(Core.AUTHOR_DECISION_PREFIX) === (authorGame === Core.DEFAULT_GAME) && Core.isGameSlug(authorGame));
  if (!Core.isDecisionKey(key) || !gameMatches || key.length > 512 || !value || typeof value !== "object") {
    return Promise.resolve({ ok: false, error: "Invalid local decision." });
  }
  const safeValue = isAuthor
    ? {
        kind: "author",
        status: value.status === "included" || value.status === "reviewed" ? "included" : "blocked",
        author: {
          username: String(value.author && value.author.username || ""),
          userId: String(value.author && value.author.userId || ""),
          addedAt: String(value.author && value.author.addedAt || new Date().toISOString()),
          sourceUrl: String(value.author && value.author.sourceUrl || ""),
          ...gameField(authorGame)
        },
        sourceId: String(value.sourceId || "")
      }
    : {
        kind: "mod",
        status: value.status === "unreviewed" ? "unreviewed" : "reviewed",
        mod: value.mod,
        sourceId: String(value.sourceId || "")
      };
  pendingLocalPersistence.set(key, safeValue);
  const result = new Promise(resolve => pendingLocalPersistenceWaiters.push(resolve));
  if (!localPersistenceTimer) localPersistenceTimer = setTimeout(flushLocalPersistence, 1000);
  return result;
}

async function flushLocalPersistence() {
  localPersistenceTimer = null;
  const entries = pendingLocalPersistence;
  const waiters = pendingLocalPersistenceWaiters;
  pendingLocalPersistence = new Map();
  pendingLocalPersistenceWaiters = [];
  const queuedAt = performance.now();
  try {
    await browser.storage.local.set(Object.fromEntries(entries));
    const durationMs = performance.now() - queuedAt;
    if (durationMs >= 25) recordPerformanceDiagnostic({ phase: "background-storage", durationMs });
    waiters.forEach(resolve => resolve({ ok: true }));
  } catch (error) {
    for (const [key, value] of entries) {
      if (!pendingLocalPersistence.has(key)) pendingLocalPersistence.set(key, value);
    }
    pendingLocalPersistenceWaiters.push(...waiters);
    if (!localPersistenceTimer) localPersistenceTimer = setTimeout(flushLocalPersistence, 2000);
    console.error("Nexus Local Curator could not flush its local decision queue", error);
  }
}

function persistStreamCursor(message) {
  const context = String(message && message.context || "");
  const input = message && message.cursor && typeof message.cursor === "object"
    ? message.cursor
    : { page: message && message.page };
  const cursor = {
    page: Math.max(1, Number.parseInt(input.page, 10) || 1),
    index: Math.max(0, Number.parseInt(input.index, 10) || 0),
    batch: Math.max(1, Number.parseInt(input.batch, 10) || 1),
    history: (Array.isArray(input.history) ? input.history : []).slice(-20).map(item => ({
      page: Math.max(1, Number.parseInt(item && item.page, 10) || 1),
      index: Math.max(0, Number.parseInt(item && item.index, 10) || 0),
      batch: Math.max(1, Number.parseInt(item && item.batch, 10) || 1)
    }))
  };
  if (!context || context.length > 4096) return Promise.resolve({ ok: false, error: "Invalid review-stream cursor." });
  const write = async () => {
    const stored = await browser.storage.local.get("streamCursors");
    const cursors = stored.streamCursors && typeof stored.streamCursors === "object" ? stored.streamCursors : {};
    await browser.storage.local.set({ streamCursors: { ...cursors, [context]: cursor } });
  };
  cursorPersistenceTail = cursorPersistenceTail.catch(() => {}).then(write);
  return cursorPersistenceTail.then(() => ({ ok: true }), error => ({ ok: false, error: error.message }));
}

function modEntryKey(mod) {
  if (mod && mod.key) return String(mod.key);
  return `${String(mod && mod.game || "unknown").trim().toLocaleLowerCase()}:${String(mod && mod.modId || "").trim()}`;
}

function manageEntryKey(type, entry) {
  return type === "mod" ? modEntryKey(entry) : Core.authorEntryKey(entry);
}

function queueManageOperation(message) {
  const type = String(message && message.entryType || "");
  const operation = String(message && message.operation || "");
  const entry = message && message.entry;
  if (!["author", "mod"].includes(type) || !["remove", "restore"].includes(operation) || !entry || typeof entry !== "object") {
    return { ok: false, error: "Invalid Manage operation." };
  }
  const key = manageEntryKey(type, entry);
  if (!key || key.endsWith(":")) return { ok: false, error: "Invalid saved entry." };
  pendingManageOperations.push({ type, operation, entry, key });
  if (!managePersistenceTimer && !managePersistenceInFlight) managePersistenceTimer = setTimeout(flushManageOperations, 250);
  return { ok: true, queued: true };
}

async function flushManageOperations() {
  managePersistenceTimer = null;
  managePersistenceInFlight = true;
  const operations = pendingManageOperations;
  pendingManageOperations = [];
  if (!operations.length) {
    managePersistenceInFlight = false;
    return;
  }
  try {
    const stored = await browser.storage.local.get(["blockedAuthors", "gameBlockedAuthors", "modDecisions"]);
    const lists = Object.fromEntries(["blockedAuthors", "gameBlockedAuthors", "modDecisions"]
      .map(name => [name, Array.isArray(stored[name]) ? stored[name] : []]));
    const listFor = item => item.type === "mod"
      ? "modDecisions"
      : Core.authorGame(item.entry) === Core.DEFAULT_GAME ? "blockedAuthors" : "gameBlockedAuthors";
    const changed = new Set();
    let recoveryEntry = null;
    for (const item of operations) {
      const listName = listFor(item);
      const list = lists[listName];
      const index = list.findIndex(entry => manageEntryKey(item.type, entry) === item.key);
      if (item.operation === "remove" && index >= 0) list.splice(index, 1);
      if (item.operation === "restore" && index < 0) list.push(item.entry);
      changed.add(listName);
      recoveryEntry = {
        createdAt: new Date().toISOString(),
        entryType: item.type,
        operation: item.operation === "remove" ? "restore" : "remove",
        entry: item.entry
      };
    }
    const update = { recoveryEntry };
    for (const listName of changed) update[listName] = lists[listName];
    await browser.storage.local.set(update);
  } catch (error) {
    pendingManageOperations = [...operations, ...pendingManageOperations];
    console.error("Nexus Local Curator could not save Manage removals", error);
  } finally {
    managePersistenceInFlight = false;
    if (pendingManageOperations.length && !managePersistenceTimer) {
      managePersistenceTimer = setTimeout(flushManageOperations, 250);
    }
  }
}

// --- Curation relay: local assistant bridge (127.0.0.1 only) ---------------
// Background fetch works because the manifest CSP override omits
// upgrade-insecure-requests; the page CSP blocks the content-script route.
// A page report arms decision polling; polling disarms after 30 idle minutes.
const RELAY_BASE = "http://127.0.0.1:38492";
const RELAY_ALARM = "nlc-curation-delivery";
const RELAY_POLL_MS = 3000;
const RELAY_IDLE_CUTOFF_MS = 30 * 60 * 1000;
const RELAY_VALID_DECISIONS = new Set(["keep", "trim", "maybe", "skip", "unreviewed"]);
let relayBackoffUntil = 0;
let relayPollTimer = null;
let relayLastActivity = 0;

async function relayFetch(path, options) {
  if (Date.now() < relayBackoffUntil) return null;
  try {
    const response = await fetch(RELAY_BASE + path, options);
    return response.ok ? response : null;
  } catch (_error) {
    relayBackoffUntil = Date.now() + 15000;
    return null;
  }
}

let relayPollInFlight = null;
function pollRelayDecisions() {
  if (relayPollInFlight) return relayPollInFlight;
  relayPollInFlight = performRelayPoll().finally(() => { relayPollInFlight = null; });
  return relayPollInFlight;
}

async function performRelayPoll() {
  const response = await relayFetch("/decisions", { method: "GET" });
  if (!response) return { ok: false, applied: 0 };
  let decisions;
  try { decisions = await response.json(); } catch (_error) { return { ok: true, applied: 0 }; }
  if (!Array.isArray(decisions)) return { ok: true, applied: 0 };
  const keepProtection = await applyRelayDecisionList(decisions);
  const authors = await pollRelayAuthorDecisions();
  return {
    ok: true,
    applied: decisions.length,
    authorApplied: authors.applied || 0,
    authorIncluded: authors.included || 0,
    keepIncludedAuthors: keepProtection && keepProtection.includedAuthors || 0
  };
}

// MV3 event pages suspend their timers. Delivery must not depend on a visible
// Nexus content script: the internal catalogue, a background tab or a restored
// session may never send that heartbeat. Persisted API events wake this page.
async function initialiseRelayDelivery() {
  if (browser.alarms && browser.alarms.create) {
    await browser.alarms.create(RELAY_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  }
  return pollRelayDecisions();
}

// Separate durable queue: old extensions must never consume/drop author rows
// as unknown mod decisions. Acknowledge only after storage.local.set resolves.
// Protocol 2 adds `included` rows (owner Unexclude). The relay shows older
// extensions only the `blocked` rows, so they can never acknowledge, and so
// drop, an Unexclude they cannot apply.
// Protocol 3 honours an optional `author.game` slug. Rows without one are
// Skyrim SE. The queue scripts refuse another game until protocol 3 polls,
// because an older extension would exclude that author in every game.
const AUTHOR_RELAY_PROTOCOL = "3";

function authorRelayHeaders() {
  return { "X-NLC-Author-Relay": "1", "X-NLC-Author-Protocol": AUTHOR_RELAY_PROTOCOL, "X-NLC-Extension-Version": APP_VERSION };
}

async function pollRelayAuthorDecisions() {
  const headers = authorRelayHeaders();
  const response = await relayFetch("/author-decisions", { method: "GET", headers });
  if (!response) return { ok: false, applied: 0 };
  const batch = await response.json();
  if (!batch || !/^[a-f0-9]{64}$/.test(String(batch.batchId || "")) || !Array.isArray(batch.decisions)) {
    return { ok: true, applied: 0 };
  }
  const stored = combineLocalStorageSnapshot(await browser.storage.local.get(null));
  const state = Core.stateFromStorage(stored);
  const records = blockRecordsByGame(stored);
  const includedThisBatch = [];
  const writes = [];
  let protectedCount = 0;
  let includedCount = 0;
  let notBlockedCount = 0;
  for (const decision of batch.decisions) {
    const input = decision && decision.author;
    const userId = String(input && input.userId || "").trim();
    const username = String(input && input.username || "").trim();
    const queuedAt = Date.parse(decision && decision.queuedAt || "");
    const game = Core.authorGame(input);
    if (!Number.isFinite(queuedAt) || username.length > 200 || !Core.isGameSlug(game)) continue;
    if (decision.status === "included") {
      if ((userId && !/^[1-9]\d*$/.test(userId)) || (!userId && !username)) continue;
      const include = includeDecisionFor(records.get(game), { username, userId }, game);
      if (!include) {
        notBlockedCount += 1;
        continue;
      }
      records.remove(game, include.author);
      includedThisBatch.push(include.author);
      includedCount += 1;
      writes.push(persistLocalDelta({ key: include.key, value: { kind: "author", status: "included", author: include.author, sourceId: "author-curation-relay" } }));
      continue;
    }
    if (!/^[1-9]\d*$/.test(userId) || !username || decision.status !== "blocked") continue;
    const author = { username, userId, addedAt: new Date(queuedAt).toISOString(), sourceUrl: `https://www.nexusmods.com/users/${userId}`, ...gameField(game) };
    const key = Core.authorDecisionStorageKey(author);
    const sameAuthor = other => Boolean(other) && Core.authorGame(other) === game && Core.authorsMatch(other, author);
    const protectedJournal = Object.entries(stored).some(([entryKey, value]) =>
      sameAuthor(Core.journalAuthor(entryKey, value)) &&
      (["included", "reviewed"].includes(value.status) || Date.parse(value.author.addedAt || "") > queuedAt)
    ) || includedThisBatch.some(sameAuthor);
    if (protectedJournal || Core.authorHasKeptMod(state, author, game)) {
      protectedCount += 1;
      continue;
    }
    records.add(game, author);
    writes.push(persistLocalDelta({ key, value: { kind: "author", status: "blocked", author, sourceId: "author-curation-relay" } }));
  }
  const results = await Promise.all(writes);
  if (results.some(result => !result.ok)) return { ok: false, applied: 0 };
  const ack = await relayFetch("/author-decisions/ack", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ batchId: batch.batchId, applied: results.length, protected: protectedCount, included: includedCount, notBlocked: notBlockedCount })
  });
  return { ok: Boolean(ack), applied: results.length, protected: protectedCount, included: includedCount, notBlocked: notBlockedCount };
}

function armRelayPolling() {
  relayLastActivity = Date.now();
  if (relayPollTimer) return;
  const tick = async () => {
    relayPollTimer = null;
    if (Date.now() - relayLastActivity > RELAY_IDLE_CUTOFF_MS) return;
    try { await pollRelayDecisions(); } catch (_error) {}
    relayPollTimer = setTimeout(tick, RELAY_POLL_MS);
  };
  relayPollTimer = setTimeout(tick, 500);
}

async function applyRelayDecisionList(decisions) {
  if (!Array.isArray(decisions)) return;
  // Queue every delta before awaiting: persistLocalDelta resolves on the shared
  // flush timer, so awaiting each entry serializes a large batch into one flush
  // per decision (a second apiece) instead of one flush for the whole batch.
  const writes = [];
  const keptKeys = new Set();
  for (const decision of decisions) {
    const mod = decision && decision.mod;
    const requestedStatus = String(decision && decision.status || "").toLocaleLowerCase();
    if (!mod || !mod.modId || !RELAY_VALID_DECISIONS.has(requestedStatus)) continue;
    const status = requestedStatus === "trim" || requestedStatus === "maybe" ? "keep" : requestedStatus;
    const game = String(mod.game || "skyrimspecialedition").trim().toLocaleLowerCase();
    const modKey = `${game}:${String(mod.modId).trim()}`;
    const key = "nlcModDecision:" + encodeURIComponent(modKey);
    const payload = { ...mod, game };
    if (status === "keep") keptKeys.add(modKey);
    else keptKeys.delete(modKey);
    writes.push(persistLocalDelta({
      key,
      value: status === "unreviewed"
        ? { status: "unreviewed", mod: payload, sourceId: "curation-relay" }
        : { status: "reviewed", mod: { ...payload, status }, sourceId: "curation-relay" }
    }));
  }
  await Promise.all(writes);
  // The decisions are stored first: GET /decisions already consumed the queue,
  // so nothing slower (an API author lookup) may stand in front of that write.
  if (!keptKeys.size) return null;
  try {
    return await reconcileKeepProtection({ modKeys: keptKeys });
  } catch (error) {
    console.error("Nexus Local Curator could not apply Keep protection for relay Keeps", error);
    return null;
  }
}

async function reportPageToRelay(message) {
  armRelayPolling();
  const response = await relayFetch("/page", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: String(message.url || ""),
      mods: Array.isArray(message.mods) ? message.mods : [],
      reportedAt: new Date().toISOString()
    })
  });
  if (response && response.status === 200) {
    try {
      const body = await response.json();
      await applyRelayDecisionList(body && body.decisions);
    } catch (_error) {}
  }
  return { ok: Boolean(response) };
}

function handleRuntimeMessage(message, sender) {
  if (message && message.type === "open-options") return browser.runtime.openOptionsPage();
  if (message && message.type === "relay-page-report") return reportPageToRelay(message);
  if (message && message.type === "relay-poll") return pollRelayDecisions();
  if (message && message.type === "open-catalog") return openCatalog();
  if (message && message.type === "persist-local-delta") return persistLocalDelta(message);
  if (message && message.type === "persist-stream-cursor") return persistStreamCursor(message);
  if (message && message.type === "persist-manage-operation") return queueManageOperation(message);
  if (message && message.type === "record-performance-diagnostic") return recordPerformanceDiagnostic(message.value);
  if (message && message.type === "nexus-api-validate-key") return validateApiKey(message.apiKey);
  if (message && message.type === "nexus-api-batch") return fetchCuratedBatch(message.request, sender);
  if (message && message.type === "nexus-api-mods") return fetchCuratedMods(message.request);
  if (message && message.type === "nexus-api-filter-stats") return fetchFilterStats(message.request);
  if (message && message.type === "nexus-api-language-counts") return fetchLanguageCounts(message.request);
  if (message && message.type === "nexus-api-category-counts") return fetchCategoryCounts(message.request);
  if (message && message.type === "nexus-author-counts") return fetchAuthorModCounts(message.request);
  if (message && message.type === "reconcile-keep-protection") return reconcileKeepProtection();
  return undefined;
}

// Register the core message listener first so an unrelated optional event hook
// can never leave extension pages without a receiving background handler.
browser.runtime.onMessage.addListener(handleRuntimeMessage);
browser.action.onClicked.addListener(openCatalog);

if (browser.runtime.onInstalled && browser.runtime.onInstalled.addListener) {
  browser.runtime.onInstalled.addListener(() => {
    reconcileKeepProtection().catch(error => console.error("Nexus Local Curator could not reconcile Keep protection", error));
    initialiseRelayDelivery().catch(error => console.error("Nexus Local Curator relay startup failed", error));
  });
}

if (browser.runtime.onStartup && browser.runtime.onStartup.addListener) {
  browser.runtime.onStartup.addListener(() => initialiseRelayDelivery().catch(error => console.error("Nexus Local Curator relay startup failed", error)));
}

if (browser.alarms && browser.alarms.onAlarm) {
  browser.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === RELAY_ALARM) return pollRelayDecisions().catch(error => console.error("Nexus Local Curator relay delivery failed", error));
    return undefined;
  });
}

if (browser.tabs && browser.tabs.onRemoved) {
  browser.tabs.onRemoved.addListener(tabId => {
    activeBatchJobs.delete(`tab:${tabId}`);
  });
}
