import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  fromDepcruise,
  projectArch,
  scanRepoArch,
} from "./arch.mjs";
import { recentAgentActivity } from "./usage.mjs";
import {
  RepoCache,
  countWorktrees,
  readEventsPage,
  registerRepo,
  serverFile,
} from "./store.mjs";
import {
  about,
  add,
  answer,
  applyAction,
  ask,
  asking,
  blockers,
  change,
  detectHarness,
  drain,
  ensureHub,
  find,
  listRepos,
  fold,
  hooksStatus,
  init,
  installHooks,
  isBlocked,
  isSnoozed,
  parseUntil,
  pending,
  promote,
  prune,
  archive,
  worktrees,
  read,
  show,
  stageMedia,
  stopHub,
  tokens,
  uninstallHooks,
  usage,
  wakeAt,
  wish,
  fact,
  showFacts,
} from "./track.mjs";

const TRACK_BIN = new URL("./track.mjs", import.meta.url).pathname;
const HOOK_BIN = new URL("./hook.mjs", import.meta.url).pathname;

const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(T3CODE_|T3_|CODEX_|CLAUDE|CURSOR_|VSCODE_|ANTIGRAVITY_|WORK_TRACKER_)/.test(k)),
);

let stateRoot;
let env;
let root;
let tracker;

beforeEach(() => {
  stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-state-"));
  env = { ...CLEAN_ENV, WORK_TRACKER_STATE_DIR: stateRoot, WORK_TRACKER_NO_HUB: "1" };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-"));
  execFileSync("git", ["init", "-q", root]);
  tracker = init(root, "demo", env).tracker;
});

afterEach(async () => {
  await stopHub({ ...process.env, WORK_TRACKER_STATE_DIR: stateRoot }).catch(() => {});
  fs.rmSync(stateRoot, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test("init is ignored once, keeps history, and cleans legacy files", () => {
  fs.writeFileSync(path.join(tracker, "inbox.js"), "legacy");
  fs.writeFileSync(path.join(tracker, "usage.js"), "legacy");
  add(tracker, "a", "First", {}, env);
  const again = init(root, undefined, env);
  const exclude = fs.readFileSync(path.join(root, ".git/info/exclude"), "utf8");
  assert.equal(again.ignored, true);
  assert.equal(again.fresh, false);
  assert.equal(exclude.split(/\s+/).filter((line) => line === ".tracker/").length, 1);
  assert.ok(fold(read(tracker)).has("a"));
  assert.equal(fs.existsSync(path.join(tracker, "inbox.js")), false);
  assert.equal(fs.existsSync(path.join(tracker, "usage.js")), false);
});

test("history only grows and the state is its replay", () => {
  add(tracker, "a", "First", { status: "working" }, env);
  add(tracker, "b", "Branch", { parent: "a" }, env);
  change(tracker, "b", { status: "dropped", note: "dead end", agent: "helper", tokens: tokens("1.5k") }, env);
  change(tracker, "b", { tokens: 500 }, env);
  const events = read(tracker);
  const task = fold(events).get("b");
  assert.equal(events.length, 5);
  assert.deepEqual(
    [task.status, task.parent, task.title, task.agent, task.tokens],
    ["dropped", "a", "Branch", "helper", 2000],
  );
  const snapJs = fs.readFileSync(path.join(tracker, "events.js"), "utf8");
  assert.match(snapJs, /"mode":"snapshot"/);
  assert.match(snapJs, /"dead end"/);
});

test("bad ids are refused and leave no rows", () => {
  add(tracker, "a", "First", {}, env);
  assert.throws(() => add(tracker, "a", "Again", {}, env));
  assert.throws(() => add(tracker, "c", "Orphan", { parent: "missing" }, env));
  assert.throws(() => change(tracker, "missing", { status: "done" }, env));
  assert.equal(read(tracker).length, 2);
});

test("agent sessions are summed across Claude, Codex, Grok, and Antigravity using global cache without writing usage.js", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  try {
    const real = fs.realpathSync(root);
    const nowIso = new Date().toISOString();

    // 1. Claude Code
    const project = path.join(home, ".claude", "projects", real.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(project, { recursive: true });
    const reply = (id, side, output) => JSON.stringify({
      isSidechain: side,
      timestamp: nowIso,
      message: { id, model: "claude-x", usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: output } },
    });
    fs.writeFileSync(path.join(project, "s1.jsonl"), [reply("m1", false, 1), reply("m1", false, 7), reply("m2", true, 3)].join("\n"));

    // 2. Codex
    const codex = path.join(home, ".codex", "sessions", ...nowIso.slice(0, 10).split("-"));
    fs.mkdirSync(codex, { recursive: true });
    fs.writeFileSync(path.join(codex, "r1.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { cwd: real } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-x" } }),
      JSON.stringify({
        timestamp: "t",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 50, cached_input_tokens: 40, output_tokens: 2 } },
          rate_limits: { primary: { used_percent: 26, window_minutes: 10080 } },
        },
      }),
    ].join("\n"));
    fs.writeFileSync(path.join(codex, "other.jsonl"), JSON.stringify({ type: "session_meta", payload: { cwd: "/elsewhere" } }));

    // 3. Grok
    const grokSess = path.join(home, ".grok", "sessions", encodeURIComponent(real), "gs-1");
    fs.mkdirSync(grokSess, { recursive: true });
    fs.writeFileSync(path.join(grokSess, "usage.json"), JSON.stringify({
      sessionId: "gs-1",
      updatedAt: nowIso,
      session: {
        turnCount: 2,
        modelUsage: {
          "grok-4.7-build": { inputTokens: 200, cachedReadTokens: 120, cacheCreationTokens: 10, outputTokens: 35, turnCount: 2 },
        },
      },
    }));

    // 4. Antigravity (AGY): SQLite summaries DB + main and subagent transcripts
    const agyDir = path.join(home, ".gemini", "antigravity");
    const mainTranscript = path.join(agyDir, "brain", "conv-main", ".system_generated", "logs", "transcript.jsonl");
    const subTranscript = path.join(agyDir, "brain", "conv-sub", ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(mainTranscript), { recursive: true });
    fs.mkdirSync(path.dirname(subTranscript), { recursive: true });
    fs.writeFileSync(mainTranscript, [
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 300, cache_read_tokens: 500, output_tokens: 45, created_at: nowIso }),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 100, cache_read_tokens: 200, output_tokens: 15, created_at: nowIso }),
    ].join("\n"));
    fs.writeFileSync(subTranscript, JSON.stringify({
      type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 80, cache_read_tokens: 50, output_tokens: 20, created_at: nowIso,
    }));
    const dbPath = path.join(agyDir, "conversation_summaries.db");
    const uriJson = JSON.stringify([`file://${real}`]).replaceAll("'", "''");
    const tsSql = nowIso.replace("T", " ").replace("Z", "+00:00");
    execFileSync("sqlite3", [dbPath, [
      "CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT);",
      `INSERT INTO conversation_summaries VALUES ('conv-main', '${uriJson}', '', '${tsSql}');`,
      `INSERT INTO conversation_summaries VALUES ('conv-sub', '${uriJson}', 'conv-main', '${tsSql}');`,
      `INSERT INTO conversation_summaries VALUES ('conv-other', '["file:///elsewhere"]', '', '${tsSql}');`,
    ].join("\n")]);

    const realTracker = path.join(real, ".tracker");
    const found = usage(realTracker, read(realTracker), home, env);
    const pick = (tool, kind) => found.rows.find((row) => row.tool === tool && row.kind === kind);
    assert.deepEqual([pick("claude code", "main").input, pick("claude code", "main").cached, pick("claude code", "main").output], [15, 100, 7]);
    assert.equal(pick("claude code", "subagent").output, 3);
    assert.deepEqual([pick("codex", "main").input, pick("codex", "main").cached, pick("codex", "main").model], [10, 40, "gpt-x"]);
    assert.deepEqual([pick("grok", "main").input, pick("grok", "main").cached, pick("grok", "main").output, pick("grok", "main").model], [90, 120, 35, "grok-4.7-build"]);
    assert.deepEqual([pick("antigravity", "main").input, pick("antigravity", "main").cached, pick("antigravity", "main").output], [400, 700, 60]);
    assert.deepEqual([pick("antigravity", "subagent").input, pick("antigravity", "subagent").cached, pick("antigravity", "subagent").output], [80, 50, 20]);
    assert.equal(found.rows.length, 6);
    assert.equal(found.limits[0].used, 26);
    assert.equal(fs.existsSync(path.join(realTracker, "usage.js")), false);
    assert.equal(fs.existsSync(path.join(stateRoot, "usage-cache.json")), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a question waits for its answer, queues for exact-once drain, and clears on status change", () => {
  add(tracker, "a", "First", { status: "working" }, env);
  add(tracker, "b", "Second", {}, env);
  ask(tracker, "a", "Which way?", ["left", "right"], {}, env);
  ask(tracker, "b", "Anything else?", [], {}, env);
  assert.deepEqual(asking(fold(read(tracker))).map((task) => task.id), ["a", "b"]);
  assert.throws(() => answer(tracker, [{ id: "a", choice: "up" }], env));
  assert.throws(() => answer(tracker, [{ id: "b", text: " " }], env));
  assert.throws(() => answer(tracker, [{ id: "a", choice: "left" }, { id: "missing", text: "x" }], env));
  const before = read(tracker).length;
  assert.deepEqual(answer(tracker, [{ id: "a", choice: "left", text: "slowly" }], env), ["a: Which way? -> left; slowly"]);
  assert.equal(read(tracker).length, before + 1);
  assert.equal(pending(tracker).length, 1);
  assert.deepEqual(drain(tracker, { env }), ["a: Which way? -> left; slowly"]);
  assert.deepEqual(drain(tracker, { env }), []);
  assert.equal(pending(tracker).length, 0);
  let task = fold(read(tracker)).get("a");
  assert.deepEqual([task.status, task.answer], ["waiting", { choice: "left", text: "slowly" }]);
  assert.deepEqual(asking(fold(read(tracker))).map((each) => each.id), ["b"]);
  assert.throws(() => answer(tracker, [{ id: "a", choice: "right" }], env));
  change(tracker, "a", { status: "working" }, env);
  task = fold(read(tracker)).get("a");
  assert.deepEqual([task.ask, task.answer], [undefined, undefined]);
});

test("the inbox refuses to wait when nothing is asked", () => {
  assert.throws(() => execFileSync(process.execPath, [TRACK_BIN, "inbox"], { cwd: root, env, stdio: "pipe" }));
});

test("harness detection infers the editor skin and persists it into events.js", () => {
  assert.equal(detectHarness({ T3CODE_CLI_PATH: "/usr/local/bin/t3" }), "t3-code");
  assert.equal(detectHarness({ CURSOR_TRACE_ID: "abc" }), "cursor");
  assert.equal(detectHarness({ TERM_PROGRAM: "vscode" }), "vscode");
  assert.equal(detectHarness({ CLAUDECODE: "1" }), "claude");
  assert.equal(detectHarness({ CODEX_THREAD_ID: "t1" }), "codex");
  assert.equal(detectHarness({}), null);
  const t3Root = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-t3-"));
  try {
    const { tracker: t3Tracker } = init(t3Root, "t3demo", { ...env, T3CODE_THREAD_ID: "th-1" });
    const js = fs.readFileSync(path.join(t3Tracker, "events.js"), "utf8");
    assert.match(js, /"harness":"t3-code"/);
    init(t3Root, "t3demo", { WORK_TRACKER_STATE_DIR: stateRoot, WORK_TRACKER_NO_HUB: "1" });
    assert.match(fs.readFileSync(path.join(t3Tracker, "events.js"), "utf8"), /"harness":"t3-code"/);
  } finally {
    fs.rmSync(t3Root, { recursive: true, force: true });
  }
});

test("visual captures stage into .tracker/media and fold onto tasks", () => {
  const sample = path.join(root, "proof.svg");
  fs.writeFileSync(sample, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  const rel = stageMedia(tracker, sample, root);
  assert.match(rel, /^media\/[a-f0-9]{8}-proof\.svg$/);
  assert.equal(fs.existsSync(path.join(tracker, rel)), true);
  assert.equal(stageMedia(tracker, rel, root), rel);
  add(tracker, "ui", "UI check", { status: "working", img: sample, caption: "390px view" }, env);
  const task = fold(read(tracker)).get("ui");
  assert.equal(task.img, rel);
  assert.equal(task.caption, "390px view");
  assert.throws(() => stageMedia(tracker, path.join(root, "missing.png"), root));
  const txt = path.join(root, "notes.txt");
  fs.writeFileSync(txt, "not an image");
  assert.throws(() => stageMedia(tracker, txt, root));
});

test("snoozed tasks stay hidden from asking until their wake date passes", () => {
  add(tracker, "pkg", "Wait for delivery", { status: "waiting", until: "2099-05-10", blocker: "delivery" }, env);
  ask(tracker, "pkg", "Did it arrive?", ["Yes", "Not yet"], { until: "2099-05-10", blocker: "delivery" }, env);
  const before = wakeAt("2099-05-09T12:00:00");
  const after = wakeAt("2099-05-10T00:00:01");
  let tasks = fold(read(tracker));
  assert.equal(isSnoozed(tasks.get("pkg"), before), true);
  assert.equal(isBlocked(tasks.get("pkg"), tasks, before), true);
  assert.deepEqual(asking(tasks, before), []);
  assert.equal(isSnoozed(tasks.get("pkg"), after), false);
  assert.equal(isBlocked(tasks.get("pkg"), tasks, after), false);
  assert.deepEqual(asking(tasks, after).map((t) => t.id), ["pkg"]);
  change(tracker, "pkg", { until: "clear", blocker: "clear" }, env);
  tasks = fold(read(tracker));
  assert.equal(tasks.get("pkg").until, undefined);
  assert.equal(tasks.get("pkg").blocker, undefined);
  assert.equal(asking(tasks, before).length, 1);
  change(tracker, "pkg", { status: "working" }, env);
  assert.equal(fold(read(tracker)).get("pkg").until, undefined);
  assert.throws(() => parseUntil("not-a-date"));
});

test("dependency gates unlock automatically once prerequisite tasks are done", () => {
  add(tracker, "build", "Build core", { status: "working" }, env);
  add(tracker, "deploy", "Deploy build", { status: "waiting", after: "build" }, env);
  ask(tracker, "deploy", "Ready to deploy?", ["Yes", "Hold"], { after: "build" }, env);
  let tasks = fold(read(tracker));
  assert.equal(isBlocked(tasks.get("deploy"), tasks), true);
  assert.deepEqual(blockers(tasks.get("deploy"), tasks), [{ kind: "after", ids: ["build"] }]);
  assert.deepEqual(asking(tasks), []);
  change(tracker, "build", { status: "done" }, env);
  tasks = fold(read(tracker));
  assert.equal(isBlocked(tasks.get("deploy"), tasks), false);
  assert.deepEqual(asking(tasks).map((t) => t.id), ["deploy"]);
  assert.throws(() => add(tracker, "bad", "Bad dep", { after: "missing" }, env));
});

test("project about and wishlist ideas stay separate until promoted or pruned", () => {
  about(tracker, "Local thermal printing toolkit.", env);
  assert.match(fs.readFileSync(path.join(tracker, "events.js"), "utf8"), /"about":"Local thermal printing toolkit\."/);
  wish(tracker, "infill", "Honeycomb infill for 3D pen", { tag: "blueprint", desc: "Fill flat pieces with a grid.", model: "gemini-4-neon" }, env);
  wish(tracker, "voice", "Voice command print", { tag: "wild" }, env);
  let tasks = fold(read(tracker));
  assert.equal(tasks.get("infill").kind, "wish");
  assert.equal(tasks.get("infill").status, "idea");
  assert.match(show(tracker), /Wishlist:/);
  assert.match(show(tracker), /✦ infill: Honeycomb infill for 3D pen \[blueprint\]/);
  prune(tracker, "voice", { note: "too noisy" }, env);
  assert.equal(fold(read(tracker)).get("voice").status, "pruned");
  // Discussing a wish from any later session routes untargeted so the active agent picks it up without promoting the wish.
  const discussLines = applyAction(tracker, { type: "discuss", id: "infill", text: "could we do hexagons?" }, env);
  assert.match(discussLines[0], /action discuss infill: Honeycomb infill for 3D pen \(Fill flat pieces with a grid\.\)/);
  assert.match(discussLines[0], /could we do hexagons\?/);
  assert.equal(fold(read(tracker)).get("infill").kind, "wish");
  assert.equal(drain(tracker, { thread: "different-later-thread", env }).length, 1);
  promote(tracker, "infill", { status: "next", note: "picked for next sprint" }, env);
  tasks = fold(read(tracker));
  assert.equal(tasks.get("infill").kind, "task");
  assert.equal(tasks.get("infill").status, "next");
  assert.equal(tasks.get("infill").desc, "Fill flat pieces with a grid.");
  assert.throws(() => promote(tracker, "infill", {}, env));
  assert.throws(() => prune(tracker, "infill", {}, env));
});

test("finished work archives to History only once every branch is closed, and reopening brings it back", () => {
  add(tracker, "ship", "Ship it", { status: "working" }, env);
  add(tracker, "ship-docs", "Docs", { parent: "ship", status: "done" }, env);
  add(tracker, "ship-code", "Code", { parent: "ship", status: "working" }, env);
  add(tracker, "old", "Old idea", { status: "dropped" }, env);
  assert.throws(() => archive(tracker, "ship", {}, env), /open work/);
  assert.deepEqual(archive(tracker, undefined, {}, env), ["ship-docs", "old"]);
  change(tracker, "ship-code", { status: "done" }, env);
  change(tracker, "ship", { status: "done" }, env);
  assert.deepEqual(archive(tracker, undefined, {}, env), ["ship"]);
  assert.deepEqual(archive(tracker, "ship", {}, env), []);
  assert.equal(fold(read(tracker)).get("ship").archived, true);
  change(tracker, "ship", { status: "working" }, env);
  assert.equal(fold(read(tracker)).get("ship").archived, undefined);
});

test("git worktrees share the main checkout tracker and global repo slug", () => {
  const wtDir = path.join(os.tmpdir(), `tracker-wt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  try {
    execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(root, "README.md"), "hello\n");
    execFileSync("git", ["-C", root, "add", "README.md"]);
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "init"]);
    execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "feat", wtDir]);
    const foundFromWorktree = find(wtDir);
    assert.equal(fs.realpathSync(foundFromWorktree), fs.realpathSync(tracker));
    const regMain = registerRepo(tracker, "demo", env);
    const regWt = registerRepo(foundFromWorktree, "demo", env);
    assert.equal(regMain.slug, regWt.slug);
  } finally {
    try { execFileSync("git", ["-C", root, "worktree", "remove", "--force", wtDir]); } catch {}
    fs.rmSync(wtDir, { recursive: true, force: true });
  }
});

test("linked copies of a non-git project register as the one original project", () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-plain-"));
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-copy-"));
  try {
    const main = init(plain, "plain", env);
    fs.symlinkSync(main.tracker, path.join(copy, ".tracker"));
    const regCopy = registerRepo(find(copy), undefined, env);
    assert.equal(regCopy.slug, main.slug);
    assert.equal(regCopy.root, fs.realpathSync(plain));
    assert.equal(listRepos(env).filter((r) => fs.realpathSync(r.tracker) === fs.realpathSync(main.tracker)).length, 1);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test("a stray .tracker folder without an event log never hijacks the project's tracker", () => {
  const sub = path.join(root, "research");
  fs.mkdirSync(path.join(sub, ".tracker", "live-phone"), { recursive: true });
  assert.equal(fs.realpathSync(find(sub)), fs.realpathSync(tracker));
});

test("open worktrees are counted from disk against a per-project limit that defaults to 10", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-home-"));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-plain-"));
  try {
    execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "init"], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    for (const name of ["a", "b"]) execFileSync("git", ["-C", root, "worktree", "add", "-q", "--detach", path.join(home, name)]);
    fs.rmSync(path.join(home, "b"), { recursive: true, force: true });
    assert.deepEqual(worktrees(tracker, undefined, env), { count: 1, limit: 10 });
    assert.deepEqual(worktrees(tracker, "0", env), { count: 1, limit: 0 });
    assert.throws(() => worktrees(tracker, "lots", env));
    const cache = new RepoCache(tracker);
    cache.sync();
    assert.equal(cache.worktreeLimit, 0);

    const main = init(plain, "plain", env);
    const copies = path.join(home, ".t3", "worktrees", path.basename(fs.realpathSync(plain)));
    for (const name of ["t3-one", "t3-two"]) {
      fs.mkdirSync(path.join(copies, name), { recursive: true });
      fs.symlinkSync(main.tracker, path.join(copies, name, ".tracker"));
    }
    fs.mkdirSync(path.join(copies, "unrelated"));
    assert.equal(countWorktrees(main.tracker, home), 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("incremental RepoCache and lean snapshots stay fast and small at 5,000 events", () => {
  const file = path.join(tracker, "events.jsonl");
  const lines = [];
  for (let i = 0; i < 20; i++) {
    lines.push(JSON.stringify({ ts: "2026-12-06T10:00:00Z", id: `t-${i}`, title: `Task ${i}`, kind: "task", status: "working" }));
  }
  for (let i = 0; i < 4980; i++) {
    const id = `t-${i % 20}`;
    lines.push(JSON.stringify({ ts: "2026-12-06T10:05:00Z", id, note: `Step update number ${i} with progress details`, progress: i % 100 }));
  }
  fs.appendFileSync(file, `${lines.join("\n")}\n`);
  const rawBytes = fs.statSync(file).size;
  assert.ok(rawBytes > 400_000, `expected >400KB raw JSONL, got ${rawBytes}`);

  const cache = new RepoCache(tracker, { maxHistory: 100, maxTaskLog: 30 });
  const t0 = performance.now();
  const initialCount = cache.sync();
  const initialMs = performance.now() - t0;
  assert.equal(initialCount, 5001);
  assert.ok(initialMs < 500, `initial 5000-event sync took ${initialMs.toFixed(1)}ms`);

  // Incremental delta sync of 1 appended line must read only appended bytes in <15ms.
  fs.appendFileSync(file, `${JSON.stringify({ ts: "2026-12-06T11:00:00Z", id: "t-0", note: "Fresh delta note" })}\n`);
  const t1 = performance.now();
  const deltaCount = cache.sync();
  const deltaMs = performance.now() - t1;
  assert.equal(deltaCount, 1);
  assert.ok(deltaMs < 15, `incremental sync took ${deltaMs.toFixed(2)}ms (expected <15ms)`);

  const snap = cache.snapshot({ slug: "demo" });
  assert.equal(snap.totalEvents, 5002);
  assert.equal(snap.recentEvents.length, 100);
  assert.equal(snap.historyHasMore, true);
  assert.equal(snap.historyStart, 4902);
  assert.equal(snap.items.length, 20);
  assert.ok(snap.items.every((item) => item.log.length <= 30));
  assert.ok(JSON.stringify(snap).length < rawBytes / 4, "snapshot must be much leaner than raw JSONL");

  // Offline events.js must also stay bounded and lean after a CLI mutation.
  change(tracker, "t-0", { note: "CLI lean check" }, env);
  const offlineBytes = fs.statSync(path.join(tracker, "events.js")).size;
  assert.ok(offlineBytes < 65_000, `offline events.js bloated to ${offlineBytes} bytes`);

  // On-demand pagination fetches older pages cleanly.
  const page = readEventsPage(tracker, { before: snap.historyStart, limit: 50 });
  assert.equal(page.events.length, 50);
  assert.equal(page.start, 4852);
  assert.equal(page.end, 4902);
  assert.equal(page.hasMore, true);
});

test("2-repo hub acceptance pilot: clicks while idle survive hub restart, drain exact-once, watch survives restart", async () => {
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-b-"));
  const hubEnv = {
    ...CLEAN_ENV,
    HOME: stateRoot,
    WORK_TRACKER_STATE_DIR: stateRoot,
    WORK_TRACKER_PORT: "0",
    WORK_TRACKER_IDLE_MS: "30000",
    WORK_TRACKER_NO_DISPATCH: "1",
  };
  try {
    execFileSync("git", ["init", "-q", repoB]);
    const regA = init(root, "Repo Alpha", hubEnv);
    const regB = init(repoB, "Repo Beta", hubEnv);
    add(regA.tracker, "a1", "Alpha work", { status: "working" }, hubEnv);
    add(regB.tracker, "b1", "Beta decision", { status: "working", thread: "thread-b" }, hubEnv);
    ask(regB.tracker, "b1", "Ship Beta?", ["Yes", "Hold"], {}, hubEnv);
    add(regB.tracker, "b2", "Beta background", { status: "working", thread: "thread-b2" }, hubEnv);

    // 1. Start lazy hub and verify both repos appear + local security rules hold.
    const hub1 = await ensureHub(hubEnv);
    assert.ok(hub1?.port && hub1?.token);

    // Root HTML must NEVER emit CORS headers (prevents external sites reading injected token).
    const htmlRes = await fetch(`http://127.0.0.1:${hub1.port}/`, { headers: { Origin: "https://evil.example" } });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("access-control-allow-origin"), null);

    // API rejects bad token and omits CORS for external origins, allows file:// (Origin: null) with valid token.
    const badRes = await fetch(`http://127.0.0.1:${hub1.port}/api/repos`, { headers: { Origin: "https://evil.example" } });
    assert.equal(badRes.status, 403);
    assert.equal(badRes.headers.get("access-control-allow-origin"), null);

    const listRes = await fetch(`http://127.0.0.1:${hub1.port}/api/repos`, {
      headers: { Origin: "null", "X-Tracker-Token": hub1.token },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("access-control-allow-origin"), "*");
    const listBody = await listRes.json();
    assert.equal(listBody.repos.length, 2);
    const summaryB = listBody.repos.find((r) => r.slug === regB.slug);
    assert.equal(summaryB.waiting, 1);

    // 2. Click an answer AND a steering action on Repo B while ALL agents are idle.
    const postAction = (hub, slug, payload) => fetch(`http://127.0.0.1:${hub.port}/api/repo/${encodeURIComponent(slug)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tracker-Token": hub.token },
      body: JSON.stringify(payload),
    });
    assert.equal((await postAction(hub1, regB.slug, { answers: [{ id: "b1", choice: "Yes", text: "now" }] })).status, 200);
    assert.equal((await postAction(hub1, regB.slug, { action: { type: "pause", id: "b2" } })).status, 200);

    // 3. Stop and restart the hub completely; queued clicks must survive intact!
    assert.equal(await stopHub(hubEnv), true);
    const hub2 = await ensureHub(hubEnv);
    assert.ok(hub2 && hub2.pid !== hub1.pid);

    const snapBeforeDrain = await (await fetch(`http://127.0.0.1:${hub2.port}/api/repo/${encodeURIComponent(regB.slug)}`, {
      headers: { "X-Tracker-Token": hub2.token },
    })).json();
    assert.equal(snapBeforeDrain.pending.length, 2);

    // 4. Drain exact-once per thread: thread-b only gets b1, thread-b2 only gets b2, second drain returns [].
    assert.deepEqual(drain(regB.tracker, { thread: "thread-b", env: hubEnv }), ["b1: Ship Beta? -> Yes; now"]);
    assert.deepEqual(drain(regB.tracker, { thread: "thread-b", env: hubEnv }), []);
    assert.deepEqual(drain(regB.tracker, { thread: "thread-b2", env: hubEnv }), ["action pause b2: Beta background"]);
    assert.deepEqual(drain(regB.tracker, { all: true, env: hubEnv }), []);

    const snapAfterDrain = await (await fetch(`http://127.0.0.1:${hub2.port}/api/repo/${encodeURIComponent(regB.slug)}`, {
      headers: { "X-Tracker-Token": hub2.token },
    })).json();
    assert.equal(snapAfterDrain.pending.length, 0);

    // 5. Two parallel `watch` processes survive a hub restart and route clicks per thread without collision.
    const watchA = spawn(process.execPath, [TRACK_BIN, "watch"], { cwd: repoB, env: { ...hubEnv, T3CODE_THREAD_ID: "thread-b" } });
    const watchB = spawn(process.execPath, [TRACK_BIN, "watch"], { cwd: repoB, env: { ...hubEnv, T3CODE_THREAD_ID: "thread-b2" } });
    let outA = "", outB = "";
    watchA.stdout.on("data", (c) => { outA += c; });
    watchB.stdout.on("data", (c) => { outB += c; });
    const exitA = new Promise((r) => watchA.on("exit", r));
    const exitB = new Promise((r) => watchB.on("exit", r));
    await new Promise((r) => setTimeout(r, 250));

    // Restart the hub RIGHT IN THE MIDDLE of both active watches!
    await stopHub(hubEnv);
    const hub3 = await ensureHub(hubEnv);
    assert.ok(hub3 && hub3.pid !== hub2.pid);

    // Click b1 (thread-b) -> only watchA wakes; watchB stays alive!
    assert.equal((await postAction(hub3, regB.slug, { action: { type: "nudge", id: "b1", text: "check edge case" } })).status, 200);
    assert.equal(await exitA, 0);
    assert.equal(outA, "action steer b1: Beta decision -> check edge case\n");
    assert.equal(watchB.exitCode, null);

    // Click b2 (thread-b2) -> watchB wakes and exits cleanly!
    assert.equal((await postAction(hub3, regB.slug, { action: { type: "resume", id: "b2" } })).status, 200);
    assert.equal(await exitB, 0);
    assert.equal(outB, "action resume b2: Beta background\n");
  } finally {
    await stopHub(hubEnv).catch(() => {});
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test("hub dispatches Arch fix, Discuss, and task steer directly to T3 CLI exact-once with double-click dedupe", async () => {
  const fakeT3 = path.join(stateRoot, "fake-t3.mjs");
  const logFile = path.join(stateRoot, "fake-t3-calls.jsonl");
  fs.writeFileSync(fakeT3, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + "\\n");
if (args[0] === "thread" && args[1] === "list") {
  console.log(JSON.stringify([
    { threadId: "t3-active", title: "Main Working Thread", status: "running", settled: false, providerInstanceId: "antigravity", model: "gemini-4-neon", link: "https://app.t3.codes/threads/env1/t3-active" },
    { threadId: "t3-older", title: "Older Thread", status: "completed", settled: false, providerInstanceId: "antigravity", model: "gemini-4-neon", link: "https://app.t3.codes/threads/env1/t3-older" },
  ]));
} else if (args[0] === "thread" && args[1] === "start") {
  if (!args.includes("--provider") || !args.includes("--model")) {
    console.error("Pass modelSelection: the project has no default model.");
    process.exit(1);
  }
  console.log(JSON.stringify({ threadId: "t3-started-1", projectId: "p1" }));
} else if (args[0] === "thread" && args[1] === "send") {
  console.log(JSON.stringify({ threadId: args[3] || "t3-sent" }));
} else {
  process.exit(1);
}
`);
  fs.chmodSync(fakeT3, 0o755);

  const dispEnv = {
    ...CLEAN_ENV,
    HOME: stateRoot,
    WORK_TRACKER_STATE_DIR: stateRoot,
    WORK_TRACKER_PORT: "0",
    WORK_TRACKER_IDLE_MS: "30000",
    WORK_TRACKER_DISPATCH_BIN: fakeT3,
  };
  try {
    const reg = init(root, "Dispatch Repo", dispEnv);
    add(reg.tracker, "t1", "Active task", { status: "working", thread: "t3-existing" }, dispEnv);
    const hub = await ensureHub(dispEnv);
    assert.ok(hub?.port);

    const post = (payload) => fetch(`http://127.0.0.1:${hub.port}/api/repo/${encodeURIComponent(reg.slug)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tracker-Token": hub.token },
      body: JSON.stringify(payload),
    }).then((r) => r.json());

    // 1. Clicking Arch fix routes to the project's existing active T3 thread (NO unwanted new thread!) and acks exact-once.
    const r1 = await post({ action: { type: "arch", mode: "fix", target: "src/core", text: "break cycle" } });
    assert.equal(r1.ok, true);
    assert.equal(r1.dispatched?.mode, "sent");
    assert.equal(r1.dispatched?.threadId, "t3-active");
    assert.equal(r1.dispatched?.title, "Main Working Thread");
    assert.equal(r1.dispatched?.link, "https://app.t3.codes/threads/env1/t3-active");
    assert.deepEqual(drain(reg.tracker, { all: true, env: dispEnv }), [], "dispatched action must already be acked");

    // 2. Rapid duplicate click within 5s is deduplicated (does not send twice).
    const r2 = await post({ action: { type: "arch", mode: "fix", target: "src/core", text: "break cycle" } });
    assert.equal(r2.deduped, true);

    // 3. Steering a task with a known thread sends straight to that T3 thread.
    const r3 = await post({ action: { type: "nudge", id: "t1", text: "check edge case" } });
    assert.equal(r3.dispatched?.mode, "sent");

    // 4. Explicitly asking for a new thread (`targetThread: "__new__"`) calls `t3 thread start` with auto-picked model.
    const r4 = await post({ targetThread: "__new__", action: { type: "arch", mode: "discuss", target: "src/ui", text: "review layout" } });
    assert.equal(r4.dispatched?.mode, "started");
    assert.equal(r4.dispatched?.threadId, "t3-started-1");
    assert.equal(r4.dispatched?.link, "https://app.t3.codes/threads/env1/t3-started-1");

    // 5. Saving to Wishlist does NOT launch or message a T3 thread.
    const r5 = await post({ action: { type: "arch-wish", target: "src/core", title: "Split core", text: "later" } });
    assert.equal(r5.dispatched, null);

    // 6. GET /api/repo/:slug/threads lists active threads cleanly for the UI target picker.
    const tList = await (await fetch(`http://127.0.0.1:${hub.port}/api/repo/${encodeURIComponent(reg.slug)}/threads`, {
      headers: { "X-Tracker-Token": hub.token },
    })).json();
    assert.equal(tList.threads.length, 2);
    assert.equal(tList.active.threadId, "t3-active");

    // 7. "Ask agent about them" sends every item that needs the owner to one thread in one message.
    add(reg.tracker, "t2", "Pick a name", { status: "waiting", ask: "Which name?" }, dispEnv);
    const r7 = await post({ action: { type: "check", ids: ["t1", "t2"] } });
    assert.equal(r7.dispatched?.mode, "sent");
    assert.equal(r7.dispatched?.threadId, "t3-existing");
    assert.deepEqual(drain(reg.tracker, { all: true, env: dispEnv }).filter((l) => /action check/.test(l)), [], "both checks are acked by the one send");
    assert.match((await post({ action: { type: "check", ids: [] } })).error, /nothing to check/);

    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const actionCalls = calls.filter((c) => c.args[1] !== "list");
    assert.equal(actionCalls.length, 4, "expected 4 T3 action calls (3 sends + 1 explicit start, deduped repeat, skipped arch-wish)");
    assert.match(actionCalls[3].args.at(-1), /check t1: Active task \(no update in a while\)[\s\S]*check t2: Pick a name \(asks "Which name\?"\)/);
    assert.equal(actionCalls[0].args[1], "send");
    assert.equal(actionCalls[0].args[3], "t3-active");
    assert.match(actionCalls[0].args.at(-1), /Target: src\/core/);
    assert.equal(actionCalls[1].args[1], "send");
    assert.equal(actionCalls[1].args[3], "t3-existing");
    assert.equal(actionCalls[2].args[1], "start");
    assert.ok(actionCalls[2].args.includes("--provider") && actionCalls[2].args.includes("antigravity"));
    assert.ok(actionCalls[2].args.includes("--model") && actionCalls[2].args.includes("gemini-4-neon"));
    assert.equal(fs.existsSync(path.join(stateRoot, "dispatch.log")), true, "dispatch log should be written");
  } finally {
    await stopHub(dispEnv).catch(() => {});
  }
});

test("hub shuts itself down cleanly when idle with zero open tabs", async () => {
  const idleEnv = {
    ...CLEAN_ENV,
    WORK_TRACKER_STATE_DIR: stateRoot,
    WORK_TRACKER_PORT: "0",
    WORK_TRACKER_IDLE_MS: "250",
  };
  const hub = await ensureHub(idleEnv);
  assert.ok(hub?.pid);
  let dead = false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    try { process.kill(hub.pid, 0); } catch { dead = true; break; }
  }
  assert.equal(dead, true, "hub should auto-shutdown when idle");
  assert.equal(fs.existsSync(serverFile(idleEnv)), false);
});

test("global hooks install cleanly across Claude, Codex, Grok, and AGY and respect each delivery contract", () => {
  const claudeFile = path.join(stateRoot, "claude-settings.json");
  const codexFile = path.join(stateRoot, "codex-hooks.json");
  const grokFile = path.join(stateRoot, "grok-work-tracker.json");
  const agyFile = path.join(stateRoot, "agy-hooks.json");

  fs.writeFileSync(claudeFile, JSON.stringify({ theme: "dark", hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
  fs.writeFileSync(codexFile, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo c" }] }] } }));
  fs.writeFileSync(agyFile, JSON.stringify({ "existing-lint": { PreInvocation: [{ type: "command", command: "echo a" }] } }));

  const hEnv = {
    ...env,
    WORK_TRACKER_CLAUDE_SETTINGS: claudeFile,
    WORK_TRACKER_CODEX_HOOKS: codexFile,
    WORK_TRACKER_GROK_HOOKS: grokFile,
    WORK_TRACKER_AGY_HOOKS: agyFile,
  };

  assert.equal(hooksStatus(hEnv).installed, false);
  const st = installHooks(hEnv);
  assert.equal(st.installed, true);
  assert.deepEqual(Object.keys(st.agents), ["claude", "codex", "grok", "agy"]);
  // Idempotent reinstall should not duplicate.
  installHooks(hEnv);
  assert.equal(JSON.parse(fs.readFileSync(claudeFile, "utf8")).hooks.UserPromptSubmit.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(codexFile, "utf8")).hooks.PostToolUse.length, 2);
  assert.ok(JSON.parse(fs.readFileSync(grokFile, "utf8")).hooks.PostToolUse.length === 1);
  const agyJson = JSON.parse(fs.readFileSync(agyFile, "utf8"));
  assert.ok(agyJson["existing-lint"] && agyJson["work-tracker"].PreInvocation.length === 1);

  assert.equal(uninstallHooks(hEnv).installed, false);
  assert.equal(JSON.parse(fs.readFileSync(claudeFile, "utf8")).hooks.UserPromptSubmit.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(codexFile, "utf8")).hooks.PostToolUse.length, 1);
  assert.equal(fs.existsSync(grokFile), false);
  assert.equal(JSON.parse(fs.readFileSync(agyFile, "utf8"))["work-tracker"], undefined);
  assert.ok(JSON.parse(fs.readFileSync(agyFile, "utf8"))["existing-lint"]);

  const runHook = (args, cwd, input, extraEnv = {}) => execFileSync(process.execPath, [HOOK_BIN, ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    input: JSON.stringify(input),
    encoding: "utf8",
  });

  // Untracked dir: Claude/Codex/Grok stay empty; AGY emits valid empty JSON {}.
  const untracked = fs.mkdtempSync(path.join(os.tmpdir(), "untracked-"));
  try {
    assert.equal(runHook([], untracked, { cwd: untracked, session_id: "s1" }), "");
    assert.deepEqual(JSON.parse(runHook(["--agent", "agy"], untracked, { cwd: untracked, conversationId: "c1", hookEventName: "PreInvocation" })), {});
  } finally {
    fs.rmSync(untracked, { recursive: true, force: true });
  }

  // Claude: plain text exact-once.
  add(tracker, "h1", "Claude task", { status: "working", thread: "s-claude" }, env);
  applyAction(tracker, { type: "pause", id: "h1" }, env);
  assert.match(runHook([], root, { cwd: root, session_id: "s-claude", hook_event_name: "UserPromptSubmit" }), /action pause h1/);
  assert.doesNotMatch(runHook([], root, { cwd: root, session_id: "s-claude", hook_event_name: "UserPromptSubmit" }), /action pause/);

  // Codex: JSON hookSpecificOutput.additionalContext exact-once.
  add(tracker, "h2", "Codex task", { status: "working", thread: "s-codex" }, env);
  applyAction(tracker, { type: "pause", id: "h2" }, env);
  const codexOut = JSON.parse(runHook(["--agent", "codex"], root, { cwd: root, session_id: "s-codex", hook_event_name: "UserPromptSubmit" }));
  assert.match(codexOut.hookSpecificOutput.additionalContext, /action pause h2/);
  assert.doesNotMatch(runHook(["--agent", "codex"], root, { cwd: root, session_id: "s-codex", hook_event_name: "UserPromptSubmit" }), /action pause/);

  // Grok: MUST NOT drain on UserPromptSubmit (stdout discarded by Grok); drains on PostToolUse into JSON additionalContext!
  add(tracker, "h3", "Grok task", { status: "working", thread: "s-grok" }, env);
  applyAction(tracker, { type: "pause", id: "h3" }, env);
  assert.equal(runHook([], root, { cwd: root, session_id: "s-grok", hook_event_name: "UserPromptSubmit" }, { GROK_HOOK_EVENT: "UserPromptSubmit", GROK_SESSION_ID: "s-grok" }), "");
  const grokOut = JSON.parse(runHook([], root, { cwd: root, session_id: "s-grok", hook_event_name: "PostToolUse" }, { GROK_HOOK_EVENT: "PostToolUse", GROK_SESSION_ID: "s-grok" }));
  assert.match(grokOut.hookSpecificOutput.additionalContext, /action pause h3/);
  assert.equal(runHook([], root, { cwd: root, session_id: "s-grok", hook_event_name: "PostToolUse" }, { GROK_HOOK_EVENT: "PostToolUse", GROK_SESSION_ID: "s-grok" }), "");

  // AGY: MUST NOT drain on PostToolUse (emits {}); drains on PreInvocation into injectSteps.systemMessage!
  add(tracker, "h4", "AGY task", { status: "working", thread: "c-agy" }, env);
  applyAction(tracker, { type: "pause", id: "h4" }, env);
  assert.deepEqual(JSON.parse(runHook(["--agent", "agy"], root, { cwd: root, conversationId: "c-agy", hookEventName: "PostToolUse", toolCall: { name: "run_command" } })), {});
  const agyOut = JSON.parse(runHook(["--agent", "agy"], root, { cwd: root, conversationId: "c-agy", hookEventName: "PreInvocation" }));
  assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /action pause h4/);
  assert.deepEqual(JSON.parse(runHook(["--agent", "agy"], root, { cwd: root, conversationId: "c-agy", hookEventName: "PreInvocation" })), {});
});

test("polyglot architecture scanner detects JS/Python/Rust imports, cycles, boundary rules, depcruise JSON, and live agent overlay", async () => {
  // Build a polyglot mini-repo with JS/TS cycle + core->ui boundary violation + Python + Rust imports.
  const write = (rel, content) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write("src/core/engine.ts", 'import { helper } from "./helper.js";\nimport { panel } from "../ui/panel.js";\nexport const engine = helper + panel;\n');
  write("src/core/helper.ts", 'import { engine } from "./engine.js";\nexport const helper = engine;\n');
  write("src/ui/panel.ts", "export const panel = 1;\n");
  write("py/pkg/__init__.py", "from .worker import run\n");
  write("py/pkg/worker.py", "def run():\n    return 1\n");
  write("crates/sim/src/lib.rs", "mod grid;\npub fn step() { grid::tick(); }\n");
  write("crates/sim/src/grid.rs", "pub fn tick() {}\n");

  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const scan = scanRepoArch(tracker, {
    heartbeats: [
      {
        agent: "claude",
        provider: "claude",
        thread: "t1",
        file: path.join(root, "src/core/engine.ts"),
        at: nowIso,
        touches: [
          { file: path.join(root, "src/core/engine.ts"), at: nowIso, kind: "edit", tool: "Edit" },
          { file: path.join(root, "src/core/helper.ts"), at: staleIso, kind: "edit", tool: "Edit" },
        ],
      },
      {
        agent: "agy",
        provider: "gemini",
        thread: "t2",
        file: path.join(root, "src/ui/panel.ts"),
        at: nowIso,
        touches: [{ file: path.join(root, "src/ui/panel.ts"), at: nowIso, kind: "edit", tool: "edit_file" }],
      },
    ],
  });
  assert.equal(scan.totalFiles, 7);
  assert.ok(scan.totalEdges >= 5, `expected >=5 polyglot edges, got ${scan.totalEdges}`);
  assert.equal(scan.fileCycles.length, 1);
  assert.deepEqual([...scan.fileCycles[0]].sort(), ["src/core/engine.ts", "src/core/helper.ts"]);

  const sub = projectArch(scan, { level: "subsystems", windowMin: 15 });
  const coreNode = sub.nodes.find((n) => n.id === "src/core");
  assert.ok(coreNode, "expected src/core subsystem node");
  assert.deepEqual(coreNode.agents, ["claude"]);
  assert.equal(coreNode.shortLabel, "core");
  assert.equal(coreNode.agentEdits, 1, "stale 3h edit should be excluded by 15m window");
  assert.ok(sub.agentZones.some((z) => z.provider === "claude" && z.nodes.includes("src/core") && z.edits === 1));
  assert.ok(sub.agentZones.some((z) => z.provider === "gemini" && z.nodes.includes("src/ui") && z.edits === 1));
  assert.ok(sub.violations.some((v) => v.rule === "core-isolation" && v.from === "src/core" && v.to === "src/ui"));
  assert.ok(sub.tree.length >= 3, "expected hierarchical code tree");
  assert.ok(Array.isArray(coreNode.children) && coreNode.children.length === 2, "module should pack its nested files");
  assert.ok(coreNode.children.some((c) => c.id === "src/core/engine.ts" && c.isFile && c.agents.includes("claude")));
  assert.ok(sub.innerEdges.some(([f, t]) => f === "src/core/engine.ts" && t === "src/core/helper.ts"), "expected internal file link");
  assert.ok(sub.innerEdges.some(([f, t]) => f === "src/core/engine.ts" && t === "src/ui/panel.ts"), "expected cross-module file link");

  // Packages projection packs two nested levels (Packages -> Modules -> Files) for zoomable circle packing.
  const pkgProj = projectArch(scan, { level: "packages", windowMin: 15 });
  const srcPkg = pkgProj.nodes.find((n) => n.id === "src");
  assert.ok(srcPkg && Array.isArray(srcPkg.children) && srcPkg.children.length === 2, "src package should pack core and ui sub-modules");
  const nestedCore = srcPkg.children.find((c) => c.id === "src/core");
  assert.ok(nestedCore && !nestedCore.isFile && nestedCore.children?.some((f) => f.id === "src/core/engine.ts"));
  assert.ok(pkgProj.innerEdges.some(([f, t]) => f === "src/core" && t === "src/ui"), "expected nested sub-module edge");

  // Scoped subsystems drill-down keeps module aggregation when multiple sub-modules exist inside a package.
  const scopedSub = projectArch(scan, { level: "subsystems", scope: "src", windowMin: 60 });
  assert.equal(scopedSub.level, "subsystems");
  assert.deepEqual(scopedSub.nodes.map((n) => n.id).sort(), ["src/core", "src/ui"]);

  // Files projection exposes clusters, node.cluster, and edge.crossCluster for the force-directed constellation.
  const filesProj = projectArch(scan, { level: "files" });
  assert.equal(filesProj.nodes.length, 7);
  assert.ok(filesProj.clusters.length >= 3, "expected >=3 clusters in files projection");
  const engineFile = filesProj.nodes.find((n) => n.id === "src/core/engine.ts");
  assert.equal(engineFile?.cluster, "src/core");
  assert.equal(filesProj.nodes.find((n) => n.id === "py/pkg/__init__.py")?.shortLabel, "pkg/__init__.py");
  const crossEdge = filesProj.edges.find((e) => e.from === "src/core/engine.ts" && e.to === "src/ui/panel.ts");
  const intraEdge = filesProj.edges.find((e) => e.from === "src/core/engine.ts" && e.to === "src/core/helper.ts");
  assert.equal(crossEdge?.crossCluster, true);
  assert.equal(intraEdge?.crossCluster, false);

  // dependency-cruiser JSON adapter
  const converted = fromDepcruise({
    modules: [
      { source: "src/a.js", dependencies: [{ resolved: "src/b.js", rules: [{ name: "no-b", severity: "error", comment: "forbidden" }] }] },
      { source: "src/b.js", dependencies: [{ resolved: "node:fs", coreModule: true }] },
    ],
  });
  assert.equal(converted.edges.length, 1);
  assert.equal(converted.violations.length, 1);
  assert.equal(converted.violations[0].rule, "no-b");

  // Session log activity scanner reads live Claude and Antigravity (Gemini) file edits cleanly.
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-act-home-"));
  try {
    const claudeProj = path.join(fakeHome, ".claude", "projects", fs.realpathSync(root).replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(path.join(claudeProj, "s1.jsonl"), `${JSON.stringify({
      timestamp: nowIso,
      message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "src/core/engine.ts") } }] },
    })}\n`);
    const acts = recentAgentActivity(tracker, { windowMs: 3600_000, home: fakeHome });
    assert.equal(acts.length, 1);
    assert.equal(acts[0].provider, "claude");
    assert.equal(acts[0].touches[0].kind, "edit");
    assert.ok(acts[0].touches[0].file.endsWith("src/core/engine.ts"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }

  // Architecture click actions queue untargeted fixes and arch wishlist items cleanly.
  const fixLines = applyAction(tracker, { type: "arch", mode: "fix", target: "src/core", text: "break cycle engine <-> helper" }, env);
  assert.match(fixLines[0], /action arch-fix: src\/core -> break cycle/);
  const wishLines = applyAction(tracker, { type: "arch-wish", target: "src/core", title: "Decouple core", text: "remove ui import" }, env);
  assert.match(wishLines[0], /action arch-wish/);
  assert.equal(fold(read(tracker)).get("arch-src-core").kind, "wish");
  assert.equal(drain(tracker, { thread: "any-agent", env }).length, 2);
});

test("tracker page script parses cleanly and all skill files contain zero em dashes", () => {
  const skillDir = path.resolve(path.dirname(TRACK_BIN), "..");
  const html = fs.readFileSync(path.join(skillDir, "assets", "index.html"), "utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(script, "expected inline script");
  new Function(script);

  // Behavioral guarantee: tab and Arch preferences survive reloads via URL params and localStorage.
  const store = new Map();
  const extractFn = (name) => {
    const start = script.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    let depth = 0, end = start;
    for (let i = script.indexOf("{", start); i < script.length; i++) {
      if (script[i] === "{") depth++;
      else if (script[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    return script.slice(start, end);
  };
  const runPersistence = (href) => {
    const url = new URL(href);
    let currentHref = url.href;
    const history = { replaceState(_s, _t, next) { currentHref = new URL(String(next), currentHref).href; } };
    const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
    const harness = new Function("location", "history", "localStorage", "URL", "URLSearchParams", `
      const UI_STATE_KEY = "work-tracker-ui-v1";
      const VALID_TABS = new Set(["tree", "map", "arch", "wishlist", "history", "spending"]);
      const VALID_ARCH_SUB = new Set(["graph", "tree", "issues"]);
      const VALID_ARCH_LEVEL = new Set(["packages", "subsystems", "files"]);
      const VALID_ARCH_DIM = new Set(["2d", "3d"]);
      const VALID_ARCH_EDGES = new Set(["all", "heavy", "cross", "loops"]);
      const VALID_ARCH_WIN = new Set([15, 60, 0]);
      const ui = { viewMode: "repo", tab: "eye", archSub: "graph", archLevel: "subsystems", archWindow: 60, archDim: "2d", archEdges: "all", archScope: "" };
      let activeSlug = new URLSearchParams(location.search).get("repo") || null;
      let booted = true;
      let lastSavedUiSig = "";
      ${extractFn("readSavedUi")}
      ${extractFn("restoreUiState")}
      ${extractFn("persistUiState")}
      restoreUiState();
      return { ui, persistUiState, setTab(t) { ui.tab = t; }, setArch(opts) { Object.assign(ui, opts); }, getHref: () => history };
    `);
    const api = harness({ href: currentHref, protocol: url.protocol, search: url.search }, history, localStorage, URL, URLSearchParams);
    return { ...api, getHref: () => currentHref };
  };

  // 1. First load: user switches to Arch (3D, Packages, 15m, scoped) and persists.
  const first = runPersistence("http://127.0.0.1:7777/?repo=printer");
  assert.equal(first.ui.tab, "eye", "a visit lands on what needs you");
  first.setTab("arch");
  first.setArch({ archDim: "3d", archLevel: "packages", archWindow: 15, archSub: "issues", archScope: "packages/app" });
  first.persistUiState();
  assert.match(first.getHref(), /tab=arch/);
  assert.match(first.getHref(), /arch=issues/);
  assert.match(first.getHref(), /scope=packages%2Fapp/);

  // 2. HTTP reload on that URL restores exact tab + Arch view state.
  const reloadedHttp = runPersistence(first.getHref());
  assert.equal(reloadedHttp.ui.tab, "arch");
  assert.equal(reloadedHttp.ui.archSub, "issues");
  assert.equal(reloadedHttp.ui.archDim, "3d");
  assert.equal(reloadedHttp.ui.archLevel, "packages");
  assert.equal(reloadedHttp.ui.archWindow, 15);
  assert.equal(reloadedHttp.ui.archScope, "packages/app");

  // 3. A plain URL lands on Needs you (the owner's choice); the Arch view settings are still remembered.
  const reloadedFile = runPersistence("file:///tmp/demo/.tracker/index.html");
  assert.equal(reloadedFile.ui.tab, "eye");
  assert.equal(reloadedFile.ui.archDim, "3d");

  // 4. Explicit URL ?tab=wishlist overrides saved tab cleanly for independent browser tabs.
  const secondTab = runPersistence("http://127.0.0.1:7777/?repo=printer&tab=wishlist");
  assert.equal(secondTab.ui.tab, "wishlist");

  const files = [
    path.join(skillDir, "SKILL.md"),
    path.join(skillDir, "REFERENCE.md"),
    path.join(skillDir, "assets", "index.html"),
    path.join(skillDir, "scripts", "arch.mjs"),
    path.join(skillDir, "scripts", "store.mjs"),
    path.join(skillDir, "scripts", "hub.mjs"),
    path.join(skillDir, "scripts", "track.mjs"),
    path.join(skillDir, "scripts", "hook.mjs"),
    path.join(skillDir, "scripts", "usage.mjs"),
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes("\u2014"), false, `found em dash in ${path.basename(file)}`);
  }
});

test("hooks record a chat's work by themselves: a task on first change, the reply as note and ask", () => {
  const chat = { ...env, T3CODE_THREAD_ID: "th-chat" };
  const runHook = (input, args = [], runEnv = chat) => execFileSync(process.execPath, [HOOK_BIN, ...args], {
    cwd: root, env: runEnv, input: JSON.stringify({ cwd: root, session_id: "turn1", ...input }), encoding: "utf8",
  });
  const prompt = (text = "go") => runHook({ hook_event_name: "UserPromptSubmit", prompt: text });
  const stop = (extra = {}) => runHook({ hook_event_name: "Stop", ...extra });
  const edit = () => runHook({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "a.js" } });
  const tasks = () => { const c = new RepoCache(tracker); c.sync(); return [...c.tasks.values()].filter((x) => x.thread === "th-chat"); };

  // Talk-only and look-only turns record nothing, and no hook ever answers with a reminder.
  assert.equal(prompt("what is this?"), "");
  runHook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "a.js" } });
  runHook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status && ls | head" } });
  assert.equal(stop({ last_assistant_message: "It is a demo." }), "");
  assert.equal(tasks().length, 0);

  // First change: one chat task titled from the prompt. A message typed mid-turn changes nothing.
  prompt("Fix the **login** button\nit is broken on mobile");
  assert.equal(edit(), "");
  edit();
  assert.equal(prompt("also the footer"), "");
  let [task] = tasks();
  assert.equal(tasks().length, 1);
  assert.equal(task.title, "Fix the login button");
  assert.equal(task.status, "working");
  assert.equal(task.auto, true);

  // The final reply: first line is the note, the closing question (not a board line) is the ask.
  stop({ last_assistant_message: "Fixed the **login** button.\n\n- It was a z-index bug. --> **bug**\n\nShould I push it?\n\n- ⏳ Push the fix" });
  [task] = tasks();
  assert.equal(task.status, "waiting");
  assert.equal(task.note, "Fixed the login button.");
  assert.equal(task.ask.question, "Should I push it?");

  // The next turn wakes the same task; a reply without a question parks it. Claude's transcript works too.
  prompt("yes");
  edit();
  assert.equal(tasks()[0].status, "working");
  const transcript = path.join(root, "t.jsonl");
  fs.writeFileSync(transcript, [
    { type: "assistant", message: { content: [{ type: "text", text: "Pushing now." }] } },
    { type: "user", message: { content: "x" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Pushed to main.\n\n- ✓ Push" }] } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  stop({ transcript_path: transcript });
  [task] = tasks();
  assert.equal(tasks().length, 1);
  assert.equal(task.status, "paused");
  assert.equal(task.note, "Pushed to main.");

  // An agent that names its own task takes over: the chat task is dropped out of sight.
  add(tracker, "login-fix", "Login fix", { status: "working" }, chat);
  const all = new RepoCache(tracker); all.sync();
  assert.equal(all.tasks.get(task.id).status, "dropped");
  assert.equal(all.tasks.get(task.id).archived, true);
});

test("a turn that ends without a report notes and flags its thread's own tasks", async () => {
  const { closeTurn } = await import("./hook.mjs");
  const { isStalled } = await import("./store.mjs");
  const mine = { ...env, T3CODE_THREAD_ID: "th-a" };
  add(tracker, "mine", "My task", { status: "working" }, mine);
  add(tracker, "theirs", "Their task", { status: "working" }, { ...env, T3CODE_THREAD_ID: "th-b" });
  const task = (id) => { const c = new RepoCache(tracker); c.sync(); return c.tasks.get(id); };
  const reply = { last_assistant_message: "Build is running in the background." };

  assert.deepEqual(closeTurn({ work: true, reported: true }, tracker, "th-a", reply, env), [], "a reported turn adds nothing");
  assert.deepEqual(closeTurn({ work: false }, tracker, "th-a", reply, env), [], "a talk-only turn adds nothing");
  assert.deepEqual(closeTurn({ work: true, reported: false }, tracker, "th-a", reply, env), ["mine"], "only this thread's tasks");
  assert.ok(task("mine").idle);
  assert.equal(task("mine").note, "Build is running in the background.");
  assert.equal(task("mine").status, "working", "an agent's own status is never changed");
  assert.equal(isStalled(task("mine")), true);

  change(tracker, "mine", { note: "still running the build" }, mine);
  assert.equal(task("mine").idle, undefined, "any report clears the flag");

  // Another thread's activity must not hide a silent task; its own thread's activity does.
  const now = Date.parse(task("theirs").lastTs) + 30 * 60 * 1000;
  const recent = new Date(now - 60 * 1000).toISOString();
  assert.equal(isStalled(task("theirs"), { beats: [{ thread: "th-a", at: recent }], lastSessMs: now, anyBeatMs: now, now }), true);
  assert.equal(isStalled(task("theirs"), { beats: [{ thread: "th-b", at: recent }], now }), false);
});

test("the hub sends only what changed, hooks skip the log when no click waits, the offline copy is the hub's job", async () => {
  const { pendingFlag, drainPending, writeOfflineSnapshot } = await import("./store.mjs");
  add(tracker, "a", "Task A", { status: "working" }, env);
  add(tracker, "b", "Task B", { status: "working" }, env);
  const cache = new RepoCache(tracker);
  const full = cache.snapshot();
  assert.equal(full.mode, "snapshot");
  change(tracker, "b", { note: "moved on" }, env);
  const delta = cache.snapshot({ since: full.rev, epoch: full.epoch });
  assert.equal(delta.mode, "delta");
  assert.deepEqual(delta.items.map((x) => x.id), ["b"], "only the changed task travels");
  assert.equal(cache.snapshot({ since: full.rev, epoch: "other" }).mode, "snapshot", "another hub life gets everything");

  // No click queued: no flag, so a hook never reads the log. A click raises it; draining clears it.
  fs.rmSync(pendingFlag(tracker), { force: true });
  assert.deepEqual(drainPending(tracker, { env }), []);
  applyAction(tracker, { type: "pause", id: "a" }, env);
  assert.ok(fs.existsSync(pendingFlag(tracker)));
  assert.equal(drainPending(tracker, { env }).length, 1);
  assert.equal(fs.existsSync(pendingFlag(tracker)), false);

  // With a hub running the CLI leaves events.js alone; forced (the hub's timer) it writes.
  assert.equal(writeOfflineSnapshot(tracker, { env, hub: { port: 1, token: "t" } }).skipped, true);
  assert.ok(writeOfflineSnapshot(tracker, { env, hub: { port: 1, token: "t" }, force: true }).snapshot);
});

test("attempts, decisions and recall: an agent starting work hears what failed before", async () => {
  const { tried, recall } = await import("./track.mjs");
  add(tracker, "spp", "Print over Bluetooth SPP on macOS", { status: "planned" }, env);
  const first = tried(tracker, "spp", "Open /dev/cu.PM290 from the terminal", { result: "failed", lesson: "macOS needs the LaunchServices helper app" }, env);
  assert.equal(first.attempt, "spp.1");
  assert.throws(() => tried(tracker, "spp", "x", { result: "maybe" }, env), /worked, failed or mixed/);
  assert.throws(() => tried(tracker, "nope", "x", { result: "failed" }, env), /does not exist/);
  fact(tracker, "spp-helper", "Use the helper app for SPP on macOS", { type: "decision", source: "owner", task: "spp" }, env);

  const lines = recall(tracker, "open the PM290 terminal device on macOS", { task: "spp" });
  assert.match(lines[0], /WARNING, failed before: Open \/dev\/cu\.PM290.*lesson: macOS needs/);
  assert.ok(lines.some((l) => /owner decided: Use the helper app/.test(l)));
  assert.deepEqual(recall(tracker, "unrelated sourdough baking"), []);

  // A correction keeps the original but hides it from recall.
  tried(tracker, "spp", "Open /dev/cu.PM290 after pairing", { result: "worked", fixes: "spp.1" }, env);
  const c = new RepoCache(tracker); c.sync();
  assert.equal(c.attempts.get("spp.1").fixedBy, "spp.2");
  assert.ok(!recall(tracker, "open the PM290 terminal device", { task: "spp" }).some((l) => /WARNING/.test(l)));

  // Starting the task prints the memory, by default.
  const out = execFileSync(process.execPath, [TRACK_BIN, "set", "spp", "working"], { cwd: root, env, encoding: "utf8" });
  assert.match(out, /Before you start, the tracker remembers:/);
});

test("an orchestrator saves its graph once; the latest version is the one shown", async () => {
  const { workflow, showWorkflows } = await import("./track.mjs");
  const graph = {
    title: "Build a feature",
    steps: [{ id: "plan", title: "Plan", does: "Write the plan", persona: "architect" }, { id: "build", title: "Build" }, { id: "review", title: "Review" }],
    edges: [{ from: "plan", to: "build" }, { from: "build", to: "review" }, { from: "review", to: "build", when: "changes asked" }],
  };
  assert.throws(() => workflow(tracker, "f", { steps: [] }, env), /needs steps/);
  assert.throws(() => workflow(tracker, "f", { steps: [{ id: "a" }, { id: "a" }] }, env), /unique id/);
  assert.throws(() => workflow(tracker, "f", { steps: [{ id: "a" }], edges: [{ from: "a", to: "zz" }] }, env), /unknown step/);
  workflow(tracker, "feature", graph, env);
  workflow(tracker, "feature", { ...graph, title: "Build a feature v2" }, env);
  const c = new RepoCache(tracker); c.sync();
  assert.equal(c.workflows.size, 1);
  assert.equal(c.workflows.get("feature").title, "Build a feature v2");
  assert.equal(c.workflows.get("feature").edges[2].when, "changes asked");
  assert.match(showWorkflows(tracker), /feature: Build a feature v2\n  plan: Plan \(architect\)/);
});

test("a growing Claude log is counted from where the last scan stopped, with the same totals", async () => {
  const { claudeSession } = await import("./usage.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
  const file = path.join(dir, "s.jsonl");
  const line = (id, out) => `${JSON.stringify({ timestamp: "2026-12-01T00:00:00Z", message: { id, model: "m", usage: { input_tokens: 1, output_tokens: out } } })}\n`;
  fs.writeFileSync(file, line("a", 1) + line("a", 5) + line("b", 2));
  const first = claudeSession(file, dir);
  fs.appendFileSync(file, line("b", 7) + line("c", 3) + '{"partial');
  const resumed = claudeSession(file, dir, first.state);
  const full = claudeSession(file, dir);
  assert.deepEqual(resumed.rows, full.rows);
  assert.equal(full.rows[0].output, 5 + 7 + 3, "each reply counts once, at its last chunk");
  assert.equal(full.rows[0].turns, 3);
  assert.ok(resumed.state.offset < fs.statSync(file).size, "a half-written last line waits for the next scan");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only shell commands that change things count as work", async () => {
  const { isLookOnly } = await import("./hook.mjs");
  for (const c of ["ls -la", "git log --oneline -3", "git fetch -q && git status -sb | head; git log --oneline origin/main -1", "grep -n x a.js | head", "for p in 1 2; do lsof -i:$p >/dev/null && echo y; done", "curl -s http://127.0.0.1:7777/health"]) {
    assert.equal(isLookOnly({ command: c }), true, c);
  }
  for (const c of ["npm test", "git commit -m x", "echo hi > a.txt", "sed -i '' s/a/b/ f", "rm -rf x", "for f in *; do rm $f; done", "curl -X POST http://x", "curl -o out.bin http://x"]) assert.equal(isLookOnly({ command: c }), false, c);
  assert.equal(isLookOnly({ command: ["bash", "-lc", "cat a"] }), true);
});

test("facts keep every version with who logged them, and a challenge goes back to that agent", () => {
  const agentEnv = { ...env, T3CODE_THREAD_ID: "th-1", CLAUDECODE: "1" };
  fact(tracker, "spp", "SPP runs on RFCOMM channel 1", { type: "hardware", source: "native check", model: "claude-opus" }, agentEnv);
  fact(tracker, "spp", "SPP runs on RFCOMM channel 2", {}, agentEnv);
  assert.throws(() => fact(tracker, "missing", undefined, {}, agentEnv), /does not exist/);
  assert.throws(() => fact(tracker, "spp", undefined, {}, agentEnv), /nothing to change/);

  let f = (() => { const c = new RepoCache(tracker); c.sync(); return c.facts.get("spp"); })();
  assert.equal(f.text, "SPP runs on RFCOMM channel 2");
  assert.equal(f.type, "hardware");
  assert.deepEqual(f.versions.map((v) => [v.thread, v.agent, v.by]), [["th-1", "claude", "agent"], ["th-1", "claude", "agent"]]);
  assert.equal(f.versions[0].model, "claude-opus");

  // The owner challenges it: the fact turns challenged and a queued note goes to the logging thread.
  applyAction(tracker, { type: "fact-challenge", fact: "spp", text: "the phone uses channel 1" }, agentEnv);
  const lines = drain(tracker, { thread: "th-1", env });
  assert.match(lines.join("\n"), /fact-challenge spp: .*channel 1.*track\.mjs fact spp/);

  // The owner restores the first version; owner edits never take the agent's thread.
  const first = f.versions[0];
  applyAction(tracker, { type: "fact-edit", fact: "spp", text: first.text, restore: first.ts }, agentEnv);
  fact(tracker, "spp", undefined, { state: "active", reason: "checked on hardware" }, agentEnv);
  f = (() => { const c = new RepoCache(tracker); c.sync(); return c.facts.get("spp"); })();
  assert.equal(f.text, "SPP runs on RFCOMM channel 1");
  assert.equal(f.state, "active");
  const restored = f.versions.find((v) => v.restore);
  assert.equal(restored.by, "owner");
  assert.equal(restored.thread, undefined);
  assert.match(showFacts(tracker), /hardware:\n  - spp: SPP runs on RFCOMM channel 1/);

  applyAction(tracker, { type: "fact-add", text: "Labels are 48 mm wide", factType: "my-notes" }, env);
  applyAction(tracker, { type: "fact-drop", fact: "spp" }, env);
  assert.doesNotMatch(showFacts(tracker), /spp/);
  assert.match(showFacts(tracker, "my-notes"), /labels-are-48-mm-wide/);
});
