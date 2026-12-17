---
name: work-tracker
description: Keep the project's live work page current. If the project has a `.tracker` folder, update it when work starts, finishes, pauses, branches or is dropped, without being asked. Also use when the user asks to start a tracker, a work board, or "track this".
---

# work-tracker

A `.tracker/` folder means the project is tracked. Keep its tasks current as you work; the owner
watches them live at http://tracker.localhost:7777. The page is a copy of the chat, never a
replacement: keep replying in the thread as usual.

`T` means `node ~/.agents/skills/work-tracker/scripts/track.mjs`, run from anywhere in the project.
New project: `T init --name "Name" --about "One line"`.

## Tasks

```bash
T show                                              # the current tree
T add data "Build the dataset" --status working --desc "One-line TLDR"
T add data-edges "Sample edge cases" --parent data  # a branch of data
T note data "Half the files done" --progress 50
T set data-edges done --note "all 40 cases pass"
T set old-idea dropped --note "no gain over baseline"
T archive data                                      # a finished tree leaves Work for History
```

Statuses: `planned`, `next`, `working`, `paused`, `waiting`, `stopped`, `dropped`, `done`.

## Rules

- Report before you end a turn that did work: set each task you touched to `done`, `waiting` or
  `paused`, or add a note. `working` means something you started is still running after your turn.
  Do it before your final reply, never after it. If you skip it, the next prompt reminds you.
- Mark `done` only after checking the result, with the proof in the note. Dropped or stopped: say why.
- When a task's last branch closes, close the parent too and archive it.
- Ids are short, lowercase, with dashes. Titles and notes are plain and short. No secrets.
- A new direction that grows out of a task is a child (`--parent`), not a rename.
- Set `--model` on delegated tasks. Never edit `events.jsonl`; a correction is a new row.
- `.tracker/` holds tracker files only. Scratch output, recordings and audits go elsewhere, such as
  a git-ignored `tmp/` or the system temp folder.

## Asking the owner

Ask in the chat first. `T ask ID "Question" --options "a|b" --desc "what each option changes, and your pick"`
puts a copy on the page. Answers and page clicks reach you at your next turn through the hook
(or run `T drain`).

## Memory: attempts, decisions, facts

- A future idea spotted while working: `T wish ID "Title"`, instead of sidetracking.
- A verified, lasting fact (hardware behavior, an architecture rule, a measured number):
  `T fact ID "One sentence" --type TYPE --source WHERE`. Reuse the types in `T facts` or make one.
  Read `T facts` before acting on assumptions. Never log guesses.
- A challenged fact reaches you like a click: check it, then confirm it
  (`T fact ID --status active --note "evidence"`) or correct it (`T fact ID "fixed sentence"`).
- After a real attempt, worked or not: `T tried TASK "what you tried" --result worked|failed|mixed
  --lesson "what to remember"`. Failures matter most. Correct one with `--fixes TASK.N`.
- When the owner decides something in chat: `T decide ID "decision" --note "why"`.
- Starting a task prints what failed before. Before a risky plan, run `T recall "your plan"`.

## More

Read `REFERENCE.md` in this folder only when you need more: every flag (snooze, gates, images,
tokens), the architecture map and dependency cleanup playbook, worktree limits, budgets, hooks,
and what the page shows.
