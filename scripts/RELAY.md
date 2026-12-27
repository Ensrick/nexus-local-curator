# The curation relay: exporting a Nexus listing for an assistant

**Start here:** [CURATION_WORKFLOW.md](CURATION_WORKFLOW.md) is the mandatory
operational runbook. `curation-sync.py` is the single approved-plan queue/readback
entry point with machine-readable reports and nonzero incomplete-delivery exits.
This file explains the transport; do not substitute rediscovery for the runbook.

## Author exclusions: write a local file, refresh Nexus (0.16.1+)

The permanent author bridge was added on 2026-10-15. First verify that Firefox
actually has extension **0.16.1 or newer** installed and `/health` reports
`author_protocol: 1`. Building an update does not install it. Upgrading the
signed extension is a one-time prerequisite; no Firefox restart is required.

For every approved author, first record its reason in the private build records,
merge the approved keyed list, and protect later owner unblocks and Keeps.
Then write/merge the delivery file with:

```
py -3 scripts/queue-author-decisions.py --approved-input <private-approved-authors.json>
```

The input is `{ "authors": [{ "username": "Example", "userId": "123" }] }`.
The delivery file is `%TEMP%\nlc-relay\author-decisions-pending.json`. Refresh
any Nexus page: the extension polls this file through the loopback relay and
writes per-author decisions using its own `browser.storage.local` API.
No screen automation, CSV import, browser restart or external DB writes.
This does not turn author exclusions into individual mod Skips.

The author queue is separate from `decisions-pending.json`: old extensions
cannot consume it and silently drop author rows. `GET /author-decisions` is
non-consuming and restricted from website origins. Only the extension's
successful storage write sends `POST /author-decisions/ack` with the exact
batch hash. The relay then archives `author-decisions-applied-*.json` and its
`.ack.json` receipt. Keep protection and existing owner Include/Unexclude
journal decisions veto queued blocks. A later merged batch cannot be consumed
by a stale acknowledgement; queue writes/acks share a cross-process lock.

For deployed relay code changes only, use `scripts/relay-ensure.ps1 -Restart`;
that reloads the helper, **not Firefox**, without disabling its watchdog.
Routine curation only writes the queue. Verify live blocked-author readback
after acknowledgement, not merely file creation or a simulated test.

## One list per game (0.18.0+, 2026-12-27)

Owner rule, 2026-12-27: excluded authors apply only when browsing Skyrim
Special Edition, not any other game, and the lists are separate by game.

- An author row without a game means Skyrim SE, so existing plans and queue
  files keep working. Another game is named by its Nexus address, in the entry
  (`"game": "7daystodie"`) or for a whole file with `--game 7daystodie`;
  `include-author` takes the same option. When you review a page of another
  game, always pass its game, or the exclusion lands in the Skyrim SE list.
- Author relay protocol 3 announces that support. The queue scripts refuse
  another game while an older extension is polling: it would ignore the game
  and exclude the author everywhere.
- A Keep protects its author, and lifts an exclusion, only in its own game.
- Storage: Skyrim SE stays in `blockedAuthors` and `nlcAuthorDecision:<author>`,
  unchanged, because the Skyrim tools read those keys. Other games use
  `gameBlockedAuthors` (each row has `game`) and
  `nlcGameAuthorDecision:<game>|<author>`. A tool that wants another game's
  exclusions must read those; `frontier.cb.is_blocked` answers for Skyrim SE.

## Owner Unexclude, unskip and Keep (0.17.0+, 2026-11-30)

Owner rule, 2026-11-30: "Allow the curator to unskip and to unexclude
authors." The curator applies his decisions; it never originates them. Keeps
still need his words (`keep --asked`).

**Unexclude an author:**

```
py -3 scripts/queue-decisions.py include-author <memberId-or-username>... --quote "his words"
```

It merges an `included` row per author into the same durable author queue,
under its lock (an undelivered batch is never replaced; a pending block for the
same author is replaced by the newer Unexclude). Each request is logged to the
private `_private/skyrim-mod-assistant/work/author-include-requests.jsonl`;
real names never go in this repository. Extension 0.17.0+ writes exactly what
his Include click writes: an `included` journal entry under the author's key
(`nlcAuthorDecision:id:<memberId>`), which lifts the block, marks him
unexcluded for the private guards, and vetoes later queued blocks. A name-only
request takes the member id from the block on record. An author with no block
on record is left untouched, so repeats are harmless.

**Protocol 2.** The extension sends `X-NLC-Author-Protocol: 2` and its version.
The relay gives older extensions only the `blocked` rows, hashed over that
view, and their acknowledgement retires only those rows: an extension that
cannot apply an Unexclude can never acknowledge, and so drop, one. `/health`
reports `author_include_protocol: 2`, `author_pending_counts`, and the polling
build as `extension_version` / `extension_seen_at`. `include-author` refuses
unless the running relay reports `author_include_protocol` 2; after a relay code
change run `relay-ensure.ps1 -Restart` (relay only, never Firefox).

**Keep lifts the author's block.** A relay Keep (`keep`, `trim`, `maybe`) now
runs the scoped Keep-protection pass: it finds the Keep's uploader (from the
relay row, the stored decision, or one Nexus API lookup that also returns the
free-text author credit) and writes the same `included` entry for any of them
with a block on record, as his Keep click does. `queue-decisions.py` sends the
uploader with every Keep (today's pages, else the Nexus API). Why it failed
before: relay Keeps carried no author, the Keep-protection pass ran only at
install, and its enrichment went to the legacy list while the per-mod journal
copy without an author won on read. The install-time pass now also enriches
the journal copy, but never for an author who still has a block on record
(0.17.1): Keep protection unblocks the whole author, so an old Keep must not
surface a catalogue he excluded on purpose. Those Keeps stay without an author
(`heldForBlockedAuthors` in `keepProtectionReconciliation`); only a Keep
applied now, on his words, lifts a block.

**Unskip.** A queued `keep` or `unreviewed` replaces a live Skip, whether it is
held in the journal or the legacy list (tested; the extension needed no change).
Without a page sent today, use `unreviewed --asked` with a `status: unreviewed`
row and his quote in `records/keep-requests.jsonl`.

Verify live, not queued: `frontier.cb.is_blocked` / `was_unexcluded` on fresh
state, and the ack receipt (`included`, `notBlocked`, `protected` counts).

The older statements below about a mod-only relay describe versions through
0.16.0; they must not be used to bypass this protocol or claim author delivery.

## One paragraph

The Firefox extension's **Export mods** button POSTs the mods visible on the
current Nexus listing to a local HTTP server on `127.0.0.1:38492`
(`curation-relay.py`). Each click overwrites
`exports/latest-page.json` in this repository, including repeated clicks on
the same page. The file contains the page URL, each visible mod's id, title,
author, link and current curator decision, plus timestamps. The button does
not start or prompt any AI. Give the file path to whichever assistant you want
to review the list. The relay also keeps its existing spool copy and optional
decision queue for agents that use those tools.

## Pieces

| Piece | Path | Role |
|---|---|---|
| Relay server | `scripts/curation-relay.py` | Loopback HTTP server. `POST /page` (extension -> latest export and spool), `GET /decisions` (spool -> extension, consumes the queue), `GET /health` (side-effect-free probe). Logs to `relay.log`. Refuses to double-bind. |
| Always-on | Scheduled Task `NexusCurationRelay` | Starts the server at logon and every 5 minutes (watchdog; the server exits at once when the port is already served). Restart on failure 3x. Registered by `relay-ensure.ps1`. |
| Ensure | `scripts/relay-ensure.ps1` | Idempotent: registers the task if missing, starts the relay if down, prints one status line. `-Status`, `-Register`, `-Stop` (stops AND disables the task). |
| Intake | `scripts/relay-batch.py` | Turns the spool batch into a Markdown brief with Nexus metadata, files, description, curator state, MO2 install state, prior mentions in the build repo. `--out`, `--clip`, `--ids`, `--no-api`, `--json`. |
| Instructions | `scripts/ASSISTANT_PROMPT.md` | Model-neutral reviewer rules and the reply format. The Claude Code skill `/ask-claude` is a thin wrapper around this file. |
| Queue | `scripts/queue-decisions.py` | Writes `decisions-pending.json` with two guards: never clobbers an undelivered batch, never decides an id that was not on a page sent today. `include-author` merges owner Unexcludes into the author queue instead. |
| Apply pasted verdicts | `scripts/apply-verdicts.py` | Parses the `verdicts` block from any assistant's reply (file, stdin, or `--clipboard`) and queues it through the same guards. |
| Live state | `scripts/curator_state.py` | Reads the extension's IndexedDB directly: `status_map()` -> `{modId: status}`. |

Spool: `%TEMP%\nlc-relay\` (`C:\Users\danjo\AppData\Local\Temp\nlc-relay`).
Agent-facing export: `C:\Users\danjo\source\repos\nexus-local-curator\exports\latest-page.json`.
The export folder is ignored by Git and the file appears after the next click.

| File | Meaning |
|---|---|
| `page-latest.json` | Spool copy of the last export: `{url, mods[{modId, sourceUrl, title, author{username,userId}, decision}], reportedAt (UTC), receivedAt (local)}` |
| `pages.log.jsonl` | Every batch ever received, one per line |
| `decisions-pending.json` | Verdicts waiting for the extension |
| `decisions-applied-<stamp>.json` | The same file after the extension fetched it (renamed by the relay) |
| `batch-brief.md` | Output of `relay-batch.py --out` |
| `relay.log`, `relay.pid` | Server log (rotates at 1 MB) and pid |

## Using it from any assistant

For recommendations only, ask the assistant to read
`C:\Users\danjo\source\repos\nexus-local-curator\exports\latest-page.json`
and review the linked mods. Reading the export does not change curator
decisions. Use the decision queue below only when the user asks to apply
verdicts.

**Claude Code:** type `/ask-claude`. Variants `/ask-claude status`, `/ask-claude stop`.

**Any agentic tool with a shell (Codex, Gemini CLI, Cursor, a fresh Claude
session without the skill):** give it one instruction:

```
Follow C:\Users\danjo\source\repos\nexus-local-curator\scripts\ASSISTANT_PROMPT.md
```

It runs `relay-ensure.ps1`, `relay-batch.py`, reviews, and queues with
`queue-decisions.py`.

**Any chat window (ChatGPT, Claude web, Gemini, Copilot):**

```
py -3 C:\Users\danjo\source\repos\nexus-local-curator\scripts\relay-batch.py --out --clip
```

Paste the clipboard (the brief) plus `ASSISTANT_PROMPT.md` into the chat.
Copy the reply, then:

```
py -3 C:\Users\danjo\source\repos\nexus-local-curator\scripts\apply-verdicts.py --clipboard
```

The export is model-neutral; no assistant is invoked when the button is clicked.

## Timing

- The extension polls `/decisions` every 3 s while armed. Loading any Nexus
  page arms it; 30 idle minutes disarm it. A batch queued while disarmed is
  applied on the next Nexus page load.
- `relay-batch.py` prints the batch age. Older than 60 minutes means
  `WARNING: STALE batch`: a newer click never reached the relay (it was down).
  Fix is `relay-ensure.ps1` then another click.

## Rules

- Never `GET /decisions` by hand. It hands the queue to the caller and renames
  the file; the extension then never sees those verdicts. Probe `/health`.
- Never start `curation-relay.py` as a background job of a session, and never
  register or kill the task by any route other than `relay-ensure.ps1`. The
  server refuses to double-bind, so a stray start is harmless but pointless.
- Never write `keep` from a review. A Keep needs the owner's words
  (`keep --asked`); installing in MO2 is what makes a Keep.
- The curator may unskip and unexclude authors on the owner's decisions
  (`unreviewed --asked`, `include-author`); see the 0.17.0 section above.
- The legacy `/decisions` endpoint handles mod statuses only. Author Excludes use the separate durable author queue above and remain a separate
  owner-approved list: record each private reason, then verify the browser's
  live blocked-author state. A file edit or queued mod verdict is not proof of
  an applied author block. If live author sync is unavailable, report it as
  pending. Do not close/restart Firefox or directly write its database as a
  routine curation step; `browser.storage.local` supports live updates.
- After approved decisions, report only the remaining undecided page mods,
  with a recommendation and brief reason each. Do not reprint applied Skips
  and excluded-author mods unless the user explicitly asks for an audit.
- The Nexus API key is resolved by `relay-batch.py` (arg, env
  `NEXUS_API_KEY`, `nexus.local.json` beside the scripts, then the
  crusader-de-tweaker copy). It is never printed and never committed.

## Failure history

The relay died silently at least six times between 2026-08-20 and 2026-09-05.
Causes: started as a Claude Code background job (dies with the session), or
started ad hoc with no restart. Python's `HTTPServer` also sets
`allow_reuse_address`, which on Windows lets a second copy bind the same port
and steal traffic, so two half-alive relays could coexist. The 2026-09-05
rewrite fixed all three: Scheduled Task with logon + 5 minute watchdog +
restart on failure, `allow_reuse_address = False`, and a pre-bind port probe.
Verified the same day: kill the process, the task brings it back.

## Troubleshooting

| Symptom | Check |
|---|---|
| Button shows "No relay" | `relay-ensure.ps1 -Status`; if NOT listening, run it without flags and read `relay.log` |
| Brief says STALE | The click happened while the relay was down; click again |
| Verdicts queued but nothing changes on Nexus | Poll disarmed; load any Nexus page. `relay-ensure.ps1 -Status` shows `decisions PENDING pickup` until then |
| `queue-decisions.py` refuses: pending batch | The extension has not fetched the last batch; load a Nexus page, do not delete the file |
| `queue-decisions.py` refuses: not sent today | The id was not on any page reported today. The page report is built from mod tiles on a listing, so a single mod page produces no report at all. Either open the listing that contains it, or, when the user called the skip from a direct link, record the reason and use `--reasoned` |
| Task exists but relay keeps dying | `relay.log` has the bind error; `Get-ScheduledTaskInfo NexusCurationRelay` has LastTaskResult |
