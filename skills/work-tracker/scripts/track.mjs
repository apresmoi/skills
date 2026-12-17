#!/usr/bin/env node
// Global work-tracker CLI: append-only events.jsonl per repo, lean folded offline snapshots,
// shared lazy local hub for live multi-repo UI, and durable file-backed click delivery.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DIR,
  FIELDS,
  GLYPH,
  MEDIA_EXT,
  Refused,
  RepoCache,
  WORKTREE_LIMIT,
  appendRawEvent,
  asking,
  atomicWriteJson,
  blockers,
  countWorktrees,
  detectHarness,
  detectAgentName,
  detectThread,
  drainPending,
  ATTEMPT_RESULTS,
  FACT_STATES,
  findTracker,
  hubVersion,
  isBlocked,
  isSnoozed,
  listPending,
  listRepos,
  parseAfter,
  parseBlocker,
  parseUntil,
  pidAlive,
  readJsonSafe,
  readServer,
  recordAction,
  recordAnswers,
  refuse,
  registerRepo,
  serverFile,
  stateDir,
  wakeAt,
  writeOfflineSnapshot,
} from "./store.mjs";
import { fromDepcruise, projectArch, scanRepoArch } from "./arch.mjs";
import { collect } from "./usage.mjs";

export {
  GLYPH,
  asking,
  blockers,
  detectHarness,
  detectThread,
  isBlocked,
  isSnoozed,
  listRepos,
  parseAfter,
  parseBlocker,
  parseUntil,
  wakeAt,
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, "..");
const PAGE = path.join(SKILL_DIR, "assets", "index.html");
const HUB_SCRIPT = path.join(HERE, "hub.mjs");
// The page address people open; any name.localhost reaches this machine with no setup.
const HUB_HOST = "http://tracker.localhost";
const HOOK_SCRIPT = path.join(HERE, "hook.mjs");

export function find(start) {
  const found = findTracker(start);
  if (!found) refuse("no .tracker folder here or above; run `track.mjs init` first");
  return found;
}

export function read(tracker) {
  const lines = fs.readFileSync(path.join(tracker, "events.jsonl"), "utf8").split("\n");
  return lines.filter((line) => line.trim()).map((line) => JSON.parse(line));
}

// Replay the history into the current state of every task and wish, in creation order.
export function fold(events) {
  const tasks = new Map();
  for (const event of events) {
    if (!event.id) continue;
    if (!tasks.has(event.id)) {
      tasks.set(event.id, { id: event.id, title: event.id, parent: null, status: "planned", kind: "task", tokens: 0 });
    }
    const task = tasks.get(event.id);
    if (event.status) {
      delete task.ask;
      delete task.answer;
      if (event.status !== "done" && event.status !== "dropped") delete task.archived;
      if (event.status === "working" || event.status === "done" || event.status === "dropped") {
        delete task.until;
        delete task.after;
        delete task.blocker;
      }
    }
    for (const field of FIELDS) {
      if (event[field] != null) {
        if (field === "until" && event.until === "") delete task.until;
        else if (field === "blocker" && event.blocker === "") delete task.blocker;
        else if (field === "after" && Array.isArray(event.after) && !event.after.length) delete task.after;
        else task[field] = event[field];
      }
    }
    task.tokens += event.tokens ?? 0;
  }
  return tasks;
}

// Agent session tokens, counted since the tracker started using shared state cache.
export function usage(tracker, events = read(tracker), home, env = process.env) {
  try {
    if (!events.length) return null;
    const cacheFile = path.join(stateDir(env), "usage-cache.json");
    return collect(tracker, new Date(events[0].ts), home, { cacheFile, writeFile: false });
  } catch (error) {
    console.error(`track: could not read agent usage (${error.message})`);
    return null;
  }
}

// Copy a local visual capture into .tracker/media/ under a content-hashed name so file:// and hub both load it.
export function stageMedia(tracker, source, cwd = process.cwd()) {
  if (!source) return undefined;
  const clean = source.replaceAll("\\", "/");
  if (clean.startsWith("media/") && !clean.includes("..")) {
    const existing = path.join(tracker, clean);
    if (!fs.existsSync(existing)) refuse(`media file not found: ${source}`);
    return clean;
  }
  const full = path.resolve(cwd, source);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) refuse(`image file not found: ${source}`);
  const ext = path.extname(full).toLowerCase();
  if (!MEDIA_EXT.has(ext)) refuse(`unsupported image type: ${ext || "(none)"}`);
  const bytes = fs.readFileSync(full);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  const stem = path.basename(full, path.extname(full)).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "capture";
  const folder = path.join(tracker, "media");
  fs.mkdirSync(folder, { recursive: true });
  const name = `${hash}-${stem}${ext}`;
  const target = path.join(folder, name);
  if (!fs.existsSync(target)) fs.writeFileSync(target, bytes);
  return `media/${name}`;
}

function append(tracker, fields, env = process.env) {
  appendRawEvent(tracker, fields, env);
  writeOfflineSnapshot(tracker, { env });
}

// Keep the tracker out of git without touching the shared .gitignore.
function exclude(root) {
  let file;
  try {
    file = execFileSync("git", ["-C", root, "rev-parse", "--git-path", "info/exclude"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString().trim();
  } catch {
    return false;
  }
  file = path.resolve(root, file);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (!current.split(/\s+/).includes(`${DIR}/`)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${DIR}/\n`);
  }
  return true;
}

export function init(root, name, env = process.env, aboutText) {
  const tracker = path.join(root, DIR);
  fs.mkdirSync(tracker, { recursive: true });
  fs.copyFileSync(PAGE, path.join(tracker, "index.html"));
  for (const dir of ["icons", "vendor"]) fs.cpSync(path.join(path.dirname(PAGE), dir), path.join(tracker, dir), { recursive: true });
  // Retire legacy per-repo polling artifacts now handled by the shared hub and global state.
  for (const legacy of ["inbox.js", "usage.js", "usage-cache.json"]) {
    fs.rmSync(path.join(tracker, legacy), { force: true });
  }
  const fresh = !fs.existsSync(path.join(tracker, "events.jsonl"));
  if (fresh) {
    fs.writeFileSync(path.join(tracker, "events.jsonl"), "");
    append(tracker, { project: name ?? path.basename(root), about: aboutText }, env);
  } else if (aboutText != null) {
    append(tracker, { about: aboutText }, env);
  } else {
    writeOfflineSnapshot(tracker, { env });
  }
  const reg = registerRepo(tracker, name, env);
  return { tracker, fresh, ignored: exclude(root), slug: reg.slug };
}

export function about(tracker, text, env = process.env) {
  append(tracker, { about: text.trim() }, env);
}

function prepareFields(tracker, fields, tasks) {
  const next = { ...fields };
  if (next.img) next.img = stageMedia(tracker, next.img);
  if (next.until != null) next.until = parseUntil(next.until);
  if (next.after != null) next.after = Array.isArray(next.after) ? next.after : parseAfter(next.after, tasks);
  if (next.blocker != null) next.blocker = parseBlocker(next.blocker);
  return next;
}

export function add(tracker, id, title, fields = {}, env = process.env) {
  const tasks = fold(read(tracker));
  if (tasks.has(id)) refuse(`task \`${id}\` already exists; use \`set\` or \`note\``);
  if (fields.parent && !tasks.has(fields.parent)) refuse(`parent \`${fields.parent}\` does not exist`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, title, kind: "task", status: "planned", ...next }, env);
}

export function change(tracker, id, fields, env = process.env) {
  const tasks = fold(read(tracker));
  if (!tasks.has(id)) refuse(`task \`${id}\` does not exist; use \`add\``);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, ...next }, env);
}

export function wish(tracker, id, title, fields = {}, env = process.env) {
  const tasks = fold(read(tracker));
  if (tasks.has(id)) refuse(`item \`${id}\` already exists`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, title, kind: "wish", status: "idea", ...next }, env);
}

export function promote(tracker, id, fields = {}, env = process.env) {
  const tasks = fold(read(tracker));
  const item = tasks.get(id);
  if (!item) refuse(`wish \`${id}\` does not exist`);
  if (item.kind !== "wish") refuse(`\`${id}\` is already in the work tree`);
  if (fields.parent && !tasks.has(fields.parent)) refuse(`parent \`${fields.parent}\` does not exist`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, kind: "task", status: next.status ?? "next", ...next }, env);
}

export function prune(tracker, id, fields = {}, env = process.env) {
  const tasks = fold(read(tracker));
  const item = tasks.get(id);
  if (!item) refuse(`wish \`${id}\` does not exist`);
  if (item.kind !== "wish") refuse(`\`${id}\` is a task, not a wish; use \`set ${id} dropped\``);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, status: "pruned", ...next }, env);
}

function readFacts(tracker) {
  const cache = new RepoCache(tracker);
  cache.sync();
  return cache.facts;
}

// Log or update a project fact. Every change is kept as a version with who made it and where.
export function fact(tracker, id, text, fields = {}, env = process.env) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id || "")) refuse(`bad fact id: ${id}`);
  const known = readFacts(tracker).get(id);
  if (!known && !text) refuse(`fact \`${id}\` does not exist; give its text to log it`);
  if (fields.state && !FACT_STATES.has(fields.state)) refuse(`unknown fact status: ${fields.state} (use active, challenged or dropped)`);
  const event = {
    fact: id,
    ...(text ? { text } : {}),
    ...(fields.type != null ? { type: fields.type } : {}),
    ...(fields.source ? { source: fields.source } : {}),
    ...(fields.task ? { task: fields.task } : {}),
    ...(fields.state ? { state: fields.state } : (!known ? { state: "active" } : {})),
    ...(fields.reason ? { reason: fields.reason } : {}),
    by: "agent",
    agent: fields.agent || detectAgentName(env) || undefined,
    ...(fields.model ? { model: fields.model } : {}),
  };
  if (known && Object.keys(event).every((k) => ["fact", "by", "agent", "model"].includes(k))) refuse("nothing to change");
  append(tracker, event, env);
  return event;
}

export function showFacts(tracker, type = null) {
  const facts = [...readFacts(tracker).values()].filter((f) => f.state !== "dropped" && (!type || f.type === type));
  if (!facts.length) return "no facts yet";
  const groups = new Map();
  for (const f of facts) {
    const k = f.type || "general";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const lines = [];
  for (const [k, list] of groups) {
    lines.push(`${k}:`);
    for (const f of list) lines.push(`  ${f.state === "challenged" ? "?" : "-"} ${f.id}: ${f.text}${f.state === "challenged" ? ` (challenged: ${f.reason})` : ""}`);
  }
  return lines.join("\n");
}

// Record what was tried on a task and how it went. Nothing is erased; --fixes adds a correction.
export function tried(tracker, task, text, fields = {}, env = process.env) {
  const cache = new RepoCache(tracker);
  cache.sync();
  if (!cache.tasks.has(task)) refuse(`task \`${task}\` does not exist`);
  if (!text) refuse("say what was tried");
  if (!ATTEMPT_RESULTS.has(fields.result)) refuse("give --result worked, failed or mixed");
  if (fields.fixes && !cache.attempts.has(fields.fixes)) refuse(`attempt \`${fields.fixes}\` does not exist`);
  let n = 1;
  while (cache.attempts.has(`${task}.${n}`)) n++;
  const event = {
    attempt: `${task}.${n}`, task, text, result: fields.result,
    ...(fields.lesson ? { lesson: fields.lesson } : {}),
    ...(fields.source ? { source: fields.source } : {}),
    ...(fields.fixes ? { fixes: fields.fixes } : {}),
    by: "agent",
    agent: fields.agent || detectAgentName(env) || undefined,
    ...(fields.model ? { model: fields.model } : {}),
  };
  append(tracker, event, env);
  return event;
}

// Save an orchestrator's graph so the owner can see how its agents' work flows. The tracker only
// watches: orchestrators write and move on, they never read from it or wait on it.
export function workflow(tracker, id, graph, env = process.env) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id || "")) refuse(`bad workflow id: ${id}`);
  const steps = Array.isArray(graph?.steps) ? graph.steps : [];
  if (!steps.length) refuse("a workflow needs steps: [{ id, title, does, persona?, model? }]");
  const ids = new Set();
  for (const s of steps) {
    if (!s?.id || ids.has(s.id)) refuse(`each step needs a unique id (${s?.id ?? "missing"})`);
    ids.add(s.id);
  }
  const edges = (Array.isArray(graph.edges) ? graph.edges : []).map((e) => {
    if (!ids.has(e?.from) || !ids.has(e?.to)) refuse(`edge ${e?.from} -> ${e?.to} names an unknown step`);
    return { from: e.from, to: e.to, ...(e.when ? { when: String(e.when) } : {}) };
  });
  const event = {
    workflow: id,
    title: graph.title || id,
    ...(graph.desc ? { desc: String(graph.desc) } : {}),
    steps: steps.map((s) => ({
      id: String(s.id), title: String(s.title || s.id),
      ...(s.does ? { does: String(s.does) } : {}),
      ...(s.persona ? { persona: String(s.persona) } : {}),
      ...(s.model ? { model: String(s.model) } : {}),
    })),
    edges,
    agent: detectAgentName(env) || undefined,
  };
  append(tracker, event, env);
  return event;
}

export function showWorkflows(tracker) {
  const cache = new RepoCache(tracker);
  cache.sync();
  const flows = [...cache.workflows.values()];
  if (!flows.length) return "no workflows yet";
  return flows.map((f) => [`${f.id}: ${f.title}`,
    ...f.steps.map((s) => `  ${s.id}: ${s.title}${s.persona ? ` (${s.persona})` : ""}`)].join("\n")).join("\n");
}

const STOP_WORDS = new Set("the and for with that this from into when then than not but are was were has have had our their its out use using via all any can".split(" "));
const words = (text) => new Set(String(text || "").toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []);

// Find past attempts, facts and decisions that matter for a plan, most useful first.
export function recall(tracker, query, { task = null, limit = 8, min = 2 } = {}) {
  const cache = new RepoCache(tracker);
  cache.sync();
  const near = new Set(task ? [task, cache.tasks.get(task)?.parent].filter(Boolean) : []);
  const want = words(query);
  const score = (text, linked) => {
    let s = 0;
    for (const w of words(text)) if (want.has(w)) s++;
    return s + (linked && near.has(linked) ? 3 : 0);
  };
  const hits = [];
  for (const a of cache.attempts.values()) {
    if (a.fixedBy) continue;
    const s = score(`${a.text} ${a.lesson || ""} ${cache.tasks.get(a.task)?.title || ""}`, a.task);
    if (s >= min) hits.push({ s: s + (a.result === "worked" ? 0 : 1), line: `${a.result === "failed" ? "WARNING, failed before" : `tried (${a.result})`}: ${a.text}${a.lesson ? ` -> lesson: ${a.lesson}` : ""} [${a.id}]` });
  }
  for (const f of cache.facts.values()) {
    if (f.state === "dropped") continue;
    const s = score(`${f.text} ${f.type}`, f.task);
    if (s >= min) hits.push({ s: s + (f.type === "decision" ? 1 : 0), line: `${f.type === "decision" ? "owner decided" : "fact"}${f.state === "challenged" ? " (challenged)" : ""}: ${f.text} [${f.id}]` });
  }
  return hits.sort((x, y) => y.s - x.s).slice(0, limit).map((h) => h.line);
}

function recallFor(tracker, id) {
  const task = fold(read(tracker)).get(id);
  if (!task || task.status !== "working") return "";
  const lines = recall(tracker, `${task.title} ${task.desc || ""} ${task.note || ""}`, { task: id, limit: 5 });
  return lines.length ? `\nBefore you start, the tracker remembers:\n${lines.map((l) => `- ${l}`).join("\n")}` : "";
}

// Move finished work off the Work tab into History. A task archives only when it and every branch under it are done or dropped.
export function archive(tracker, id, fields = {}, env = process.env) {
  const tasks = fold(read(tracker));
  const kids = new Map();
  for (const task of tasks.values()) {
    if (task.kind === "wish" || !task.parent) continue;
    if (!kids.has(task.parent)) kids.set(task.parent, []);
    kids.get(task.parent).push(task);
  }
  const settled = (task) => (task.status === "done" || task.status === "dropped") && (kids.get(task.id) ?? []).every(settled);
  let picked;
  if (id) {
    const task = tasks.get(id);
    if (!task || task.kind === "wish") refuse(`task \`${id}\` does not exist`);
    if (!settled(task)) refuse(`\`${id}\` still has open work; finish or drop it first`);
    picked = task.archived ? [] : [task];
  } else {
    picked = [...tasks.values()].filter((task) => task.kind !== "wish" && !task.archived && settled(task)
      && !(tasks.get(task.parent) && settled(tasks.get(task.parent))));
  }
  for (const task of picked) append(tracker, { id: task.id, archived: true, ...fields }, env);
  return picked.map((task) => task.id);
}

export function ask(tracker, id, question, options = [], fields = {}, env = process.env) {
  change(tracker, id, { ...fields, status: "waiting", ask: { question, options } }, env);
}

export function answer(tracker, answers, env = process.env) {
  return recordAnswers(tracker, answers, { env }).lines;
}

export function applyAction(tracker, action, env = process.env) {
  return recordAction(tracker, action, { env }).lines;
}

export function pending(tracker, options = {}) {
  return listPending(tracker, options);
}

export function drain(tracker, { env = process.env, thread = detectThread(env), all = false, kinds = null } = {}) {
  return drainPending(tracker, { thread, all, kinds, env });
}

async function probeHub(info) {
  if (!info?.port) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(400) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function stopHub(env = process.env) {
  const info = readServer(env);
  if (!info) return false;
  try {
    await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
      method: "POST",
      headers: { "X-Tracker-Token": info.token, "Content-Type": "application/json" },
      body: JSON.stringify({ token: info.token }),
      signal: AbortSignal.timeout(600),
    });
  } catch {}
  for (let i = 0; i < 25 && pidAlive(info.pid); i++) {
    await new Promise((wait) => setTimeout(wait, 40));
  }
  if (pidAlive(info.pid)) {
    try { process.kill(info.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 15 && pidAlive(info.pid); i++) {
      await new Promise((wait) => setTimeout(wait, 40));
    }
  }
  const latest = readJsonSafe(serverFile(env));
  if (latest && latest.pid === info.pid) {
    try { fs.rmSync(serverFile(env), { force: true }); } catch {}
  }
  return true;
}

// Start the shared lazy local hub on demand, or restart it cleanly if its code version changed.
export async function ensureHub(env = process.env) {
  if (env.WORK_TRACKER_NO_HUB === "1") return null;
  const wantVersion = hubVersion(SKILL_DIR);
  const existing = readServer(env);
  if (existing) {
    const health = await probeHub(existing);
    if (health?.ok && health.version === wantVersion) return existing;
    if (health?.ok) await stopHub(env);
  }

  fs.mkdirSync(stateDir(env), { recursive: true });
  const lockFile = path.join(stateDir(env), ".hub-start.lock");
  let lockFd = null;
  const lockDeadline = Date.now() + 2500;
  while (lockFd === null && Date.now() < lockDeadline) {
    try {
      lockFd = fs.openSync(lockFile, "wx");
    } catch (error) {
      if (error?.code !== "EEXIST") break;
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > 5000) fs.rmSync(lockFile, { force: true });
      } catch {}
      await new Promise((wait) => setTimeout(wait, 40));
    }
  }

  try {
    const raced = readServer(env);
    if (raced) {
      const health = await probeHub(raced);
      if (health?.ok && health.version === wantVersion) return raced;
      if (health?.ok) await stopHub(env);
    }
    const child = spawn(process.execPath, [HUB_SCRIPT], {
      detached: true,
      stdio: "ignore",
      env: { ...env },
    });
    child.unref();
    for (let i = 0; i < 60; i++) {
      await new Promise((wait) => setTimeout(wait, 40));
      const next = readServer(env);
      if (!next) continue;
      const health = await probeHub(next);
      if (health?.ok && health.version === wantVersion) return next;
    }
    return null;
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch {}
      try { fs.rmSync(lockFile, { force: true }); } catch {}
    }
  }
}

// Watch .tracker/events.jsonl directly for durable owner clicks or answers.
// Never opens ephemeral per-agent ports, so multiple agents coexist and survive hub restarts cleanly.
async function waitForQueue(tracker, { kinds = null, thread, all = false, env = process.env } = {}) {
  const effectiveThread = all ? null : (thread !== undefined ? thread : detectThread(env));
  const hub = await ensureHub(env);
  if (hub) writeOfflineSnapshot(tracker, { env });

  const immediate = drainPending(tracker, { thread: effectiveThread, all, kinds, env });
  if (immediate.length) return immediate;

  const file = path.join(tracker, "events.jsonl");
  let lastSize = fs.existsSync(file) ? fs.statSync(file).size : 0;

  return new Promise((resolve) => {
    let done = false;
    let watcher = null;
    let timer = null;

    const cleanup = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      try { watcher?.close(); } catch {}
      process.off("SIGINT", onSignal).off("SIGTERM", onSignal);
    };
    const onSignal = () => { cleanup(); process.exit(130); };
    process.once("SIGINT", onSignal).once("SIGTERM", onSignal);

    const check = () => {
      if (done) return;
      try {
        const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
        if (size === lastSize) return;
        lastSize = size;
      } catch {
        return;
      }
      const lines = drainPending(tracker, { thread: effectiveThread, all, kinds, env });
      if (lines.length) {
        cleanup();
        resolve(lines);
      }
    };

    try {
      watcher = fs.watch(tracker, (_kind, filename) => {
        if (!filename || filename === "events.jsonl") check();
      });
      watcher.on("error", () => {});
    } catch {}
    timer = setInterval(check, 250);
    const what = kinds ? "answers" : "answers or actions";
    console.error(`track: watching ${path.basename(path.dirname(tracker))} for ${what}${hub ? ` (hub :${hub.port})` : ""}`);
  });
}

export async function inbox(tracker, optionsOrPort = {}, extra = {}) {
  const opts = typeof optionsOrPort === "number" ? extra : optionsOrPort;
  const env = opts.env ?? process.env;
  const thread = opts.all ? null : (opts.thread !== undefined ? opts.thread : detectThread(env));
  const store = new RepoCache(tracker);
  store.sync();
  const hasOpen = asking(store.tasks).length > 0;
  const hasQueued = listPending(tracker, { thread, all: Boolean(opts.all), kinds: ["answer"] }).length > 0;
  if (!opts.allowActions && !hasOpen && !hasQueued) refuse("no open questions; use `ask` first");
  return waitForQueue(tracker, { ...opts, kinds: opts.allowActions ? null : ["answer"], env });
}

export async function watch(tracker, optionsOrPort = {}, extra = {}) {
  const opts = typeof optionsOrPort === "number" ? extra : optionsOrPort;
  return waitForQueue(tracker, { ...opts, kinds: null });
}

const HOOK_AGENTS = ["claude", "codex", "grok", "agy"];

function hookPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  return {
    claude: env.WORK_TRACKER_CLAUDE_SETTINGS
      ? path.resolve(env.WORK_TRACKER_CLAUDE_SETTINGS)
      : path.join(home, ".claude", "settings.json"),
    codex: env.WORK_TRACKER_CODEX_HOOKS
      ? path.resolve(env.WORK_TRACKER_CODEX_HOOKS)
      : path.join(home, ".codex", "hooks.json"),
    grok: env.WORK_TRACKER_GROK_HOOKS
      ? path.resolve(env.WORK_TRACKER_GROK_HOOKS)
      : path.join(home, ".grok", "hooks", "work-tracker.json"),
    agy: env.WORK_TRACKER_AGY_HOOKS
      ? path.resolve(env.WORK_TRACKER_AGY_HOOKS)
      : path.join(home, ".gemini", "config", "hooks.json"),
  };
}

function hookScriptPath(env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".agents", "skills", "work-tracker", "scripts", "hook.mjs"),
    path.join(home, ".claude", "skills", "work-tracker", "scripts", "hook.mjs"),
    HOOK_SCRIPT,
  ];
  return candidates.find((p) => fs.existsSync(p)) || HOOK_SCRIPT;
}

function hookCommandFor(agent, env = process.env) {
  const script = hookScriptPath(env);
  if (agent === "codex" || agent === "agy") return `node ${script} --agent ${agent}`;
  // Claude and Grok share the identical command string so Grok deduplicates if both files are loaded.
  return `node ${script}`;
}

function isTrackerHookGroup(entry) {
  const list = Array.isArray(entry?.hooks) ? entry.hooks : [];
  return list.some((h) => typeof h?.command === "string" && h.command.includes("work-tracker/scripts/hook.mjs"));
}

function resolveHookAgents(target) {
  if (!target || target === "all") return [...HOOK_AGENTS];
  const list = String(target).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const a of list) if (!HOOK_AGENTS.includes(a)) refuse(`unknown hook target: ${a} (use ${HOOK_AGENTS.join(", ")}, or all)`);
  return [...new Set(list)];
}

function agyHookFiles(env = process.env) {
  if (env.WORK_TRACKER_AGY_HOOKS) return [path.resolve(env.WORK_TRACKER_AGY_HOOKS)];
  const home = env.HOME || os.homedir();
  const list = [path.join(home, ".gemini", "config", "hooks.json")];
  const t3Base = path.join(home, ".t3", "userdata", "providers", "antigravity");
  if (fs.existsSync(t3Base)) {
    for (const entry of fs.readdirSync(t3Base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cfgDir = path.join(t3Base, entry.name, "config");
      if (fs.existsSync(cfgDir)) list.push(path.join(cfgDir, "hooks.json"));
    }
  }
  return list;
}

function singleHookStatus(agent, env = process.env) {
  const file = hookPaths(env)[agent];
  const command = hookCommandFor(agent, env);
  if (agent === "agy") {
    const files = agyHookFiles(env);
    const events = ["SessionStart", "PreInvocation", "PostToolUse"];
    const allOk = files.every((f) => {
      const cfg = readJsonSafe(f, {});
      const block = cfg?.["work-tracker"];
      return events.every((ev) => Array.isArray(block?.[ev]) && block[ev].length > 0);
    });
    return { agent, file, files, installed: allOk, events: allOk ? events : [], command };
  }
  const cfg = readJsonSafe(file, {});
  const events = agent === "grok" ? ["PostToolUse", "UserPromptSubmit"] : ["UserPromptSubmit", "PostToolUse", "Stop"];
  const active = events.filter((ev) => Array.isArray(cfg?.hooks?.[ev]) && cfg.hooks[ev].some(isTrackerHookGroup));
  return { agent, file, installed: active.length === events.length, events: active, command };
}

export function hooksStatus(env = process.env, target = "all") {
  const targets = resolveHookAgents(target);
  const agents = Object.fromEntries(targets.map((a) => [a, singleHookStatus(a, env)]));
  const claude = agents.claude || singleHookStatus("claude", env);
  return {
    file: claude.file,
    installed: targets.every((a) => agents[a].installed),
    events: claude.events,
    command: claude.command,
    agents,
  };
}

export function installHooks(env = process.env, target = "all") {
  const targets = resolveHookAgents(target);
  const paths = hookPaths(env);
  for (const agent of targets) {
    const file = paths[agent];
    const cmd = hookCommandFor(agent, env);
    if (agent === "agy") {
      for (const agyFile of agyHookFiles(env)) {
        const cfg = readJsonSafe(agyFile, {}) || {};
        cfg["work-tracker"] = {
          SessionStart: [{ type: "command", command: cmd, timeout: 5 }],
          PreInvocation: [{ type: "command", command: cmd, timeout: 5 }],
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 5 }] }],
        };
        atomicWriteJson(agyFile, cfg);
      }
      continue;
    }
    if (agent === "grok") {
      atomicWriteJson(file, {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd, timeout: 5 }] }],
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 5 }] }],
        },
      });
      continue;
    }
    const cfg = readJsonSafe(file, {}) || {};
    if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
    const promptEntry = { hooks: [{ type: "command", command: cmd, ...(agent === "codex" ? { timeout: 5 } : {}) }] };
    const toolEntry = {
      ...(agent === "codex" ? { matcher: "*" } : {}),
      hooks: [{ type: "command", command: cmd, ...(agent === "codex" ? { timeout: 5 } : {}) }],
    };
    const nextPrompt = (Array.isArray(cfg.hooks.UserPromptSubmit) ? cfg.hooks.UserPromptSubmit : []).filter((e) => !isTrackerHookGroup(e));
    nextPrompt.push(promptEntry);
    cfg.hooks.UserPromptSubmit = nextPrompt;
    const nextTool = (Array.isArray(cfg.hooks.PostToolUse) ? cfg.hooks.PostToolUse : []).filter((e) => !isTrackerHookGroup(e));
    nextTool.push(toolEntry);
    cfg.hooks.PostToolUse = nextTool;
    // End of turn: flags working tasks the agent left without a report. It never blocks the reply.
    const nextStop = (Array.isArray(cfg.hooks.Stop) ? cfg.hooks.Stop : []).filter((e) => !isTrackerHookGroup(e));
    nextStop.push(promptEntry);
    cfg.hooks.Stop = nextStop;
    atomicWriteJson(file, cfg);
  }
  return hooksStatus(env, target);
}

export function uninstallHooks(env = process.env, target = "all") {
  const targets = resolveHookAgents(target);
  const paths = hookPaths(env);
  for (const agent of targets) {
    const file = paths[agent];
    if (!fs.existsSync(file)) continue;
    if (agent === "grok") {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (agent === "agy") {
      for (const agyFile of agyHookFiles(env)) {
        if (!fs.existsSync(agyFile)) continue;
        const cfg = readJsonSafe(agyFile, {}) || {};
        if ("work-tracker" in cfg) {
          delete cfg["work-tracker"];
          atomicWriteJson(agyFile, cfg);
        }
      }
      continue;
    }
    const cfg = readJsonSafe(file, {}) || {};
    if (cfg.hooks && typeof cfg.hooks === "object") {
      for (const ev of Object.keys(cfg.hooks)) {
        if (!Array.isArray(cfg.hooks[ev])) continue;
        cfg.hooks[ev] = cfg.hooks[ev].filter((e) => !isTrackerHookGroup(e));
        if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
      }
      if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
      atomicWriteJson(file, cfg);
    }
  }
  return hooksStatus(env, target);
}

// Open worktrees and this project's warning limit; pass a limit to change it.
export function worktrees(tracker, limit, env = process.env) {
  if (limit != null) {
    if (!/^\d+$/.test(String(limit))) refuse(`worktree limit must be a whole number: ${limit}`);
    append(tracker, { worktreeLimit: Number(limit) }, env);
  }
  const set = read(tracker).findLast((event) => event.worktreeLimit != null);
  return { count: countWorktrees(tracker), limit: set ? set.worktreeLimit : WORKTREE_LIMIT };
}

export function budget(tracker, provider, count, env = process.env) {
  append(tracker, { budget: { provider: provider.toLowerCase(), tokens: count } }, env);
}

// Read 1500, 12k or 1.2M as a token count.
export function tokens(text) {
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text);
  if (!match) refuse(`not a token count: ${text}`);
  return Math.round(Number(match[1]) * ({ k: 1e3, m: 1e6 }[match[2].toLowerCase()] ?? 1));
}

export function show(tracker) {
  const map = fold(read(tracker));
  const items = [...map.values()];
  const tasks = items.filter((each) => each.kind !== "wish");
  const wishes = items.filter((each) => each.kind === "wish" && each.status !== "pruned");
  const lines = [];
  const walk = (parent, depth) => {
    for (const task of tasks.filter((each) => each.parent === parent && !each.archived)) {
      const share = task.progress != null ? ` ${task.progress}%` : "";
      const gates = blockers(task, map).map((g) => (
        g.kind === "until" ? `until ${g.until}` : g.kind === "after" ? `after ${g.ids.join(",")}` : g.label
      ));
      const gateText = gates.length ? ` (${gates.join(", ")})` : "";
      lines.push(`${"  ".repeat(depth)}${GLYPH[task.status]} ${task.id}: ${task.title}${share}${gateText}`);
      walk(task.id, depth + 1);
    }
  };
  walk(null, 0);
  const shelved = tasks.filter((each) => each.archived && !map.get(each.parent)?.archived).length;
  if (shelved) lines.push(`(${shelved} finished in History)`);
  if (wishes.length) {
    lines.push("Wishlist:");
    for (const item of wishes) {
      const tag = item.tag ? ` [${item.tag}]` : "";
      lines.push(`  ✦ ${item.id}: ${item.title}${tag}`);
    }
  }
  return lines.join("\n") || "no tasks yet";
}

const USAGE = `usage:
  track.mjs init [--name NAME] [--about TEXT]  create or refresh .tracker in this folder
  track.mjs about "TEXT"                       set the project description shown on the page
  track.mjs add ID "TITLE" [--parent ID] [--status S] [options]
  track.mjs set ID STATUS [options]            change a task's status
  track.mjs note ID "TEXT" [options]           add a note to a task
  track.mjs ask ID "QUESTION" [--options "A|B"] set the task waiting on the owner's answer
  track.mjs wish ID "TITLE" [--tag T] [options] capture a future idea in the wishlist
  track.mjs promote ID [--status S] [--parent ID] move a wishlist idea into the work tree
  track.mjs prune ID [--note TEXT]             discard a wishlist idea
  track.mjs archive [ID] [--note TEXT]         move finished work to History (no ID: all of it)
  track.mjs fact ID ["TEXT"] [--type T] [--source S] [--status active|challenged|dropped] [--note WHY]
                                               log or update a project fact (every version is kept)
  track.mjs facts [--type T]                   print the live facts by type
  track.mjs tried TASK "WHAT" --result worked|failed|mixed [--lesson L] [--source PROOF] [--fixes ATTEMPT]
                                               record an attempt on a task (never erased)
  track.mjs decide ID "DECISION" [--note WHY] [--task T]  record an owner decision (a fact of type decision)
  track.mjs workflow ID --file graph.json     save an orchestrator's graph once, so the owner can see it (- reads stdin)
  track.mjs workflows                          print the saved workflows
  track.mjs recall "PLAN" [--task T]           past attempts, facts and decisions that matter for a plan
  track.mjs drain [--thread ID] [--all]        claim and print queued clicks/answers exact-once
  track.mjs inbox [--thread ID] [--all]        wait for the owner's answers, print them, exit
  track.mjs watch [--thread ID] [--all]        wait for answers or steering clicks, print, exit
  track.mjs serve [--stop]                     start (or stop) the shared local hub and print URLs
  track.mjs hooks [status|install|uninstall] [--agent claude|codex|grok|agy|all]
  track.mjs budget PROVIDER TOKENS             token budget, for the percent used
  track.mjs worktrees [LIMIT]                  count open worktrees; set the warning limit (default 10)
  track.mjs arch [--level packages|subsystems|files] [--import FILE] [--from-depcruise FILE]
                                               inspect or import architecture graph (.tracker/arch.json)
  track.mjs usage                              recount agent session tokens
  track.mjs show                               print the task tree and wishlist
options: --note TEXT --desc TEXT --agent NAME --model NAME --tokens N --pr URL --progress 0-100 --img FILE --caption TEXT --until DATE --after ID,ID --blocker TEXT --tag TAG
statuses: ${Object.keys(GLYPH).join(" ")}`;

async function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        ["name", "about", "parent", "status", "note", "desc", "agent", "model", "tokens", "pr", "progress", "options", "port", "img", "caption", "until", "after", "blocker", "tag", "thread", "level", "scope", "import", "from-depcruise", "type", "source", "result", "lesson", "fixes", "task", "file"]
          .map((name) => [name, { type: "string" }]),
      ),
      all: { type: "boolean" },
      stop: { type: "boolean" },
    },
  });
  const status = (value) => (value in GLYPH ? value : refuse(`unknown status: ${value}`));
  const extra = {
    note: values.note, desc: values.desc, agent: values.agent, model: values.model, pr: values.pr,
    img: values.img, caption: values.caption, tag: values.tag,
    until: values.until != null ? parseUntil(values.until) : undefined,
    after: values.after,
    blocker: values.blocker != null ? parseBlocker(values.blocker) : undefined,
    tokens: values.tokens && tokens(values.tokens),
    progress: values.progress && Math.min(100, Math.max(0, Number.parseInt(values.progress, 10) || 0)),
  };

  if (command === "hooks") {
    const sub = rest[0] || "status";
    const target = values.agent || "all";
    const printSummary = (st) => {
      for (const info of Object.values(st.agents)) {
        console.log(`${info.agent.padEnd(7)} ${info.installed ? "installed    " : "not installed"} ${info.file}`);
      }
    };
    if (sub === "install") {
      printSummary(installHooks(process.env, target));
      return;
    }
    if (sub === "uninstall") {
      printSummary(uninstallHooks(process.env, target));
      return;
    }
    if (sub === "status") {
      printSummary(hooksStatus(process.env, target));
      return;
    }
    refuse(USAGE);
  }

  if (command === "serve") {
    if (values.stop) {
      const stopped = await stopHub();
      console.log(stopped ? "hub stopped" : "hub was not running");
      return;
    }
    const hub = await ensureHub();
    if (!hub) refuse("could not start local hub");
    const found = findTracker(process.cwd());
    if (found) {
      const { reg } = writeOfflineSnapshot(found);
      console.log(`repo:     ${HUB_HOST}:${hub.port}/?repo=${encodeURIComponent(reg.slug)}`);
    }
    console.log(`overview: ${HUB_HOST}:${hub.port}/`);
    return;
  }

  if (command === "init") {
    const hub = await ensureHub();
    const { tracker, fresh, ignored, slug } = init(process.cwd(), values.name, process.env, values.about);
    console.log(`${fresh ? "started" : "refreshed"} ${path.join(tracker, "index.html")}`);
    if (hub) console.log(`live hub: ${HUB_HOST}:${hub.port}/?repo=${encodeURIComponent(slug)}`);
    console.log(ignored ? "ignored through .git/info/exclude" : "not a git repo, nothing to ignore");
    return;
  }

  const tracker = find(process.cwd());
  if (command === "arch") {
    const depFile = values["from-depcruise"];
    const impFile = values.import;
    if (depFile) {
      const raw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), depFile), "utf8"));
      const converted = fromDepcruise(raw);
      atomicWriteJson(path.join(tracker, "arch.json"), converted);
      console.log(`imported ${converted.files.length} modules and ${converted.edges.length} edges from dependency-cruiser into .tracker/arch.json`);
      return;
    }
    if (impFile) {
      const raw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), impFile), "utf8"));
      atomicWriteJson(path.join(tracker, "arch.json"), { generatedAt: new Date().toISOString(), ...raw });
      console.log("imported architecture config into .tracker/arch.json");
      return;
    }
    const scan = scanRepoArch(tracker);
    const view = projectArch(scan, { level: values.level || "subsystems", scope: values.scope || "" });
    const langs = view.languages.slice(0, 4).map((l) => `${l.lang} ${l.loc}`).join(", ");
    console.log(`${view.totalFiles} files, ${view.totalLoc} LOC, ${view.totalEdges} internal imports (${langs || "no code"})`);
    console.log(`${view.nodes.length} ${view.level}, ${view.edges.length} links, ${view.cycles.length} loops (${view.fileCyclesCount} file loops), ${view.violations.length} rule warnings, ${view.worktrees.length} worktree(s)`);
    for (const c of view.cycles) console.log(`  loop: ${c.join(" -> ")} -> ${c[0]}`);
    for (const v of view.violations.slice(0, 8)) console.log(`  rule [${v.rule}]: ${v.from} -> ${v.to}`);
    return;
  }
  if (command === "drain" && !rest.length) {
    for (const line of drain(tracker, { thread: values.thread, all: Boolean(values.all) })) console.log(line);
    return;
  }
  if (command === "inbox" && !rest.length) {
    for (const line of await inbox(tracker, { thread: values.thread, all: Boolean(values.all) })) console.log(line);
    return;
  }
  if (command === "watch" && !rest.length) {
    for (const line of await watch(tracker, { thread: values.thread, all: Boolean(values.all) })) console.log(line);
    return;
  }

  let mutated = true;
  if (command === "about" && rest.length === 1) {
    about(tracker, rest[0]);
  } else if (command === "add" && rest.length === 2) {
    add(tracker, rest[0], rest[1], { ...extra, parent: values.parent, status: status(values.status ?? "planned") });
  } else if (command === "set" && rest.length === 2) {
    change(tracker, rest[0], { ...extra, status: status(rest[1]) });
  } else if (command === "note" && rest.length === 2) {
    change(tracker, rest[0], { ...extra, note: rest[1] });
  } else if (command === "ask" && rest.length === 2) {
    const options = (values.options ?? "").split("|").map((option) => option.trim()).filter(Boolean);
    ask(tracker, rest[0], rest[1], options, extra);
  } else if (command === "wish" && rest.length === 2) {
    wish(tracker, rest[0], rest[1], extra);
  } else if (command === "promote" && rest.length === 1) {
    promote(tracker, rest[0], { ...extra, parent: values.parent, status: values.status ? status(values.status) : "next" });
  } else if (command === "prune" && rest.length === 1) {
    prune(tracker, rest[0], extra);
  } else if (command === "archive" && rest.length <= 1) {
    const ids = archive(tracker, rest[0], extra);
    console.log(ids.length ? `archived: ${ids.join(", ")}` : "nothing to archive");
  } else if (command === "worktrees" && rest.length <= 1) {
    const info = worktrees(tracker, rest[0]);
    console.log(`${info.count} open worktrees (warning above ${info.limit})${info.count > info.limit ? ": clean up finished ones" : ""}`);
    if (!rest.length) return;
  } else if (command === "budget" && rest.length === 2) {
    budget(tracker, rest[0], tokens(rest[1]));
  } else if (command === "usage") {
    const rows = usage(tracker)?.rows ?? [];
    const sum = (kind) => rows.filter((row) => row.kind === kind).reduce((all, row) => all + row.input + row.output, 0);
    console.log(`agent sessions: ${rows.length} rows, main ${sum("main")} tokens, subagents ${sum("subagent")} tokens (cached reads not included)`);
    return;
  } else if (command === "fact" && (rest.length === 1 || rest.length === 2)) {
    fact(tracker, rest[0], rest[1], {
      type: values.type, source: values.source, state: values.status, reason: values.note,
      task: values.task, agent: values.agent, model: values.model,
    });
    await ensureHub();
    console.log(showFacts(tracker));
    return;
  } else if (command === "decide" && rest.length === 2) {
    fact(tracker, rest[0], rest[1], { type: "decision", source: "owner", reason: values.note, task: values.task, model: values.model });
    await ensureHub();
    console.log(showFacts(tracker, "decision"));
    return;
  } else if (command === "tried" && rest.length === 2) {
    const event = tried(tracker, rest[0], rest[1], {
      result: values.result, lesson: values.lesson, source: values.source, fixes: values.fixes,
      agent: values.agent, model: values.model,
    });
    await ensureHub();
    console.log(`recorded ${event.attempt}: ${event.result}`);
    return;
  } else if (command === "workflow" && rest.length === 1) {
    if (!values.file) refuse("give --file graph.json (or - for stdin)");
    let graph;
    try { graph = JSON.parse(fs.readFileSync(values.file === "-" ? 0 : values.file, "utf8")); } catch (error) { refuse(`cannot read the graph: ${error.message}`); }
    workflow(tracker, rest[0], graph);
    await ensureHub();
    console.log(showWorkflows(tracker));
    return;
  } else if (command === "workflows" && !rest.length) {
    console.log(showWorkflows(tracker));
    return;
  } else if (command === "recall" && rest.length === 1) {
    const lines = recall(tracker, rest[0], { task: values.task });
    console.log(lines.length ? lines.map((l) => `- ${l}`).join("\n") : "nothing on record for that");
    return;
  } else if (command === "facts" && !rest.length) {
    console.log(showFacts(tracker, values.type));
    return;
  } else if (command === "show") {
    mutated = false;
  } else {
    refuse(USAGE);
  }

  if (mutated) {
    const hadHub = Boolean(readServer());
    const hub = await ensureHub();
    if (hub && !hadHub) writeOfflineSnapshot(tracker);
  }
  console.log(show(tracker));
  // Recall before work: starting a task prints what the tracker already knows about it.
  if ((command === "add" || command === "set") && rest[0]) {
    const memory = recallFor(tracker, rest[0]);
    if (memory) console.log(memory);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (!(error instanceof Refused) && error.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") throw error;
    console.error(`track: ${error.message}`);
    process.exit(1);
  });
}
