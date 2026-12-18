---
name: work-tracker
description: Live work page for a project with a `.tracker` folder. Hooks record each chat's work by themselves; agents only add what hooks cannot see (facts, decisions, failed attempts, task structure). Also use when the user asks to start a tracker, a work board, or "track this".
---

# work-tracker

A `.tracker/` folder means the project is tracked. The owner watches it live at
http://tracker.localhost:7777. The page is a copy of the chat, never a replacement: keep replying
in the thread as usual.

`T` means `node ~/.agents/skills/work-tracker/scripts/track.mjs`, run from anywhere in the project.
New project: `T init --name "Name" --about "One line"`.

## What the hooks record for you

You do not need to report progress. In a tracked project the hooks:

- open a task for your chat at its first change, titled from the owner's message;
- note your final reply's first line at the end of each turn;
- turn a closing question in your reply into an ask on the page, so end with the question;
- deliver the owner's page clicks and answers at your next turn.

So: put the answer in your reply's first line, and end with the one open question, if any.

## When to use the tracker yourself

Only for what hooks cannot see. All optional; skip what does not apply.

- A lasting, verified fact (hardware behavior, an architecture rule, a measured number):
  `T fact ID "One sentence" --type TYPE --source WHERE`. Reuse the types in `T facts`. Never log guesses.
- A real attempt, mostly failures: `T tried TASK "what you tried" --result worked|failed|mixed --lesson "what to remember"`.
- The owner decides something in chat: `T decide ID "decision" --note "why"`.
- Before a risky plan: `T recall "your plan"` prints what failed before.
- Work with parts or parallel agents: name it yourself. `T add ID "Title" --status working`
  replaces your chat task; add children with `--parent`; close with `T set ID done --note "proof"`.
  Tasks you name are yours to keep current; the hooks only add notes to them.
- A future idea spotted while working: `T wish ID "Title"`.
- A challenged fact reaches you like a click: confirm it (`T fact ID --status active --note "evidence"`)
  or correct it (`T fact ID "fixed sentence"`).

Ids are short, lowercase, with dashes. No secrets. Never edit `events.jsonl`; a correction is a new
row. `.tracker/` holds tracker files only.

## More

Read `REFERENCE.md` in this folder only when you need more: every command and flag (statuses,
asks with options, snooze, gates, images, tokens, workflows), the architecture map, worktree
limits, budgets, hooks, and what the page shows.
