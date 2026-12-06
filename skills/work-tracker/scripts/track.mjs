#!/usr/bin/env node
// Work tracker: events.jsonl is the append-only history, events.js feeds the page.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { collect } from "./usage.mjs";

export const GLYPH = {
  planned: "·", next: "→", working: "▶", paused: "⏸",
  waiting: "⏳", stopped: "⏹", dropped: "✗", done: "✓",
};
const FIELDS = [
  "title", "parent", "status", "progress", "note", "desc", "agent", "model",
  "pr", "ask", "answer", "img", "caption", "until", "after", "blocker", "kind", "tag", "thread",
];
const MEDIA_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const DIR = ".tracker";
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "index.html");

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

// Infer which editor or agent harness is driving this shell so the page can match its palette.
export function detectHarness(env = process.env) {
  if (env.T3CODE_CLI_PATH || env.T3CODE_THREAD_ID || env.T3_ACP_MCP_ENDPOINT) return "t3-code";
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT || /^cursor$/i.test(env.TERM_PROGRAM ?? "")) return "cursor";
  if (env.VSCODE_PID || env.VSCODE_IPC_HOOK_CLI || /^vscode$/i.test(env.TERM_PROGRAM ?? "")) return "vscode";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "codex";
  return null;
}

export function detectThread(env = process.env) {
  return env.T3CODE_THREAD_ID || env.CODEX_THREAD_ID || env.CLAUDE_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || null;
}

export function find(start) {
  for (let folder = path.resolve(start); ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, DIR))) return path.join(folder, DIR);
    if (folder === path.dirname(folder)) refuse("no .tracker folder here or above; run `track.mjs init` first");
  }
}

export function read(tracker) {
  const lines = fs.readFileSync(path.join(tracker, "events.jsonl"), "utf8").split("\n");
  return lines.filter((line) => line.trim()).map((line) => JSON.parse(line));
}

export function wakeAt(until) {
  if (!until) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T00:00:00` : until;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function isSnoozed(task, now = Date.now()) {
  const at = wakeAt(task.until);
  return at != null && at > now;
}

export function parseUntil(text) {
  if (text == null) return undefined;
  const trimmed = String(text).trim();
  if (!trimmed || /^(clear|none)$/i.test(trimmed)) return "";
  if (wakeAt(trimmed) == null) refuse(`not a valid date or timestamp for --until: ${text}`);
  return trimmed;
}

export function parseAfter(text, tasks) {
  if (text == null) return undefined;
  const trimmed = String(text).trim();
  if (!trimmed || /^(clear|none)$/i.test(trimmed)) return [];
  const ids = trimmed.split(",").map((each) => each.trim()).filter(Boolean);
  for (const dep of ids) {
    if (!tasks.has(dep)) refuse(`dependency \`${dep}\` does not exist`);
  }
  return [...new Set(ids)];
}

export function parseBlocker(text) {
  if (text == null) return undefined;
  const trimmed = String(text).trim();
  if (!trimmed || /^(clear|none)$/i.test(trimmed)) return "";
  return trimmed;
}

// Active prerequisites holding a task back (date, unfinished dependencies, or named external blocker).
export function blockers(task, tasks, now = Date.now()) {
  if (!task || task.kind === "wish" || task.status === "done" || task.status === "dropped") return [];
  const list = [];
  if (isSnoozed(task, now)) list.push({ kind: "until", until: task.until });
  if (Array.isArray(task.after) && task.after.length) {
    const pending = task.after.filter((id) => tasks.get(id)?.status !== "done");
    if (pending.length) list.push({ kind: "after", ids: pending });
  }
  if (task.blocker) {
    // A blocker paired with a wake date clears once the wake date arrives; a standalone blocker holds until cleared.
    const expiredDate = task.until && !isSnoozed(task, now);
    if (!expiredDate) list.push({ kind: "blocker", label: task.blocker });
  }
  return list;
}

export function isBlocked(task, tasks, now = Date.now()) {
  return blockers(task, tasks, now).length > 0;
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

function readHarness(tracker) {
  const file = path.join(tracker, "events.js");
  if (!fs.existsSync(file)) return null;
  const match = /"harness":"([^"]+)"/.exec(fs.readFileSync(file, "utf8").slice(0, 512));
  return match ? match[1] : null;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

function readInboxes(tracker) {
  const file = path.join(tracker, "inbox.js");
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^[^=]*=\s*/, "").replace(/;\s*$/, "");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed.listeners)
      ? parsed.listeners
      : (parsed.port && parsed.token ? [parsed] : []);
    return list.filter((entry) => entry && entry.port && entry.token && (entry.pid == null || pidAlive(entry.pid)));
  } catch {
    return [];
  }
}

function writeInboxes(tracker, listeners) {
  const file = path.join(tracker, "inbox.js");
  if (!listeners.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  const latest = listeners.at(-1);
  const payload = { port: latest.port, token: latest.token, actions: Boolean(latest.actions), listeners };
  const draft = path.join(tracker, `inbox.js.tmp-${process.pid}`);
  fs.writeFileSync(draft, `window.TRACKER_INBOX = ${JSON.stringify(payload)};\n`);
  fs.renameSync(draft, file);
}

export function pruneInboxes(tracker) {
  const file = path.join(tracker, "inbox.js");
  if (!fs.existsSync(file)) return [];
  const alive = readInboxes(tracker);
  writeInboxes(tracker, alive);
  return alive;
}

function publish(tracker, events, env = process.env) {
  const name = events.find((event) => event.project)?.project ?? path.basename(path.dirname(tracker));
  let about;
  for (const event of events) if (event.about != null) about = event.about;
  const harness = detectHarness(env) ?? readHarness(tracker);
  const draft = path.join(tracker, "events.js.tmp");
  const payload = { name };
  if (about) payload.about = about;
  if (harness) payload.harness = harness;
  payload.events = events;
  fs.writeFileSync(draft, `window.TRACKER = ${JSON.stringify(payload)};\n`);
  fs.renameSync(draft, path.join(tracker, "events.js"));
  pruneInboxes(tracker);
  if (events.length) usage(tracker, events);
}

// Agent session tokens, counted since the tracker started. Never blocks recording an event.
export function usage(tracker, events = read(tracker), home) {
  try {
    return collect(tracker, new Date(events[0].ts), home);
  } catch (error) {
    console.error(`track: could not read agent usage (${error.message})`);
    return null;
  }
}

// Copy a local visual capture into .tracker/media/ under a content-hashed name so file:// pages always load it.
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
  const event = { ts: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  const thread = fields.id && fields.thread === undefined ? detectThread(env) : undefined;
  for (const [key, value] of Object.entries(fields)) if (value != null) event[key] = value;
  if (thread) event.thread = thread;
  fs.appendFileSync(path.join(tracker, "events.jsonl"), `${JSON.stringify(event)}\n`);
  publish(tracker, read(tracker), env);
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
  fs.cpSync(path.join(path.dirname(PAGE), "icons"), path.join(tracker, "icons"), { recursive: true });
  const fresh = !fs.existsSync(path.join(tracker, "events.jsonl"));
  if (fresh) {
    fs.writeFileSync(path.join(tracker, "events.jsonl"), "");
    append(tracker, { project: name ?? path.basename(root), about: aboutText }, env);
  } else {
    if (aboutText != null) append(tracker, { about: aboutText }, env);
    else publish(tracker, read(tracker), env);
  }
  return { tracker, fresh, ignored: exclude(root) };
}

export function about(tracker, text) {
  append(tracker, { about: text.trim() });
}

function prepareFields(tracker, fields, tasks) {
  const next = { ...fields };
  if (next.img) next.img = stageMedia(tracker, next.img);
  if (next.until != null) next.until = parseUntil(next.until);
  if (next.after != null) next.after = Array.isArray(next.after) ? next.after : parseAfter(next.after, tasks);
  if (next.blocker != null) next.blocker = parseBlocker(next.blocker);
  return next;
}

export function add(tracker, id, title, fields = {}) {
  const tasks = fold(read(tracker));
  if (tasks.has(id)) refuse(`task \`${id}\` already exists; use \`set\` or \`note\``);
  if (fields.parent && !tasks.has(fields.parent)) refuse(`parent \`${fields.parent}\` does not exist`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, title, kind: "task", status: "planned", ...next });
}

export function change(tracker, id, fields) {
  const tasks = fold(read(tracker));
  if (!tasks.has(id)) refuse(`task \`${id}\` does not exist; use \`add\``);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, ...next });
}

export function wish(tracker, id, title, fields = {}) {
  const tasks = fold(read(tracker));
  if (tasks.has(id)) refuse(`item \`${id}\` already exists`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, title, kind: "wish", status: "idea", ...next });
}

export function promote(tracker, id, fields = {}) {
  const tasks = fold(read(tracker));
  const item = tasks.get(id);
  if (!item) refuse(`wish \`${id}\` does not exist`);
  if (item.kind !== "wish") refuse(`\`${id}\` is already in the work tree`);
  if (fields.parent && !tasks.has(fields.parent)) refuse(`parent \`${fields.parent}\` does not exist`);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, kind: "task", status: next.status ?? "next", ...next });
}

export function prune(tracker, id, fields = {}) {
  const tasks = fold(read(tracker));
  const item = tasks.get(id);
  if (!item) refuse(`wish \`${id}\` does not exist`);
  if (item.kind !== "wish") refuse(`\`${id}\` is a task, not a wish; use \`set ${id} dropped\``);
  const next = prepareFields(tracker, fields, tasks);
  append(tracker, { id, status: "pruned", ...next });
}

// Questions the owner has not answered yet (and whose gates have all cleared).
export function asking(tasks, now = Date.now()) {
  return [...tasks.values()].filter((task) => task.kind !== "wish" && task.status === "waiting" && task.ask && !task.answer && !isBlocked(task, tasks, now));
}

export function ask(tracker, id, question, options = [], fields = {}) {
  change(tracker, id, { ...fields, status: "waiting", ask: { question, options } });
}

// Record the owner's answers, all or none, and return one plain line per answer.
export function answer(tracker, answers) {
  const open = new Map(asking(fold(read(tracker))).map((task) => [task.id, task]));
  if (!Array.isArray(answers) || !answers.length) refuse("no answers");
  const rows = answers.map(({ id, choice, text } = {}) => {
    const task = open.get(id);
    if (!task) refuse(`\`${id}\` has no open question`);
    open.delete(id);
    const reply = {};
    if (choice) reply.choice = task.ask.options.includes(choice) ? choice : refuse(`\`${choice}\` is not an option for \`${id}\``);
    if (typeof text === "string" && text.trim()) reply.text = text.trim();
    if (!reply.choice && !reply.text) refuse(`empty answer for \`${id}\``);
    return { id, question: task.ask.question, answer: reply };
  });
  for (const { id, answer: reply } of rows) append(tracker, { id, answer: reply });
  return rows.map(({ id, question, answer: { choice, text } }) =>
    `${id}: ${question} -> ${[choice, text].filter(Boolean).join("; ")}`);
}

// Apply one interactive board action from the tracker page (pause, resume, snooze, wake, promote, prune, steer).
export function applyAction(tracker, action) {
  if (!action || typeof action !== "object") refuse("missing action");
  const { type, id, text, until } = action;
  const tasks = fold(read(tracker));
  const item = tasks.get(id);
  if (!item) refuse(`unknown item \`${id}\``);
  const noteText = typeof text === "string" && text.trim() ? text.trim() : "";
  if (type === "pause") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    change(tracker, id, { status: "paused", note: noteText || "Paused from tracker" });
    return [`action pause ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`];
  }
  if (type === "resume") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    change(tracker, id, { status: "working", note: noteText || "Resumed from tracker" });
    return [`action resume ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`];
  }
  if (type === "snooze") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    const date = parseUntil(until);
    if (!date) refuse("snooze requires a date");
    change(tracker, id, { until: date, note: noteText || `Snoozed until ${date} from tracker` });
    return [`action snooze ${id}: ${item.title} -> until ${date}`];
  }
  if (type === "wake") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    change(tracker, id, { until: "clear", blocker: "clear", note: noteText || "Woken from tracker" });
    return [`action wake ${id}: ${item.title}`];
  }
  if (type === "promote") {
    promote(tracker, id, { status: "next", note: noteText || "Promoted from tracker" });
    return [`action promote ${id}: ${item.title} -> next`];
  }
  if (type === "prune") {
    prune(tracker, id, { note: noteText || "Pruned from tracker" });
    return [`action prune ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`];
  }
  if (type === "nudge") {
    if (!noteText) refuse("empty steer message");
    change(tracker, id, { note: `Owner: ${noteText}` });
    return [`action steer ${id}: ${item.title} -> ${noteText}`];
  }
  refuse(`unknown action: ${type}`);
}

// Wait on 127.0.0.1 for one post (answers or a board action) from the page.
// Multiple agents in the same repo keep separate entries in .tracker/inbox.js; dead PIDs are pruned automatically.
export function inbox(tracker, port = 0, { allowActions = false, env = process.env } = {}) {
  if (!allowActions && !asking(fold(read(tracker))).length) refuse("no open questions; use `ask` first");
  const token = crypto.randomBytes(16).toString("hex");
  const thread = detectThread(env);
  const removeSelf = () => {
    const rest = readInboxes(tracker).filter((entry) => entry.token !== token);
    writeInboxes(tracker, rest);
  };
  const quit = () => { removeSelf(); process.exit(130); };
  process.once("SIGINT", quit).once("SIGTERM", quit);
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      const reply = (code, body) => {
        response.writeHead(code, {
          "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type",
          "Access-Control-Allow-Private-Network": "true", "Content-Type": "application/json", Connection: "close",
        });
        response.end(JSON.stringify(body));
      };
      if (request.method === "OPTIONS") return reply(200, {});
      if (request.method === "GET") return reply(200, { ok: true, thread, actions: true });
      if (request.method !== "POST") return reply(405, { error: "post answers or an action" });
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; if (body.length > 100000) request.destroy(); });
      request.on("end", () => {
        let lines;
        try {
          const sent = JSON.parse(body);
          if (sent.token !== token) return reply(403, { error: "wrong token" });
          lines = sent.action ? applyAction(tracker, sent.action) : answer(tracker, sent.answers);
        } catch (error) {
          return reply(400, { error: error.message });
        }
        reply(200, { ok: true, lines });
        removeSelf();
        server.close();
        process.off("SIGINT", quit).off("SIGTERM", quit);
        resolve(lines);
      });
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const actualPort = server.address().port;
      const alive = readInboxes(tracker).filter((entry) => entry.token !== token && (!thread || entry.thread !== thread));
      alive.push({ port: actualPort, token, pid: process.pid, thread, actions: true });
      writeInboxes(tracker, alive);
      console.error(`track: listening on 127.0.0.1:${actualPort} for ${allowActions ? "answers or actions" : "answers"}`);
    });
  });
}

export function watch(tracker, port = 0, options = {}) {
  return inbox(tracker, port, { ...options, allowActions: true });
}

export function budget(tracker, provider, tokens) {
  append(tracker, { budget: { provider: provider.toLowerCase(), tokens } });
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
    for (const task of tasks.filter((each) => each.parent === parent)) {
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
  track.mjs inbox [--port N]                   wait for the owner's answers from the page, print them, exit
  track.mjs watch [--port N]                   wait for answers or one-click steering actions from the page, print, exit
  track.mjs budget PROVIDER TOKENS             token budget, for the percent used
  track.mjs usage                              recount agent session tokens for the page
  track.mjs show                               print the task tree and wishlist
options: --note TEXT --desc TEXT --agent NAME --model NAME --tokens N --pr URL --progress 0-100 --img FILE --caption TEXT --until DATE --after ID,ID --blocker TEXT --tag TAG
statuses: ${Object.keys(GLYPH).join(" ")}`;

async function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["name", "about", "parent", "status", "note", "desc", "agent", "model", "tokens", "pr", "progress", "options", "port", "img", "caption", "until", "after", "blocker", "tag"]
        .map((name) => [name, { type: "string" }]),
    ),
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
  if (command === "init") {
    const { tracker, fresh, ignored } = init(process.cwd(), values.name, process.env, values.about);
    console.log(`${fresh ? "started" : "refreshed"} ${path.join(tracker, "index.html")}`);
    console.log(ignored ? "ignored through .git/info/exclude" : "not a git repo, nothing to ignore");
    return;
  }
  const tracker = find(process.cwd());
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
  } else if (command === "inbox" && !rest.length) {
    for (const line of await inbox(tracker, Number.parseInt(values.port ?? "0", 10) || 0)) console.log(line);
    return;
  } else if (command === "watch" && !rest.length) {
    for (const line of await watch(tracker, Number.parseInt(values.port ?? "0", 10) || 0)) console.log(line);
    return;
  } else if (command === "budget" && rest.length === 2) {
    budget(tracker, rest[0], tokens(rest[1]));
  } else if (command === "usage") {
    const rows = usage(tracker)?.rows ?? [];
    const sum = (kind) => rows.filter((row) => row.kind === kind).reduce((all, row) => all + row.input + row.output, 0);
    console.log(`agent sessions: ${rows.length} rows, main ${sum("main")} tokens, subagents ${sum("subagent")} tokens (cached reads not included)`);
    return;
  } else if (command !== "show") {
    refuse(USAGE);
  }
  console.log(show(tracker));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (!(error instanceof Refused) && error.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") throw error;
    console.error(`track: ${error.message}`);
    process.exit(1);
  });
}
