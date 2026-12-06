// Reads what coding agents already log on this machine and sums the tokens they spent in a project.
// Only counts are kept: no prompts, replies or file contents leave the session logs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

// Claude Code: one folder per project, one line per reply chunk; the last chunk of a reply has its final count.
export function claudeSession(file, projectFolder) {
  const replies = new Map();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"usage"')) continue;
    const row = parsed(line);
    const message = row?.message;
    if (!message?.usage || !message.id) continue;
    replies.set(message.id, { usage: message.usage, model: message.model, side: row.isSidechain, at: row.timestamp });
  }
  const nested = path.relative(projectFolder, file).split(path.sep);
  const groups = new Map();
  for (const reply of replies.values()) {
    const kind = reply.side || nested.length > 1 ? "subagent" : "main";
    const key = `${kind} ${reply.model}`;
    if (!groups.has(key)) {
      groups.set(key, { tool: "claude code", session: nested[0].replace(".jsonl", ""), kind, model: reply.model,
        input: 0, cached: 0, output: 0, turns: 0, last: reply.at });
    }
    const group = groups.get(key);
    group.input += (reply.usage.input_tokens ?? 0) + (reply.usage.cache_creation_input_tokens ?? 0);
    group.cached += reply.usage.cache_read_input_tokens ?? 0;
    group.output += reply.usage.output_tokens ?? 0;
    group.turns += 1;
    if (reply.at > group.last) group.last = reply.at;
  }
  return { rows: [...groups.values()] };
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
    limit: window && { tool: "codex", used: window.used_percent, minutes: window.window_minutes,
      resets: window.resets_at, at: count.timestamp },
  };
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

// Sums every session that touched this project since the tracker started. Unchanged files come from the cache.
export function collect(tracker, since, home = os.homedir(), { cacheFile, writeFile = true } = {}) {
  const root = path.dirname(tracker);
  const cachePath = cacheFile ?? path.join(tracker, "usage-cache.json");
  const old = fs.existsSync(cachePath) ? parsed(fs.readFileSync(cachePath, "utf8")) ?? {} : {};
  const cache = cacheFile ? { ...old } : {};
  let dirty = !fs.existsSync(cachePath);
  const rows = [];
  const limits = {};
  const matchesRoot = (cwd) => cwd === root || Boolean(cwd?.startsWith(root + path.sep));
  const scan = (file, reader, filterByCwd = false) => {
    const stat = fs.statSync(file);
    if (stat.mtime < since) return;
    const known = old[file];
    const hit = known?.size === stat.size && known.mtime === stat.mtimeMs && (!filterByCwd || "cwd" in known.result);
    const result = hit ? known.result : reader();
    if (!hit) dirty = true;
    cache[file] = { size: stat.size, mtime: stat.mtimeMs, result };
    if (filterByCwd && !matchesRoot(result.cwd)) return;
    rows.push(...result.rows);
    if (result.limit && !(limits[result.limit.tool]?.at > result.limit.at)) limits[result.limit.tool] = result.limit;
  };
  const project = path.join(home, ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const file of files(project)) scan(file, () => claudeSession(file, project), false);
  for (const file of codexFiles(home, since)) scan(file, () => codexSession(file), true);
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
