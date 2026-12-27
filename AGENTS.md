# Nexus Local Curator

For curation delivery, extension updates or pending-list troubleshooting,
FIRST read `scripts/CURATION_WORKFLOW.md` and run `scripts/curation-sync.py`.
It is the mandatory operational entry point; do not rediscover the files,
repeat historical UI/restart experiments or claim queues are live. Preserve
the exact plan and status report for the next assistant. An exit other than0
is not completed delivery. Installation/deployment is a distinct gate.
The owner's one authorized restart on2026-10-15 installed signed0.16.1,
verified active/signed by profile readback. Do not repeat that deployment for
routine pending decisions. Read the runbook's session-restoration caveat and
current exact combined delivery target before reporting success.
Owner subsequently authorized another repair/restart after refresh did not
deliver.0.16.2 adds startup and alarms delivery without a visible Nexus tab;
the runbook's latest-repair section supersedes repeated-refresh advice. Require
the combined225/12 live check and browser ack, not an installation claim.
That repair is now VERIFIED:225/225 authors,12/12 Skips, empty queues, browser
ack225/0 and296 installed Keeps intact. Routine file queueing now needs only
running Firefox and its startup/one-minute alarm; no visible Nexus tab required.

## Purpose

This repository contains a Firefox-first WebExtension that filters Nexus Mods listings using a private local author list and records per-mod curation decisions.

## Constraints

- Do not require or transmit a Nexus API key for core behavior.
- Keep all user data in `browser.storage.local` unless the user explicitly exports it.
- Never scrape the Nexus catalog or automate bulk API collection.
- Prefer stable `data-e2eid` attributes, with conservative selector fallbacks.
- Never rewrite Nexus's server-provided global result total as if it were locally exact.
- Treat Nexus page content as untrusted. Use DOM APIs and `textContent`; do not inject page-provided HTML.
- Preserve backward compatibility with the January 2026 prototype's `blockedAuthors` and `blockedMods` string arrays.

## Verification

Run `npm run check`. It must pass unit tests, Mozilla lint, and packaging before delivery.

## Page-review handoff

For Nexus page curation, follow `scripts/ASSISTANT_PROMPT.md` and the build
repo's `docs/ASK_CLAUDE_REVIEW_STANDARD.md`. The latter records the owner's
current workflow: targeted full SSE-catalogue checks for authors with ten or
fewer SSE mods, owner-approved author Exclude versus per-mod Skip, per-decision
reasons, and a remaining-only follow-up list. Extension0.16.1+ and relay
author_protocol1 apply approved author exclusions from the separate durable
`%TEMP%/nlc-relay/author-decisions-pending.json` queue. Use
`scripts/queue-author-decisions.py --approved-input <private-approved-authors.json>`;
then the owner refreshes a Nexus page. See `scripts/RELAY.md`. Verify the
browser acknowledgement AND live blocked-author readback; queued is not live.
Older installed extension versions cannot read this author queue and require
one signed extension update, not a Firefox restart or database edit.
Never describe a private file edit as a live browser block.
Extension0.17.0 (author relay protocol 2) adds owner Unexcludes
(`queue-decisions.py include-author`) and lifts a relay Keep's author block;
older extensions are shown only block rows. See `scripts/RELAY.md`.
Extension0.18.0 (author relay protocol 3) keeps every list separate by game.
An author row without a game is Skyrim Special Edition; pass `--game <slug>`
when reviewing any other game. `blockedAuthors` holds Skyrim SE only.
