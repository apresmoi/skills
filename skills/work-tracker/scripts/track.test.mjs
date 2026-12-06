import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { add, change, fold, init, read, tokens } from "./track.mjs";

let root;
let tracker;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-"));
  execFileSync("git", ["init", "-q", root]);
  tracker = init(root, "demo").tracker;
});

test("init is ignored once and keeps the history", () => {
  add(tracker, "a", "First");
  const again = init(root);
  const exclude = fs.readFileSync(path.join(root, ".git/info/exclude"), "utf8");
  assert.equal(again.ignored, true);
  assert.equal(again.fresh, false);
  assert.equal(exclude.split(/\s+/).filter((line) => line === ".tracker/").length, 1);
  assert.ok(fold(read(tracker)).has("a"));
});

test("history only grows and the state is its replay", () => {
  add(tracker, "a", "First", { status: "working" });
  add(tracker, "b", "Branch", { parent: "a" });
  change(tracker, "b", { status: "dropped", note: "dead end", agent: "helper", tokens: tokens("1.5k") });
  change(tracker, "b", { tokens: 500 });
  const events = read(tracker);
  const task = fold(events).get("b");
  assert.equal(events.length, 5);
  assert.deepEqual(
    [task.status, task.parent, task.title, task.agent, task.tokens],
    ["dropped", "a", "Branch", "helper", 2000],
  );
  assert.match(fs.readFileSync(path.join(tracker, "events.js"), "utf8"), /"dead end"/);
});

test("bad ids are refused and leave no rows", () => {
  add(tracker, "a", "First");
  assert.throws(() => add(tracker, "a", "Again"));
  assert.throws(() => add(tracker, "c", "Orphan", { parent: "missing" }));
  assert.throws(() => change(tracker, "missing", { status: "done" }));
  assert.equal(read(tracker).length, 2);
});
