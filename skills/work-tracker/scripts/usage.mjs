// Reads what coding agents already log on this machine (Claude Code, Codex, Grok, Antigravity)
// and sums the tokens they spent in a project.
// Only counts are kept: no prompts, replies or file contents leave the session logs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;

function files(folder, found = []) {
  if (!fs.existsSync(folder)) return found;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) files(full, found);
    else if (entry.name.endsWith(".jsonl")) found.push(full);
  }
  return found;
}

function slice(file, start, length) {
  const buffer = Buffer.alloc(length);
  const handle = fs.openSync(file, "r");
  const read = fs.readSync(handle, buffer, 0, length, start);
  fs.closeSync(handle);
  return buffer.toString("utf8", 0, read);
}

function parsed(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// Fast worktree-to-main-repo check without spawning git: reads the 1-line .git pointer file.
function worktreeMainRoot(dir, memo) {
  if (memo.has(dir)) return memo.get(dir);
  let main = null;
  try {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (m) {
        const gitDir = path.resolve(dir, m[1].trim());
        const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
        const idx = gitDir.indexOf(marker);
        if (idx > 0) main = gitDir.slice(0, idx);
      }
    }
  } catch {}
  memo.set(dir, main);
  return main;
}

// Read whole lines from `start`, a chunk at a time, so a log of any size never becomes one string.
// Returns the offset just past the last line that ends in a newline.
function eachLine(file, start, onLine, chunkBytes = 4 * 1024 * 1024) {
  const handle = fs.openSync(file, "r");
  const buffer = Buffer.alloc(chunkBytes);
  let offset = start;
  let carry = Buffer.alloc(0);
  try {
    for (;;) {
      const read = fs.readSync(handle, buffer, 0, chunkBytes, offset + carry.length);
      if (!read) break;
      const data = carry.length ? Buffer.concat([carry, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      let from = 0;
      for (let nl = data.indexOf(10, from); nl !== -1; nl = data.indexOf(10, from)) {
        onLine(data.toString("utf8", from, nl));
        from = nl + 1;
      }
      offset += from;
      carry = Buffer.from(data.subarray(from));
    }
    // A last line with no newline yet is read too, but the offset stays before it, so the next scan
    // reads it again whole. Callers must treat a repeated line as the same reply, not a new one.
    if (carry.length) onLine(carry.toString("utf8"));
  } finally {
    fs.closeSync(handle);
  }
  return offset;
}

// Claude Code: one folder per project, one line per reply chunk; the last chunk of a reply has its final count.
// A growing session is read from where the last scan stopped: `prev` keeps the folded totals and the
// reply still in progress, so a 500 MB log costs only its new bytes.
export function claudeSession(file, projectFolder, prev = null) {
  const nested = path.relative(projectFolder, file).split(path.sep);
  const groups = new Map((prev?.groups || []).map((g) => [`${g.kind} ${g.model}`, { ...g }]));
  const fold = (reply) => {
    const kind = reply.side || nested.length > 1 ? "subagent" : "main";
    const key = `${kind} ${reply.model}`;
    if (!groups.has(key)) {
      groups.set(key, {
        tool: "claude code", session: nested[0].replace(".jsonl", ""), kind, model: reply.model,
        input: 0, cached: 0, output: 0, turns: 0, last: reply.at,
      });
    }
    const group = groups.get(key);
    group.input += (reply.usage.input_tokens ?? 0) + (reply.usage.cache_creation_input_tokens ?? 0);
    group.cached += reply.usage.cache_read_input_tokens ?? 0;
    group.output += reply.usage.output_tokens ?? 0;
    group.turns += 1;
    if (reply.at > group.last) group.last = reply.at;
  };
  let open = prev?.open ?? null;
  const offset = eachLine(file, prev?.offset ?? 0, (line) => {
    if (!line.includes('"usage"')) return;
    const row = parsed(line);
    const message = row?.message;
    if (!message?.usage || !message.id) return;
    if (open && open.id !== message.id) fold(open);
    open = { id: message.id, usage: message.usage, model: message.model, side: row.isSidechain, at: row.timestamp };
  });
  const state = { offset, groups: [...groups.values()].map((g) => ({ ...g })), open };
  if (open) fold(open);
  return { rows: [...groups.values()], state };
}

// Codex: sessions are filed by date; each keeps a running total, so the last count is the whole session.
export function codexSession(file, root = null) {
  const size = fs.statSync(file).size;
  const head = slice(file, 0, Math.min(size, HEAD_BYTES));
  const where = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
  const cwd = where && parsed(`"${where[1]}"`);
  if (root && cwd !== root && !cwd?.startsWith(root + path.sep)) return { cwd, rows: [] };
  const tail = size > HEAD_BYTES ? slice(file, Math.max(0, size - TAIL_BYTES), TAIL_BYTES) : "";
  let count;
  let model;
  for (const line of `${head}\n${tail}`.split("\n")) {
    if (line.includes('"token_count"')) count = parsed(line) ?? count;
    else if (line.includes('"turn_context"')) model = parsed(line)?.payload?.model ?? model;
  }
  const total = count?.payload?.info?.total_token_usage;
  if (!total) return { cwd, rows: [] };
  const window = count.payload.rate_limits?.primary;
  return {
    cwd,
    rows: [{
      tool: "codex", session: path.basename(file, ".jsonl"), model: model ?? "unknown",
      kind: /"source":\{"subagent"/.test(head) ? "subagent" : "main",
      input: total.input_tokens - (total.cached_input_tokens ?? 0), cached: total.cached_input_tokens ?? 0,
      output: total.output_tokens, turns: 0, last: count.timestamp,
    }],
    limit: window && {
      tool: "codex", used: window.used_percent, minutes: window.window_minutes,
      resets: window.resets_at, at: count.timestamp,
    },
  };
}

// Grok: sessions live under ~/.grok/sessions/<urlEncodedCwd>/<sessionId>/usage.json.
export function grokSession(file) {
  const data = parsed(fs.readFileSync(file, "utf8"));
  const modelUsage = data?.session?.modelUsage;
  if (!modelUsage || typeof modelUsage !== "object") return { rows: [] };
  const session = data.sessionId || path.basename(path.dirname(file));
  const last = data.updatedAt || new Date(fs.statSync(file).mtimeMs).toISOString();
  const baseTurns = data.session?.turnCount ?? 0;
  const rows = [];
  for (const [model, u] of Object.entries(modelUsage)) {
    const cached = u?.cachedReadTokens ?? 0;
    const input = Math.max(0, (u?.inputTokens ?? 0) - cached) + (u?.cacheCreationTokens ?? 0);
    const output = u?.outputTokens ?? 0;
    if (!input && !cached && !output) continue;
    rows.push({
      tool: "grok", session, kind: "main", model,
      input, cached, output, turns: u?.turnCount ?? baseTurns, last,
    });
  }
  return { rows };
}

// Antigravity (AGY): each conversation logs PLANNER_RESPONSE steps with per-turn token counts in transcript.jsonl.
export function agySession(file, kind = "main", sessionId = null) {
  const session = sessionId || path.basename(path.dirname(path.dirname(path.dirname(file))));
  const groups = new Map();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"input_tokens"') || !line.includes('"PLANNER_RESPONSE"')) continue;
    const row = parsed(line);
    if (!row || row.type !== "PLANNER_RESPONSE") continue;
    const model = row.model || "gemini";
    if (!groups.has(model)) {
      groups.set(model, {
        tool: "antigravity", session, kind, model,
        input: 0, cached: 0, output: 0, turns: 0, last: row.created_at || "",
      });
    }
    const group = groups.get(model);
    group.input += row.input_tokens ?? 0;
    group.cached += row.cache_read_tokens ?? 0;
    group.output += row.output_tokens ?? 0;
    group.turns += 1;
    if (row.created_at && row.created_at > group.last) group.last = row.created_at;
  }
  return { rows: [...groups.values()] };
}

function codexFiles(home, since) {
  const day = new Date(since.getTime() - 86400000).toISOString().slice(0, 10).replaceAll("-", "/");
  const base = path.join(home, ".codex", "sessions");
  const found = [];
  for (const year of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    for (const month of fs.readdirSync(path.join(base, year))) {
      for (const date of fs.readdirSync(path.join(base, year, month))) {
        if (`${year}/${month}/${date}` >= day) files(path.join(base, year, month, date), found);
      }
    }
  }
  return found;
}

function grokUsageFiles(home, root) {
  const base = path.join(home, ".grok", "sessions");
  if (!fs.existsSync(base)) return [];
  const roots = new Set([root]);
  try { roots.add(fs.realpathSync(root)); } catch {}
  const found = [];
  for (const candidateRoot of roots) {
    const folder = path.join(base, encodeURIComponent(candidateRoot));
    if (!fs.existsSync(folder)) continue;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const usageFile = path.join(folder, entry.name, "usage.json");
      if (fs.existsSync(usageFile)) found.push(usageFile);
    }
  }
  return found;
}

function agyDataDirs(home) {
  const dirs = [];
  for (const rel of [[".gemini", "antigravity"], [".gemini", "antigravity-cli"]]) {
    const dir = path.join(home, ...rel);
    if (fs.existsSync(path.join(dir, "conversation_summaries.db"))) dirs.push(dir);
  }
  const t3Base = path.join(home, ".t3", "userdata", "providers", "antigravity");
  if (fs.existsSync(t3Base)) {
    for (const entry of fs.readdirSync(t3Base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(t3Base, entry.name, "antigravity-acp");
      if (fs.existsSync(path.join(dir, "conversation_summaries.db"))) dirs.push(dir);
    }
  }
  return dirs;
}

function parseWorkspaceUris(raw) {
  const list = parsed(raw);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const uri of list) {
    if (typeof uri !== "string") continue;
    try {
      out.push(uri.startsWith("file://") ? fileURLToPath(uri) : uri);
    } catch {}
  }
  return out;
}

function agyDbSignature(dbFile) {
  const st = fs.statSync(dbFile);
  let wal = "";
  const walFile = `${dbFile}-wal`;
  if (fs.existsSync(walFile)) {
    const wst = fs.statSync(walFile);
    wal = `:${wst.size}:${Math.round(wst.mtimeMs)}`;
  }
  return `${st.size}:${Math.round(st.mtimeMs)}${wal}`;
}

function agyConversations(dir, sinceDay, oldCache, nextCache, markDirty) {
  const dbFile = path.join(dir, "conversation_summaries.db");
  const key = `agy-idx:${dbFile}`;
  const sig = agyDbSignature(dbFile);
  const cached = oldCache[key];
  if (cached && cached.sig === sig && cached.sinceDay <= sinceDay) {
    nextCache[key] = cached;
    return cached.rows;
  }
  let rows = [];
  try {
    const sql = `SELECT conversation_id, workspace_uris, parent_conversation_id, last_modified_time FROM conversation_summaries WHERE last_modified_time >= '${sinceDay}'`;
    const out = execFileSync("sqlite3", ["-readonly", "-json", dbFile, sql], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    }).toString().trim();
    const raw = out ? parsed(out) ?? [] : [];
    rows = raw.map((r) => ({
      id: r.conversation_id,
      dirs: parseWorkspaceUris(r.workspace_uris),
      parent: r.parent_conversation_id || "",
      last: r.last_modified_time || "",
    }));
  } catch {
    return [];
  }
  nextCache[key] = { sig, sinceDay, rows };
  markDirty();
  return rows;
}

// Sums every session that touched this project since the tracker started. Unchanged files come from the cache.
export function collect(tracker, since, home = os.homedir(), { cacheFile, writeFile = true } = {}) {
  const root = path.dirname(tracker);
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch {}
  const cachePath = cacheFile ?? path.join(tracker, "usage-cache.json");
  const old = fs.existsSync(cachePath) ? parsed(fs.readFileSync(cachePath, "utf8")) ?? {} : {};
  const cache = cacheFile ? { ...old } : {};
  let dirty = !fs.existsSync(cachePath);
  const markDirty = () => { dirty = true; };
  const rows = [];
  const limits = {};
  const wtMemo = new Map();
  const matchesRoot = (cwd) => {
    if (!cwd) return false;
    if (cwd === root || cwd === realRoot || cwd.startsWith(root + path.sep) || cwd.startsWith(realRoot + path.sep)) return true;
    const wtMain = worktreeMainRoot(cwd, wtMemo);
    return Boolean(wtMain && (wtMain === root || wtMain === realRoot));
  };
  const scan = (file, reader, filterByCwd = false) => {
    const stat = fs.statSync(file);
    if (stat.mtime < since) return;
    const known = old[file];
    const hit = known?.size === stat.size && known.mtime === stat.mtimeMs && (!filterByCwd || "cwd" in known.result);
    // A file that only grew resumes from its saved state; one that shrank starts over.
    const resume = !hit && known?.result?.state && known.size < stat.size ? known.result.state : null;
    let result;
    try {
      result = hit ? known.result : reader(resume);
    } catch {
      return; // one unreadable log never sinks the whole count
    }
    if (!hit) dirty = true;
    cache[file] = { size: stat.size, mtime: stat.mtimeMs, result };
    if (filterByCwd && !matchesRoot(result.cwd)) return;
    rows.push(...result.rows);
    if (result.limit && !(limits[result.limit.tool]?.at > result.limit.at)) limits[result.limit.tool] = result.limit;
  };

  // 1. Claude Code
  const project = path.join(home, ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const file of files(project)) scan(file, (resume) => claudeSession(file, project, resume), false);

  // 2. Codex
  for (const file of codexFiles(home, since)) scan(file, () => codexSession(file), true);

  // 3. Grok
  for (const file of grokUsageFiles(home, root)) scan(file, () => grokSession(file), false);

  // 4. Antigravity (AGY)
  const sinceDay = new Date(since.getTime() - 86400000).toISOString().slice(0, 10);
  for (const dir of agyDataDirs(home)) {
    const convs = agyConversations(dir, sinceDay, old, cache, markDirty);
    for (const conv of convs) {
      if (!conv.dirs.some(matchesRoot)) continue;
      const transcript = path.join(dir, "brain", conv.id, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(transcript)) continue;
      const kind = conv.parent ? "subagent" : "main";
      scan(transcript, () => agySession(transcript, kind, conv.id), false);
    }
  }

  if (dirty) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const cacheTmp = `${cachePath}.tmp-${process.pid}`;
    fs.writeFileSync(cacheTmp, JSON.stringify(cache));
    fs.renameSync(cacheTmp, cachePath);
  }
  const usage = { at: new Date().toISOString(), since: since.toISOString(), rows, limits: Object.values(limits) };
  if (writeFile) {
    const draft = path.join(tracker, "usage.js.tmp");
    fs.writeFileSync(draft, `window.TRACKER_USAGE = ${JSON.stringify(usage)};\n`);
    fs.renameSync(draft, path.join(tracker, "usage.js"));
  }
  return usage;
}

const EDIT_TOOL_RX = /(write|edit|replace|patch|create|multi_?edit|notebook|apply_?patch|save)/i;
const READ_TOOL_RX = /(read|view|outline|code_item)/i;
const AGY_RECENT_CACHE = new Map(); // dbFile -> { sig, rows }

function classifySessionTool(name) {
  if (!name) return null;
  if (EDIT_TOOL_RX.test(name)) return "edit";
  if (READ_TOOL_RX.test(name)) return "read";
  return null;
}

function unquotePath(val) {
  if (typeof val !== "string") return null;
  let s = val.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { s = JSON.parse(s); } catch { s = s.slice(1, -1); }
  }
  return typeof s === "string" && s.trim() ? s.trim() : null;
}

function recentAgyRows(dir, sinceDay) {
  const dbFile = path.join(dir, "conversation_summaries.db");
  if (!fs.existsSync(dbFile)) return [];
  const sig = `${agyDbSignature(dbFile)}:${sinceDay}`;
  const hit = AGY_RECENT_CACHE.get(dbFile);
  if (hit && hit.sig === sig) return hit.rows;
  let rows = [];
  try {
    const sql = `SELECT conversation_id, workspace_uris, parent_conversation_id, last_modified_time FROM conversation_summaries WHERE last_modified_time >= '${sinceDay}' ORDER BY last_modified_time DESC LIMIT 80`;
    const out = execFileSync("sqlite3", ["-readonly", "-json", dbFile, sql], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    }).toString().trim();
    const raw = out ? parsed(out) ?? [] : [];
    rows = raw.map((r) => ({
      id: r.conversation_id,
      dirs: parseWorkspaceUris(r.workspace_uris),
      parent: r.parent_conversation_id || "",
      last: r.last_modified_time || "",
    }));
  } catch {
    return [];
  }
  AGY_RECENT_CACHE.set(dbFile, { sig, rows });
  return rows;
}

function readTailText(file, maxBytes = 192 * 1024) {
  const st = fs.statSync(file);
  if (!st.size) return "";
  const len = Math.min(st.size, maxBytes);
  return slice(file, Math.max(0, st.size - len), len);
}

// Fast live scan of recent local session transcripts across Antigravity (Gemini), Claude Code, Codex, and Grok.
// Returns heartbeat-shaped records with exact file touches (edits & reads) from the last `windowMs`, across main + worktrees.
export function recentAgentActivity(tracker, { windowMs = 2 * 60 * 60 * 1000, worktreePaths = [], home = os.homedir() } = {}) {
  const root = path.dirname(tracker);
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch {}
  const now = Date.now();
  const cutoffMs = now - windowMs;
  const sinceDate = new Date(cutoffMs);
  const sinceDay = new Date(cutoffMs - 86400000).toISOString().slice(0, 10);

  const candidateRoots = new Set([root, realRoot]);
  for (const wt of worktreePaths || []) {
    if (!wt) continue;
    candidateRoots.add(wt);
    try { candidateRoots.add(fs.realpathSync(wt)); } catch {}
  }
  const wtMemo = new Map();
  const matchesRepo = (cwd) => {
    if (!cwd) return false;
    for (const r of candidateRoots) {
      if (cwd === r || cwd.startsWith(r + path.sep)) return true;
    }
    const wtMain = worktreeMainRoot(cwd, wtMemo);
    return Boolean(wtMain && (wtMain === root || wtMain === realRoot));
  };

  const out = [];

  // 1. Antigravity / Gemini transcripts
  for (const dir of agyDataDirs(home)) {
    const convs = recentAgyRows(dir, sinceDay);
    for (const conv of convs) {
      if (!conv.dirs.some(matchesRepo)) continue;
      const trFile = path.join(dir, "brain", conv.id, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(trFile)) continue;
      let st;
      try { st = fs.statSync(trFile); } catch { continue; }
      if (st.mtimeMs < cutoffMs) continue;
      const touchMap = new Map();
      let latestMs = st.mtimeMs;
      let latestFile = null;
      let latestTool = null;
      try {
        for (const line of readTailText(trFile).split("\n")) {
          if (!line.includes('"tool_calls"')) continue;
          const row = parsed(line);
          if (!row || !Array.isArray(row.tool_calls)) continue;
          const ms = Date.parse(row.created_at || "") || st.mtimeMs;
          if (ms < cutoffMs) continue;
          const at = new Date(ms).toISOString();
          for (const tc of row.tool_calls) {
            const kind = classifySessionTool(tc?.name);
            if (!kind) continue;
            const args = tc.args || {};
            const fp = unquotePath(args.Path || args.AbsolutePath || args.TargetFile || args.path || args.file_path);
            if (!fp) continue;
            const prev = touchMap.get(fp);
            const mergedKind = prev?.kind === "edit" && kind !== "edit" ? "edit" : kind;
            touchMap.set(fp, { file: fp, at, kind: mergedKind, tool: tc.name });
            if (ms >= latestMs || !latestFile) { latestMs = Math.max(latestMs, ms); latestFile = fp; latestTool = tc.name; }
          }
        }
      } catch {}
      if (touchMap.size) {
        out.push({
          agent: "agy",
          provider: "gemini",
          thread: conv.id,
          at: new Date(latestMs).toISOString(),
          tool: latestTool,
          file: latestFile,
          touches: [...touchMap.values()],
        });
      }
    }
  }

  // 2. Claude Code sessions (main checkout + every worktree project dir + subagents)
  const claudeBase = path.join(home, ".claude", "projects");
  if (fs.existsSync(claudeBase)) {
    const encodedDirs = new Set([...candidateRoots].map((r) => path.join(claudeBase, r.replace(/[^a-zA-Z0-9]/g, "-"))));
    for (const projDir of encodedDirs) {
      for (const file of files(projDir)) {
        let st;
        try { st = fs.statSync(file); } catch { continue; }
        if (st.mtimeMs < cutoffMs) continue;
        const touchMap = new Map();
        let latestMs = st.mtimeMs;
        let latestFile = null;
        let latestTool = null;
        try {
          for (const line of readTailText(file).split("\n")) {
            if (!line.includes('"tool_use"')) continue;
            const row = parsed(line);
            const blocks = row?.message?.content;
            if (!Array.isArray(blocks)) continue;
            const ms = Date.parse(row.timestamp || "") || st.mtimeMs;
            if (ms < cutoffMs) continue;
            const at = new Date(ms).toISOString();
            for (const b of blocks) {
              if (b?.type !== "tool_use") continue;
              const kind = classifySessionTool(b.name);
              if (!kind) continue;
              const fp = unquotePath(b.input?.file_path || b.input?.notebook_path || b.input?.path);
              if (!fp) continue;
              const prev = touchMap.get(fp);
              const mergedKind = prev?.kind === "edit" && kind !== "edit" ? "edit" : kind;
              touchMap.set(fp, { file: fp, at, kind: mergedKind, tool: b.name });
              if (ms >= latestMs || !latestFile) { latestMs = Math.max(latestMs, ms); latestFile = fp; latestTool = b.name; }
            }
          }
        } catch {}
        if (touchMap.size) {
          out.push({
            agent: "claude",
            provider: "claude",
            thread: path.basename(file, ".jsonl"),
            at: new Date(latestMs).toISOString(),
            tool: latestTool,
            file: latestFile,
            touches: [...touchMap.values()],
          });
        }
      }
    }
  }

  // 3. Codex sessions (cwd-matched across main + worktrees, parsing apply_patch + file tool args)
  for (const file of codexFiles(home, sinceDate)) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    if (st.mtimeMs < cutoffMs) continue;
    let cwd = null;
    try {
      const head = slice(file, 0, Math.min(st.size, 32 * 1024));
      const where = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
      cwd = where && parsed(`"${where[1]}"`);
    } catch { continue; }
    if (!matchesRepo(cwd)) continue;
    const touchMap = new Map();
    let latestMs = st.mtimeMs;
    let latestFile = null;
    let latestTool = null;
    try {
      for (const line of readTailText(file).split("\n")) {
        if (!line.includes("apply_patch") && !line.includes("Update File:") && !line.includes("Add File:") && !line.includes("file_path")) continue;
        const row = parsed(line);
        const ms = Date.parse(row?.timestamp || "") || st.mtimeMs;
        if (ms < cutoffMs) continue;
        const at = new Date(ms).toISOString();
        const rawText = typeof row?.payload?.input === "string"
          ? row.payload.input
          : (typeof row?.payload?.arguments === "string" ? row.payload.arguments : "");
        if (!rawText) continue;
        for (const m of rawText.matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\n"\\]+)/g)) {
          const fp = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(cwd, m[1].trim());
          touchMap.set(fp, { file: fp, at, kind: "edit", tool: "apply_patch" });
          latestMs = Math.max(latestMs, ms); latestFile = fp; latestTool = "apply_patch";
        }
      }
    } catch {}
    if (touchMap.size) {
      out.push({
        agent: "codex",
        provider: "openai",
        thread: path.basename(file, ".jsonl"),
        at: new Date(latestMs).toISOString(),
        tool: latestTool,
        file: latestFile,
        touches: [...touchMap.values()],
      });
    }
  }

  // 4. Grok sessions (main + worktrees)
  const grokBase = path.join(home, ".grok", "sessions");
  if (fs.existsSync(grokBase)) {
    for (const r of candidateRoots) {
      const folder = path.join(grokBase, encodeURIComponent(r));
      if (!fs.existsSync(folder)) continue;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const evFile = path.join(folder, entry.name, "events.jsonl");
        if (!fs.existsSync(evFile)) continue;
        let st;
        try { st = fs.statSync(evFile); } catch { continue; }
        if (st.mtimeMs < cutoffMs) continue;
        const touchMap = new Map();
        let latestMs = st.mtimeMs;
        let latestFile = null;
        try {
          for (const line of readTailText(evFile).split("\n")) {
            if (!line.includes("path")) continue;
            const row = parsed(line);
            const ms = Date.parse(row?.timestamp || row?.at || "") || st.mtimeMs;
            if (ms < cutoffMs) continue;
            const name = row?.tool || row?.name || row?.tool_name;
            const kind = classifySessionTool(name);
            if (!kind) continue;
            const fp = unquotePath(row?.args?.file_path || row?.args?.path || row?.input?.file_path || row?.input?.path);
            if (!fp) continue;
            const abs = path.isAbsolute(fp) ? fp : path.resolve(r, fp);
            const prev = touchMap.get(abs);
            const mergedKind = prev?.kind === "edit" && kind !== "edit" ? "edit" : kind;
            touchMap.set(abs, { file: abs, at: new Date(ms).toISOString(), kind: mergedKind, tool: name });
            latestMs = Math.max(latestMs, ms); latestFile = abs;
          }
        } catch {}
        if (touchMap.size) {
          out.push({
            agent: "grok",
            provider: "grok",
            thread: entry.name,
            at: new Date(latestMs).toISOString(),
            tool: "grok",
            file: latestFile,
            touches: [...touchMap.values()],
          });
        }
      }
    }
  }

  return out;
}
