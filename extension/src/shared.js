(function initialiseNexusCuratorCore(root) {
  "use strict";

  const SCHEMA_VERSION = 7;
  const VALID_STATUSES = new Set(["keep", "skip"]);
  // Excluded authors belong to one game. Skyrim Special Edition keeps the
  // original `blockedAuthors` list and journal prefix, because every exclusion
  // saved before schema 7 was made for it and outside tools read those keys as
  // Skyrim SE data. Other games live in `gameBlockedAuthors` (each row names
  // its game) and under their own journal prefix, so neither can leak.
  const DEFAULT_GAME = "skyrimspecialedition";
  const GAME_NAMES = {
    skyrimspecialedition: "Skyrim Special Edition",
    skyrim: "Skyrim",
    "7daystodie": "7 Days to Die",
    fallout4: "Fallout 4",
    unknown: "Unknown game"
  };
  const AUTHOR_DECISION_PREFIX = "nlcAuthorDecision:";
  const GAME_AUTHOR_DECISION_PREFIX = "nlcGameAuthorDecision:";
  const AUTHOR_COUNT_CLASS = "nlc-author-count";
  const AUTHOR_COUNT_BATCH_SIZE = 20;
  const MOD_DECISION_PREFIX = "nlcModDecision:";

  function normaliseGame(value) {
    return String(value || "").trim().toLocaleLowerCase();
  }

  function isGameSlug(value) {
    return /^[a-z0-9-]+$/.test(String(value || ""));
  }

  function gameName(value) {
    const game = normaliseGame(value);
    return Object.prototype.hasOwnProperty.call(GAME_NAMES, game) ? GAME_NAMES[game] : game;
  }

  function authorGame(author) {
    return normaliseGame(author && author.game) || DEFAULT_GAME;
  }

  // Decisions without a game come from the January 2026 prototype, which was
  // only ever used on Skyrim SE.
  function decisionGame(decision) {
    const game = normaliseGame(decision && decision.game);
    return !game || game === "unknown" ? DEFAULT_GAME : game;
  }

  function normaliseUsername(value) {
    return String(value || "").trim().toLocaleLowerCase();
  }

  function cleanUsername(value) {
    return String(value || "").trim();
  }

  function authorKey(author) {
    if (author && author.userId) return `id:${String(author.userId).trim()}`;
    return `name:${normaliseUsername(author && author.username)}`;
  }

  // Identity of one saved exclusion: the same author can be excluded in one
  // game and wanted in another.
  function authorEntryKey(author) {
    const game = authorGame(author);
    return game === DEFAULT_GAME ? authorKey(author) : `${game}|${authorKey(author)}`;
  }

  function createAuthorIndex(authors) {
    const userIds = new Set();
    const usernames = new Set();
    for (const author of Array.isArray(authors) ? authors : []) {
      const userId = String(author && author.userId || "").trim();
      const username = normaliseUsername(author && author.username);
      if (userId) userIds.add(userId);
      if (username) usernames.add(username);
    }
    return { userIds, usernames };
  }

  function authorIndexHas(index, author) {
    const userId = String(author && author.userId || "").trim();
    const username = normaliseUsername(author && author.username);
    return Boolean((userId && index.userIds.has(userId)) || (username && index.usernames.has(username)));
  }

  // Map of game -> author index, for constant-time checks on a page.
  function createGameAuthorIndexes(authors) {
    const byGame = new Map();
    for (const author of Array.isArray(authors) ? authors : []) {
      const game = authorGame(author);
      if (!byGame.has(game)) byGame.set(game, []);
      byGame.get(game).push(author);
    }
    return new Map(Array.from(byGame, ([game, list]) => [game, createAuthorIndex(list)]));
  }

  function gameAuthorIndexHas(indexes, author, game) {
    const index = indexes.get(normaliseGame(game) || DEFAULT_GAME);
    return Boolean(index && authorIndexHas(index, author));
  }

  function modKey(mod) {
    const game = String(mod && mod.game || "unknown").trim().toLocaleLowerCase();
    return `${game}:${String(mod && mod.modId || "").trim()}`;
  }

  function authorDecisionStorageKey(author, game) {
    const entry = { ...(author || {}), game: normaliseGame(game) || authorGame(author) };
    const prefix = entry.game === DEFAULT_GAME ? AUTHOR_DECISION_PREFIX : GAME_AUTHOR_DECISION_PREFIX;
    return `${prefix}${encodeURIComponent(authorEntryKey(entry))}`;
  }

  function isAuthorDecisionKey(key) {
    return key.startsWith(AUTHOR_DECISION_PREFIX) || key.startsWith(GAME_AUTHOR_DECISION_PREFIX);
  }

  function isDecisionKey(key) {
    return isAuthorDecisionKey(key) || key.startsWith(MOD_DECISION_PREFIX);
  }

  // The author of one journal entry, with the game its key prefix implies.
  function journalAuthor(key, value) {
    if (!value || !value.author || !isAuthorDecisionKey(key)) return null;
    const author = normaliseAuthor(value.author);
    if (key.startsWith(AUTHOR_DECISION_PREFIX)) {
      delete author.game;
      return author;
    }
    return author.game ? author : null;
  }

  // The mods each author on the page has in a game, as { total, modIds }.
  // Unknown authors are looked up a few at a time and the answers last as long
  // as the page. `send(game, authors)` resolves to { ok, counts, retryAfterMs }.
  function createAuthorModCounts(send, onUpdate) {
    const counts = new Map();
    const waiting = new Map();
    let running = false;
    let retryAt = 0;

    async function drain() {
      if (running) return;
      running = true;
      try {
        // Let one pass over the cards finish asking before the first request.
        await Promise.resolve();
        while (waiting.size) {
          const game = waiting.values().next().value.game;
          const batch = Array.from(waiting).filter(([, item]) => item.game === game).slice(0, AUTHOR_COUNT_BATCH_SIZE);
          let response = null;
          try {
            response = await send(game, batch.map(([, item]) => item.author));
          } catch (_error) {
            // A missing count is only a missing number; the card still works.
          }
          if (!response || !response.ok) {
            waiting.clear();
            retryAt = Date.now() + Math.max(60000, Number(response && response.retryAfterMs) || 0);
            return;
          }
          for (const [key] of batch) {
            waiting.delete(key);
            counts.set(key, response.counts && response.counts[key] || null);
          }
          onUpdate();
        }
      } finally {
        running = false;
      }
    }

    return {
      // Undefined while it is being looked up, null when Nexus did not say.
      get(author, gameValue) {
        const game = normaliseGame(gameValue);
        const item = { username: cleanUsername(author && author.username), userId: String(author && author.userId || "").trim() };
        if (!isGameSlug(game) || (!item.username && !item.userId)) return undefined;
        const key = authorEntryKey({ ...item, game });
        if (counts.has(key)) return counts.get(key);
        if (Date.now() >= retryAt && !waiting.has(key)) {
          waiting.set(key, { game, author: item });
          drain();
        }
        return undefined;
      }
    };
  }

  // Skipped mod ids by game. A decision that names its game outranks an old one
  // that does not.
  function createSkippedModIndex(state) {
    const index = new Map();
    const decisions = Array.isArray(state && state.modDecisions) ? state.modDecisions : [];
    for (const named of [false, true]) {
      for (const decision of decisions) {
        if (!decision || (decision.game !== "unknown") !== named) continue;
        const game = decisionGame(decision);
        if (!index.has(game)) index.set(game, new Set());
        index.get(game)[decision.status === "skip" ? "add" : "delete"](String(decision.modId));
      }
    }
    return index;
  }

  // Show "(4/6)" in `parent`: the author's mods that are not skipped, out of all
  // they have for this game. Shows nothing while the numbers are unknown.
  function showAuthorModCount(parent, mods, game, skippedMods) {
    let badge = parent.querySelector(`:scope > .${AUTHOR_COUNT_CLASS}`);
    if (!mods || !mods.total) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = parent.ownerDocument.createElement("span");
      badge.className = AUTHOR_COUNT_CLASS;
      badge.dataset.nlcOwned = "true";
      parent.appendChild(badge);
    }
    const total = mods.total.toLocaleString();
    const skippedIds = skippedMods.get(normaliseGame(game)) || new Set();
    const skipped = mods.modIds.filter(modId => skippedIds.has(String(modId))).length;
    const unskipped = Math.max(0, mods.total - skipped).toLocaleString();
    const text = `(${unskipped}/${total})`;
    if (badge.textContent !== text) badge.textContent = text;
    badge.title = `${unskipped} not skipped, out of ${total} ${mods.total === 1 ? "mod" : "mods"} for ${gameName(game)}`;
  }

  // "Updated 20 Feb 2019  Uploaded 18 Feb 2019" for the cards this extension
  // builds itself; Nexus's own cards already show both. Unknown dates are left out.
  function modDatesLine(document, mod) {
    const line = document.createElement("div");
    line.className = "nlc-mod-dates";
    for (const [label, value] of [["Updated", mod.updatedAt], ["Uploaded", mod.createdAt]]) {
      const date = new Date(value || NaN);
      if (Number.isNaN(date.getTime())) continue;
      const item = document.createElement("time");
      item.dateTime = date.toISOString();
      item.textContent = `${label} ${date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}`;
      item.title = `${label} ${date.toLocaleString()}`;
      line.appendChild(item);
    }
    return line;
  }

  function modDecisionStorageKey(mod) {
    return `${MOD_DECISION_PREFIX}${encodeURIComponent(modKey(mod))}`;
  }

  function parseModUrl(value, baseUrl) {
    try {
      const url = new URL(value, baseUrl || "https://www.nexusmods.com/");
      const match = url.pathname.match(/^\/([^/]+)\/mods\/(\d+)(?:\/|$)/i);
      if (!match) return null;
      return {
        game: decodeURIComponent(match[1]).toLocaleLowerCase(),
        modId: match[2],
        sourceUrl: url.href
      };
    } catch (_error) {
      return null;
    }
  }

  function userIdFromAvatar(value) {
    const match = String(value || "").match(/avatars\.nexusmods\.com\/(\d+)(?:\/|$)/i);
    return match ? match[1] : "";
  }

  function usernameFromProfileUrl(value) {
    try {
      const url = new URL(value, "https://www.nexusmods.com/");
      const match = url.pathname.match(/^\/profile\/([^/?#]+)/i);
      return match ? decodeURIComponent(match[1]).trim() : "";
    } catch (_error) {
      return "";
    }
  }

  // The mod count this extension adds beside the name is not part of the name.
  function authorLinkText(link) {
    return Array.from(link.childNodes)
      .filter(node => !(node.classList && node.classList.contains(AUTHOR_COUNT_CLASS)))
      .map(node => node.textContent)
      .join("");
  }

  function readModTile(tile) {
    if (!tile || typeof tile.querySelector !== "function") return null;
    const titleLink = tile.querySelector('a[data-e2eid="mod-tile-title"]') || tile.querySelector('a[href*="/mods/"]');
    const authorLink = tile.querySelector('a[data-e2eid="user-link"], a[href*="/profile/"]');
    if (!titleLink) return null;

    const parsed = parseModUrl(titleLink.href || titleLink.getAttribute("href"));
    if (!parsed) return null;

    const avatar = authorLink && authorLink.querySelector("img");
    const username = authorLink
      ? usernameFromProfileUrl(authorLink.href || authorLink.getAttribute("href")) || cleanUsername(authorLinkText(authorLink))
      : "";

    return {
      key: modKey(parsed),
      game: parsed.game,
      modId: parsed.modId,
      title: cleanUsername(titleLink.textContent),
      sourceUrl: parsed.sourceUrl,
      author: {
        username,
        userId: String(authorLink && authorLink.dataset.nlcUserId || userIdFromAvatar(avatar && avatar.src)).trim(),
        profileUrl: authorLink ? authorLink.href : ""
      }
    };
  }

  function defaultState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      blockedAuthors: [],
      gameBlockedAuthors: [],
      reviewedAuthors: [],
      modDecisions: [],
      settings: {
        showPageStatus: true
      }
    };
  }

  function normaliseAuthor(value) {
    const input = typeof value === "string" ? { username: value } : (value || {});
    const author = {
      username: cleanUsername(input.username),
      userId: String(input.userId || "").trim(),
      addedAt: input.addedAt || new Date().toISOString(),
      sourceUrl: String(input.sourceUrl || "")
    };
    // Rows without a game are Skyrim SE, so that list stays as it always was.
    const game = authorGame(input);
    if (game !== DEFAULT_GAME) author.game = game;
    return author;
  }

  function allBlockedAuthors(state) {
    const source = state || {};
    return [
      ...(Array.isArray(source.blockedAuthors) ? source.blockedAuthors : []),
      ...(Array.isArray(source.gameBlockedAuthors) ? source.gameBlockedAuthors : [])
        .filter(author => author && normaliseGame(author.game))
    ];
  }

  function blockedAuthorsFor(state, game) {
    const wanted = normaliseGame(game) || DEFAULT_GAME;
    return allBlockedAuthors(state).filter(author => authorGame(author) === wanted);
  }

  // Store each exclusion in the list its game belongs to, leaving out authors
  // protected by a Keep in that same game.
  function assignBlockedAuthors(state, authors) {
    const kept = createKeptAuthorIndexes(state);
    const allowed = authors.filter(author => !gameAuthorIndexHas(kept, author, authorGame(author)));
    state.blockedAuthors = allowed.filter(author => authorGame(author) === DEFAULT_GAME);
    state.gameBlockedAuthors = allowed.filter(author => authorGame(author) !== DEFAULT_GAME);
    return state;
  }

  function normaliseDecision(value) {
    const input = value || {};
    const inputAuthor = input.author && typeof input.author === "object" ? input.author : {};
    const legacyStatus = String(input.status || "").toLocaleLowerCase();
    const status = legacyStatus === "skip" ? "skip" : (legacyStatus === "keep" || legacyStatus === "trim" || legacyStatus === "maybe" ? "keep" : "skip");
    const parsed = parseModUrl(input.sourceUrl || "") || {};
    const decision = {
      game: String(input.game || parsed.game || "unknown").trim().toLocaleLowerCase(),
      modId: String(input.modId || parsed.modId || "").trim(),
      title: cleanUsername(input.title),
      author: cleanUsername(typeof input.author === "string" ? input.author : inputAuthor.username),
      authorUserId: String(input.authorUserId || inputAuthor.userId || "").trim(),
      authorProfileUrl: String(input.authorProfileUrl || inputAuthor.profileUrl || ""),
      status,
      addedAt: input.addedAt || new Date().toISOString(),
      sourceUrl: String(input.sourceUrl || parsed.sourceUrl || "")
    };
    decision.key = modKey(decision);
    return decision;
  }

  function dedupeBy(items, keyFunction) {
    const map = new Map();
    for (const item of items) {
      const key = keyFunction(item);
      if (key && !key.endsWith(":")) map.set(key, item);
    }
    return Array.from(map.values());
  }

  function normaliseState(input) {
    const source = input || {};
    const state = defaultState();
    const blockedAuthors = dedupeBy(
      allBlockedAuthors(source).map(normaliseAuthor).filter(a => a.username || a.userId),
      authorEntryKey
    );
    // reviewedAuthors was the retired author-level Hide list. Keep the empty
    // field for old backups, but never use it to suppress newly uploaded mods.
    state.reviewedAuthors = [];

    const decisions = Array.isArray(source.modDecisions) ? source.modDecisions.map(normaliseDecision) : [];
    for (const oldValue of Array.isArray(source.blockedMods) ? source.blockedMods : []) {
      const parsed = parseModUrl(oldValue);
      if (parsed) decisions.push(normaliseDecision({ ...parsed, status: "skip" }));
      else if (/^\d+$/.test(String(oldValue).trim())) {
        decisions.push(normaliseDecision({ game: "unknown", modId: String(oldValue).trim(), status: "skip" }));
      }
    }
    state.modDecisions = dedupeBy(decisions.filter(d => d.modId), d => d.key);
    assignBlockedAuthors(state, blockedAuthors);
    state.settings = {
      ...state.settings,
      ...(source.settings && typeof source.settings === "object" ? source.settings : {})
    };
    state.settings.showPageStatus = state.settings.showPageStatus !== false;
    delete state.settings.hideTrackedAuthors;
    delete state.settings.autoAdvanceEmptyPages;
    return state;
  }

  function stateFromStorage(input) {
    const source = input || {};
    const state = normaliseState(source);
    const journalBlocked = [];
    const journalIncluded = [];
    const journalMods = [];
    const journalUnreviewed = new Set();
    for (const [key, value] of Object.entries(source)) {
      const author = journalAuthor(key, value);
      if (author) {
        if (value.status === "blocked") journalBlocked.push(author);
        // A legacy Hide superseded Exclude. With Hide retired, treat that
        // latest action as Include without creating another author filter.
        else if (value.status === "included" || value.status === "reviewed") journalIncluded.push(author);
      } else if (key.startsWith(MOD_DECISION_PREFIX) && value && value.mod) {
        if (value.status === "unreviewed") {
          const cleared = normaliseDecision({ ...value.mod, status: "skip" });
          journalUnreviewed.add(cleared.key);
          if (cleared.modId && decisionGame(cleared) === DEFAULT_GAME) journalUnreviewed.add(`unknown:${cleared.modId}`);
        } else {
          journalMods.push(normaliseDecision(value.mod));
        }
      }
    }
    const includedJournal = createGameAuthorIndexes(journalIncluded);
    const blockedAuthors = dedupeBy([
      ...allBlockedAuthors(state),
      ...journalBlocked
    ].filter(author => !gameAuthorIndexHas(includedJournal, author, authorGame(author))), authorEntryKey);
    state.reviewedAuthors = [];
    state.modDecisions = dedupeBy([
      ...state.modDecisions.filter(decision => !journalUnreviewed.has(decision.key)),
      ...journalMods
    ], decision => decision.key);
    return assignBlockedAuthors(state, blockedAuthors);
  }

  // Every author block still on record in one game (list or journal), before
  // Keep protection hides it. An owner Include removes an author from this list;
  // a Keep only masks it, so a later Unkeep would bring the block back.
  function recordedAuthorBlocks(input, game) {
    const source = input || {};
    const wanted = normaliseGame(game) || DEFAULT_GAME;
    const blocked = blockedAuthorsFor(source, wanted)
      .map(normaliseAuthor)
      .filter(author => author.username || author.userId);
    const included = [];
    for (const [key, value] of Object.entries(source)) {
      const author = journalAuthor(key, value);
      if (!author || authorGame(author) !== wanted) continue;
      if (value.status === "blocked") blocked.push(author);
      else if (value.status === "included" || value.status === "reviewed") included.push(author);
    }
    const includedIndex = createAuthorIndex(included);
    return dedupeBy(blocked.filter(author => !authorIndexHas(includedIndex, author)), authorKey);
  }

  function authorsMatch(left, right) {
    const leftId = String(left && left.userId || "").trim();
    const rightId = String(right && right.userId || "").trim();
    if (leftId && rightId && leftId === rightId) return true;
    const leftName = normaliseUsername(left && left.username);
    const rightName = normaliseUsername(right && right.username);
    return Boolean(leftName) && leftName === rightName;
  }

  function isAuthorBlocked(state, author, game) {
    return blockedAuthorsFor(state, game || authorGame(author)).some(blocked => authorsMatch(blocked, author));
  }

  function decisionAuthor(decision) {
    return {
      username: cleanUsername(decision && decision.author),
      userId: String(decision && decision.authorUserId || "").trim(),
      profileUrl: String(decision && decision.authorProfileUrl || "")
    };
  }

  function keptDecisions(state) {
    return (Array.isArray(state && state.modDecisions) ? state.modDecisions : [])
      .filter(decision => decision && decision.status === "keep")
      .map(decision => ({ ...decisionAuthor(decision), game: decisionGame(decision) }))
      .filter(author => author.username || author.userId);
  }

  // A Keep protects its author from Exclude only in the game it was made in.
  function createKeptAuthorIndexes(state) {
    return createGameAuthorIndexes(keptDecisions(state));
  }

  function authorHasKeptMod(state, author, game) {
    return gameAuthorIndexHas(createKeptAuthorIndexes(state), author, game || authorGame(author));
  }

  function decisionFor(state, mod) {
    const exactKey = modKey(mod);
    const exact = state.modDecisions.find(item => item.key === exactKey);
    if (exact || decisionGame(mod) !== DEFAULT_GAME) return exact;
    return state.modDecisions.find(item => item.game === "unknown" && item.modId === String(mod.modId));
  }

  // Every game with saved exclusions or decisions, Skyrim SE first.
  function savedGames(state) {
    const games = new Set([DEFAULT_GAME]);
    for (const author of allBlockedAuthors(state)) games.add(authorGame(author));
    for (const decision of Array.isArray(state && state.modDecisions) ? state.modDecisions : []) games.add(decisionGame(decision));
    return Array.from(games);
  }

  function stateForUpdate(state) {
    const source = state && state.schemaVersion === SCHEMA_VERSION ? state : normaliseState(state);
    return {
      ...source,
      schemaVersion: SCHEMA_VERSION,
      blockedAuthors: [...source.blockedAuthors],
      gameBlockedAuthors: [...source.gameBlockedAuthors],
      reviewedAuthors: [],
      modDecisions: [...source.modDecisions],
      settings: { ...source.settings }
    };
  }

  function blockAuthor(state, author, sourceUrl, game) {
    const next = stateForUpdate(state);
    const item = normaliseAuthor({
      ...author,
      game: normaliseGame(game) || authorGame(author),
      sourceUrl: sourceUrl || author.profileUrl || ""
    });
    const itemGame = authorGame(item);
    if (authorHasKeptMod(next, item, itemGame)) return next;
    const list = itemGame === DEFAULT_GAME ? next.blockedAuthors : next.gameBlockedAuthors;
    const existing = list.findIndex(value => authorGame(value) === itemGame && authorsMatch(value, item));
    if (existing >= 0) list[existing] = { ...list[existing], ...item };
    else list.push(item);
    return next;
  }

  function setDecision(state, mod, status) {
    if (!VALID_STATUSES.has(status)) throw new Error(`Unsupported status: ${status}`);
    const next = stateForUpdate(state);
    const item = normaliseDecision({
      ...mod,
      author: mod.author && mod.author.username ? mod.author.username : mod.author,
      authorUserId: mod.author && mod.author.userId ? mod.author.userId : mod.authorUserId,
      authorProfileUrl: mod.author && mod.author.profileUrl ? mod.author.profileUrl : mod.authorProfileUrl,
      status
    });
    const index = next.modDecisions.findIndex(value => value.key === item.key);
    if (index >= 0) next.modDecisions[index] = item;
    else next.modDecisions.push(item);
    if (status === "keep") {
      const keptAuthor = decisionAuthor(item);
      const game = decisionGame(item);
      const stays = author => authorGame(author) !== game || !authorsMatch(author, keptAuthor);
      next.blockedAuthors = next.blockedAuthors.filter(stays);
      next.gameBlockedAuthors = next.gameBlockedAuthors.filter(stays);
    }
    return next;
  }

  function clearDecision(state, mod) {
    const next = stateForUpdate(state);
    const exactKey = modKey(mod);
    const modId = decisionGame(mod) === DEFAULT_GAME ? String(mod && mod.modId || "").trim() : "";
    next.modDecisions = next.modDecisions.filter(item =>
      item.key !== exactKey && !(modId && item.game === "unknown" && item.modId === modId)
    );
    return next;
  }

  function csvEscape(value) {
    const text = String(value == null ? "" : value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function stateToCsv(input) {
    const state = normaliseState(input);
    const header = ["record_type", "username", "user_id", "game", "mod_id", "status", "title", "author", "author_user_id", "added_at", "source_url"];
    const rows = [header];
    for (const author of allBlockedAuthors(state)) {
      rows.push(["blocked_author", author.username, author.userId, authorGame(author), "", "", "", "", "", author.addedAt, author.sourceUrl]);
    }
    for (const mod of state.modDecisions) {
      rows.push(["mod_decision", "", "", mod.game, mod.modId, mod.status, mod.title, mod.author, mod.authorUserId, mod.addedAt, mod.sourceUrl]);
    }
    return rows.map(row => row.map(csvEscape).join(",")).join("\r\n") + "\r\n";
  }

  function publicBlocklistCsv(input) {
    const source = normaliseState(input);
    return stateToCsv({
      ...defaultState(),
      blockedAuthors: source.blockedAuthors,
      gameBlockedAuthors: source.gameBlockedAuthors
    });
  }

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    const source = String(text || "");
    for (let i = 0; i < source.length; i += 1) {
      const char = source[i];
      if (quoted) {
        if (char === '"' && source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else if (char === '"') quoted = false;
        else field += char;
      } else if (char === '"') quoted = true;
      else if (char === ",") {
        row.push(field);
        field = "";
      } else if (char === "\n") {
        row.push(field.replace(/\r$/, ""));
        if (row.some(value => value !== "")) rows.push(row);
        row = [];
        field = "";
      } else field += char;
    }
    row.push(field.replace(/\r$/, ""));
    if (row.some(value => value !== "")) rows.push(row);
    return rows;
  }

  function csvToState(text, baseState) {
    const rows = parseCsv(text);
    if (!rows.length) return normaliseState(baseState);
    const headers = rows.shift().map(value => value.trim().toLocaleLowerCase());
    let state = normaliseState(baseState);
    for (const values of rows) {
      const record = {};
      headers.forEach((header, index) => { record[header] = values[index] || ""; });
      if (record.record_type === "blocked_author" && (record.username || record.user_id)) {
        state = blockAuthor(state, {
          username: record.username,
          userId: record.user_id,
          addedAt: record.added_at,
          profileUrl: record.source_url
        }, "", record.game);
      } else if (record.record_type === "mod_decision" && record.mod_id && ["keep", "trim", "maybe", "skip"].includes(record.status)) {
        state = setDecision(state, {
          game: record.game,
          modId: record.mod_id,
          title: record.title,
          author: record.author,
          authorUserId: record.author_user_id,
          sourceUrl: record.source_url,
          addedAt: record.added_at
        }, record.status === "skip" ? "skip" : "keep");
      }
    }
    return state;
  }

  const api = {
    SCHEMA_VERSION,
    VALID_STATUSES,
    DEFAULT_GAME,
    AUTHOR_DECISION_PREFIX,
    GAME_AUTHOR_DECISION_PREFIX,
    MOD_DECISION_PREFIX,
    allBlockedAuthors,
    authorEntryKey,
    authorGame,
    authorIndexHas,
    authorDecisionStorageKey,
    authorKey,
    authorsMatch,
    blockAuthor,
    blockedAuthorsFor,
    authorHasKeptMod,
    clearDecision,
    createAuthorIndex,
    createAuthorModCounts,
    createGameAuthorIndexes,
    createKeptAuthorIndexes,
    createSkippedModIndex,
    csvToState,
    decisionFor,
    decisionAuthor,
    decisionGame,
    defaultState,
    gameAuthorIndexHas,
    gameName,
    isAuthorBlocked,
    isAuthorDecisionKey,
    isDecisionKey,
    isGameSlug,
    showAuthorModCount,
    modDatesLine,
    journalAuthor,
    modKey,
    modDecisionStorageKey,
    normaliseGame,
    normaliseState,
    normaliseUsername,
    parseCsv,
    parseModUrl,
    publicBlocklistCsv,
    readModTile,
    recordedAuthorBlocks,
    savedGames,
    setDecision,
    stateFromStorage,
    stateToCsv,
    userIdFromAvatar,
    usernameFromProfileUrl
  };

  root.NexusCuratorCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
