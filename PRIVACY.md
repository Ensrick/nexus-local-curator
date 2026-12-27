# Privacy

Nexus Local Curator stores excluded authors, hidden/reviewed authors, mod decisions, settings, the last game listing you browsed, timestamps, source URLs, and (when imported) a personal Nexus API key in Firefox's `browser.storage.local` area.

- No analytics or telemetry.
- No access to browser history, cookies, credentials, or unrelated websites.
- Normal Nexus-page filtering makes no extension-initiated network requests.
- To show how many of an author's mods you have not skipped, the extension asks `api.nexusmods.com` for the mod numbers of the authors on the cards you can see: it sends the game and their Nexus user IDs (or names), at most 20 per request and one request at a time. The comparison with your skipped mods happens in Firefox. It sends no API key, no cookies and nothing from your saved lists. Answers are kept in memory for up to six hours and are gone when Firefox closes.
- The curated catalogue sends the personal API key, the selected game/sort, local excluded/hidden author IDs or names, and reviewed mod IDs directly to `api.nexusmods.com`. It requests at most 80 mod records at a time.
- The API key is not included in CSV or JSON exports.
- No curation or API data is sent to the extension developer or any third party other than Nexus Mods.

The extension has host permission for `www.nexusmods.com` and `next.nexusmods.com` so its content script can identify and filter mod cards, and for `api.nexusmods.com` for the optional curated catalogue.
