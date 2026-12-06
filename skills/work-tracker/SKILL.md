---
name: work-tracker
description: Keep a live local page of the work in a project - what is being done now, what is next, the task tree with branches, progress, and what was done or dropped. If the project you are working in has a `.tracker` folder, you MUST keep it current through this skill, every time work starts, finishes, pauses, branches or is dropped, without being asked. Also use when the user asks to start a tracker, a work board, a task page, or "track this".
---

# work-tracker: an event history that draws itself

A project with a `.tracker/` folder is a tracked project. Record every change
of work there as it happens. The user watches the page instead of asking for status.

```
track.py  --append-->  .tracker/events.jsonl   (the history, only ever grows)
                 \-->  .tracker/events.js      (same rows, rebuilt for the page)
                       .tracker/index.html     (reloads events.js every 3 s)
```

`T` below means `python3 ~/.claude/skills/work-tracker/scripts/track.py`.
Run it from anywhere inside the project.

## Start a tracker

```bash
T init --name "My project"     # creates .tracker/, adds it to .git/info/exclude
open .tracker/index.html       # plain file, no server
```

`init` on an existing tracker only refreshes the page and keeps the history.
The folder is ignored through `.git/info/exclude`, so it never reaches a commit
and the shared `.gitignore` stays untouched.

## Record work

```bash
T add data "Build the dataset" --status working
T add data-edges "Sample edge cases" --parent data      # a branch of `data`
T set data-edges done --note "3,790 pieces labeled"
T set old-idea dropped --note "no gain over baseline"
T note data "Half of the chats processed" --progress 50
T show                                                   # the tree as text
```

`add`, `set` and `note` also take:

| Flag | Use |
|---|---|
| `--desc "..."` | What the task entails, in one or two sentences. Set it when adding. |
| `--agent NAME` | Who is doing it (you, a subagent, a remote runner). Set it when work starts. |
| `--pr URL` | The pull request that delivered it. Set it when marking `done`. |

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

## Rules

- Never edit or delete rows in `events.jsonl`. A correction is a new row.
- Ids are short, stable and lowercase with dashes. Titles are plain words.
- A new direction that grows out of a task is a child (`--parent`), not a rename.
- Mark `done` only after checking the result. Put the proof in the note.
- When work is dropped or stopped, the note says why in one line.
- Keep one `working` task per active line of work, and at least one `next`.
- Notes are short facts. Never put secrets or private data in them.

## What the page shows

- A summary: percent done, progress bar and counts by status.
- Work tree tab: status, agent, time taken and pull request on every line.
  Runs of finished siblings fold into `[✓ n done]`; click to open them.
  Click a task to read its description and notes.
- History tab: every event, newest first.
- A search box filters both tabs (press `/`).

Tests: `python3 -m unittest test_track` inside `scripts/`.
