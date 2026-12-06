import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { add, answer, ask, asking, change, fold, init, read, tokens, usage } from "./track.mjs";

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

test("agent sessions are summed once per reply, split by main and subagent", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  const real = fs.realpathSync(root);
  const project = path.join(home, ".claude", "projects", real.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(project, { recursive: true });
  const reply = (id, side, output) => JSON.stringify({ isSidechain: side, timestamp: new Date().toISOString(),
    message: { id, model: "claude-x", usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: output } } });
  fs.writeFileSync(path.join(project, "s1.jsonl"), [reply("m1", false, 1), reply("m1", false, 7), reply("m2", true, 3)].join("\n"));
  const codex = path.join(home, ".codex", "sessions", ...new Date().toISOString().slice(0, 10).split("-"));
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, "r1.jsonl"), [
    JSON.stringify({ type: "session_meta", payload: { cwd: real } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-x" } }),
    JSON.stringify({ timestamp: "t", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 50, cached_input_tokens: 40, output_tokens: 2 } },
      rate_limits: { primary: { used_percent: 26, window_minutes: 10080 } } } }),
  ].join("\n"));
  fs.writeFileSync(path.join(codex, "other.jsonl"), JSON.stringify({ type: "session_meta", payload: { cwd: "/elsewhere" } }));
  const realTracker = path.join(real, ".tracker");
  const found = usage(realTracker, read(realTracker), home);
  const pick = (tool, kind) => found.rows.find((row) => row.tool === tool && row.kind === kind);
  assert.deepEqual([pick("claude code", "main").input, pick("claude code", "main").cached, pick("claude code", "main").output], [15, 100, 7]);
  assert.equal(pick("claude code", "subagent").output, 3);
  assert.deepEqual([pick("codex", "main").input, pick("codex", "main").cached, pick("codex", "main").model], [10, 40, "gpt-x"]);
  assert.equal(found.rows.length, 3);
  assert.equal(found.limits[0].used, 26);
});

test("a question waits for its answer and ends when the status changes", () => {
  add(tracker, "a", "First", { status: "working" });
  add(tracker, "b", "Second");
  ask(tracker, "a", "Which way?", ["left", "right"]);
  ask(tracker, "b", "Anything else?");
  assert.deepEqual(asking(fold(read(tracker))).map((task) => task.id), ["a", "b"]);
  assert.throws(() => answer(tracker, [{ id: "a", choice: "up" }]));
  assert.throws(() => answer(tracker, [{ id: "b", text: " " }]));
  assert.throws(() => answer(tracker, [{ id: "a", choice: "left" }, { id: "missing", text: "x" }]));
  const before = read(tracker).length;
  assert.deepEqual(answer(tracker, [{ id: "a", choice: "left", text: "slowly" }]), ["a: Which way? -> left; slowly"]);
  assert.equal(read(tracker).length, before + 1);
  let task = fold(read(tracker)).get("a");
  assert.deepEqual([task.status, task.answer], ["waiting", { choice: "left", text: "slowly" }]);
  assert.deepEqual(asking(fold(read(tracker))).map((each) => each.id), ["b"]);
  assert.throws(() => answer(tracker, [{ id: "a", choice: "right" }]));
  change(tracker, "a", { status: "working" });
  task = fold(read(tracker)).get("a");
  assert.deepEqual([task.ask, task.answer], [undefined, undefined]);
});

test("the inbox takes one post with the right token, prints the answers and exits", async () => {
  add(tracker, "a", "First");
  ask(tracker, "a", "Ship it?", ["yes", "no"]);
  const child = spawn(process.execPath, [new URL("./track.mjs", import.meta.url).pathname, "inbox"], { cwd: root });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const file = path.join(tracker, "inbox.js");
  for (let tries = 0; !fs.existsSync(file) && tries < 100; tries++) await new Promise((wait) => setTimeout(wait, 50));
  const { port, token } = JSON.parse(fs.readFileSync(file, "utf8").replace(/^[^=]*=\s*/, "").replace(/;\s*$/, ""));
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(body) });
  const wrong = await post({ token: "nope", answers: [{ id: "a", choice: "yes" }] });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get("access-control-allow-origin"), "*");
  assert.equal((await post({ token, answers: [{ id: "a", choice: "maybe" }] })).status, 400);
  assert.equal((await post({ token, answers: [{ id: "a", choice: "yes", text: "today" }] })).status, 200);
  assert.equal(await exited, 0);
  assert.equal(out, "a: Ship it? -> yes; today\n");
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fold(read(tracker)).get("a").answer, { choice: "yes", text: "today" });
});

test("the inbox refuses to wait when nothing is asked", () => {
  assert.throws(() => execFileSync(process.execPath, [new URL("./track.mjs", import.meta.url).pathname, "inbox"], { cwd: root, stdio: "pipe" }));
});
