---
name: work-tracker
description: Keep a live local page of the work in a project - what is being done now, what is next, the task tree with branches, progress, and what was done or dropped. If the project you are working in has a `.tracker` folder, you MUST keep it current through this skill, every time work starts, finishes, pauses, branches or is dropped, without being asked. Also use when the user asks to start a tracker, a work board, a task page, or "track this".
---

# work-tracker: an event history that draws itself

A project with a `.tracker/` folder is a tracked project. Record every change
of work there as it happens. The page is a mirror of the chat, never a replacement:
every update, result and question still goes in your normal reply in the thread, and the
tracker gets a short copy.

```
Global CLI & Hub (~/.agents/skills/work-tracker/scripts/)
  track.mjs  --append-->  <repo>/.tracker/events.jsonl  (append-only truth)
  hub.mjs    --watch--->  serves live folded snapshots + SSE + multi-repo overview
  hook.mjs   --drain--->  delivers queued clicks exact-once on next agent turn

Global machine state (~/.local/state/work-tracker/)
  repos.json              registered tracked repos (resolved via git common dir)
  server.json             live hub port, PID, version, and local auth token
  usage-cache.json        shared token-usage parse cache across repos

Per-repo folder (<repo>/.tracker/, git-excluded)
  events.jsonl            append-only event log (includes durable owner clicks & acks)
  media/                  optional visual captures attached to tasks
  index.html + icons/     fallback local page (auto-upgrades to live hub when running)
  events.js               lean bounded offline snapshot (never dumps full raw history)
```

`T` below means `node ~/.agents/skills/work-tracker/scripts/track.mjs` (or `~/.claude/skills/work-tracker/scripts/track.mjs`).
Run it from anywhere inside the project (sibling git worktrees resolve automatically to the main repo's `.tracker/`).

## Start a tracker & live hub

```bash
T init --name "My project" --about "One-line summary of what this project is"
T about "Updated project summary"    # sets or updates the subtitle shown under the project name
T serve                              # wakes the shared local hub and prints repo + All-Repos URLs
open .tracker/index.html             # also works offline and auto-connects to the hub when live
```

`init` on an existing tracker refreshes the page, registers the repo in the global hub, and keeps all history.
The folder is ignored through `.git/info/exclude`, so it never reaches a commit
and the shared `.gitignore` stays untouched.

The local hub (`hub.mjs`) starts automatically on demand at `http://tracker.localhost:7777` (loopback only), streams live SSE updates, and shuts itself down cleanly after 30 minutes idle with no open browser tabs.

## Record work

```bash
T add data "Build the dataset" --status working
T add data-edges "Sample edge cases" --parent data      # a branch of `data`
T set data-edges done --note "all 40 cases pass"
T set old-idea dropped --note "no gain over baseline"
T note data "Half of the files processed" --progress 50
T archive data --note "shipped in v0.2"                 # finished work leaves Work for History
T archive                                                # archive every finished subtree
T show                                                   # the tree as text
```

**Move finished work to History.** When a task and all its branches are `done` or `dropped`, run
`T archive ID` so Work only shows live work. `T archive` with no id sweeps everything finished. The
page also hides finished work a day after it closed, so an unarchived task never clutters for long.
A task with open branches refuses to archive; reopening a task (any open status) brings it back.

`add`, `set` and `note` also take:

| Flag | Use |
|---|---|
| `--desc "..."` | What the task entails: a one-line TLDR, then at most 3 short bullets on their own lines. Set it when adding. |
| `--agent NAME` | Who is doing it (you, a subagent, a remote runner). Set it when work starts. |
| `--model NAME` | The model doing it, such as `claude-opus` or `gpt-5`. Use `provider:model` for names the page cannot place. Set it for every delegated task. |
| `--tokens N` | Tokens spent since your last report (`1500`, `12k`, `1.2M`). They add up. Report them when a task or subagent run ends. |
| `--pr URL` | The pull request that delivered it. Set it when marking `done`. |
| `--img FILE` | Attach a tiny screenshot, chart, or SVG sketch (copied into `.tracker/media/`) so the owner recognizes the feature or proof at a glance. |
| `--caption TEXT` | Short label shown under the attached capture (optional). |
| `--until DATE` | Snooze a blocked or waiting task until a date or timestamp (`2026-12-07`, `2026-12-07T09:00`, or `clear`). Stays out of Waiting on you until that date arrives, then wakes automatically. |
| `--after ID[,ID]` | Gate a task on one or more other task ids (`clear` to remove). Stays quietly blocked until every dependency is `done`. |
| `--blocker TEXT` | Short reason label for an external prerequisite (such as `delivery` or `API access`; `clear` to remove). |
| `--tag TAG` | Optional category tag for wishlist ideas (such as `ux`, `perf`, `hardware`). |

## Wishlist (idea catalog)

When exploring or working on a project, capture worthwhile future ideas in the wishlist instead of derailing active work. Revisit them later to prune or promote the best ones.

```bash
T wish fast-preview "Instant SVG previews" --tag ux --desc "Show tiny live captures next to tasks." --model gemini-4-neon
T promote fast-preview --status next --note "picked for next sprint"   # moves into Work keeping history
T prune old-spark --note "too niche for now"                           # hides into the pruned drawer
```

On the Wishlist tab, clicking `Discuss` queues the idea straight to whichever active agent session wakes next (without promoting or pruning it) so you can talk through tradeoffs first.

## Facts (what the project knows)

Log a fact when you verify something durable about the project: how the hardware behaves, an
architecture rule, a gotcha, a number you measured. One plain sentence each, with where it came from.
Each fact has a type: reuse the project's types (`T facts` lists them) or create a fitting one
(`architecture`, `hardware`, `protocol`, ...). Every change is kept as a version with the thread,
agent and model that made it, so the owner can trace and restore any of them.

```bash
T facts                                                              # read these before you act
T fact spp-channel "SPP runs on RFCOMM channel 1" --type hardware --source "native check 2026-12-09" --model claude-opus
T fact spp-channel "SPP runs on RFCOMM channel 2" --note "rechecked on the HP6-C"   # new version, old one kept
T fact spp-channel --status active --note "verified on hardware"     # confirm after a challenge
T fact spp-channel --status dropped --note "no longer true after firmware 2"
```

When the owner challenges a fact, it reaches you like a click: check it for real, then confirm it with
evidence or correct it. Never ignore a challenge and never log guesses as facts.

## Architecture map & code tree

The `Arch` tab renders a live, language-agnostic dependency graph, hierarchical code tree, and issue list (circular loops, boundary rule warnings, hotspots, active worktrees, worktree overlaps, and live agent file activity) on demand from the local hub without bloating `.tracker/events.js`.

```bash
T arch                                         # print files, LOC, imports, loops, worktrees
T arch --level packages                        # aggregate by package / top folder
T arch --from-depcruise depcruise.json         # import dependency-cruiser JSON into .tracker/arch.json
T arch --import custom-arch.json               # load semantic layers, rules, or custom edges
```

By default, `arch.mjs` scans JS/TS/Astro/Svelte/Vue, Python, Rust, Go, C/C++/Obj-C, and Ruby imports automatically. Any agent can also write `.tracker/arch.json` to add semantic domain layers (`layers: [{ id, label, desc, paths }]`), boundary rules (`rules: [{ name, from, to, severity, comment }]`), or custom analyzer edges (`edges: [{ from, to }]`) for any language or toolchain. Clicking `Ask agent to fix`, `Discuss`, or `+ Wishlist` on any node, loop, or warning queues it durably to the active agent.

### Unentangle a repo (dependency cleanup playbook)

When the `Arch` tab shows loops, heavy cross-imports, or oversized hotspot files, untangle the codebase in this order (never jump straight to moving files at random):

1. **Map the baseline first.** Run `T arch` (or `dependency-cruiser --output-type json` for JS/TS) and list four concrete metrics before editing: file cycles, hidden **folder-level zig-zag cycles** (folder A imports file X in B while file Y in B imports folder A), cross-folder deep imports, and top LOC/fan-out hotspots. Note that a shared leaf core with high incoming and zero outgoing imports is healthy (Stable Dependencies principle), not a bug.
2. **Break loops first (strict downward DAG).** Eliminate every file cycle and folder cycle before touching style or file size:
   - Separate top-level app shells from shared base utilities (`shared/` or `primitives/`) so lower layers never import back up to the root folder.
   - Extract shared subsystems out of tangled peer features (for example, move a shared 3D viewport or data-path helper into its own lower layer `scene/` or `paths`) so sibling features never import each other.
   - Move leaked helpers (like `errorText` sitting inside `connections/`) down to `shared/` so UI and features never reach into transport/connection internals.
3. **Seal module boundaries (Public Facades) and simplify imports.** Give every layer and domain folder one explicit public door (`index.ts` / `index.js` / `__init__.py` / `mod.rs`):
   - External callers import ONLY through a module's public facade; forbid deep imports into private sub-files.
   - Sibling files inside the same folder still import each other directly (never through their own `index`), which avoids intra-folder cycles.
   - Keep heavy or lazy-loaded domains (such as 3D/WASM code) out of base `shared/` facades so code-splitting stays intact.
4. **Split god files and thin the top shell.** Once the dependency direction is clean, decompose oversized components and monolithic routers (high LOC + high fan-out) into cohesive sub-modules (`commands/*`, focused hooks, dedicated scene/toolbar pieces) while keeping all public APIs and test assertions intact.
5. **Lock boundaries in CI (architecture fitness tests).** Check in automated rules (such as `.dependency-cruiser.cjs` blocking cycles, upward layer imports, cross-feature imports, deep internal imports, and orphan dead files), wire `check:deps` into local `check` and CI (for npm workspaces in CI, include `--include-workspace-root` so root devDependencies install), and refresh `.tracker/arch.json` with `T arch --from-depcruise` plus semantic `layers`.

`T worktrees` prints how many worktrees the project has open; `T worktrees 25` changes its warning
limit (default 10). Past the limit, the page shows the count in red on the project card and header.
Remove a worktree as soon as its work merges.

`T budget claude 300M` sets a provider's token budget, so the page can show the
percent of that subscription used. Without a budget it shows each provider's share of the spend.

## Ask, steer, and receive clicks durably

Ask in the chat first, as you normally would; `T ask` puts a copy on the page so the owner can
also answer there. Never ask only on the page.

```bash
T ask data "Keep the old files?" --options "keep|delete|archive"   # sets the task waiting
T ask name "What should we call it?"                                # no options: free text only
T drain                                                             # claims and prints any queued clicks exact-once
T inbox                                                             # waits for answers from the page, prints them, exits
T watch                                                             # waits for answers or steering clicks, prints, exits
T hooks status                                                      # check global hooks (Claude, Codex, Grok, AGY)
T hooks install [--agent claude|codex|grok|agy|all]                 # install global lifecycle hooks
```

Clicks on the page (answers, Pause, Resume, Snooze +1d, Wake now, Promote, Prune, Steer) always succeed while the local hub is up, even if all agents are idle: the hub appends a durable queued event with an `actionId` to `.tracker/events.jsonl` and marks the item `queued for agent`.

`T watch` and `T inbox` tail `.tracker/events.jsonl` directly instead of holding fragile per-agent ports, so parallel agents never collide and connections survive hub restarts cleanly. When the agent wakes (or via `T drain` / the optional global hook `T hooks install`), each queued item is acknowledged exact-once and the `queued for agent` badge clears.

Time is measured for you: from the first `working` to the status that ends it.

| Status | Meaning |
|---|---|
| `planned` | Known, not scheduled |
| `next` | Up after the current work |
| `working` | Being done right now |
| `paused` | Started, set aside |
| `waiting` | Blocked on the user |
| `stopped` | Ended early, may resume |
| `dropped` | Abandoned, with the reason in the note |
| `done` | Finished and verified |

## Agent tokens are counted for you

The local hub scans coding agent session logs (Claude Code, Codex, Grok, and Antigravity) on demand using a shared incremental cache (`~/.local/state/work-tracker/usage-cache.json`). Only counts are read; prompts and replies never leave the session logs. `T usage` recounts on demand. Use `--tokens` only for work those logs cannot see, such as API calls, remote jobs or other tools.

## Rules

- Never edit or delete rows in `events.jsonl`. A correction is a new row.
- Ids are short, stable and lowercase with dashes. Titles are plain words.
- A new direction that grows out of a task is a child (`--parent`), not a rename.
- Mark `done` only after checking the result. Put the proof in the note.
- When the last open branch of a task closes, close the parent too, then `T archive` it. Never leave a
  parent `working` with nothing open under it.
- When work is dropped or stopped, the note says why in one line.
- Keep one `working` task per active line of work, and at least one `next`.
- Notes are short facts. Never put secrets or private data in them.
- Write for a skim, never a paragraph. A `waiting` task reads: TLDR line, one bullet per option in
  plain words (what it does), then the decision needed. Prefer `T ask` with `--options` for choices.
- Every `T ask` gets a `--desc` the owner can decide from with no other context: what it is, what each
  option changes, and your pick with its reason, in plain words. The page shows it under the question.
- When you spot a good future idea while working, log it with `T wish` instead of sidetracking active work.
- **Keep talking in the thread.** Never answer the owner only through the tracker.
- **Report before you end every turn that did work.** Set each task you touched to `done`, `waiting`
  or `paused`, or add a note. A task stays `working` only while something you started keeps running
  after your turn. With hooks installed, the end-of-turn hook sends you back once if you skipped it.
- Check `T drain` at the start of a turn if no lifecycle hook is installed, and keep `T inbox` or `T watch` running in the background while waiting on owner answers.

## What the page shows

- **All-Repos Switcher & Overview:** switch between any tracked project or open the cross-repo exception dashboard sorted by what needs your eye.
- **Lean & live:** receives Server-Sent Events from the shared local hub and loads pre-folded snapshots (never re-parsing full JSONL histories on every refresh), with on-demand older history pagination.
- **Harness-matched skins:** matches T3 Code, Cursor, VS Code, or Claude automatically, with a top-right skin switcher (including T3 Light, Warm Paper, and Terminal).
- **Waiting on you / calm bar:** surfaces decisions and stalled working tasks (>20m silent without heartbeats or logs) at the top, or shows a quiet All clear bar when nothing needs you.
- **Durable one-click steering:** Pause, Resume, Snooze +1d, Wake now, Promote to Next, Prune, and Steer buttons save immediately and display `queued for agent` until acknowledged.
- **Work shows live work only:** archived tasks, and anything finished over a day ago, move to History; a toggle at the bottom shows them again.
- **Work, Flow map, Wishlist, History, Spending:** compact narrow-pane cards, progressive disclosure sub-tabs (`Summary | Log | Details`), clickable visual captures, SVG flow graph, separate wishlist catalog, paginated history, and token spend.

Tests: `node --test scripts/track.test.mjs`. Needs Node 20 or newer, no packages.
