#!/usr/bin/env python3
"""Work tracker: events.jsonl is the append-only history, events.js feeds the page."""
import argparse
import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

GLYPH = {
    "planned": "·", "next": "→", "working": "▶", "paused": "⏸",
    "waiting": "⏳", "stopped": "⏹", "dropped": "✗", "done": "✓",
}
FIELDS = ("title", "parent", "status", "progress", "note", "desc", "agent", "model", "pr")
DIR = ".tracker"
PAGE = Path(__file__).resolve().parent.parent / "assets" / "index.html"


def fail(message):
    sys.exit(f"track: {message}")


def find(start):
    for folder in [start, *start.parents]:
        if (folder / DIR).is_dir():
            return folder / DIR
    fail("no .tracker folder here or above; run `track.py init` first")


def read(tracker):
    lines = (tracker / "events.jsonl").read_text(encoding="utf-8").splitlines()
    return [json.loads(line) for line in lines if line.strip()]


def fold(events):
    """Replay the history into the current state of every task, in creation order."""
    tasks = {}
    for event in events:
        if "id" not in event:
            continue
        task = tasks.setdefault(
            event["id"],
            {"id": event["id"], "title": event["id"], "parent": None, "status": "planned",
             "progress": None, "note": None, "tokens": 0, "created": event["ts"]},
        )
        for field in FIELDS:
            if event.get(field) is not None:
                task[field] = event[field]
        task["tokens"] += event.get("tokens", 0)
        task["updated"] = event["ts"]
    return tasks


def publish(tracker, events):
    name = next((e["project"] for e in events if "project" in e), tracker.parent.name)
    body = json.dumps({"name": name, "events": events}, ensure_ascii=False)
    draft = tracker / "events.js.tmp"
    draft.write_text(f"window.TRACKER = {body};\n", encoding="utf-8")
    os.replace(draft, tracker / "events.js")


def append(tracker, **fields):
    event = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    event.update({key: value for key, value in fields.items() if value is not None})
    with (tracker / "events.jsonl").open("a", encoding="utf-8") as history:
        history.write(json.dumps(event, ensure_ascii=False) + "\n")
    publish(tracker, read(tracker))
    return event


def tokens(text):
    """Read 1500, 12k or 1.2M as a token count."""
    scale = {"k": 1_000, "m": 1_000_000}.get(text[-1].lower())
    try:
        return round(float(text[:-1]) * scale) if scale else int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a token count: {text}")


def exclude(root):
    """Keep the tracker out of git without touching the shared .gitignore."""
    found = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--git-path", "info/exclude"],
        capture_output=True, text=True,
    )
    if found.returncode != 0:
        return False
    path = Path(found.stdout.strip())
    path = path if path.is_absolute() else root / path
    current = path.read_text(encoding="utf-8") if path.exists() else ""
    if f"{DIR}/" not in current.split():
        path.parent.mkdir(parents=True, exist_ok=True)
        gap = "" if current.endswith("\n") or not current else "\n"
        path.write_text(f"{current}{gap}{DIR}/\n", encoding="utf-8")
    return True


def init(root, name=None):
    tracker = root / DIR
    tracker.mkdir(exist_ok=True)
    shutil.copyfile(PAGE, tracker / "index.html")
    fresh = not (tracker / "events.jsonl").exists()
    if fresh:
        (tracker / "events.jsonl").touch()
        append(tracker, project=name or root.name)
    else:
        publish(tracker, read(tracker))
    return tracker, fresh, exclude(root)


def add(tracker, task, title, parent=None, status="planned", **fields):
    tasks = fold(read(tracker))
    if task in tasks:
        fail(f"task `{task}` already exists; use `set` or `note`")
    if parent and parent not in tasks:
        fail(f"parent `{parent}` does not exist")
    return append(tracker, id=task, title=title, parent=parent, status=status, **fields)


def change(tracker, task, **fields):
    if task not in fold(read(tracker)):
        fail(f"task `{task}` does not exist; use `add`")
    return append(tracker, id=task, **fields)


def show(tracker):
    tasks = fold(read(tracker))
    lines = []

    def walk(parent, depth):
        for task in tasks.values():
            if task["parent"] == parent:
                share = f" {task['progress']}%" if task["progress"] is not None else ""
                lines.append(f"{'  ' * depth}{GLYPH[task['status']]} {task['id']}: {task['title']}{share}")
                walk(task["id"], depth + 1)

    walk(None, 0)
    return "\n".join(lines) or "no tasks yet"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("init", help="create or refresh .tracker in this folder")
    start.add_argument("--name")
    new = commands.add_parser("add", help="add a task; --parent makes it a branch")
    new.add_argument("id")
    new.add_argument("title")
    new.add_argument("--parent")
    new.add_argument("--status", choices=GLYPH, default="planned")
    new.add_argument("--note")
    move = commands.add_parser("set", help="change a task's status")
    move.add_argument("id")
    move.add_argument("status", choices=GLYPH)
    move.add_argument("--note")
    move.add_argument("--progress", type=int, choices=range(0, 101), metavar="0-100")
    tell = commands.add_parser("note", help="add a note or progress to a task")
    tell.add_argument("id")
    tell.add_argument("note")
    tell.add_argument("--progress", type=int, choices=range(0, 101), metavar="0-100")
    for command in (new, move, tell):
        command.add_argument("--desc", help="what the task entails")
        command.add_argument("--agent", help="who is doing it")
        command.add_argument("--model", help="model doing it, e.g. claude-opus or provider:model")
        command.add_argument("--tokens", type=tokens, help="tokens spent since the last report; adds up")
        command.add_argument("--pr", help="pull request that delivered it")
    cap = commands.add_parser("budget", help="set a provider's token budget for the percent used")
    cap.add_argument("provider")
    cap.add_argument("tokens", type=tokens)
    commands.add_parser("show", help="print the task tree")
    args = parser.parse_args()

    here = Path.cwd()
    if args.command == "init":
        tracker, fresh, ignored = init(here, args.name)
        print(f"{'started' if fresh else 'refreshed'} {tracker / 'index.html'}")
        print("ignored through .git/info/exclude" if ignored else "not a git repo, nothing to ignore")
        return
    tracker = find(here)
    extra = {key: getattr(args, key, None) for key in ("desc", "agent", "model", "pr", "tokens")}
    if args.command == "budget":
        append(tracker, budget={"provider": args.provider.lower(), "tokens": args.tokens})
    elif args.command == "add":
        add(tracker, args.id, args.title, args.parent, args.status, note=args.note, **extra)
    elif args.command == "set":
        change(tracker, args.id, status=args.status, note=args.note, progress=args.progress, **extra)
    elif args.command == "note":
        change(tracker, args.id, note=args.note, progress=args.progress, **extra)
    print(show(tracker))


if __name__ == "__main__":
    main()
