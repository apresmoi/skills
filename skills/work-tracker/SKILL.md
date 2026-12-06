---
name: work-tracker
description: Keep a live local page of the work in a project - what is being done now, what is next, the task tree with branches, progress, and what was done or dropped. If the project you are working in has a `.tracker` folder, you MUST keep it current through this skill, every time work starts, finishes, pauses, branches or is dropped, without being asked. Also use when the user asks to start a tracker, a work board, a task page, or "track this".
---

# work-tracker: an event history that draws itself

A project with a `.tracker/` folder is a tracked project. Record every change
of work there as it happens. The user watches the page instead of asking for status.

```
track.mjs --append-->  .tracker/events.jsonl   (the history, only ever grows)
                 \-->  .tracker/events.js      (same rows, rebuilt for the page)
                       .tracker/index.html     (reloads events.js every 3 s)
                       .tracker/icons/         (provider logos for the page)
                       .tracker/media/         (optional visual captures attached to tasks)
                       .tracker/inbox.js       (only while `inbox` waits for answers)
```

`T` below means `node ~/.agents/skills/work-tracker/scripts/track.mjs` (or `~/.claude/skills/work-tracker/scripts/track.mjs`).
Run it from anywhere inside the project.

## Start a tracker

```bash
T init --name "My project" --about "One-line summary of what this project is"
T about "Updated project summary"    # sets or updates the subtitle shown under the project name
open .tracker/index.html             # plain file, no server
```

`init` on an existing tracker only refreshes the page and keeps the history.
The folder is ignored through `.git/info/exclude`, so it never reaches a commit
and the shared `.gitignore` stays untouched.

## Record work

```bash
T add data "Build the dataset" --status working
T add data-edges "Sample edge cases" --parent data      # a branch of `data`
T set data-edges done --note "all 40 cases pass"
T set old-idea dropped --note "no gain over baseline"
T note data "Half of the files processed" --progress 50
T show                                                   # the tree as text
```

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

`T budget claude 300M` sets a provider's token budget, so the page can show the
percent of that subscription used. Without a budget it shows each provider's share of the spend.

## Ask the owner

```bash
T ask data "Keep the old files?" --options "keep|delete|archive"   # sets the task waiting
T ask name "What should we call it?"                                # no options: free text only
T inbox                                                             # waits for answers, prints them, exits
T watch                                                             # waits for answers OR one-click steering actions (pause, snooze, promote, prune, steer)
```

The page shows the questions one at a time in the waiting box (`3 of 11`, prev and next, arrow keys,
1-9 to pick), each with its options and a box for detail. Picking an option moves to the next unanswered one.
Once every question has an answer they are sent at once; before that, `send answers (n)` sends the ones so far.
A send records an `answer` row per task
and `inbox` prints one line each (`data: Keep the old files? -> archive; only the 2024 ones`), then exits.
`inbox` listens on 127.0.0.1 only and needs the token it writes to `inbox.js`, so other web pages cannot post.
An answered task shows as answered, waiting on the agent, until its status changes.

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

Every recorded event also recounts what coding agents spent in this project since the
tracker started, read from their own session logs on this machine (Claude Code and Codex).
Only counts are copied into `.tracker/usage.js`; prompts and replies are never read out.
`T usage` recounts on demand. Use `--tokens` only for work those logs cannot see,
such as API calls, remote jobs or other tools.

## Rules

- Never edit or delete rows in `events.jsonl`. A correction is a new row.
- Ids are short, stable and lowercase with dashes. Titles are plain words.
- A new direction that grows out of a task is a child (`--parent`), not a rename.
- Mark `done` only after checking the result. Put the proof in the note.
- When work is dropped or stopped, the note says why in one line.
- Keep one `working` task per active line of work, and at least one `next`.
- Notes are short facts. Never put secrets or private data in them.
- Write for a skim, never a paragraph. A `waiting` task reads: TLDR line, one bullet per option in
  plain words (what it does), then the decision needed. Prefer `T ask` with `--options` for choices.
- Every `T ask` gets a `--desc` the owner can decide from with no other context: what it is, what each
  option changes, and your pick with its reason, in plain words. The page shows it under the question.
- When you spot a good future idea while working, log it with `T wish` instead of sidetracking active work.
- When a task waits on the owner with a question, keep `T inbox` running as a background command.
  Its exit brings the answers. Act on them, change the task's status, and start it again while questions remain.

## What the page shows

- Matches the surrounding harness palette automatically (T3 Code, Cursor, VS Code, Claude) with a top-right skin dropdown (plus T3 Light, Warm Paper, and Terminal).
- Built for narrow vertical panes next to chat: wrapping titles (never cut off), calm surface contrast, optional project summary subtitle, and lab logos with short model names (e.g. Claude logo + `sonnet`).
- Waiting on you / calm banner: when nothing needs you, a quiet one-line All clear bar shows safe to ignore chat. Decisions and stalled working tasks (>20m silent) surface at the top with a tab count.
  Questions show one at a time with their options and a detail box; sending says when the agent is not listening and keeps the answers.
- One-click steering: when `T watch` (or `T inbox`) runs in the background, expanded cards expose Pause, Resume, Snooze +1d, Wake now, Promote to Next, Prune, and Steer buttons that update the board and wake the agent immediately.
- A live mark with how long ago the last change was; it turns orange if the file stops loading.
- A summary: percent done, a stacked bar (done, working, next), counts by status, total tokens, time worked,
  and tokens per provider with the percent of its budget.
- Work tab: calm task cards with status, lab logo + short model name, time, tokens, optional clickable proof thumbnails, and pull requests.
  Gated tasks (`--until`, `--after`, `--blocker`) stay quietly marked with their gate and out of Waiting on you until conditions clear.
  A parent's tokens include its subtasks.
  Runs of finished siblings fold into `▸ ✓ n done`; click to open them.
  Click a task to open progressive tabs: Summary (pressing info), Log (exact event history with delicate timestamps), and Details (id, model, start time, duration, tokens).
- Flow map tab: compact SVG diagram auto-drawn from parent/child tasks showing parallel branches and gates.
- Wishlist tab: separate idea catalog with open count badge, tags, attribution, progressive tabs, and a collapsible pruned drawer. Ideas never inflate active Work progress until promoted.
- History tab: every event, newest first, one line each with model and tokens.
  Click a row for the full note and where the task sits in the tree.
- Spending tab: tokens per model, split into main chat and subagents, plus tokens reported by tasks.
- A search box filters Work, Flow map, Wishlist, and History (press `/`).

Tests: `node --test scripts/track.test.mjs`. Needs Node 20 or newer, no packages.
