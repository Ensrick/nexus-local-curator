(function initialiseOptions() {
  "use strict";

  const Core = globalThis.NexusCuratorCore;
  let state = Core.defaultState();
  let recoverySnapshot = null;
  let recoveryEntry = null;
  let apiKeyConfigured = false;
  const MANAGE_VIEWS = new Set(["skip", "excluded", "keep", "decisions", "all"]);
  const ALL_GAMES = "all";
  // Which game's lists are shown. Exclusions, Keeps and Skips never cross games.
  let selectedGame = Core.DEFAULT_GAME;
  const STATUS_LABELS = { keep: "Keep", skip: "Skip" };
  const STATUS_NOUNS = { keep: "kept", skip: "skipped" };

  const elements = {
    summary: document.getElementById("summary"),
    authors: document.getElementById("authors-body"),
    mods: document.getElementById("mods-body"),
    manageGame: document.getElementById("manage-game"),
    manageView: document.getElementById("manage-view"),
    manageViewHelp: document.getElementById("manage-view-help"),
    excludedAuthorsSection: document.getElementById("excluded-authors-section"),
    modDecisionsSection: document.getElementById("mod-decisions-section"),
    status: document.getElementById("status"),
    showPageStatus: document.getElementById("show-page-status"),
    restoreSnapshot: document.getElementById("restore-snapshot"),
    apiKeyStatus: document.getElementById("api-key-status"),
    apiKeyFile: document.getElementById("api-key-file"),
    clearApiKey: document.getElementById("clear-api-key"),
    openCatalog: document.getElementById("open-catalog")
  };

  function setStatus(message, error) {
    elements.status.textContent = message;
    elements.status.style.color = error ? "#ffb3b3" : "#9de0b8";
  }

  async function persist(next) {
    const previous = Core.normaliseState(state);
    const normalised = Core.normaliseState(next);
    recoverySnapshot = { createdAt: new Date().toISOString(), state: previous };
    try {
      await browser.storage.local.set({ recoverySnapshot });
    } catch (error) {
      console.warn("Nexus Local Curator could not save its recovery snapshot", error);
    }
    state = normalised;
    await browser.storage.local.set(state);
    recoveryEntry = null;
    if (browser.storage.local.remove) await browser.storage.local.remove("recoveryEntry");
    render();
  }

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text || "—";
    return td;
  }

  function withAuthors(authors) {
    const isDefault = author => Core.authorGame(author) === Core.DEFAULT_GAME;
    return {
      ...state,
      blockedAuthors: authors.filter(isDefault),
      gameBlockedAuthors: authors.filter(author => !isDefault(author))
    };
  }

  function removeButton(type, key) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Remove";
    button.dataset.removeType = type;
    button.dataset.removeKey = key;
    return button;
  }

  function shownAuthors() {
    return selectedGame === ALL_GAMES ? Core.allBlockedAuthors(state) : Core.blockedAuthorsFor(state, selectedGame);
  }

  function shownDecisions() {
    return selectedGame === ALL_GAMES
      ? state.modDecisions
      : state.modDecisions.filter(item => Core.decisionGame(item) === selectedGame);
  }

  function renderGameChoices() {
    const games = Core.savedGames(state);
    if (selectedGame !== ALL_GAMES && !games.includes(selectedGame)) games.push(selectedGame);
    const choices = [...games.map(game => [game, Core.gameName(game)]), [ALL_GAMES, "All games"]];
    const current = Array.from(elements.manageGame.options, option => option.value).join("|");
    if (current !== choices.map(([value]) => value).join("|")) {
      elements.manageGame.replaceChildren(...choices.map(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        return option;
      }));
    }
    elements.manageGame.value = selectedGame;
  }

  function renderAuthors() {
    elements.authors.replaceChildren();
    const authors = [...shownAuthors()].sort((a, b) => a.username.localeCompare(b.username));
    if (!authors.length) {
      const row = document.createElement("tr");
      const td = cell("No authors excluded yet. Use Exclude author on a Nexus mod card.");
      td.colSpan = 5;
      td.className = "empty";
      row.appendChild(td);
      elements.authors.appendChild(row);
      return;
    }
    for (const author of authors) {
      const row = document.createElement("tr");
      row.append(
        cell(author.username),
        cell(author.userId),
        cell(Core.gameName(Core.authorGame(author))),
        cell(new Date(author.addedAt).toLocaleString())
      );
      const actions = document.createElement("td");
      actions.appendChild(removeButton("author", Core.authorEntryKey(author)));
      row.appendChild(actions);
      elements.authors.appendChild(row);
    }
  }

  function renderMods(selected) {
    elements.mods.replaceChildren();
    const decisions = [...shownDecisions()]
      .filter(item => selected === "decisions" || item.status === selected)
      .sort((a, b) => a.status.localeCompare(b.status) || a.title.localeCompare(b.title));
    if (!decisions.length) {
      const row = document.createElement("tr");
      const td = cell("No matching mod decisions yet.");
      td.colSpan = 5;
      td.className = "empty";
      row.appendChild(td);
      elements.mods.appendChild(row);
      return;
    }
    for (const mod of decisions) {
      const row = document.createElement("tr");
      const statusCell = document.createElement("td");
      const pill = document.createElement("span");
      pill.className = `status-pill ${mod.status}`;
      pill.textContent = STATUS_LABELS[mod.status] || mod.status;
      statusCell.appendChild(pill);
      const modCell = document.createElement("td");
      if (mod.sourceUrl) {
        const link = document.createElement("a");
        link.href = mod.sourceUrl;
        link.textContent = mod.title || `Mod ${mod.modId}`;
        link.target = "_blank";
        link.rel = "noreferrer";
        modCell.appendChild(link);
      } else modCell.textContent = mod.title || `Mod ${mod.modId}`;
      row.append(statusCell, modCell, cell(mod.author), cell(Core.gameName(mod.game)));
      const actions = document.createElement("td");
      actions.appendChild(removeButton("mod", mod.key));
      row.appendChild(actions);
      elements.mods.appendChild(row);
    }
  }

  function renderMetadata() {
    renderGameChoices();
    const counts = { keep: 0, skip: 0 };
    const decisions = shownDecisions();
    const authorCount = shownAuthors().length;
    decisions.forEach(item => { counts[item.status] += 1; });
    const selected = MANAGE_VIEWS.has(elements.manageView.value) ? elements.manageView.value : "skip";
    if (elements.manageView.value !== selected) elements.manageView.value = selected;
    const showAll = selected === "all";
    const showExcluded = showAll || selected === "excluded";
    const showMods = showAll || !showExcluded;
    const optionLabels = {
      skip: `Skipped mods (${counts.skip.toLocaleString()})`,
      excluded: `Excluded authors / blocked (${authorCount.toLocaleString()})`,
      keep: `Kept mods (${counts.keep.toLocaleString()})`,
      decisions: `All mod decisions (${decisions.length.toLocaleString()})`,
      all: "All lists"
    };
    for (const option of elements.manageView.options) option.textContent = optionLabels[option.value];
    elements.summary.textContent = `${authorCount} excluded · ${counts.keep} keep · ${counts.skip} skip`;
    elements.summary.title = selectedGame === ALL_GAMES ? "All games" : Core.gameName(selectedGame);
    elements.showPageStatus.checked = state.settings.showPageStatus;
    elements.restoreSnapshot.disabled = !recoveryEntry && (!recoverySnapshot || !recoverySnapshot.state);
    elements.apiKeyStatus.textContent = apiKeyConfigured ? "API key configured" : "API key not configured";
    elements.apiKeyStatus.classList.toggle("configured", apiKeyConfigured);
    elements.openCatalog.disabled = !apiKeyConfigured;
    elements.clearApiKey.disabled = !apiKeyConfigured;
    elements.excludedAuthorsSection.hidden = !showExcluded;
    elements.modDecisionsSection.hidden = !showMods;
    elements.manageViewHelp.textContent = showAll
      ? "Showing every saved list."
      : selected === "excluded"
      ? `${authorCount.toLocaleString()} blocked / excluded authors.`
      : selected === "decisions"
          ? `${decisions.length.toLocaleString()} saved mod decisions.`
          : `${counts[selected].toLocaleString()} ${STATUS_NOUNS[selected] || selected} mods.`;

    return { selected, showAll, showExcluded };
  }

  function render() {
    const { selected, showAll, showExcluded } = renderMetadata();

    if (showAll) {
      renderAuthors();
      renderMods("decisions");
    } else if (showExcluded) {
      renderAuthors();
      elements.mods.replaceChildren();
    } else {
      elements.authors.replaceChildren();
      renderMods(selected);
    }
  }

  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  document.getElementById("add-author-form").addEventListener("submit", async event => {
    event.preventDefault();
    const input = document.getElementById("author-name");
    if (selectedGame === ALL_GAMES) {
      setStatus("Choose one game first. An exclusion applies to a single game.", true);
      return;
    }
    const game = selectedGame;
    if (Core.authorHasKeptMod(state, { username: input.value }, game)) {
      setStatus(`That author cannot be excluded because one of their ${Core.gameName(game)} mods is kept.`, true);
      return;
    }
    await persist(Core.blockAuthor(state, { username: input.value }, "manual", game));
    input.value = "";
    setStatus(`Author excluded in ${Core.gameName(game)}.`);
  });

  document.addEventListener("click", async event => {
    const button = event.target.closest("[data-remove-type]");
    if (!button) return;
    const entryType = button.dataset.removeType;
    const entryKey = button.dataset.removeKey;
    const source = entryType === "author"
      ? Core.allBlockedAuthors(state)
      : state.modDecisions;
    const entry = source.find(item => entryType === "mod" ? item.key === entryKey : Core.authorEntryKey(item) === entryKey);
    if (!entry) return;

    if (entryType === "author") state = withAuthors(source.filter(item => Core.authorEntryKey(item) !== entryKey));
    else state = { ...state, modDecisions: source.filter(item => item.key !== entryKey) };

    recoveryEntry = { createdAt: new Date().toISOString(), entryType, operation: "restore", entry };
    recoverySnapshot = null;
    button.closest("tr").remove();
    if (entryType === "author" && !elements.authors.children.length) renderAuthors();
    if (entryType === "mod" && !elements.mods.children.length) renderMods(elements.manageView.value);
    renderMetadata();
    setStatus("Entry removed.");
    browser.runtime.sendMessage({ type: "persist-manage-operation", entryType, operation: "remove", entry })
      .then(result => {
        if (!result || !result.ok) throw new Error(result && result.error || "The background save was rejected.");
      })
      .catch(error => setStatus(`Entry removed from this view, but could not be saved: ${error.message}`, true));
  });

  elements.manageView.addEventListener("change", () => {
    browser.storage.local.set({ manageView: elements.manageView.value }).catch(() => {});
    render();
  });
  elements.manageGame.addEventListener("change", () => {
    selectedGame = elements.manageGame.value;
    browser.storage.local.set({ manageGame: selectedGame }).catch(() => {});
    render();
  });
  elements.showPageStatus.addEventListener("change", () => persist({
    ...state,
    settings: { ...state.settings, showPageStatus: elements.showPageStatus.checked }
  }));

  elements.apiKeyFile.addEventListener("change", async event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const apiKey = (await file.text()).trim();
      setStatus("Validating the API key with Nexus…");
      const result = await browser.runtime.sendMessage({ type: "nexus-api-validate-key", apiKey });
      if (!result || !result.ok) throw new Error(result && result.error || "Nexus did not accept the API key.");
      await browser.storage.local.set({ nexusApiKey: apiKey });
      apiKeyConfigured = true;
      render();
      const allowance = result.limits && result.limits.dailyRemaining
        ? ` ${result.limits.dailyRemaining} daily API requests remain.`
        : "";
      setStatus(`API key saved locally.${allowance}`);
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      event.target.value = "";
    }
  });

  elements.clearApiKey.addEventListener("click", async () => {
    await browser.storage.local.remove("nexusApiKey");
    apiKeyConfigured = false;
    render();
    setStatus("API key forgotten. Your excluded authors and Keep/Skip decisions were not changed.");
  });

  elements.openCatalog.addEventListener("click", () => browser.runtime.sendMessage({ type: "open-catalog" }));

  document.getElementById("export-csv").addEventListener("click", () => {
    download("nexus-local-curator.csv", Core.stateToCsv(state), "text/csv;charset=utf-8");
    setStatus("CSV exported.");
  });

  document.getElementById("export-json").addEventListener("click", () => {
    download("nexus-local-curator.json", JSON.stringify(state, null, 2) + "\n", "application/json");
    setStatus("JSON backup exported.");
  });

  document.getElementById("export-public-blocklist").addEventListener("click", () => {
    download("nexus-local-curator-community-blocklist.csv", Core.publicBlocklistCsv(state), "text/csv;charset=utf-8");
    setStatus(`Exported ${Core.allBlockedAuthors(state).length} excluded authors. Mod decisions, recovery data, and the API key were not included.`);
  });

  document.getElementById("export-diagnostics").addEventListener("click", async () => {
    const stored = await browser.storage.local.get(["lastDiagnostics", "performanceDiagnostics"]);
    const diagnostics = stored.lastDiagnostics || {
      capturedAt: new Date().toISOString(),
      extensionVersion: browser.runtime.getManifest().version,
      apiKeyConfigured,
      message: "No API catalogue request has been recorded yet."
    };
    download("nexus-local-curator-diagnostics.json", JSON.stringify({
      ...diagnostics,
      performance: Array.isArray(stored.performanceDiagnostics) ? stored.performanceDiagnostics : []
    }, null, 2) + "\n", "application/json");
    setStatus("Exported privacy-safe diagnostics. The API key and list contents were not included.");
  });

  elements.restoreSnapshot.addEventListener("click", async () => {
    if (recoveryEntry) {
      const action = recoveryEntry;
      if (!confirm(`${action.operation === "restore" ? "Restore" : "Remove"} the last changed entry?`)) return;
      const source = action.entryType === "author"
        ? Core.allBlockedAuthors(state)
        : state.modDecisions;
      const key = action.entryType === "mod" ? action.entry.key : Core.authorEntryKey(action.entry);
      const without = source.filter(item => (action.entryType === "mod" ? item.key : Core.authorEntryKey(item)) !== key);
      const next = action.operation === "restore" ? [...without, action.entry] : without;
      if (action.entryType === "author") state = withAuthors(next);
      else state = { ...state, modDecisions: next };
      recoveryEntry = { ...action, createdAt: new Date().toISOString(), operation: action.operation === "restore" ? "remove" : "restore" };
      render();
      const result = await browser.runtime.sendMessage({
        type: "persist-manage-operation",
        entryType: action.entryType,
        operation: action.operation,
        entry: action.entry
      });
      if (!result || !result.ok) setStatus(result && result.error || "Could not restore the last entry.", true);
      else setStatus("Last Manage change restored. Use Restore last change again to undo the restoration.");
      return;
    }
    if (!recoverySnapshot || !recoverySnapshot.state) return;
    if (!confirm(`Restore the automatic snapshot from ${new Date(recoverySnapshot.createdAt).toLocaleString()}?`)) return;
    await persist(recoverySnapshot.state);
    setStatus("Previous state restored. Use Restore last change again to undo the restoration.");
  });

  document.getElementById("import-file").addEventListener("change", async event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = file.name.toLocaleLowerCase().endsWith(".json")
        ? Core.normaliseState(JSON.parse(text))
        : Core.csvToState(text, state);
      await persist(imported);
      setStatus(`Imported ${file.name}.`);
    } catch (error) {
      setStatus(`Import failed: ${error.message}`, true);
    } finally {
      event.target.value = "";
    }
  });

  browser.storage.local.get(null).then(items => {
    apiKeyConfigured = Boolean(String(items.nexusApiKey || "").trim());
    recoverySnapshot = items.recoverySnapshot && items.recoverySnapshot.state ? items.recoverySnapshot : null;
    recoveryEntry = items.recoveryEntry && items.recoveryEntry.entry && items.recoveryEntry.entryType !== "reviewed-author"
      ? items.recoveryEntry
      : null;
    state = Core.stateFromStorage(items);
    if (MANAGE_VIEWS.has(items.manageView)) elements.manageView.value = items.manageView;
    if (items.manageGame === ALL_GAMES || Core.savedGames(state).includes(items.manageGame)) selectedGame = items.manageGame;
    const journalKeys = Object.keys(items).filter(Core.isDecisionKey);
    const migrationNeeded = items.schemaVersion !== Core.SCHEMA_VERSION || Object.prototype.hasOwnProperty.call(items, "blockedMods");
    const migrationSnapshot = migrationNeeded
      ? { createdAt: new Date().toISOString(), state: Core.normaliseState(items) }
      : recoverySnapshot;
    const retiredHiddenAuthorsBackup = !items.retiredHiddenAuthorsBackup && Array.isArray(items.reviewedAuthors) && items.reviewedAuthors.length
      ? { retiredAt: new Date().toISOString(), authors: items.reviewedAuthors }
      : items.retiredHiddenAuthorsBackup;
    if (migrationNeeded) recoverySnapshot = migrationSnapshot;
    return browser.storage.local.set({
      ...state,
      ...(migrationSnapshot ? { recoverySnapshot: migrationSnapshot } : {}),
      ...(retiredHiddenAuthorsBackup ? { retiredHiddenAuthorsBackup } : {})
    })
      .then(() => browser.storage.local.remove
        ? browser.storage.local.remove([
            ...journalKeys,
            ...(items.recoveryEntry && items.recoveryEntry.entryType === "reviewed-author" ? ["recoveryEntry"] : []),
            ...(Object.prototype.hasOwnProperty.call(items, "blockedMods") ? ["blockedMods"] : [])
          ])
        : undefined);
  }).then(render).catch(error => setStatus(error.message, true));
})();
