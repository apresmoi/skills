import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { about, add, answer, applyAction, ask, asking, blockers, change, detectHarness, fold, init, isBlocked, isSnoozed, parseUntil, promote, prune, pruneInboxes, read, show, stageMedia, tokens, usage, wakeAt, wish } from "./track.mjs";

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

test("harness detection infers the editor skin and persists it into events.js", () => {
  assert.equal(detectHarness({ T3CODE_CLI_PATH: "/usr/local/bin/t3" }), "t3-code");
  assert.equal(detectHarness({ CURSOR_TRACE_ID: "abc" }), "cursor");
  assert.equal(detectHarness({ TERM_PROGRAM: "vscode" }), "vscode");
  assert.equal(detectHarness({ CLAUDECODE: "1" }), "claude");
  assert.equal(detectHarness({ CODEX_THREAD_ID: "t1" }), "codex");
  assert.equal(detectHarness({}), null);
  const t3Root = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-t3-"));
  const { tracker: t3Tracker } = init(t3Root, "t3demo", { T3CODE_THREAD_ID: "th-1" });
  const js = fs.readFileSync(path.join(t3Tracker, "events.js"), "utf8");
  assert.match(js, /"harness":"t3-code"/);
  // Subsequent publish without harness env vars keeps the previously detected harness.
  init(t3Root, "t3demo", {});
  assert.match(fs.readFileSync(path.join(t3Tracker, "events.js"), "utf8"), /"harness":"t3-code"/);
});

test("visual captures stage into .tracker/media and fold onto tasks", () => {
  const sample = path.join(root, "proof.svg");
  fs.writeFileSync(sample, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  const rel = stageMedia(tracker, sample, root);
  assert.match(rel, /^media\/[a-f0-9]{8}-proof\.svg$/);
  assert.equal(fs.existsSync(path.join(tracker, rel)), true);
  assert.equal(stageMedia(tracker, rel, root), rel);
  add(tracker, "ui", "UI check", { status: "working", img: sample, caption: "390px view" });
  const task = fold(read(tracker)).get("ui");
  assert.equal(task.img, rel);
  assert.equal(task.caption, "390px view");
  assert.throws(() => stageMedia(tracker, path.join(root, "missing.png"), root));
  const txt = path.join(root, "notes.txt");
  fs.writeFileSync(txt, "not an image");
  assert.throws(() => stageMedia(tracker, txt, root));
});

test("tracker page script parses cleanly", () => {
  const html = fs.readFileSync(new URL("../assets/index.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(script, "expected inline script");
  new Function(script);
});

test("snoozed tasks stay hidden from asking until their wake date passes", () => {
  add(tracker, "pkg", "Wait for delivery", { status: "waiting", until: "2099-05-10", blocker: "delivery" });
  ask(tracker, "pkg", "Did it arrive?", ["Yes", "Not yet"], { until: "2099-05-10", blocker: "delivery" });
  const before = wakeAt("2099-05-09T12:00:00");
  const after = wakeAt("2099-05-10T00:00:01");
  let tasks = fold(read(tracker));
  assert.equal(isSnoozed(tasks.get("pkg"), before), true);
  assert.equal(isBlocked(tasks.get("pkg"), tasks, before), true);
  assert.deepEqual(asking(tasks, before), []);
  // Once the wake date arrives, both the date gate and paired blocker clear automatically.
  assert.equal(isSnoozed(tasks.get("pkg"), after), false);
  assert.equal(isBlocked(tasks.get("pkg"), tasks, after), false);
  assert.deepEqual(asking(tasks, after).map((t) => t.id), ["pkg"]);
  change(tracker, "pkg", { until: "clear", blocker: "clear" });
  tasks = fold(read(tracker));
  assert.equal(tasks.get("pkg").until, undefined);
  assert.equal(tasks.get("pkg").blocker, undefined);
  assert.equal(asking(tasks, before).length, 1);
  change(tracker, "pkg", { status: "working" });
  assert.equal(fold(read(tracker)).get("pkg").until, undefined);
  assert.throws(() => parseUntil("not-a-date"));
});

test("dependency gates unlock automatically once prerequisite tasks are done", () => {
  add(tracker, "build", "Build core", { status: "working" });
  add(tracker, "deploy", "Deploy build", { status: "waiting", after: "build" });
  ask(tracker, "deploy", "Ready to deploy?", ["Yes", "Hold"], { after: "build" });
  let tasks = fold(read(tracker));
  assert.equal(isBlocked(tasks.get("deploy"), tasks), true);
  assert.deepEqual(blockers(tasks.get("deploy"), tasks), [{ kind: "after", ids: ["build"] }]);
  assert.deepEqual(asking(tasks), []);
  change(tracker, "build", { status: "done" });
  tasks = fold(read(tracker));
  assert.equal(isBlocked(tasks.get("deploy"), tasks), false);
  assert.deepEqual(asking(tasks).map((t) => t.id), ["deploy"]);
  assert.throws(() => add(tracker, "bad", "Bad dep", { after: "missing" }));
});

test("project about and wishlist ideas stay separate until promoted or pruned", () => {
  about(tracker, "Local thermal printing toolkit.");
  assert.match(fs.readFileSync(path.join(tracker, "events.js"), "utf8"), /"about":"Local thermal printing toolkit\."/);
  wish(tracker, "infill", "Honeycomb infill for 3D pen", { tag: "blueprint", desc: "Fill flat pieces with a grid.", model: "gemini-4-neon" });
  wish(tracker, "voice", "Voice command print", { tag: "wild" });
  let tasks = fold(read(tracker));
  assert.equal(tasks.get("infill").kind, "wish");
  assert.equal(tasks.get("infill").status, "idea");
  assert.match(show(tracker), /Wishlist:/);
  assert.match(show(tracker), /✦ infill: Honeycomb infill for 3D pen \[blueprint\]/);
  prune(tracker, "voice", { note: "too noisy" });
  assert.equal(fold(read(tracker)).get("voice").status, "pruned");
  promote(tracker, "infill", { status: "next", note: "picked for next sprint" });
  tasks = fold(read(tracker));
  assert.equal(tasks.get("infill").kind, "task");
  assert.equal(tasks.get("infill").status, "next");
  assert.equal(tasks.get("infill").desc, "Fill flat pieces with a grid.");
  assert.throws(() => promote(tracker, "infill"));
  assert.throws(() => prune(tracker, "infill"));
});

test("watch accepts one-click steering actions even with zero open questions", async () => {
  add(tracker, "job", "Long task", { status: "working" });
  wish(tracker, "spark", "Cool future idea", { tag: "ux" });
  const child = spawn(process.execPath, [new URL("./track.mjs", import.meta.url).pathname, "watch"], { cwd: root });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const file = path.join(tracker, "inbox.js");
  for (let tries = 0; !fs.existsSync(file) && tries < 100; tries++) await new Promise((wait) => setTimeout(wait, 50));
  const { port, token, actions } = JSON.parse(fs.readFileSync(file, "utf8").replace(/^[^=]*=\s*/, "").replace(/;\s*$/, ""));
  assert.equal(actions, true);
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post({ token: "wrong", action: { type: "pause", id: "job" } })).status, 403);
  assert.equal((await post({ token, action: { type: "nudge", id: "job", text: "   " } })).status, 400);
  assert.equal((await post({ token, action: { type: "promote", id: "spark" } })).status, 200);
  assert.equal(await exited, 0);
  assert.equal(out, "action promote spark: Cool future idea -> next\n");
  assert.equal(fs.existsSync(file), false);
  const tasks = fold(read(tracker));
  assert.equal(tasks.get("spark").kind, "task");
  assert.equal(tasks.get("spark").status, "next");
  assert.deepEqual(applyAction(tracker, { type: "pause", id: "job" }), ["action pause job: Long task"]);
  assert.equal(fold(read(tracker)).get("job").status, "paused");
  assert.deepEqual(applyAction(tracker, { type: "snooze", id: "job", until: "2099-05-10" }), ["action snooze job: Long task -> until 2099-05-10"]);
  assert.deepEqual(applyAction(tracker, { type: "wake", id: "job" }), ["action wake job: Long task"]);
  assert.deepEqual(applyAction(tracker, { type: "nudge", id: "job", text: "check mobile" }), ["action steer job: Long task -> check mobile"]);
  assert.equal(fold(read(tracker)).get("job").note, "Owner: check mobile");
});

test("multiple listeners coexist per thread, answer health checks, and prune dead PIDs", async () => {
  add(tracker, "t1", "Task one", { status: "working" });
  add(tracker, "t2", "Task two", { status: "working" });
  const script = new URL("./track.mjs", import.meta.url).pathname;
  const start = (thread) => spawn(process.execPath, [script, "watch"], { cwd: root, env: { ...process.env, T3CODE_THREAD_ID: thread } });
  const a = start("thread-a");
  const b = start("thread-b");
  let outA = "", outB = "";
  a.stdout.on("data", (chunk) => { outA += chunk; });
  b.stdout.on("data", (chunk) => { outB += chunk; });
  const exitA = new Promise((resolve) => a.on("exit", resolve));
  const exitB = new Promise((resolve) => b.on("exit", resolve));
  const file = path.join(tracker, "inbox.js");
  const readList = () => {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf8").replace(/^[^=]*=\s*/, "").replace(/;\s*$/, "");
    return JSON.parse(raw).listeners ?? [];
  };
  for (let i = 0; readList().length < 2 && i < 100; i++) await new Promise((wait) => setTimeout(wait, 50));
  const both = readList();
  assert.equal(both.length, 2);
  const entryA = both.find((e) => e.thread === "thread-a");
  const entryB = both.find((e) => e.thread === "thread-b");
  assert.ok(entryA && entryB);
  const healthA = await fetch(`http://127.0.0.1:${entryA.port}/`);
  assert.equal(healthA.status, 200);
  assert.equal((await healthA.json()).thread, "thread-a");
  // Trigger only thread-a; thread-b must stay registered and alive.
  const resA = await fetch(`http://127.0.0.1:${entryA.port}/`, {
    method: "POST", body: JSON.stringify({ token: entryA.token, action: { type: "pause", id: "t1" } }),
  });
  assert.equal(resA.status, 200);
  assert.equal(await exitA, 0);
  assert.match(outA, /action pause t1/);
  assert.deepEqual(readList().map((e) => e.thread), ["thread-b"]);
  // Now trigger thread-b; inbox.js should disappear cleanly.
  const resB = await fetch(`http://127.0.0.1:${entryB.port}/`, {
    method: "POST", body: JSON.stringify({ token: entryB.token, action: { type: "pause", id: "t2" } }),
  });
  assert.equal(resB.status, 200);
  assert.equal(await exitB, 0);
  assert.match(outB, /action pause t2/);
  assert.equal(fs.existsSync(file), false);
  // Dead PID entry gets pruned cleanly.
  fs.writeFileSync(file, `window.TRACKER_INBOX = ${JSON.stringify({ port: 9, token: "ghost", listeners: [{ port: 9, token: "ghost", pid: 999999 }] })};\n`);
  assert.deepEqual(pruneInboxes(tracker), []);
  assert.equal(fs.existsSync(file), false);
});
