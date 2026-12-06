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
const FIELDS = ["title", "parent", "status", "progress", "note", "desc", "agent", "model", "pr", "ask", "answer"];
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
    if (event.status) { delete task.ask; delete task.answer; } // a question lasts until the status changes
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

// Questions the owner has not answered yet.
export function asking(tasks) {
  return [...tasks.values()].filter((task) => task.status === "waiting" && task.ask && !task.answer);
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

// Wait on 127.0.0.1 for one post of answers from the page. The token lives only in .tracker/inbox.js,
// which the local page reads and other web pages cannot.
export function inbox(tracker, port = 0) {
  if (!asking(fold(read(tracker))).length) refuse("no open questions; use `ask` first");
  const token = crypto.randomBytes(16).toString("hex");
  const file = path.join(tracker, "inbox.js");
  const gone = () => fs.rmSync(file, { force: true });
  const quit = () => { gone(); process.exit(130); };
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
      if (request.method !== "POST") return reply(405, { error: "post the answers" });
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; if (body.length > 100000) request.destroy(); });
      request.on("end", () => {
        let lines;
        try {
          const sent = JSON.parse(body);
          if (sent.token !== token) return reply(403, { error: "wrong token" });
          lines = answer(tracker, sent.answers);
        } catch (error) {
          return reply(400, { error: error.message });
        }
        reply(200, { ok: true });
        gone();
        server.close();
        process.off("SIGINT", quit).off("SIGTERM", quit);
        resolve(lines);
      });
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      fs.writeFileSync(file, `window.TRACKER_INBOX = ${JSON.stringify({ port: server.address().port, token })};\n`);
      console.error(`track: listening on 127.0.0.1:${server.address().port} for answers`);
    });
  });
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
  track.mjs ask ID "QUESTION" [--options "A|B"] set the task waiting on the owner's answer
  track.mjs inbox [--port N]                   wait for the owner's answers from the page, print them, exit
  track.mjs budget PROVIDER TOKENS             token budget, for the percent used
  track.mjs usage                              recount agent session tokens for the page
  track.mjs show                               print the task tree
options: --note TEXT --desc TEXT --agent NAME --model NAME --tokens N --pr URL --progress 0-100
statuses: ${Object.keys(GLYPH).join(" ")}`;

async function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["name", "parent", "status", "note", "desc", "agent", "model", "tokens", "pr", "progress", "options", "port"]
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
  } else if (command === "ask" && rest.length === 2) {
    const options = (values.options ?? "").split("|").map((option) => option.trim()).filter(Boolean);
    ask(tracker, rest[0], rest[1], options, extra);
  } else if (command === "inbox" && !rest.length) {
    for (const line of await inbox(tracker, Number.parseInt(values.port ?? "0", 10) || 0)) console.log(line);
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
