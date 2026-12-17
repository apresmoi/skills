#!/usr/bin/env node
// Global work-tracker lifecycle hook for Claude Code, Codex, Grok, and Antigravity (AGY).
// No-ops in <5ms outside tracked repos. Inside tracked repos, sends a best-effort in-memory
// heartbeat to the local hub and drains queued owner clicks exact-once on delivery-capable events.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RepoCache,
  appendRawEvent,
  detectThread,
  drainPending,
  findTracker,
  listRepos,
  readServer,
  registerRepo,
  stateDir,
} from "./store.mjs";

const TRACK = path.join(path.dirname(fileURLToPath(import.meta.url)), "track.mjs");
const TURN_TTL_MS = 2 * 24 * 60 * 60 * 1000;
// Tracker commands that write; `show`, `drain`, `serve` and friends only read.
const REPORT_RE = /(track\.mjs["']?|\bT)\s+(add|set|note|ask|wish|promote|prune|archive)\b/;

function readStdinBrief(timeoutMs = 80) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.length > 64 * 1024) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function parseAgentArg(argv = process.argv.slice(2)) {
  const idx = argv.indexOf("--agent");
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1].toLowerCase() : null;
}

function detectAgent(payload, env = process.env, argAgent = null) {
  if (argAgent) return argAgent;
  if (payload && ("conversationId" in payload || "hookEventName" in payload || "workspacePaths" in payload)) return "agy";
  if (env.GROK_HOOK_EVENT || env.GROK_SESSION_ID || env.GROK_WORKSPACE_ROOT) return "grok";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "codex";
  if (env.ANTIGRAVITY_CONVERSATION_ID) return "agy";
  return "claude";
}

function canDeliverContext(agent, eventName) {
  if (agent === "agy") return eventName !== "PostToolUse";
  // Grok discards allowing UserPromptSubmit stdout; deliver on PostToolUse so clicks are never lost.
  if (agent === "grok") return eventName === "PostToolUse" || eventName === "PostToolUseFailure";
  return true;
}

function emitResponse(agent, eventName, lines, extra = "") {
  const text = [lines.length ? `Tracker updates from owner:\n${lines.map((l) => `- ${l}`).join("\n")}` : "", extra]
    .filter(Boolean).join("\n\n");
  if (agent === "agy") {
    if (!text) {
      console.log("{}");
      return;
    }
    console.log(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: text } }],
    }));
    return;
  }
  if (!text) return;
  if (agent === "grok" || agent === "codex") {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName || "PostToolUse",
        additionalContext: text,
      },
    }));
    return;
  }
  console.log(text);
}

function providerFor(agent) {
  if (agent === "agy" || agent === "gemini") return "gemini";
  if (agent === "codex" || agent === "openai") return "openai";
  if (agent === "grok") return "grok";
  if (agent === "deepseek") return "deepseek";
  return "claude";
}

function classifyTool(tool) {
  if (!tool) return "other";
  if (/(write|edit|replace|patch|create|multi_?edit|notebook|apply_?patch|save)/i.test(tool)) return "edit";
  if (/(read|view|grep|find|search|glob|list|cat|ls)/i.test(tool)) return "read";
  return "other";
}

function extractFiles(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object") return [];
  const out = [];
  for (const k of ["file_path", "Path", "path", "target_file", "TargetFile", "filePath", "AbsolutePath"]) {
    if (typeof rawArgs[k] === "string" && rawArgs[k].trim()) out.push(rawArgs[k].trim());
  }
  for (const k of ["files", "paths", "TargetFiles"]) {
    if (Array.isArray(rawArgs[k])) {
      for (const item of rawArgs[k]) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
        else if (item && typeof item.path === "string") out.push(item.path.trim());
      }
    }
  }
  return [...new Set(out)].slice(0, 12);
}

// Per-session turn state: did this turn do work, and did it report to the tracker?
function turnFile(key, env = process.env) {
  return path.join(stateDir(env), "turns", `${String(key).replace(/[^\w.-]/g, "_").slice(0, 120)}.json`);
}

function readTurn(key, env) {
  try { return JSON.parse(fs.readFileSync(turnFile(key, env), "utf8")); } catch { return null; }
}

function writeTurn(key, turn, env) {
  const file = turnFile(key, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(turn));
}

function pruneTurns(env) {
  const dir = path.join(stateDir(env), "turns");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const cutoff = Date.now() - TURN_TTL_MS;
  for (const name of names) {
    const file = path.join(dir, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch {}
  }
}

// Shell commands that only look around (ls, grep, git status, lsof...) are not work to report.
const LOOK_CMDS = new Set(["ls", "cat", "head", "tail", "grep", "rg", "find", "sed", "awk", "wc", "stat", "file", "lsof",
  "ps", "pwd", "echo", "printf", "which", "date", "du", "df", "tree", "jq", "less", "readlink", "realpath", "basename",
  "dirname", "sort", "uniq", "cut", "tr", "diff", "strings", "test", "[", "true", "type", "env", "uname", "whoami", "cd"]);
const LOOK_GIT = /^(status|log|diff|show|branch|rev-parse|ls-files|remote|blame|grep|describe|config|fetch)$/;

export function isLookOnly(rawArgs) {
  let cmd = rawArgs?.command ?? rawArgs?.cmd;
  if (Array.isArray(cmd)) cmd = cmd.at(-1);
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  if (/(^|[^>&0-9])>(?!&)|\btee\b|\bsed\s+-i/.test(cmd.replace(/\d?>\s*\/dev\/null|2>&1/g, ""))) return false;
  return cmd.split(/&&|\|\||;|\||\n/).every((part) => {
    const words = part.trim().replace(/^((do|then|else)\s+)+/, "").replace(/^(\w+=\S*\s+)+/, "").split(/\s+/).filter(Boolean);
    if (!words.length || /^(for|done|fi|esac)$/.test(words[0])) return true;
    const head = path.basename(words[0]);
    if (head === "git") return LOOK_GIT.test(words.find((w, i) => i > 0 && !w.startsWith("-")) || "");
    if (head === "curl") return !/\s(-[XdFTo]|--data|--form|--upload-file|--output|--request)\b/.test(` ${part}`);
    return LOOK_CMDS.has(head);
  });
}

// Returns the previous turn on a new prompt, so a missed report can be asked for then.
// Agents with a Stop hook mark the end of each turn; a prompt that arrives before that end is
// the owner typing mid-turn, so it joins the running turn and owes nothing yet.
const STOP_AGENTS = new Set(["claude", "codex"]);
export function recordTurn(key, eventName, { kind, rawArgs, agent = "claude" }, env = process.env) {
  if (eventName === "UserPromptSubmit") {
    const prev = readTurn(key, env);
    if (prev && prev.ended === false) return null;
    pruneTurns(env);
    writeTurn(key, { start: new Date().toISOString(), work: false, reported: false, ...(STOP_AGENTS.has(agent) ? { ended: false } : {}) }, env);
    return prev;
  }
  if (eventName === "Stop") {
    const turn = readTurn(key, env);
    if (turn) writeTurn(key, { ...turn, ended: true }, env);
    return turn;
  }
  if (!/^PostToolUse/.test(eventName)) return;
  const turn = readTurn(key, env) || { start: new Date().toISOString(), work: false, reported: false };
  const isReport = REPORT_RE.test(JSON.stringify(rawArgs || {}));
  const reported = turn.reported || isReport;
  const work = turn.work || (!isReport && kind !== "read" && !isLookOnly(rawArgs));
  if (reported === turn.reported && work === turn.work) return;
  writeTurn(key, { ...turn, work, reported }, env);
}

// A turn that did work without reporting gets one reminder at the start of the next turn.
// Never at the end: blocking the stop made agents rewrite their final reply.
export function owedReminder(prev, tracker, thread = null) {
  if (!prev?.work || prev.reported) return "";
  const cache = new RepoCache(tracker);
  cache.sync();
  const open = [...cache.tasks.values()].filter((t) => t.kind !== "wish"
    && ["working", "waiting", "paused", "next"].includes(t.status)
    && (!thread || t.thread === thread));
  const lines = open.slice(0, 8).map((t) => `- ${t.id} (${t.status}): ${t.title}`);
  return [
    `Tracker reminder: your last turn changed things without updating the project tracker. Update it quietly (node ${TRACK} set|note|add), then answer this message as usual.`,
    lines.length ? `Your open tasks:\n${lines.join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

// A turn that worked without reporting leaves its working tasks flagged until the agent reports.
export function markIdle(turn, tracker, thread, env = process.env) {
  if (!thread || !turn?.work || turn.reported) return [];
  const cache = new RepoCache(tracker);
  cache.sync();
  const ids = [...cache.tasks.values()]
    .filter((t) => t.kind !== "wish" && t.status === "working" && t.thread === thread && !t.idle)
    .map((t) => t.id);
  for (const id of ids) appendRawEvent(tracker, { id, idle: true, thread }, env);
  return ids;
}

async function main() {
  let payload = null;
  try {
    const raw = await readStdinBrief();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {}

  const agent = detectAgent(payload, process.env, parseAgentArg());
  const provider = providerFor(agent);
  const eventName = payload?.hookEventName || payload?.hook_event_name || process.env.GROK_HOOK_EVENT || "";
  const cwd = payload?.cwd
    || (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0])
    || process.env.GROK_WORKSPACE_ROOT
    || process.env.CLAUDE_PROJECT_DIR
    || process.cwd();

  const tracker = findTracker(cwd);
  if (!tracker) {
    emitResponse(agent, eventName, []);
    return;
  }

  const turnKey = payload?.session_id || payload?.conversationId || detectThread(process.env);
  const thread = detectThread(process.env)
    || payload?.conversationId
    || payload?.session_id
    || process.env.GROK_SESSION_ID
    || null;
  if (eventName === "Stop") {
    // Never block the final reply; only flag this thread's working tasks for the owner.
    if (turnKey) try { markIdle(recordTurn(turnKey, "Stop", { agent }), tracker, thread); } catch {}
    return;
  }

  const tool = payload?.toolCall?.name || payload?.tool_name || null;
  const rawArgs = payload?.toolCall?.args || payload?.tool_input || {};
  const files = extractFiles(rawArgs);
  const file = files[0] || null;
  const kind = classifyTool(tool);
  let reminder = "";
  if (turnKey) {
    try {
      const prev = recordTurn(turnKey, eventName, { kind, rawArgs, agent });
      if (eventName === "UserPromptSubmit") reminder = owedReminder(prev, tracker, detectThread(process.env));
    } catch {}
  }

  const hub = readServer(process.env);
  if (hub) {
    try {
      const realTracker = path.join(fs.realpathSync(path.dirname(tracker)), ".tracker");
      const existing = listRepos(process.env).find((r) => r.tracker === realTracker);
      const slug = existing ? existing.slug : registerRepo(tracker, undefined, process.env).slug;
      await fetch(`http://127.0.0.1:${hub.port}/api/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Tracker-Token": hub.token },
        body: JSON.stringify({
          slug,
          thread,
          agent,
          provider,
          tool,
          kind,
          ...(file ? { file } : {}),
          ...(files.length ? { files } : {}),
        }),
        signal: AbortSignal.timeout(150),
      });
    } catch {
      // Heartbeat is strictly best-effort and never delays or breaks the agent turn.
    }
  }

  const lines = canDeliverContext(agent, eventName)
    ? drainPending(tracker, { thread, env: process.env })
    : [];
  emitResponse(agent, eventName, lines, reminder);
}

const invoked = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invoked) {
  main().catch(() => {
    if (parseAgentArg() === "agy") console.log("{}");
  });
}
