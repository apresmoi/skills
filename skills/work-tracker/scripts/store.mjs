// Shared tracker store: incremental JSONL reader, git-common-dir repo registry,
// durable click queue, exact-once drain lock, and lean folded snapshots.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DIR = ".tracker";
export const GLYPH = {
  planned: "·", next: "→", working: "▶", paused: "⏸",
  waiting: "⏳", stopped: "⏹", dropped: "✗", done: "✓",
};
export const FIELDS = [
  "title", "parent", "status", "progress", "note", "desc", "agent", "model",
  "pr", "ask", "answer", "img", "caption", "until", "after", "blocker", "kind", "tag", "thread", "archived", "auto",
];
export const MEDIA_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
export const STALL_MS = 20 * 60 * 1000;
const CLOSED_LOG = 3;

export class Refused extends Error {}
export const refuse = (message) => { throw new Refused(message); };

export function stateDir(env = process.env) {
  return env.WORK_TRACKER_STATE_DIR
    ? path.resolve(env.WORK_TRACKER_STATE_DIR)
    : path.join(os.homedir(), ".local", "state", "work-tracker");
}

export function serverFile(env = process.env) {
  return path.join(stateDir(env), "server.json");
}

export function atomicWriteJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

export function readJsonSafe(file, fallback = null) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export function readServer(env = process.env) {
  const info = readJsonSafe(serverFile(env));
  if (!info || !info.port || !info.token || !pidAlive(info.pid)) return null;
  return info;
}

// Fingerprint of hub code and page so ensureHub restarts stale hub processes cleanly.
export function hubVersion(skillDir) {
  const hash = crypto.createHash("sha256");
  const files = [
    path.join(skillDir, "scripts", "hub.mjs"),
    path.join(skillDir, "scripts", "store.mjs"),
    path.join(skillDir, "scripts", "usage.mjs"),
    path.join(skillDir, "scripts", "arch.mjs"),
    path.join(skillDir, "assets", "index.html"),
  ];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const st = fs.statSync(file);
    hash.update(`${path.basename(file)}:${st.size}:${Math.round(st.mtimeMs)}\n`);
  }
  return hash.digest("hex").slice(0, 12);
}

export function detectHarness(env = process.env) {
  if (env.T3CODE_CLI_PATH || env.T3CODE_THREAD_ID || env.T3_ACP_MCP_ENDPOINT) return "t3-code";
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT || /^cursor$/i.test(env.TERM_PROGRAM ?? "")) return "cursor";
  if (env.VSCODE_PID || env.VSCODE_IPC_HOOK_CLI || /^vscode$/i.test(env.TERM_PROGRAM ?? "")) return "vscode";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "codex";
  return null;
}

export function detectAgentName(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "codex";
  if (env.GROK_SESSION_ID || env.GROK_HOOK_EVENT) return "grok";
  if (env.ANTIGRAVITY_CONVERSATION_ID) return "agy";
  return null;
}

export const FACT_STATES = new Set(["active", "challenged", "dropped"]);
const FACT_FIELDS = ["text", "type", "source", "state", "task"];
const FACT_WHO = ["by", "thread", "agent", "model", "reason", "restore"];

// One fact plus every version of it, so any edit can be traced and undone.
export function applyFact(facts, event) {
  let fact = facts.get(event.fact);
  if (!fact) {
    fact = { id: event.fact, text: "", type: "", source: "", state: "active", created: event.ts, versions: [] };
    facts.set(event.fact, fact);
  }
  const version = { ts: event.ts };
  for (const k of [...FACT_FIELDS, ...FACT_WHO]) if (event[k] != null && event[k] !== "") version[k] = event[k];
  for (const k of FACT_FIELDS) if (event[k] != null) fact[k] = event[k];
  if (event.state) fact.reason = event.state === "active" ? "" : (event.reason || "");
  fact.updated = event.ts;
  fact.versions.push(version);
  return fact;
}

export const ATTEMPT_RESULTS = new Set(["worked", "failed", "mixed"]);
const ATTEMPT_FIELDS = ["task", "text", "result", "lesson", "source", "fixes", "by", "thread", "agent", "model"];

// Attempts are append-only: a correction is a new attempt that names the one it fixes.
export function applyAttempt(attempts, event) {
  const attempt = { id: event.attempt, ts: event.ts };
  for (const k of ATTEMPT_FIELDS) if (event[k] != null && event[k] !== "") attempt[k] = event[k];
  attempts.set(attempt.id, attempt);
  const fixed = event.fixes && attempts.get(event.fixes);
  if (fixed) fixed.fixedBy = attempt.id;
  return attempt;
}

export function detectThread(env = process.env) {
  return env.T3CODE_THREAD_ID
    || env.CODEX_THREAD_ID
    || env.CLAUDE_SESSION_ID
    || env.GROK_SESSION_ID
    || env.ANTIGRAVITY_CONVERSATION_ID
    || null;
}

// Resolve shared git common dir so sibling worktrees share the main checkout's tracker.
export function gitCommonDir(dir) {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim();
    return out ? fs.realpathSync(out) : null;
  } catch {
    return null;
  }
}

export function gitMainRoot(dir) {
  const common = gitCommonDir(dir);
  return common ? path.dirname(common) : null;
}

export function findTracker(start) {
  const startAbs = path.resolve(start);
  for (let folder = startAbs; ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, DIR);
    // A stray .tracker folder (say, one an app writes captures into) is not a tracker without its log.
    if (fs.existsSync(path.join(candidate, "events.jsonl"))) return candidate;
    if (folder === path.dirname(folder)) break;
  }
  const mainRoot = gitMainRoot(startAbs);
  if (mainRoot && fs.existsSync(path.join(mainRoot, DIR, "events.jsonl"))) return path.join(mainRoot, DIR);
  return null;
}

// Resolve the tracker folder itself, so linked copies of a project (such as T3's non-git worktrees,
// which link every top-level entry back to the original) all register as that one project.
export const WORKTREE_LIMIT = 10;

// Open worktrees, counted from disk without running git: git's own list under .git/worktrees (only
// those whose folder still exists), or for a non-git project, T3's linked copies under
// ~/.t3/worktrees/<project> whose .tracker leads back to this one.
export function countWorktrees(tracker, home = os.homedir()) {
  const realTracker = fs.realpathSync(tracker);
  const root = path.dirname(realTracker);
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const gitWorktrees = path.join(root, ".git", "worktrees");
  if (fs.existsSync(path.join(root, ".git"))) {
    return list(gitWorktrees).filter((name) => {
      try {
        return fs.existsSync(fs.readFileSync(path.join(gitWorktrees, name, "gitdir"), "utf8").trim());
      } catch {
        return false;
      }
    }).length;
  }
  const copies = path.join(home, ".t3", "worktrees", path.basename(root));
  return list(copies).filter((name) => {
    try { return fs.realpathSync(path.join(copies, name, ".tracker")) === realTracker; } catch { return false; }
  }).length;
}

export function repoIdentity(tracker) {
  const root = path.dirname(fs.realpathSync(tracker));
  const common = gitCommonDir(root);
  const key = common || root;
  const base = path.basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "project";
  return { root, tracker: path.join(root, DIR), key, base };
}

export function registerRepo(tracker, name, env = process.env) {
  const file = path.join(stateDir(env), "repos.json");
  const reg = readJsonSafe(file, { repos: {} });
  if (!reg.repos || typeof reg.repos !== "object") reg.repos = {};
  const id = repoIdentity(tracker);
  let slug = Object.values(reg.repos).find((r) => r.key === id.key || r.tracker === id.tracker)?.slug;
  if (!slug) {
    slug = id.base;
    if (reg.repos[slug] && reg.repos[slug].key !== id.key) {
      slug = `${id.base}-${crypto.createHash("sha256").update(id.key).digest("hex").slice(0, 4)}`;
    }
  }
  const prev = reg.repos[slug];
  const next = {
    slug,
    key: id.key,
    root: id.root,
    tracker: id.tracker,
    name: name || prev?.name || path.basename(id.root),
    updatedAt: new Date().toISOString(),
  };
  // Every tracker write lands here; rewriting the file each time made the hub tell every open tab
  // to reload the project list. Write only when the entry changes, or hourly to keep the order fresh.
  const same = prev && ["key", "root", "tracker", "name"].every((k) => prev[k] === next[k])
    && Date.now() - (Date.parse(prev.updatedAt) || 0) < 60 * 60 * 1000;
  if (same) return prev;
  reg.repos[slug] = next;
  atomicWriteJson(file, reg);
  return next;
}

export function listRepos(env = process.env) {
  const file = path.join(stateDir(env), "repos.json");
  const reg = readJsonSafe(file, { repos: {} });
  const seen = new Set();
  const list = Object.values(reg.repos || {})
    .filter((r) => r?.tracker && fs.existsSync(path.join(r.tracker, "events.jsonl")))
    .sort((a, b) => Number(b.root === path.dirname(fs.realpathSync(b.tracker))) - Number(a.root === path.dirname(fs.realpathSync(a.tracker))))
    .filter((r) => {
      const real = fs.realpathSync(r.tracker);
      if (seen.has(real)) return false;
      seen.add(real);
      return true;
    });
  return list.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export function getRepo(slug, env = process.env) {
  const file = path.join(stateDir(env), "repos.json");
  const reg = readJsonSafe(file, { repos: {} });
  const entry = reg.repos?.[slug];
  return entry && fs.existsSync(path.join(entry.tracker, "events.jsonl")) ? entry : null;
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

export function blockers(task, tasks, now = Date.now()) {
  if (!task || task.kind === "wish" || task.status === "done" || task.status === "dropped") return [];
  const list = [];
  if (isSnoozed(task, now)) list.push({ kind: "until", until: task.until });
  if (Array.isArray(task.after) && task.after.length) {
    const pending = task.after.filter((id) => tasks.get(id)?.status !== "done");
    if (pending.length) list.push({ kind: "after", ids: pending });
  }
  if (task.blocker) {
    const expiredDate = task.until && !isSnoozed(task, now);
    if (!expiredDate) list.push({ kind: "blocker", label: task.blocker });
  }
  return list;
}

export function isBlocked(task, tasks, now = Date.now()) {
  return blockers(task, tasks, now).length > 0;
}

export function asking(tasks, now = Date.now()) {
  return [...tasks.values()].filter(
    (task) => task.kind !== "wish" && task.status === "waiting" && task.ask && !task.answer && !isBlocked(task, tasks, now),
  );
}

export function providerOf(model) {
  if (!model) return "unassigned";
  const name = String(model).toLowerCase();
  if (name.includes(":")) return name.split(":")[0];
  if (/claude|anthropic|opus|sonnet|haiku/.test(name)) return "claude";
  if (/openai|chatgpt|gpt|codex/.test(name)) return "openai";
  if (/gemini|google|antigravity|neon|carbon/.test(name)) return "gemini";
  if (/grok|xai/.test(name)) return "grok";
  if (/deepseek/.test(name)) return "deepseek";
  return "other";
}

// Incremental JSONL reader and folder: O(appended bytes) instead of re-reading full history.
export class RepoCache {
  constructor(tracker, { maxHistory = 100, maxTaskLog = 30 } = {}) {
    this.tracker = tracker;
    this.file = path.join(tracker, "events.jsonl");
    this.maxHistory = maxHistory;
    this.maxTaskLog = maxTaskLog;
    this.reset();
  }

  reset() {
    this.byteOffset = 0;
    this.tail = "";
    this.rev = 0;
    this.epoch = crypto.randomBytes(4).toString("hex");
    this.totalEvents = 0;
    this.firstTs = null;
    this.lastTs = null;
    this.name = path.basename(path.dirname(this.tracker));
    this.about = "";
    this.harness = null;
    this.tasks = new Map();
    this.facts = new Map();
    this.attempts = new Map();
    this.workflows = new Map();
    this.spend = {};
    this.budgets = {};
    this.worktreeLimit = WORKTREE_LIMIT;
    this.pendingActions = new Map();
    this.recentEvents = [];
  }

  // The one set of rules that turns the log into tasks, facts and flows, for any list of events.
  static fromEvents(events) {
    const cache = new RepoCache(path.join(os.tmpdir(), "work-tracker-fold", ".tracker"));
    for (const event of events) cache.applyEvent(event);
    return cache;
  }

  applyEvent(event) {
    const index = this.totalEvents++;
    const rev = this.rev + 1;
    if (!this.firstTs && event.ts) this.firstTs = event.ts;
    if (event.ts) this.lastTs = event.ts;
    if (event.project) this.name = event.project;
    if (event.about != null) this.about = event.about;
    if (event.harness) this.harness = event.harness;
    if (event.budget) this.budgets[event.budget.provider] = event.budget.tokens;
    if (event.worktreeLimit != null) this.worktreeLimit = event.worktreeLimit;
    if (event.ack) {
      this.pendingActions.delete(event.ack);
      this.pushRecent(index, event);
      return;
    }
    if (event.actionId) {
      this.pendingActions.set(event.actionId, {
        actionId: event.actionId,
        kind: event.steer ? "action" : "answer",
        ts: event.ts,
        id: event.id ?? (event.fact ? `fact:${event.fact}` : undefined),
        thread: event.targetThread ?? null,
        steer: event.steer ?? null,
        answer: event.answer ?? null,
        question: event.question ?? null,
        summary: event.summary ?? null,
      });
    }
    if (event.id) {
      if (!this.tasks.has(event.id)) {
        this.tasks.set(event.id, {
          id: event.id, title: event.id, parent: null, status: "planned", kind: "task",
          tokens: 0, logCount: 0, log: [],
        });
      }
      const task = this.tasks.get(event.id);
      task.rev = rev;
      // The agent's turn ended without a report: flag the task, but it is not news, so lastTs stays.
      if (event.idle) {
        task.idle = event.ts;
        return;
      }
      delete task.idle;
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
      if (event.tokens) {
        const who = providerOf(event.model || task.model);
        task.tokens += event.tokens;
        this.spend[who] = (this.spend[who] || 0) + event.tokens;
      }
      if (event.status === "working" && !task.started) task.started = event.ts;
      if (event.status) task.ended = event.status === "working" ? null : event.ts;
      task.lastTs = event.ts;
      task.logCount += 1;
      const compactLog = { ts: event.ts };
      for (const k of ["status", "progress", "note", "ask", "answer", "until", "after", "blocker", "img", "steer", "actionId"]) {
        if (event[k] != null) compactLog[k] = event[k];
      }
      task.log.push(compactLog);
      if (task.log.length > this.maxTaskLog) task.log.shift();
    }
    if (event.fact) applyFact(this.facts, event).rev = rev;
    if (event.attempt) {
      applyAttempt(this.attempts, event).rev = rev;
      if (event.fixes && this.attempts.has(event.fixes)) this.attempts.get(event.fixes).rev = rev;
    }
    // An orchestrator's graph: the latest registration wins, earlier ones stay in the log.
    if (event.workflow) {
      this.workflows.set(event.workflow, {
        id: event.workflow, title: event.title || event.workflow, desc: event.desc || "",
        steps: event.steps || [], edges: event.edges || [], ts: event.ts,
        agent: event.agent, thread: event.thread, model: event.model, rev,
      });
    }
    this.pushRecent(index, event);
  }

  pushRecent(index, event) {
    const row = { index, ts: event.ts };
    for (const k of ["project", "about", "id", "title", "parent", "kind", "status", "progress", "note", "model", "agent", "tokens", "ask", "answer", "img", "steer", "ack", "archived", "fact", "text", "type", "state", "by", "reason", "attempt", "task", "result", "lesson", "workflow"]) {
      if (event[k] != null) row[k] = event[k];
    }
    this.recentEvents.push(row);
    if (this.recentEvents.length > this.maxHistory) this.recentEvents.shift();
  }

  // Read only newly appended bytes from events.jsonl. Returns number of new events parsed.
  sync() {
    if (!fs.existsSync(this.file)) return 0;
    const stat = fs.statSync(this.file);
    if (stat.size < this.byteOffset) this.reset();
    if (stat.size === this.byteOffset) return 0;
    const delta = stat.size - this.byteOffset;
    const buf = Buffer.alloc(delta);
    const fd = fs.openSync(this.file, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, delta, this.byteOffset);
    } finally {
      fs.closeSync(fd);
    }
    this.byteOffset += bytesRead;
    const text = this.tail + buf.toString("utf8", 0, bytesRead);
    const lines = text.split("\n");
    this.tail = lines.pop() ?? "";
    let added = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        this.applyEvent(JSON.parse(line));
        added += 1;
      } catch {}
    }
    if (added > 0) this.rev += 1;
    return added;
  }

  snapshot({ slug = null, usage = null, harness = null, hub = null, heartbeats = null, since = null, epoch = null } = {}) {
    this.sync();
    // A client that already holds rev `since` of this cache gets only the items changed after it.
    const delta = since != null && epoch === this.epoch && since <= this.rev;
    const fresh = (map) => [...map.values()].filter((x) => !delta || x.rev > since);
    // Finished tasks keep only their last few log lines here; the full story is in History.
    const items = fresh(this.tasks).map((t) => (t.status === "done" || t.status === "dropped") && t.log.length > CLOSED_LOG
      ? { ...t, log: t.log.slice(-CLOSED_LOG) } : t);
    const pending = [...this.pendingActions.values()];
    const historyStart = this.recentEvents.length ? this.recentEvents[0].index : this.totalEvents;
    return {
      mode: delta ? "delta" : "snapshot",
      rev: this.rev,
      epoch: this.epoch,
      ...(delta ? { since } : {}),
      slug,
      name: this.name,
      about: this.about || "",
      harness: harness || this.harness || null,
      firstTs: this.firstTs,
      lastTs: this.lastTs,
      totalEvents: this.totalEvents,
      historyStart,
      historyHasMore: historyStart > 0,
      items,
      facts: fresh(this.facts),
      attempts: fresh(this.attempts),
      workflows: fresh(this.workflows),
      spend: this.spend,
      budgets: this.budgets,
      pending,
      recentEvents: this.recentEvents,
      usage: usage || null,
      hub: hub || null,
      heartbeats: heartbeats || null,
    };
  }

  summary({ slug, usage = null, heartbeatAt = null, beats = null, now = Date.now() } = {}) {
    this.sync();
    const all = [...this.tasks.values()].filter((t) => t.kind !== "wish");
    const wishes = [...this.tasks.values()].filter((t) => t.kind === "wish" && t.status !== "pruned");
    const parentIds = new Set(all.map((t) => t.parent).filter(Boolean));
    const leaves = all.filter((t) => !parentIds.has(t.id) && t.status !== "dropped");
    const done = leaves.filter((t) => t.status === "done").length;
    const working = all.filter((t) => t.status === "working");
    const waiting = all.filter((t) => t.status === "waiting" && !t.answer && !isBlocked(t, this.tasks, now));
    const blocked = all.filter((t) => t.status !== "done" && t.status !== "dropped" && isBlocked(t, this.tasks, now));
    const sessions = usage?.rows ?? [];
    const lastSessMs = sessions.reduce((max, row) => Math.max(max, Date.parse(row.last || "") || 0), 0);
    const hbMs = heartbeatAt ? Date.parse(heartbeatAt) || 0 : 0;
    const stalled = working.filter((t) => isStalled(t, { beats, lastSessMs, anyBeatMs: hbMs, now }));
    const reportedTok = Object.values(this.spend).reduce((s, n) => s + n, 0);
    const sessionTok = sessions.reduce((s, r) => s + (r.input || 0) + (r.output || 0), 0);
    const highlights = [];
    for (const t of waiting.slice(0, 2)) {
      highlights.push({ kind: "ask", id: t.id, title: t.title, text: t.ask?.question || t.note || "" });
    }
    if (highlights.length < 2) {
      for (const t of stalled.slice(0, 2 - highlights.length)) {
        highlights.push({ kind: "stalled", id: t.id, title: t.title, text: t.note || "" });
      }
    }
    if (!highlights.length) {
      for (const t of working.slice(0, 1)) {
        highlights.push({ kind: "working", id: t.id, title: t.title, text: t.note || "" });
      }
    }
    return {
      slug,
      name: this.name,
      about: this.about || "",
      root: path.dirname(this.tracker),
      rev: this.rev,
      lastTs: this.lastTs,
      heartbeatAt,
      working: working.length,
      waiting: waiting.length,
      stalled: stalled.length,
      facts: [...this.facts.values()].filter((f) => f.state !== "dropped").length,
      challengedFacts: [...this.facts.values()].filter((f) => f.state === "challenged").length,
      blocked: blocked.length,
      done,
      total: leaves.length,
      wishes: wishes.length,
      pendingCount: this.pendingActions.size,
      tokens: reportedTok + sessionTok,
      highlights,
    };
  }
}

export function readEventsPage(tracker, { before = Infinity, limit = 100 } = {}) {
  const file = path.join(tracker, "events.jsonl");
  if (!fs.existsSync(file)) return { events: [], total: 0, start: 0, end: 0, hasMore: false };
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  const end = Math.min(lines.length, Number.isFinite(before) ? Math.max(0, before) : lines.length);
  const start = Math.max(0, end - Math.min(250, Math.max(1, limit)));
  const events = [];
  for (let i = start; i < end; i++) {
    try { events.push({ index: i, ...JSON.parse(lines[i]) }); } catch {}
  }
  return { events, total: lines.length, start, end, hasMore: start > 0 };
}

// A working task is stalled when its agent stopped without reporting, or nothing came from its
// own thread for STALL_MS. Repo-wide signals only count for tasks with no known thread, or one
// busy session would hide every other agent's silence.
export function isStalled(task, { beats = null, lastSessMs = 0, anyBeatMs = 0, now = Date.now() } = {}) {
  if (task.status !== "working" || task.kind === "wish") return false;
  if (task.idle) return true;
  let newest = task.lastTs ? Date.parse(task.lastTs) || 0 : 0;
  if (task.thread) {
    for (const hb of beats || []) if (hb.thread === task.thread) newest = Math.max(newest, Date.parse(hb.at) || 0);
  } else {
    newest = Math.max(newest, lastSessMs, anyBeatMs);
  }
  return newest > 0 && now - newest >= STALL_MS;
}

export function appendRawEvent(tracker, fields, env = process.env) {
  const event = { ts: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  // Only stamp agent thread on non-click task events so owner clicks never overwrite task.thread.
  const thread = (fields.id || fields.fact || fields.attempt || fields.workflow) && !fields.actionId && !fields.ack && fields.by !== "owner" && fields.thread === undefined ? detectThread(env) : undefined;
  for (const [key, value] of Object.entries(fields)) if (value != null) event[key] = value;
  if (thread) event.thread = thread;
  fs.appendFileSync(path.join(tracker, "events.jsonl"), `${JSON.stringify(event)}\n`);
  if (event.actionId) fs.writeFileSync(pendingFlag(tracker), "");
  return event;
}

// Present while owner clicks wait for an agent, so hooks skip reading the log when nothing waits.
export function pendingFlag(tracker) {
  return path.join(tracker, "pending");
}

export function readStoredHarness(tracker) {
  const file = path.join(tracker, "events.js");
  if (!fs.existsSync(file)) return null;
  const match = /"harness":"([^"]+)"/.exec(fs.readFileSync(file, "utf8").slice(0, 1024));
  return match ? match[1] : null;
}

// Write a bounded, lean offline snapshot to .tracker/events.js so file:// stays fast at any history size.
// The offline copy (events.js) serves the page opened as a file. While a hub runs, the hub owns it
// and rewrites it at most every OFFLINE_MS, so agents never pay for it on each update.
export const OFFLINE_MS = 30_000;
export function writeOfflineSnapshot(tracker, { env = process.env, cache = null, hub = undefined, force = false } = {}) {
  if (!force && (hub || readServer(env))) return { reg: null, snapshot: null, skipped: true };
  const store = cache ?? new RepoCache(tracker, { maxHistory: 60, maxTaskLog: 20 });
  store.sync();
  const reg = registerRepo(tracker, store.name, env);
  const harness = detectHarness(env) ?? store.harness ?? readStoredHarness(tracker);
  const activeHub = hub !== undefined ? hub : (() => {
    const info = readServer(env);
    return info ? { port: info.port, token: info.token, slug: reg.slug } : null;
  })();
  const snap = store.snapshot({ slug: reg.slug, harness, hub: activeHub });
  if (snap.recentEvents.length > 60) {
    snap.recentEvents = snap.recentEvents.slice(-60);
    snap.historyStart = snap.recentEvents[0].index;
    snap.historyHasMore = snap.historyStart > 0;
  }
  const draft = path.join(tracker, `events.js.tmp-${process.pid}-${crypto.randomBytes(2).toString("hex")}`);
  fs.writeFileSync(draft, `window.TRACKER = ${JSON.stringify(snap)};\n`);
  fs.renameSync(draft, path.join(tracker, "events.js"));
  return { reg, snapshot: snap };
}

// Validate and durably queue owner answers in events.jsonl with unique actionIds.
export function recordAnswers(tracker, answers, { env = process.env, cache = null, hub = undefined } = {}) {
  const store = cache ?? new RepoCache(tracker);
  store.sync();
  const open = new Map(asking(store.tasks).map((task) => [task.id, task]));
  if (!Array.isArray(answers) || !answers.length) refuse("no answers");
  const rows = answers.map(({ id, choice, text } = {}) => {
    const task = open.get(id);
    if (!task) refuse(`\`${id}\` has no open question`);
    open.delete(id);
    const reply = {};
    if (choice) reply.choice = task.ask.options.includes(choice) ? choice : refuse(`\`${choice}\` is not an option for \`${id}\``);
    if (typeof text === "string" && text.trim()) reply.text = text.trim();
    if (!reply.choice && !reply.text) refuse(`empty answer for \`${id}\``);
    const summary = `${id}: ${task.ask.question} -> ${[reply.choice, reply.text].filter(Boolean).join("; ")}`;
    return { id, question: task.ask.question, answer: reply, targetThread: task.thread ?? undefined, summary };
  });
  const actionIds = [];
  for (const row of rows) {
    const actionId = `act-${crypto.randomBytes(4).toString("hex")}`;
    actionIds.push(actionId);
    appendRawEvent(tracker, {
      id: row.id,
      answer: row.answer,
      question: row.question,
      actionId,
      targetThread: row.targetThread,
      summary: row.summary,
    }, env);
  }
  writeOfflineSnapshot(tracker, { env, cache, hub });
  return { actionIds, lines: rows.map((r) => r.summary) };
}

// Validate and durably queue one interactive board action in events.jsonl.
export function recordAction(tracker, action, { env = process.env, cache = null, hub = undefined } = {}) {
  if (!action || typeof action !== "object") refuse("missing action");
  const { type, id, text, until } = action;
  const store = cache ?? new RepoCache(tracker);
  store.sync();
  const noteText = typeof text === "string" && text.trim() ? text.trim() : "";
  const actionId = `act-${crypto.randomBytes(4).toString("hex")}`;

  // Architecture actions can target a code module, cycle, or boundary edge without an existing task id.
  if (type === "arch" || type === "arch-wish") {
    const target = typeof action.target === "string" && action.target.trim() ? action.target.trim() : "";
    const detailText = noteText || target;
    if (!detailText) refuse("missing architecture target or note");
    if (type === "arch-wish") {
      const slug = `arch-${target.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || actionId.slice(4)}`;
      let wishId = slug;
      for (let i = 2; store.tasks.has(wishId); i++) wishId = `${slug}-${i}`;
      const title = action.title ? String(action.title).trim() : `Refactor ${target || "architecture issue"}`;
      const summary = `action arch-wish ${wishId}: ${title}${noteText ? ` -> ${noteText}` : ""}`;
      appendRawEvent(tracker, {
        id: wishId, title, kind: "wish", status: "idea", tag: "arch",
        desc: noteText || target, note: "Added from Architecture tab",
        actionId, steer: { type, target, ...(noteText ? { text: noteText } : {}) }, summary,
      }, env);
      writeOfflineSnapshot(tracker, { env, cache, hub });
      return { actionIds: [actionId], lines: [summary] };
    }
    const mode = action.mode === "discuss" ? "discuss" : "fix";
    const summary = `action arch-${mode}: ${target ? `${target} -> ` : ""}${noteText || "inspect and clean up this dependency"}`;
    appendRawEvent(tracker, {
      actionId,
      steer: { type: `arch-${mode}`, target, text: noteText || undefined },
      note: summary,
      summary,
    }, env);
    writeOfflineSnapshot(tracker, { env, cache, hub });
    return { actionIds: [actionId], lines: [summary] };
  }

  if (String(type || "").startsWith("fact-")) {
    const lines = recordFactAction(tracker, store, action, actionId, env);
    writeOfflineSnapshot(tracker, { env, cache, hub });
    return { actionIds: type === "fact-challenge" ? [actionId] : [], lines };
  }

  // One click asks an agent to check every item that needs the owner's eye; any session may pick it up.
  if (type === "check") {
    const ids = [...new Set(Array.isArray(action.ids) ? action.ids : [])];
    if (!ids.length) refuse("nothing to check");
    const rows = ids.map((each) => {
      const task = store.tasks.get(each);
      if (!task) refuse(`unknown item \`${each}\``);
      const why = task.ask ? `asks "${task.ask}"` : task.status === "working" ? "no update in a while" : `is ${task.status}`;
      return { task, why };
    });
    const ask = noteText ? ` Owner adds: ${noteText}` : "";
    const actionIds = [];
    const lines = rows.map(({ task, why }) => {
      const checkId = `act-${crypto.randomBytes(4).toString("hex")}`;
      const summary = `action check ${task.id}: ${task.title} (${why}) -> check its real state, update the tracker, and say in chat where it stands.${ask}`;
      appendRawEvent(tracker, { id: task.id, actionId: checkId, steer: { type, ...(noteText ? { text: noteText } : {}) }, summary }, env);
      actionIds.push(checkId);
      return summary;
    });
    writeOfflineSnapshot(tracker, { env, cache, hub });
    return { actionIds, lines };
  }

  const item = store.tasks.get(id);
  if (!item) refuse(`unknown item \`${id}\``);
  const base = {
    id,
    actionId,
    targetThread: item.thread ?? undefined,
    steer: { type, ...(noteText ? { text: noteText } : {}), ...(until ? { until } : {}) },
  };
  let summary = "";
  let patch = null;
  if (type === "pause") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    summary = `action pause ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`;
    patch = { status: "paused", note: noteText || "Paused from tracker" };
  } else if (type === "resume") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    summary = `action resume ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`;
    patch = { status: "working", note: noteText || "Resumed from tracker" };
  } else if (type === "snooze") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    const date = parseUntil(until);
    if (!date) refuse("snooze requires a date");
    summary = `action snooze ${id}: ${item.title} -> until ${date}`;
    patch = { until: date, note: noteText || `Snoozed until ${date} from tracker` };
  } else if (type === "wake") {
    if (item.kind === "wish") refuse(`\`${id}\` is a wish, not a task`);
    summary = `action wake ${id}: ${item.title}`;
    patch = { until: "", blocker: "", note: noteText || "Woken from tracker" };
  } else if (type === "promote") {
    if (item.kind !== "wish") refuse(`\`${id}\` is already in the work tree`);
    summary = `action promote ${id}: ${item.title} -> next`;
    patch = { kind: "task", status: "next", note: noteText || "Promoted from tracker" };
  } else if (type === "prune") {
    if (item.kind !== "wish") refuse(`\`${id}\` is a task, not a wish; use \`set ${id} dropped\``);
    summary = `action prune ${id}: ${item.title}${noteText ? ` -> ${noteText}` : ""}`;
    patch = { status: "pruned", note: noteText || "Pruned from tracker" };
  } else if (type === "discuss") {
    // Route to whichever active agent session wakes next, not an old session that logged the wish.
    base.targetThread = undefined;
    const lead = item.desc ? ` (${item.desc.split("\n")[0].trim()})` : "";
    summary = `action discuss ${id}: ${item.title}${lead} -> owner wants to discuss this ${item.kind === "wish" ? "wishlist idea" : "item"}${noteText ? `: ${noteText}` : " (share tradeoffs, rough effort, and a recommendation)"}`;
    patch = { note: noteText ? `Discuss: ${noteText}` : "Requested discussion from tracker" };
  } else if (type === "nudge") {
    if (!noteText) refuse("empty steer message");
    summary = `action steer ${id}: ${item.title} -> ${noteText}`;
    patch = { note: `Owner: ${noteText}` };
  } else {
    refuse(`unknown action: ${type}`);
  }
  appendRawEvent(tracker, { ...base, ...patch, summary }, env);
  writeOfflineSnapshot(tracker, { env, cache, hub });
  return { actionIds: [actionId], lines: [summary] };
}

// The owner edits, drops, restores and adds facts directly; a challenge also goes to the agent that logged it.
function recordFactAction(tracker, store, action, actionId, env) {
  const { type } = action;
  const text = typeof action.text === "string" ? action.text.trim() : "";
  const factType = typeof action.factType === "string" ? action.factType.trim() : undefined;
  if (type === "fact-add") {
    if (!text) refuse("a fact needs text");
    const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || actionId.slice(4);
    let id = slug;
    for (let i = 2; store.facts.has(id); i++) id = `${slug}-${i}`;
    appendRawEvent(tracker, { fact: id, text, type: factType || "", state: "active", by: "owner", source: "owner" }, env);
    return [`fact ${id} added`];
  }
  const fact = store.facts.get(action.fact);
  if (!fact) refuse(`unknown fact \`${action.fact}\``);
  const id = fact.id;
  if (type === "fact-edit") {
    if (!text && factType == null) refuse("nothing to change");
    appendRawEvent(tracker, {
      fact: id, by: "owner",
      ...(text && text !== fact.text ? { text } : {}),
      ...(factType != null && factType !== fact.type ? { type: factType } : {}),
      ...(action.restore ? { restore: action.restore, reason: `restored the version from ${action.restore}` } : {}),
    }, env);
    return [`fact ${id} edited`];
  }
  if (type === "fact-drop") {
    appendRawEvent(tracker, { fact: id, state: "dropped", by: "owner", reason: text || "dropped by owner" }, env);
    return [`fact ${id} dropped`];
  }
  if (type === "fact-keep") {
    appendRawEvent(tracker, { fact: id, state: "active", by: "owner", reason: text || "kept by owner" }, env);
    return [`fact ${id} kept`];
  }
  if (type === "fact-challenge") {
    if (!text) refuse("say why you doubt it");
    const logger = [...fact.versions].reverse().find((v) => v.thread && v.by !== "owner");
    const summary = `action fact-challenge ${id}: "${fact.text}" -> owner doubts this fact: ${text}. `
      + `Check it, then confirm it (track.mjs fact ${id} --status active --note "evidence") or fix it (track.mjs fact ${id} "corrected text").`;
    appendRawEvent(tracker, {
      fact: id, state: "challenged", by: "owner", reason: text,
      actionId, targetThread: logger?.thread ?? undefined, steer: { type, text }, summary,
    }, env);
    return [summary];
  }
  refuse(`unknown action: ${type}`);
}

function withDrainLock(tracker, fn) {
  const lockFile = path.join(tracker, ".drain.lock");
  let fd = null;
  const deadline = Date.now() + 2000;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, "wx");
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 5000) fs.rmSync(lockFile, { force: true });
      } catch {}
      if (Date.now() >= deadline) break;
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.rmSync(lockFile, { force: true }); } catch {}
    }
  }
}

export function listPending(tracker, { thread = null, all = false, kinds = null } = {}) {
  const store = new RepoCache(tracker);
  store.sync();
  return [...store.pendingActions.values()].filter((entry) => {
    if (kinds && !kinds.includes(entry.kind)) return false;
    if (all || !thread) return true;
    return !entry.thread || entry.thread === thread;
  });
}

export function ackActions(tracker, actionIds, by, { env = process.env, cache = null, hub = undefined } = {}) {
  if (!Array.isArray(actionIds) || !actionIds.length) return;
  withDrainLock(tracker, () => {
    for (const actionId of actionIds) {
      if (actionId) appendRawEvent(tracker, { ack: actionId, by: by || undefined }, env);
    }
    writeOfflineSnapshot(tracker, { env, cache, hub });
  });
}

// Exact-once delivery: claim matching unacked clicks/answers, append ack rows, return summary lines.
export function drainPending(tracker, { thread = null, all = false, kinds = null, env = process.env } = {}) {
  if (!fs.existsSync(pendingFlag(tracker))) return [];
  return withDrainLock(tracker, () => {
    const store = new RepoCache(tracker);
    store.sync();
    const matched = [...store.pendingActions.values()].filter((entry) => {
      if (kinds && !kinds.includes(entry.kind)) return false;
      if (all || !thread) return true;
      return !entry.thread || entry.thread === thread;
    });
    if (matched.length === store.pendingActions.size) fs.rmSync(pendingFlag(tracker), { force: true });
    if (!matched.length) return [];
    const lines = [];
    for (const entry of matched) {
      appendRawEvent(tracker, { ack: entry.actionId, by: thread || undefined }, env);
      lines.push(entry.summary || `${entry.id}: ${entry.kind}`);
    }
    writeOfflineSnapshot(tracker, { env, cache: store });
    return lines;
  });
}
