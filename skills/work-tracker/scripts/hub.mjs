#!/usr/bin/env node
// Lazy local work-tracker hub: serves live folded snapshots, SSE updates,
// multi-repo overview, and durable click endpoints on the loopback (http://tracker.localhost:PORT).
// Starts on demand and shuts itself down cleanly when idle with no open tabs.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RepoCache,
  Refused,
  ackActions,
  atomicWriteJson,
  countWorktrees,
  getRepo,
  hubVersion,
  listRepos,
  readEventsPage,
  readJsonSafe,
  recordAction,
  recordAnswers,
  OFFLINE_MS,
  appendRawEvent,
  pendingFlag,
  serverFile,
  stateDir,
  writeOfflineSnapshot,
} from "./store.mjs";
import { Worker } from "node:worker_threads";
import { projectArch, refreshArchActivity } from "./arch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, "..");
const PAGE_FILE = path.join(SKILL_DIR, "assets", "index.html");
const ICONS_DIR = path.join(SKILL_DIR, "assets", "icons");
const VENDOR_DIR = path.join(SKILL_DIR, "assets", "vendor");

const DEFAULT_PORT = 7777;
const IDLE_MS = Math.max(100, Number(process.env.WORK_TRACKER_IDLE_MS) || 30 * 60 * 1000);
const USAGE_TTL_MS = Math.max(1000, Number(process.env.WORK_TRACKER_USAGE_TTL_MS) || 15000);
const ARCH_TTL_MS = Math.max(2000, Number(process.env.WORK_TRACKER_ARCH_TTL_MS) || 30000);
const ARCH_LIVE_TTL_MS = 4000;
const ARCH_MIN_MS = 10_000;
const HEARTBEAT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TOUCHES_PER_THREAD = 150;
const VERSION = hubVersion(SKILL_DIR);
const TOKEN = crypto.randomBytes(32).toString("hex");

const MIME = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const repos = new Map(); // slug -> { slug, tracker, cache, watcher, timer, usage, usageAt }
const heartbeats = new Map(); // slug -> Map<key, { at, thread, agent, tool }>
// Heartbeats live in memory but are saved, so a restarted hub does not see every task as stalled.
const BEATS_FILE = path.join(stateDir(), "heartbeats.json");
let beatsTimer = null;
function saveBeats() {
  clearTimeout(beatsTimer);
  beatsTimer = null;
  const out = {};
  for (const [slug, map] of heartbeats) {
    out[slug] = [...map].map(([key, hb]) => [key, { ...hb, touchMap: hb.touchMap ? [...hb.touchMap] : [] }]);
  }
  try { atomicWriteJson(BEATS_FILE, out); } catch {}
}
function loadBeats() {
  const saved = readJsonSafe(BEATS_FILE, {}) || {};
  const cutoff = Date.now() - HEARTBEAT_TTL_MS;
  for (const [slug, rows] of Object.entries(saved)) {
    const map = new Map();
    for (const [key, hb] of rows || []) {
      if (Date.parse(hb?.at) > cutoff) map.set(key, { ...hb, touchMap: new Map(hb.touchMap || []) });
    }
    if (map.size) heartbeats.set(slug, map);
  }
}
loadBeats();
const recentClicks = new Map(); // dedupeKey -> { at, response }
const t3ProjectModelCache = new Map(); // repoRoot -> { at, provider, model, linkPrefix }
const sseClients = new Set(); // { res, repo }
let lastActivity = Date.now();
let lastReposMtime = 0;
let activePort = 0;
let closing = false;

function touch() {
  lastActivity = Date.now();
}

function isLocalOrigin(origin) {
  if (!origin) return false;
  if (origin === "null") return true; // file:// preview (T3 Code or local browser)
  return /^https?:\/\/(127\.0\.0\.1|\[::1\]|([a-z0-9-]+\.)?localhost)(:\d+)?$/i.test(origin);
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !isLocalOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin === "null" ? "*" : origin,
    "Access-Control-Allow-Headers": "content-type, x-tracker-token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Private-Network": "true",
    Vary: "Origin",
  };
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isAuthed(req, url, bodyToken) {
  const candidate = req.headers["x-tracker-token"] || url.searchParams.get("token") || bodyToken;
  return safeEqual(candidate, TOKEN);
}

// Big answers go out gzipped, and an unchanged one is a 304 the browser answers from its own copy.
// Over a slow tailnet link this is most of the load time.
function sendBody(req, res, code, text, headers) {
  const etag = `"${crypto.createHash("sha1").update(text).digest("base64url").slice(0, 20)}"`;
  if (code === 200 && req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag, "Cache-Control": headers["Cache-Control"] });
    res.end();
    return;
  }
  const zip = text.length > 2048 && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(code, { ...headers, ETag: etag, Vary: "Accept-Encoding", ...(zip ? { "Content-Encoding": "gzip" } : {}) });
  res.end(zip ? zlib.gzipSync(text, { level: 6 }) : text);
}

// Vendored scripts (the graph engine) are large and never change between releases: zip them once.
const vendorFiles = new Map();
function serveVendor(req, res, name) {
  const file = path.join(VENDOR_DIR, name);
  if (!/^[a-z0-9_-]+\.js$/i.test(name) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  let hit = vendorFiles.get(name);
  if (!hit) {
    const raw = fs.readFileSync(file);
    hit = { raw, zip: zlib.gzipSync(raw, { level: 9 }), etag: `"${crypto.createHash("sha1").update(raw).digest("base64url").slice(0, 20)}"` };
    vendorFiles.set(name, hit);
  }
  const headers = { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=604800", ETag: hit.etag, Vary: "Accept-Encoding" };
  if (req.headers["if-none-match"] === hit.etag) { res.writeHead(304, headers); res.end(); return; }
  const zip = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, { ...headers, ...(zip ? { "Content-Encoding": "gzip" } : {}) });
  res.end(zip ? hit.zip : hit.raw);
}

function sendJson(req, res, code, body, withCors = true) {
  sendBody(req, res, code, JSON.stringify(body), {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-cache",
    ...(withCors ? corsHeaders(req) : {}),
  });
}

function broadcast(event, data, slug = null) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    if (slug && client.repo && client.repo !== slug) continue;
    try { client.res.write(frame); } catch { sseClients.delete(client); }
  }
}

function latestHeartbeat(slug) {
  const map = heartbeats.get(slug);
  if (!map) return null;
  const now = Date.now();
  let newest = null;
  for (const [k, hb] of map) {
    if (now - Date.parse(hb.at) > HEARTBEAT_TTL_MS) { map.delete(k); continue; }
    if (!newest || hb.at > newest) newest = hb.at;
  }
  return newest;
}

function activeHeartbeats(slug) {
  const map = heartbeats.get(slug);
  if (!map) return null;
  const now = Date.now();
  const list = [];
  for (const [k, hb] of map) {
    if (now - Date.parse(hb.at) > HEARTBEAT_TTL_MS) { map.delete(k); continue; }
    const touches = [];
    if (hb.touchMap) {
      for (const [f, info] of hb.touchMap) {
        if (now - Date.parse(info.at) > HEARTBEAT_TTL_MS) { hb.touchMap.delete(f); continue; }
        touches.push({ file: f, at: info.at, kind: info.kind, tool: info.tool });
      }
    }
    list.push({
      at: hb.at,
      thread: hb.thread,
      agent: hb.agent,
      provider: hb.provider,
      tool: hb.tool,
      file: hb.file,
      touches,
    });
  }
  return list.length ? list : null;
}

function runWorker(file, workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(file, import.meta.url), { workerData });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code) reject(new Error(`${file} exited ${code}`)); });
  });
}

// Token counts come from a worker, one at a time (they share one cache file). Callers get the last
// count right away while a fresh one runs; only a project's very first count is waited for.
let usageChain = Promise.resolve();
async function loadUsage(entry) {
  if (!entry.cache.firstTs) return null;
  if ((!entry.usage || Date.now() - entry.usageAt >= USAGE_TTL_MS) && !entry.usageJob) {
    const job = usageChain.then(() => runWorker("./usage-worker.mjs", {
      tracker: entry.tracker,
      since: entry.cache.firstTs,
      cacheFile: path.join(stateDir(), "usage-cache.json"),
    }));
    usageChain = job.catch(() => {});
    entry.usageJob = job
      .then((usage) => { entry.usage = usage; entry.usageAt = Date.now(); })
      .catch(() => { entry.usageAt = Date.now(); })
      .finally(() => { entry.usageJob = null; });
  }
  if (!entry.usage && entry.usageJob) await entry.usageJob;
  return entry.usage ?? null;
}

// Open worktrees against this project's limit, recounted at most once a minute.
function worktreeInfo(entry) {
  const now = Date.now();
  if (entry.worktreesAt == null || now - entry.worktreesAt > 60_000) {
    try { entry.worktreeCount = countWorktrees(entry.tracker); } catch { entry.worktreeCount = 0; }
    entry.worktreesAt = now;
  }
  return { count: entry.worktreeCount, limit: entry.cache.worktreeLimit };
}

// Full scans run in a worker so a big repo never freezes the hub; callers get the last scan while a
// fresh one runs. Agent heartbeats only mark the scan dirty, and rescans are at most one per ARCH_MIN_MS.
function runArchWorker(entry, workingTasks) {
  return runWorker("./arch-worker.mjs", {
    tracker: entry.tracker, heartbeats: activeHeartbeats(entry.slug) || [], workingTasks, windowMs: HEARTBEAT_TTL_MS,
  });
}

async function loadArch(entry, { refresh = false } = {}) {
  const now = Date.now();
  entry.cache.sync();
  const workingTasks = [...entry.cache.tasks.values()]
    .filter((t) => t.kind !== "wish" && t.status === "working")
    .map((t) => ({ id: t.id, title: t.title, agent: t.agent || null, model: t.model || null, thread: t.thread || null, updatedAt: t.updatedAt || null }));
  const age = now - (entry.archAt || 0);
  const due = !entry.arch || refresh || age >= ARCH_TTL_MS || (entry.archDirty && age >= ARCH_MIN_MS);
  if (due && !entry.archJob) {
    entry.archDirty = false;
    entry.archJob = runArchWorker(entry, workingTasks)
      .then(({ scan, sessions }) => {
        entry.arch = scan;
        entry.archSessions = sessions;
        entry.archAt = entry.archLiveAt = Date.now();
        entry.archError = null;
      })
      .catch((error) => { entry.archError = error.message; })
      .finally(() => { entry.archJob = null; });
  }
  if (!entry.arch || refresh) await entry.archJob;
  if (!entry.arch) throw new Error(entry.archError || "no scan yet");
  if (Date.now() - (entry.archLiveAt || 0) >= ARCH_LIVE_TTL_MS) {
    const heartbeats = [...(activeHeartbeats(entry.slug) || []), ...(entry.archSessions || [])];
    refreshArchActivity(entry.arch, { heartbeats, workingTasks });
    entry.archLiveAt = Date.now();
  }
  return entry.arch;
}

function ensureEntry(slug) {
  const reg = getRepo(slug);
  if (!reg) {
    const stale = repos.get(slug);
    if (stale) {
      try { stale.watcher?.close(); } catch {}
      clearTimeout(stale.timer);
      repos.delete(slug);
    }
    return null;
  }
  let entry = repos.get(slug);
  if (entry && entry.tracker === reg.tracker) return entry;
  if (entry) {
    try { entry.watcher?.close(); } catch {}
    clearTimeout(entry.timer);
  }
  const cache = new RepoCache(reg.tracker, { maxHistory: 100, maxTaskLog: 30 });
  cache.sync();
  // Clicks queued before the pending flag existed still need hooks to look for them.
  if (cache.pendingActions.size) try { fs.writeFileSync(pendingFlag(reg.tracker), "", { flag: "a" }); } catch {}
  entry = { slug, tracker: reg.tracker, cache, watcher: null, timer: null, usage: null, usageAt: 0, arch: null, archAt: 0, archLiveAt: 0 };
  try {
    entry.watcher = fs.watch(reg.tracker, (_kind, filename) => {
      if (filename && filename !== "events.jsonl") return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (entry.cache.sync() > 0) {
          broadcast("update", { slug, rev: entry.cache.rev, lastTs: entry.cache.lastTs }, slug);
          entry.offlineTimer ||= setTimeout(() => writeOffline(entry), OFFLINE_MS);
        }
      }, 60);
    });
    entry.watcher.on("error", () => {});
  } catch {}
  repos.set(slug, entry);
  return entry;
}

// A chat task starts titled from the owner's first message; T3 names the thread better, so use that.
function titleChatTasks(entry, threads) {
  const named = new Map((threads || []).filter((t) => t.title && t.title !== t.threadId).map((t) => [t.threadId, t.title]));
  if (!named.size) return;
  entry.cache.sync();
  for (const task of entry.cache.tasks.values()) {
    const title = task.auto && named.get(task.thread);
    if (title && title !== task.title) appendRawEvent(entry.tracker, { id: task.id, title, thread: task.thread });
  }
}

// Side data (token usage, heartbeats, recent events, worktrees) is resent only when it changed:
// each answer carries a tag per field, and a client that sends back matching tags gets it left out.
const SIDES = ["usage", "heartbeats", "recentEvents", "worktrees", "pending"];
function trimSides(snap, have) {
  const held = new Map((have || "").split(",").map((pair) => pair.split(":")));
  snap.tags = {};
  for (const key of SIDES) {
    const tag = crypto.createHash("sha1").update(JSON.stringify(snap[key] ?? null)).digest("base64url").slice(0, 10);
    snap.tags[key] = tag;
    if (snap.mode === "delta" && held.get(key) === tag) delete snap[key];
  }
  return snap;
}

function writeOffline(entry) {
  clearTimeout(entry.offlineTimer);
  entry.offlineTimer = null;
  try { writeOfflineSnapshot(entry.tracker, { cache: entry.cache, hub: { port: activePort, token: TOKEN, slug: entry.slug }, force: true }); } catch {}
}

function findT3Bin() {
  if (process.env.WORK_TRACKER_NO_DISPATCH === "1") return null;
  if (process.env.WORK_TRACKER_DISPATCH_BIN) {
    return fs.existsSync(process.env.WORK_TRACKER_DISPATCH_BIN) ? process.env.WORK_TRACKER_DISPATCH_BIN : null;
  }
  const home = os.homedir();
  for (const candidate of [
    path.join(home, ".local", "bin", "t3"),
    "/opt/homebrew/bin/t3",
    "/usr/local/bin/t3",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "t3";
}

function runT3Command(bin, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (ok, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout: stdout.trim(), stderr: stderr.trim(), ...extra });
    };
    let child;
    const childEnv = { ...process.env };
    delete childEnv.T3CODE_THREAD_ID;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv });
    } catch (error) {
      return done(false, { error: error.message });
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      done(false, { error: "timeout" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (err) => done(false, { error: err.message }));
    child.on("close", (code) => done(code === 0, code === 0 ? {} : { error: stderr.trim() || stdout.trim() || `exit ${code}` }));
  });
}

function logDispatch(record) {
  try {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    const entry = { ts: new Date().toISOString(), ...record };
    fs.appendFileSync(path.join(dir, "dispatch.log"), `${JSON.stringify(entry)}\n`);
  } catch {}
}

async function fetchT3Threads(bin, repoRoot, { force = false } = {}) {
  const now = Date.now();
  const cached = t3ProjectModelCache.get(repoRoot);
  if (!force && cached && now - cached.at < 30_000) return cached;
  let picked = {
    at: now,
    threads: [],
    active: null,
    provider: process.env.WORK_TRACKER_T3_PROVIDER || null,
    model: process.env.WORK_TRACKER_T3_MODEL || null,
    linkPrefix: null,
  };
  const listRun = await runT3Command(bin, ["thread", "list", "--project", repoRoot, "--json"], 6000);
  if (listRun.ok && listRun.stdout) {
    try {
      const rows = JSON.parse(listRun.stdout);
      if (Array.isArray(rows)) {
        const visible = rows
          .filter((r) => r?.threadId && !r.archivedAt)
          .map((r) => ({
            threadId: r.threadId,
            title: r.title || r.threadId,
            status: r.status || "idle",
            settled: Boolean(r.settled),
            provider: r.providerInstanceId || null,
            model: r.model || null,
            link: r.link || null,
          }));
        picked.threads = visible.slice(0, 12);
        const liveStatuses = new Set(["running", "starting", "queued", "waiting"]);
        picked.active =
          visible.find((r) => !r.settled && liveStatuses.has(r.status))
          || visible.find((r) => !r.settled)
          || visible[0]
          || null;
        if (!picked.provider || !picked.model) {
          const withModel = visible.find((r) => r.provider && r.model);
          if (withModel) {
            picked.provider = withModel.provider;
            picked.model = withModel.model;
          }
        }
        const withLink = visible.find((r) => typeof r.link === "string" && r.link.includes("/threads/"));
        if (withLink) {
          const idx = withLink.link.lastIndexOf("/");
          if (idx > 0) picked.linkPrefix = withLink.link.slice(0, idx + 1);
        }
      }
    } catch {}
  }
  t3ProjectModelCache.set(repoRoot, picked);
  return picked;
}

function parseT3Output(stdout, linkPrefix = null) {
  if (!stdout) return { threadId: null, link: null };
  try {
    const j = JSON.parse(stdout);
    const threadId = j?.threadId || j?.id || j?.thread?.threadId || j?.thread?.id || null;
    const link = j?.link || j?.thread?.link || (threadId && linkPrefix ? `${linkPrefix}${encodeURIComponent(threadId)}` : null);
    return { threadId, link };
  } catch {
    const first = stdout.split("\n").map((s) => s.trim()).find(Boolean) || null;
    return { threadId: first, link: first && linkPrefix ? `${linkPrefix}${encodeURIComponent(first)}` : null };
  }
}

async function startT3Thread(bin, repoRoot, info, title, prompt) {
  const args = ["thread", "start", "--title", title];
  if (info.provider && info.model) {
    args.push("--provider", info.provider, "--model", info.model);
  }
  args.push("--json", repoRoot, prompt);
  const run = await runT3Command(bin, args);
  if (!run.ok) return { ok: false, error: run.error || "t3 thread start failed" };
  const { threadId, link } = parseT3Output(run.stdout, info.linkPrefix);
  t3ProjectModelCache.delete(repoRoot);
  return { ok: true, mode: "started", threadId, title, link, provider: info.provider, model: info.model };
}

// Route to the project's existing active T3 thread by default; only start a new thread if explicitly asked or none exist.
async function deliverToT3(bin, repoRoot, { preferredThread = null, explicitTarget = null, title, prompt, allowStart = true }) {
  const info = await fetchT3Threads(bin, repoRoot);
  const findMeta = (id) => info.threads.find((t) => t.threadId === id) || null;

  if (explicitTarget === "__new__") {
    return startT3Thread(bin, repoRoot, info, title, prompt);
  }

  const trySend = async (targetId) => {
    const run = await runT3Command(bin, ["thread", "send", "--json", targetId, prompt]);
    if (!run.ok) return { ok: false, error: run.error || "t3 thread send failed" };
    const meta = findMeta(targetId);
    const parsed = parseT3Output(run.stdout, info.linkPrefix);
    return {
      ok: true,
      mode: "sent",
      threadId: parsed.threadId || targetId,
      title: meta?.title || null,
      link: parsed.link || meta?.link || null,
      provider: meta?.provider || info.provider,
      model: meta?.model || info.model,
    };
  };

  if (explicitTarget) {
    return trySend(explicitTarget);
  }

  const candidates = [];
  if (preferredThread) candidates.push(preferredThread);
  if (info.active?.threadId && !candidates.includes(info.active.threadId)) candidates.push(info.active.threadId);

  let lastErr = null;
  for (const cand of candidates) {
    const sent = await trySend(cand);
    if (sent.ok) return sent;
    lastErr = sent.error;
  }

  if (allowStart && !info.threads.length) {
    return startT3Thread(bin, repoRoot, info, title, prompt);
  }
  return { ok: false, error: lastErr || "no active T3 thread found for project" };
}

async function dispatchToT3(entry, sent, result) {
  const bin = findT3Bin();
  if (!bin) return { dispatched: null, error: null };
  const repoRoot = fs.realpathSync(path.dirname(entry.tracker));
  const explicitTarget = typeof sent.targetThread === "string" && sent.targetThread.trim() ? sent.targetThread.trim() : null;
  entry.cache.sync();

  const finish = (res, kind) => {
    logDispatch({
      slug: entry.slug,
      repoRoot,
      kind,
      ok: Boolean(res?.ok),
      mode: res?.mode || null,
      threadId: res?.threadId || null,
      title: res?.title || null,
      provider: res?.provider || null,
      model: res?.model || null,
      error: res?.ok ? null : (res?.error || null),
    });
    if (res?.ok) {
      return {
        dispatched: {
          mode: res.mode,
          threadId: res.threadId,
          title: res.title || null,
          link: res.link,
          model: res.model || null,
        },
        error: null,
      };
    }
    return { dispatched: null, error: res?.error || null };
  };

  if (sent.action) {
    const a = sent.action;
    if (a.type === "arch-wish" || a.type === "promote" || a.type === "prune") return { dispatched: null, error: null };
    if (String(a.type || "").startsWith("fact-")) {
      if (a.type !== "fact-challenge") return { dispatched: null, error: null };
      const fact = entry.cache.facts.get(a.fact);
      const logger = fact && [...fact.versions].reverse().find((v) => v.thread && v.by !== "owner");
      return finish(await deliverToT3(bin, repoRoot, {
        preferredThread: logger?.thread || null,
        explicitTarget,
        title: `Check fact: ${fact?.text || a.fact}`.slice(0, 80),
        prompt: `Work tracker update from owner:\n- ${result.lines[0]}`,
        allowStart: true,
      }), a.type);
    }

    if (a.type === "arch") {
      const isDiscuss = a.mode === "discuss";
      const target = (a.target || "architecture").trim();
      const detail = (a.text || result.lines[0] || target).trim();
      const title = `${isDiscuss ? "Discuss" : "Fix"}: ${target}`.slice(0, 80);
      const prompt = isDiscuss
        ? `Triggered from Work Tracker (Arch).\nTarget: ${target}\nDetails: ${detail}\n\nInspect the relevant code and start a concise discussion with the user about options, tradeoffs, and your recommendation. Do not edit code until the user agrees.`
        : `Triggered from Work Tracker (Arch).\nTarget: ${target}\nDetails: ${detail}\n\nInspect this target, confirm the root cause, and either implement a clean fix or propose a concise plan if it needs a structural decision. Keep .tracker updated as you work.`;
      return finish(await deliverToT3(bin, repoRoot, { explicitTarget, title, prompt }), `arch-${isDiscuss ? "discuss" : "fix"}`);
    }

    if (a.type === "check") {
      const threads = (a.ids || []).map((each) => entry.cache.tasks.get(each)?.thread).filter(Boolean);
      const top = threads.sort((x, y) => threads.filter((t) => t === y).length - threads.filter((t) => t === x).length)[0];
      return finish(await deliverToT3(bin, repoRoot, {
        preferredThread: top || null,
        explicitTarget,
        title: `Check ${result.lines.length} item${result.lines.length === 1 ? "" : "s"} that need the owner`,
        prompt: `Work tracker update from owner: please check each of these and reply in chat with one line each.\n${result.lines.map((l) => `- ${l}`).join("\n")}`,
        allowStart: true,
      }), "check");
    }

    if (a.type === "discuss") {
      const item = entry.cache.tasks.get(a.id);
      const title = `Discuss: ${item?.title || a.id}`.slice(0, 80);
      const prompt = `Triggered from Work Tracker (Wishlist).\nItem: ${item?.title || a.id}${item?.desc ? `\nDescription: ${item.desc}` : ""}${a.text ? `\nNote from owner: ${a.text}` : ""}\n\nDiscuss this idea concisely with the user (tradeoffs, effort, and recommendation). Do not promote it or edit code yet.`;
      return finish(await deliverToT3(bin, repoRoot, { explicitTarget, title, prompt }), "discuss");
    }

    const item = entry.cache.tasks.get(a.id);
    const prompt = `Work tracker update from owner:\n- ${result.lines[0]}`;
    const allowStart = a.type === "nudge" || a.type === "resume" || a.type === "wake";
    const title = `Steer: ${item?.title || a.id}`.slice(0, 80);
    return finish(await deliverToT3(bin, repoRoot, {
      preferredThread: item?.thread || null,
      explicitTarget,
      title,
      prompt,
      allowStart,
    }), a.type);
  }

  if (Array.isArray(sent.answers) && sent.answers.length) {
    const firstItem = entry.cache.tasks.get(sent.answers[0].id);
    const prompt = `Work tracker answers from owner:\n${result.lines.map((l) => `- ${l}`).join("\n")}`;
    const title = `Answer: ${firstItem?.title || sent.answers[0].id}`.slice(0, 80);
    return finish(await deliverToT3(bin, repoRoot, {
      preferredThread: firstItem?.thread || null,
      explicitTarget,
      title,
      prompt,
    }), "answer");
  }
  return { dispatched: null, error: null };
}

function dedupeKeyFor(slug, sent) {
  if (sent.action) {
    const a = sent.action;
    return `${slug}|act|${a.type}|${a.mode || ""}|${a.id || a.fact || (a.ids || []).join(",")}|${a.target || ""}|${(a.text || "").trim()}|${a.factType || ""}`;
  }
  if (Array.isArray(sent.answers)) {
    return `${slug}|ans|${JSON.stringify(sent.answers)}`;
  }
  return null;
}

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > limit) {
        req.destroy();
        reject(new Refused("request body too large"));
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function serveHtml(req, res) {
  const raw = fs.readFileSync(PAGE_FILE, "utf8");
  const boot = `<script>window.TRACKER_HUB=${JSON.stringify({ port: activePort, token: TOKEN, origin: true })};</script>\n<script>`;
  const html = raw.replace("<script>", boot);
  // Deliberately NO CORS header on GET / so other web origins cannot read the injected token.
  sendBody(req, res, 200, html, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-cache" });
}

const server = http.createServer(async (req, res) => {
  touch();
  const url = new URL(req.url || "/", `http://127.0.0.1:${activePort || DEFAULT_PORT}`);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    const headers = corsHeaders(req);
    if (!Object.keys(headers).length) { res.writeHead(403); res.end(); return; }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(req, res, 200, {
      ok: true,
      pid: process.pid,
      port: activePort,
      version: VERSION,
      sseClients: sseClients.size,
      repos: listRepos().length,
    });
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    return serveHtml(req, res);
  }

  if (req.method === "GET" && pathname.startsWith("/vendor/")) {
    return serveVendor(req, res, path.basename(pathname));
  }

  if (req.method === "GET" && pathname.startsWith("/icons/")) {
    const name = path.basename(pathname.slice("/icons/".length));
    if (!/^[a-z0-9_-]+\.svg$/i.test(name)) { res.writeHead(404); res.end(); return; }
    const file = path.join(ICONS_DIR, name);
    if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=3600",
      ...corsHeaders(req),
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  if (req.method === "GET" && pathname === "/api/stream") {
    if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
    const repo = url.searchParams.get("repo") || null;
    if (repo) ensureEntry(repo);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...corsHeaders(req),
    });
    const client = { res, repo };
    sseClients.add(client);
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, version: VERSION })}\n\n`);
    req.on("close", () => { sseClients.delete(client); touch(); });
    return;
  }

  if (req.method === "GET" && pathname === "/api/repos") {
    if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
    const list = (await Promise.all(listRepos().map(async (reg) => {
      const entry = ensureEntry(reg.slug);
      if (!entry) return null;
      const usage = await loadUsage(entry);
      return {
        ...entry.cache.summary({
          slug: reg.slug,
          usage,
          heartbeatAt: latestHeartbeat(reg.slug),
          beats: activeHeartbeats(reg.slug),
        }),
        worktrees: worktreeInfo(entry),
      };
    }))).filter(Boolean);
    return sendJson(req, res, 200, { repos: list, version: VERSION });
  }

  const repoMatch = /^\/api\/repo\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (repoMatch) {
    const slug = decodeURIComponent(repoMatch[1]);
    const sub = repoMatch[2] || "";

    if (req.method === "GET" && sub === "") {
      if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
      const entry = ensureEntry(slug);
      if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
      const usage = await loadUsage(entry);
      entry.cache.sync();
      const sinceParam = url.searchParams.get("since");
      const snap = entry.cache.snapshot({
        slug,
        usage,
        hub: { port: activePort, token: TOKEN, slug },
        heartbeats: activeHeartbeats(slug),
        since: sinceParam ? Number.parseInt(sinceParam, 10) : null,
        epoch: url.searchParams.get("epoch"),
      });
      return sendJson(req, res, 200, trimSides({ ...snap, worktrees: worktreeInfo(entry) }, url.searchParams.get("have")));
    }

    if (req.method === "GET" && sub === "history") {
      if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
      const entry = ensureEntry(slug);
      if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
      const beforeParam = url.searchParams.get("before");
      const before = beforeParam != null && beforeParam !== "" ? Number.parseInt(beforeParam, 10) : Infinity;
      const limit = Number.parseInt(url.searchParams.get("limit") || "100", 10) || 100;
      return sendJson(req, res, 200, readEventsPage(entry.tracker, { before, limit }));
    }

    if (req.method === "GET" && sub === "arch") {
      if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
      const entry = ensureEntry(slug);
      if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
      const level = url.searchParams.get("level") || "subsystems";
      const scope = url.searchParams.get("scope") || "";
      const windowParam = url.searchParams.get("window");
      const windowMin = windowParam != null && windowParam !== "" ? Math.max(0, Number.parseInt(windowParam, 10) || 0) : 60;
      const refresh = url.searchParams.get("refresh") === "1";
      try {
        const scan = await loadArch(entry, { refresh });
        return sendJson(req, res, 200, projectArch(scan, { level, scope, windowMin }));
      } catch (error) {
        return sendJson(req, res, 500, { error: `arch scan failed: ${error.message}` });
      }
    }

    if (req.method === "GET" && sub === "threads") {
      if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
      const entry = ensureEntry(slug);
      if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
      const bin = findT3Bin();
      if (!bin) return sendJson(req, res, 200, { threads: [], active: null });
      const repoRoot = fs.realpathSync(path.dirname(entry.tracker));
      const info = await fetchT3Threads(bin, repoRoot, { force: url.searchParams.get("refresh") === "1" });
      titleChatTasks(entry, info.threads);
      return sendJson(req, res, 200, { threads: info.threads, active: info.active });
    }

    if (req.method === "GET" && sub.startsWith("media/")) {
      if (!isAuthed(req, url)) return sendJson(req, res, 403, { error: "unauthorized" });
      const entry = ensureEntry(slug);
      if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
      const fileName = path.basename(sub.slice("media/".length));
      if (!fileName || fileName.includes("..")) { res.writeHead(400); res.end(); return; }
      const full = path.join(entry.tracker, "media", fileName);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) { res.writeHead(404); res.end(); return; }
      const ext = path.extname(fileName).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "public, max-age=86400",
        ...corsHeaders(req),
      });
      fs.createReadStream(full).pipe(res);
      return;
    }

    if (req.method === "POST" && sub === "action") {
      try {
        const raw = await readBody(req);
        let sent;
        try { sent = JSON.parse(raw); } catch {
          const ok = isAuthed(req, url);
          return sendJson(req, res, ok ? 400 : 403, { error: ok ? "invalid json" : "wrong token" });
        }
        if (!isAuthed(req, url, sent?.token)) return sendJson(req, res, 403, { error: "wrong token" });
        const entry = ensureEntry(slug);
        if (!entry) return sendJson(req, res, 404, { error: `unknown repo: ${slug}` });
        const dKey = dedupeKeyFor(slug, sent);
        const nowMs = Date.now();
        if (dKey) {
          for (const [k, v] of recentClicks) if (nowMs - v.at > 5000) recentClicks.delete(k);
          const dup = recentClicks.get(dKey);
          if (dup && nowMs - dup.at <= 5000) {
            return sendJson(req, res, 200, { ...dup.response, deduped: true });
          }
        }
        const hubRef = { port: activePort, token: TOKEN, slug };
        const result = sent.action
          ? recordAction(entry.tracker, sent.action, { cache: entry.cache, hub: hubRef })
          : recordAnswers(entry.tracker, sent.answers, { cache: entry.cache, hub: hubRef });
        const { dispatched, error: dispatchError } = await dispatchToT3(entry, sent, result);
        if (dispatched) {
          ackActions(entry.tracker, result.actionIds, `t3:${dispatched.threadId || "dispatched"}`, { cache: entry.cache, hub: hubRef });
        }
        broadcast("update", { slug, rev: entry.cache.rev, lastTs: entry.cache.lastTs }, slug);
        const payload = { ok: true, ...result, dispatched, ...(dispatchError ? { dispatchError } : {}), rev: entry.cache.rev };
        if (dKey) recentClicks.set(dKey, { at: Date.now(), response: payload });
        return sendJson(req, res, 200, payload);
      } catch (error) {
        return sendJson(req, res, error instanceof Refused ? 400 : 400, { error: error.message });
      }
    }
  }

  if (req.method === "POST" && pathname === "/api/heartbeat") {
    try {
      const raw = await readBody(req, 16 * 1024);
      let sent;
      try { sent = JSON.parse(raw); } catch {
        const ok = isAuthed(req, url);
        return sendJson(req, res, ok ? 400 : 403, { error: ok ? "invalid json" : "wrong token" });
      }
      if (!isAuthed(req, url, sent?.token)) return sendJson(req, res, 403, { error: "wrong token" });
      const slug = sent.slug;
      if (typeof slug !== "string" || !slug) return sendJson(req, res, 400, { error: "missing slug" });
      const key = sent.thread || sent.agent || "default";
      if (!heartbeats.has(slug)) heartbeats.set(slug, new Map());
      const at = new Date().toISOString();
      const prev = heartbeats.get(slug).get(key);
      const touchMap = prev?.touchMap instanceof Map ? prev.touchMap : new Map();
      const incomingFiles = Array.isArray(sent.files)
        ? sent.files.filter((f) => typeof f === "string" && f)
        : (typeof sent.file === "string" && sent.file ? [sent.file] : []);
      const kind = sent.kind === "edit" || sent.kind === "read" ? sent.kind : "other";
      let touchedNew = false;
      for (const f of incomingFiles) {
        const old = touchMap.get(f);
        // Never downgrade an edit touch to a read touch within the same window.
        const mergedKind = old?.kind === "edit" && kind !== "edit" ? "edit" : kind;
        touchMap.set(f, { at, kind: mergedKind, tool: sent.tool || null });
        if (!old || old.kind !== mergedKind) touchedNew = true;
      }
      if (touchMap.size > MAX_TOUCHES_PER_THREAD) {
        const oldest = [...touchMap.entries()].sort((a, b) => a[1].at.localeCompare(b[1].at));
        for (const [k] of oldest.slice(0, touchMap.size - MAX_TOUCHES_PER_THREAD)) touchMap.delete(k);
      }
      const file = incomingFiles[0] || prev?.file || null;
      const agent = sent.agent || prev?.agent || null;
      const provider = sent.provider || prev?.provider || (agent === "agy" ? "gemini" : (agent === "codex" ? "openai" : agent));
      heartbeats.get(slug).set(key, { at, thread: sent.thread || null, agent, provider, tool: sent.tool || null, file, touchMap });
      beatsTimer ||= setTimeout(saveBeats, 5000);
      if ((touchedNew || (file && file !== prev?.file)) && repos.has(slug)) repos.get(slug).archDirty = true;
      return sendJson(req, res, 200, { ok: true, at });
    } catch (error) {
      return sendJson(req, res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/shutdown") {
    let bodyToken;
    try {
      const raw = await readBody(req, 4096);
      bodyToken = raw ? JSON.parse(raw)?.token : undefined;
    } catch {}
    if (!isAuthed(req, url, bodyToken)) return sendJson(req, res, 403, { error: "wrong token" });
    sendJson(req, res, 200, { ok: true });
    setImmediate(() => shutdown(0));
    return;
  }

  sendJson(req, res, 404, { error: "not found" });
});

function removeOwnServerFile() {
  const file = serverFile();
  const current = readJsonSafe(file);
  if (current && current.pid === process.pid) {
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  // Arm the hard exit first: if any cleanup step throws, the hub still goes away.
  setTimeout(() => process.exit(code), 500).unref();
  try { closeAll(); } catch {}
  server.close(() => process.exit(code));
}

function closeAll() {
  clearInterval(sweepTimer);
  clearInterval(pingTimer);
  clearInterval(idleTimer);
  for (const entry of repos.values()) {
    try { entry.watcher?.close(); } catch {}
    clearTimeout(entry.timer);
    if (entry.offlineTimer) writeOffline(entry);
  }
  if (beatsTimer) saveBeats();
  for (const client of sseClients) {
    try { client.res.end(); } catch {}
  }
  sseClients.clear();
  removeOwnServerFile();
  try { server6?.close(); } catch {}
}

// Lightweight stat sweep ONLY while browser tabs are actively connected via SSE.
const sweepTimer = setInterval(() => {
  if (!sseClients.size) return;
  for (const [slug, entry] of repos) {
    try {
      if (entry.cache.sync() > 0) {
        broadcast("update", { slug, rev: entry.cache.rev, lastTs: entry.cache.lastTs }, slug);
      }
    } catch {}
  }
  const regFile = path.join(stateDir(), "repos.json");
  try {
    if (fs.existsSync(regFile)) {
      const mtime = fs.statSync(regFile).mtimeMs;
      if (lastReposMtime && mtime !== lastReposMtime) broadcast("repos", { ts: Date.now() });
      lastReposMtime = mtime;
    }
  } catch {}
}, 2000);
sweepTimer.unref();

const pingTimer = setInterval(() => {
  for (const client of sseClients) {
    try { client.res.write(": ping\n\n"); } catch { sseClients.delete(client); }
  }
}, 15000);
pingTimer.unref();

const idleCheckMs = Math.min(Math.max(50, Math.floor(IDLE_MS / 4)), 60000);
const idleTimer = setInterval(() => {
  if (sseClients.size === 0 && Date.now() - lastActivity >= IDLE_MS) shutdown(0);
}, idleCheckMs);
idleTimer.unref();

process.once("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

let server6 = null;
function listen(port, allowFallback) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && allowFallback && port !== 0) {
      listen(0, false);
    } else {
      console.error(`work-tracker hub error: ${err.message}`);
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    activePort = server.address().port;
    // Browsers send tracker.localhost to ::1 first, so answer on the IPv6 loopback too (best effort).
    server6 = http.createServer(server.listeners("request")[0]);
    server6.on("error", () => { server6 = null; });
    server6.listen(activePort, "::1");
    atomicWriteJson(serverFile(), {
      pid: process.pid,
      port: activePort,
      token: TOKEN,
      version: VERSION,
      startedAt: new Date().toISOString(),
    }, 0o600);
    // Notify any parent waiting on stdout in non-detached runs.
    if (process.env.WORK_TRACKER_ANNOUNCE === "1") {
      console.log(JSON.stringify({ ok: true, pid: process.pid, port: activePort, version: VERSION }));
    }
  });
}

const requestedPort = process.env.WORK_TRACKER_PORT != null && process.env.WORK_TRACKER_PORT !== ""
  ? Number.parseInt(process.env.WORK_TRACKER_PORT, 10)
  : DEFAULT_PORT;
listen(Number.isNaN(requestedPort) ? DEFAULT_PORT : requestedPort, requestedPort === DEFAULT_PORT);
