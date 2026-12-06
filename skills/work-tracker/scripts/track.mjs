#!/usr/bin/env node
// Work tracker: events.jsonl is the append-only history, events.js feeds the page.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { collect } from "./usage.mjs";

export const GLYPH = {
  planned: "·", next: "→", working: "▶", paused: "⏸",
  waiting: "⏳", stopped: "⏹", dropped: "✗", done: "✓",
};
const FIELDS = ["title", "parent", "status", "progress", "note", "desc", "agent", "model", "pr"];
const DIR = ".tracker";
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "index.html");

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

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

// Replay the history into the current state of every task, in creation order.
export function fold(events) {
  const tasks = new Map();
  for (const event of events) {
    if (!event.id) continue;
    if (!tasks.has(event.id)) {
      tasks.set(event.id, { id: event.id, title: event.id, parent: null, status: "planned", tokens: 0 });
    }
    const task = tasks.get(event.id);
    for (const field of FIELDS) if (event[field] != null) task[field] = event[field];
    task.tokens += event.tokens ?? 0;
  }
  return tasks;
}

function publish(tracker, events) {
  const name = events.find((event) => event.project)?.project ?? path.basename(path.dirname(tracker));
  const draft = path.join(tracker, "events.js.tmp");
  fs.writeFileSync(draft, `window.TRACKER = ${JSON.stringify({ name, events })};\n`);
  fs.renameSync(draft, path.join(tracker, "events.js"));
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

function append(tracker, fields) {
  const event = { ts: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  for (const [key, value] of Object.entries(fields)) if (value != null) event[key] = value;
  fs.appendFileSync(path.join(tracker, "events.jsonl"), `${JSON.stringify(event)}\n`);
  publish(tracker, read(tracker));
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

export function init(root, name) {
  const tracker = path.join(root, DIR);
  fs.mkdirSync(tracker, { recursive: true });
  fs.copyFileSync(PAGE, path.join(tracker, "index.html"));
  fs.cpSync(path.join(path.dirname(PAGE), "icons"), path.join(tracker, "icons"), { recursive: true });
  const fresh = !fs.existsSync(path.join(tracker, "events.jsonl"));
  if (fresh) {
    fs.writeFileSync(path.join(tracker, "events.jsonl"), "");
    append(tracker, { project: name ?? path.basename(root) });
  } else {
    publish(tracker, read(tracker));
  }
  return { tracker, fresh, ignored: exclude(root) };
}

export function add(tracker, id, title, fields = {}) {
  const tasks = fold(read(tracker));
  if (tasks.has(id)) refuse(`task \`${id}\` already exists; use \`set\` or \`note\``);
  if (fields.parent && !tasks.has(fields.parent)) refuse(`parent \`${fields.parent}\` does not exist`);
  append(tracker, { id, title, status: "planned", ...fields });
}

export function change(tracker, id, fields) {
  if (!fold(read(tracker)).has(id)) refuse(`task \`${id}\` does not exist; use \`add\``);
  append(tracker, { id, ...fields });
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
  const tasks = [...fold(read(tracker)).values()];
  const lines = [];
  const walk = (parent, depth) => {
    for (const task of tasks.filter((each) => each.parent === parent)) {
      const share = task.progress != null ? ` ${task.progress}%` : "";
      lines.push(`${"  ".repeat(depth)}${GLYPH[task.status]} ${task.id}: ${task.title}${share}`);
      walk(task.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n") || "no tasks yet";
}

const USAGE = `usage:
  track.mjs init [--name NAME]                 create or refresh .tracker in this folder
  track.mjs add ID "TITLE" [--parent ID] [--status S] [options]
  track.mjs set ID STATUS [options]            change a task's status
  track.mjs note ID "TEXT" [options]           add a note to a task
  track.mjs budget PROVIDER TOKENS             token budget, for the percent used
  track.mjs usage                              recount agent session tokens for the page
  track.mjs show                               print the task tree
options: --note TEXT --desc TEXT --agent NAME --model NAME --tokens N --pr URL --progress 0-100
statuses: ${Object.keys(GLYPH).join(" ")}`;

function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["name", "parent", "status", "note", "desc", "agent", "model", "tokens", "pr", "progress"]
        .map((name) => [name, { type: "string" }]),
    ),
  });
  const status = (value) => (value in GLYPH ? value : refuse(`unknown status: ${value}`));
  const extra = {
    note: values.note, desc: values.desc, agent: values.agent, model: values.model, pr: values.pr,
    tokens: values.tokens && tokens(values.tokens),
    progress: values.progress && Math.min(100, Math.max(0, Number.parseInt(values.progress, 10) || 0)),
  };
  if (command === "init") {
    const { tracker, fresh, ignored } = init(process.cwd(), values.name);
    console.log(`${fresh ? "started" : "refreshed"} ${path.join(tracker, "index.html")}`);
    console.log(ignored ? "ignored through .git/info/exclude" : "not a git repo, nothing to ignore");
    return;
  }
  const tracker = find(process.cwd());
  if (command === "add" && rest.length === 2) {
    add(tracker, rest[0], rest[1], { ...extra, parent: values.parent, status: status(values.status ?? "planned") });
  } else if (command === "set" && rest.length === 2) {
    change(tracker, rest[0], { ...extra, status: status(rest[1]) });
  } else if (command === "note" && rest.length === 2) {
    change(tracker, rest[0], { ...extra, note: rest[1] });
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
  try {
    main();
  } catch (error) {
    if (!(error instanceof Refused) && error.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") throw error;
    console.error(`track: ${error.message}`);
    process.exit(1);
  }
}
