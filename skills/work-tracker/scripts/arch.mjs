// Language-agnostic architecture scanner, dependency graph aggregator, Tarjan cycle detector,
// live git worktree / agent overlay, and optional .tracker/arch.json + dependency-cruiser adapter.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([
  ".git", ".tracker", "node_modules", "dist", "build", "out", "target", ".next", ".astro",
  ".nuxt", ".svelte-kit", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache",
  ".turbo", ".cache", "coverage", "vendor", "Pods", ".gradle", "DerivedData",
]);

const EXT_LANG = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "js",
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "ts",
  ".astro": "astro", ".svelte": "svelte", ".vue": "vue",
  ".py": "py", ".pyi": "py",
  ".rs": "rust",
  ".go": "go",
  ".swift": "swift",
  ".kt": "kotlin", ".kts": "kotlin", ".java": "java",
  ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp", ".m": "objc", ".mm": "objc",
  ".rb": "ruby", ".php": "php", ".cs": "csharp", ".sh": "shell", ".zsh": "shell", ".ps1": "shell",
  ".css": "css", ".scss": "css", ".html": "html", ".sql": "sql",
};

const JS_LIKE = new Set(["js", "ts", "astro", "svelte", "vue"]);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 3000;

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function listRepoFiles(root) {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    }).toString("utf8");
    return out.split("\0").filter(Boolean).slice(0, MAX_FILES);
  } catch {}
  const found = [];
  const walk = (dir) => {
    if (found.length >= MAX_FILES) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        found.push(toPosix(path.relative(root, full)));
        if (found.length >= MAX_FILES) return;
      }
    }
  };
  walk(root);
  return found;
}

function stripComments(text, lang) {
  if (lang === "py" || lang === "ruby" || lang === "shell") {
    return text.replace(/#[^\n]*/g, "");
  }
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function readGoModules(root, fileSet) {
  const mods = [];
  for (const rel of fileSet) {
    if (rel !== "go.mod" && !rel.endsWith("/go.mod")) continue;
    try {
      const m = /^module\s+(\S+)/m.exec(fs.readFileSync(path.join(root, rel), "utf8"));
      if (m) {
        const dir = path.posix.dirname(rel);
        mods.push({ mod: m[1], dir: dir === "." ? "" : dir });
      }
    } catch {}
  }
  return mods;
}

// Discover workspace package names (package.json) so monorepo cross-package imports resolve cleanly.
function readJsWorkspaces(root, fileSet) {
  const map = new Map(); // pkgName -> package dir prefix
  for (const rel of fileSet) {
    if (!rel.endsWith("package.json")) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
      if (pkg?.name && typeof pkg.name === "string") {
        const dir = path.posix.dirname(rel);
        const entry = typeof pkg.main === "string"
          ? path.posix.normalize(path.posix.join(dir, pkg.main))
          : (typeof pkg.exports === "string" ? path.posix.normalize(path.posix.join(dir, pkg.exports)) : null);
        map.set(pkg.name, { dir: dir === "." ? "" : dir, entry });
      }
    } catch {}
  }
  return map;
}

function resolveCandidate(base, fileSet, exts) {
  const clean = path.posix.normalize(base).replace(/^\.\//, "");
  if (fileSet.has(clean)) return clean;
  // Handle TS ESM imports written as ./foo.js pointing to ./foo.ts or ./foo.tsx
  if (/\.(m|c)?js$/.test(clean)) {
    const stem = clean.replace(/\.(m|c)?js$/, "");
    for (const ext of [".ts", ".tsx", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs"]) {
      if (fileSet.has(stem + ext)) return stem + ext;
    }
  }
  for (const ext of exts) {
    if (fileSet.has(clean + ext)) return clean + ext;
  }
  for (const idx of ["index", "__init__", "mod"]) {
    for (const ext of exts) {
      const p = `${clean}/${idx}${ext}`;
      if (fileSet.has(p)) return p;
    }
  }
  return null;
}

const JS_EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", ".astro", ".svelte", ".vue"];
const C_EXTS = [".h", ".hpp", ".c", ".cc", ".cpp", ".m", ".mm"];

function extractImports(rel, text, lang, ctx) {
  const dir = path.posix.dirname(rel);
  const targets = new Set();
  const clean = stripComments(text, lang);

  if (JS_LIKE.has(lang)) {
    const specs = [];
    let m;
    const fromRx = /\bfrom\s+["']([^"'\n]+)["']/g;
    while ((m = fromRx.exec(clean))) specs.push(m[1]);
    const bareRx = /^\s*import\s+["']([^"'\n]+)["']/gm;
    while ((m = bareRx.exec(clean))) specs.push(m[1]);
    const callRx = /\b(?:require|import)\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
    while ((m = callRx.exec(clean))) specs.push(m[1]);
    for (const rawSpec of specs) {
      const spec = rawSpec.split("?")[0].split("#")[0];
      if (!spec) continue;
      if (spec.startsWith(".")) {
        const hit = resolveCandidate(path.posix.join(dir, spec), ctx.fileSet, JS_EXTS);
        if (hit && hit !== rel) targets.add(hit);
      } else if (spec.startsWith("/") || spec.startsWith("@/") || spec.startsWith("~/")) {
        const sub = spec.replace(/^(@\/|~\/|\/)/, "");
        const hit = resolveCandidate(sub, ctx.fileSet, JS_EXTS) || resolveCandidate(`src/${sub}`, ctx.fileSet, JS_EXTS);
        if (hit && hit !== rel) targets.add(hit);
      } else {
        for (const [pkgName, info] of ctx.jsWorkspaces) {
          if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
            const sub = spec === pkgName ? (info.entry || path.posix.join(info.dir, "src/index")) : path.posix.join(info.dir, spec.slice(pkgName.length + 1));
            const hit = resolveCandidate(sub, ctx.fileSet, JS_EXTS)
              || resolveCandidate(path.posix.join(info.dir, "src", spec.slice(pkgName.length + 1)), ctx.fileSet, JS_EXTS);
            if (hit && hit !== rel) targets.add(hit);
            break;
          }
        }
      }
    }
  } else if (lang === "py") {
    const fromRx = /^\s*from\s+(\.*[\w.]*)\s+import\s+([^\n]+)/gm;
    let m;
    while ((m = fromRx.exec(clean))) {
      const mod = m[1];
      if (mod.startsWith(".")) {
        const dots = /^\.+/.exec(mod)[0].length;
        let base = dir === "." ? "" : dir;
        for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
        const rest = mod.slice(dots).replaceAll(".", "/");
        const hit = resolveCandidate(rest ? path.posix.join(base, rest) : base, ctx.fileSet, [".py"]);
        if (hit && hit !== rel) targets.add(hit);
      } else {
        const p = mod.replaceAll(".", "/");
        const hit = resolveCandidate(p, ctx.fileSet, [".py"]) || resolveCandidate(`src/${p}`, ctx.fileSet, [".py"]);
        if (hit && hit !== rel) targets.add(hit);
      }
    }
    const impRx = /^\s*import\s+([\w.,\s]+)/gm;
    while ((m = impRx.exec(clean))) {
      for (const raw of m[1].split(",")) {
        const mod = raw.trim().split(/\s+/)[0];
        if (!mod) continue;
        const p = mod.replaceAll(".", "/");
        const hit = resolveCandidate(p, ctx.fileSet, [".py"]) || resolveCandidate(`src/${p}`, ctx.fileSet, [".py"]);
        if (hit && hit !== rel) targets.add(hit);
      }
    }
  } else if (lang === "rust") {
    const modRx = /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm;
    let m;
    while ((m = modRx.exec(clean))) {
      const hit = resolveCandidate(path.posix.join(dir, m[1]), ctx.fileSet, [".rs"]);
      if (hit && hit !== rel) targets.add(hit);
    }
    const useRx = /\buse\s+(crate|super)::([\w:]+)/g;
    while ((m = useRx.exec(clean))) {
      const segs = m[2].split("::").filter((s) => s !== "self");
      const base = m[1] === "crate" ? (rel.includes("/src/") ? rel.slice(0, rel.indexOf("/src/") + 4) : "src") : path.posix.dirname(dir);
      for (let len = segs.length; len >= 1; len--) {
        const hit = resolveCandidate(path.posix.join(base, ...segs.slice(0, len)), ctx.fileSet, [".rs"]);
        if (hit && hit !== rel) { targets.add(hit); break; }
      }
    }
  } else if (lang === "go" && ctx.goModules.length) {
    const rx = /"([^"]+)"/g;
    let m;
    while ((m = rx.exec(clean))) {
      const spec = m[1];
      for (const gm of ctx.goModules) {
        if (!spec.startsWith(`${gm.mod}/`)) continue;
        const sub = spec.slice(gm.mod.length + 1);
        const pkgDir = gm.dir ? `${gm.dir}/${sub}` : sub;
        for (const f of ctx.goFilesByDir.get(pkgDir) || []) {
          if (f !== rel) { targets.add(f); break; }
        }
        break;
      }
    }
  } else if (lang === "c" || lang === "cpp" || lang === "objc") {
    const rx = /^\s*#(?:include|import)\s+"([^"]+)"/gm;
    let m;
    while ((m = rx.exec(clean))) {
      const hit = resolveCandidate(path.posix.join(dir, m[1]), ctx.fileSet, C_EXTS)
        || resolveCandidate(m[1], ctx.fileSet, C_EXTS);
      if (hit && hit !== rel) targets.add(hit);
    }
  } else if (lang === "ruby") {
    const rx = /\brequire_relative\s+["']([^"']+)["']/g;
    let m;
    while ((m = rx.exec(clean))) {
      const hit = resolveCandidate(path.posix.join(dir, m[1]), ctx.fileSet, [".rb"]);
      if (hit && hit !== rel) targets.add(hit);
    }
  }
  return [...targets];
}

// Tarjan strongly connected components: finds every circular dependency loop in O(V + E).
export function findCycles(nodeIds, edges) {
  const adj = new Map(nodeIds.map((id) => [id, []]));
  for (const e of edges) {
    if (e.from !== e.to && adj.has(e.from) && adj.has(e.to)) adj.get(e.from).push(e.to);
  }
  let idx = 0;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  const strong = (v) => {
    index.set(v, idx);
    low.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) cycles.push(scc.reverse());
    }
  };
  for (const id of nodeIds) if (!index.has(id)) strong(id);
  return cycles;
}

// Discover git worktrees and their modified/untracked files so the architecture map highlights active work.
export function scanWorktrees(root) {
  const worktrees = [];
  let raw = "";
  try {
    raw = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8");
  } catch {
    return worktrees;
  }
  // Only the most recently active worktrees get a git status: repos with hundreds of them would
  // otherwise spend seconds here, and old ones are not where agents are working.
  const active = (wtPath) => {
    try {
      const dotGit = path.join(wtPath, ".git");
      const gitDir = fs.statSync(dotGit).isFile()
        ? path.resolve(wtPath, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))[1].trim())
        : dotGit;
      return fs.statSync(path.join(gitDir, "index")).mtimeMs;
    } catch {
      return -1;
    }
  };
  const blocks = raw.trim().split(/\n\n+/)
    .map((block) => ({ block, wtPath: /^worktree\s+(.+)$/m.exec(block)?.[1]?.trim() }))
    .filter(({ wtPath }) => wtPath && fs.existsSync(wtPath))
    .map((each) => ({ ...each, at: fs.realpathSync(each.wtPath) === fs.realpathSync(root) ? Infinity : active(each.wtPath) }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 16);
  for (const { block, wtPath } of blocks) {
    const branch = /^branch\s+refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim() || "detached";
    const isMain = fs.realpathSync(wtPath) === fs.realpathSync(root);
    let dirty = [];
    try {
      const statusOut = execFileSync("git", ["-C", wtPath, "status", "--porcelain"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).toString("utf8");
      dirty = statusOut.split("\n").filter(Boolean).slice(0, 400).map((line) => {
        const rawPath = line.slice(3).trim();
        const arrow = rawPath.indexOf(" -> ");
        return toPosix((arrow >= 0 ? rawPath.slice(arrow + 4) : rawPath).replace(/^"|"$/g, ""));
      }).filter((f) => f && !f.startsWith(".tracker/"));
    } catch {}
    const dirtyMtimes = {};
    for (const rel of dirty) {
      try {
        const st = fs.statSync(path.join(wtPath, rel));
        if (st.isFile()) dirtyMtimes[rel] = st.mtimeMs;
      } catch {}
    }
    worktrees.push({
      id: isMain ? "main" : path.basename(wtPath),
      branch,
      path: wtPath,
      isMain,
      dirtyCount: dirty.length,
      dirtyFiles: dirty,
      dirtyMtimes,
    });
  }
  return worktrees;
}

// Compute smart module group key for a file path at the requested aggregation level.
function groupKeyFor(rel, level, customLayers = []) {
  for (const layer of customLayers) {
    const prefixes = Array.isArray(layer.paths) ? layer.paths : (layer.path ? [layer.path] : []);
    for (const pref of prefixes) {
      const clean = pref.replace(/\/+$/, "");
      if (rel === clean || rel.startsWith(`${clean}/`)) return layer.id;
    }
  }
  const parts = rel.split("/");
  if (level === "files") return rel;
  if (parts.length === 1) return "(root)";
  const top = parts[0];
  if (level === "packages") {
    if (["packages", "apps", "services", "crates", "libs", "modules", "skills"].includes(top) && parts.length >= 3) {
      return `${parts[0]}/${parts[1]}`;
    }
    return top;
  }
  // Subsystems level: go 1-2 folders deeper past packages/<pkg>/src or src/
  if (["packages", "apps", "services", "crates", "libs", "modules", "skills"].includes(top) && parts.length >= 4) {
    if (parts[2] === "src" && parts.length >= 5) return `${parts[0]}/${parts[1]}/src/${parts[3]}`;
    return `${parts[0]}/${parts[1]}/${parts[2]}`;
  }
  if ((top === "src" || top === "lib" || top === "app") && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return top;
}

// Convert dependency-cruiser JSON (`npx depcruise --output-type json`) into .tracker/arch.json format.
export function fromDepcruise(json) {
  const modules = Array.isArray(json?.modules) ? json.modules : [];
  const edges = [];
  const files = [];
  const violations = [];
  for (const mod of modules) {
    if (!mod?.source) continue;
    files.push(toPosix(mod.source));
    for (const dep of mod.dependencies || []) {
      if (!dep?.resolved || dep.coreModule || dep.couldNotResolve) continue;
      if (dep.resolved.includes("node_modules/")) continue;
      edges.push({ from: toPosix(mod.source), to: toPosix(dep.resolved) });
      for (const rule of dep.rules || []) {
        violations.push({
          from: toPosix(mod.source),
          to: toPosix(dep.resolved),
          rule: rule.name || "rule",
          severity: rule.severity || "warn",
          message: rule.comment || `${mod.source} -> ${dep.resolved}`,
        });
      }
    }
  }
  return {
    source: "dependency-cruiser",
    generatedAt: new Date().toISOString(),
    files,
    edges,
    violations,
  };
}

export function loadCustomArch(tracker) {
  const file = path.join(tracker, "arch.json");
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

// Evaluate layer rules (from .tracker/arch.json `rules`, plus built-in core->node/ui sanity checks).
function evaluateRules(groupEdges, customRules = []) {
  const violations = [];
  for (const edge of groupEdges) {
    for (const rule of customRules) {
      const fromRx = rule.from ? new RegExp(rule.from) : null;
      const toRx = rule.to ? new RegExp(rule.to) : null;
      if (fromRx && !fromRx.test(edge.from)) continue;
      if (toRx && !toRx.test(edge.to)) continue;
      violations.push({
        from: edge.from,
        to: edge.to,
        count: edge.count,
        rule: rule.name || "boundary",
        severity: rule.severity || "warn",
        message: rule.comment || `${edge.from} should not depend on ${edge.to}`,
      });
    }
    // Built-in universal sanity check: `*/core` should not import `*/node`, `*/cli`, or `*/ui`
    if (!customRules.length && /(^|\/)core(\/|$)/.test(edge.from) && /(^|\/)(node|cli|ui|web|app|server)(\/|$)/.test(edge.to)) {
      violations.push({
        from: edge.from,
        to: edge.to,
        count: edge.count,
        rule: "core-isolation",
        severity: "warn",
        message: `${edge.from} reaches into ${edge.to}`,
      });
    }
  }
  return violations;
}

// Build a compact nested folder tree for the interactive Code Tree sidebar/panel.
function buildCodeTree(fileInfos, dirtyByFile, agentsByFile) {
  const root = { name: "", path: "", kind: "dir", loc: 0, files: 0, dirty: 0, agents: new Set(), kids: new Map() };
  for (const info of fileInfos) {
    const parts = info.path.split("/");
    let cur = root;
    cur.loc += info.loc;
    cur.files += 1;
    const isDirty = dirtyByFile.has(info.path);
    const ag = agentsByFile.get(info.path) || [];
    if (isDirty) cur.dirty += 1;
    for (const a of ag) cur.agents.add(a);
    let prefix = "";
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const isFile = i === parts.length - 1;
      if (!cur.kids.has(seg)) {
        cur.kids.set(seg, isFile
          ? { name: seg, path: info.path, kind: "file", lang: info.lang, loc: info.loc, inDeg: info.inDeg, outDeg: info.outDeg, dirty: isDirty ? [...dirtyByFile.get(info.path)] : [], agents: ag }
          : { name: seg, path: prefix, kind: "dir", loc: 0, files: 0, dirty: 0, agents: new Set(), kids: new Map() });
      }
      const next = cur.kids.get(seg);
      if (!isFile) {
        next.loc += info.loc;
        next.files += 1;
        if (isDirty) next.dirty += 1;
        for (const a of ag) next.agents.add(a);
      }
      cur = next;
    }
  }
  const serialize = (node, depth = 0) => {
    if (node.kind === "file") return node;
    const children = [...node.kids.values()]
      .sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : b.loc - a.loc))
      .slice(0, depth === 0 ? 60 : 80)
      .map((c) => serialize(c, depth + 1));
    return {
      name: node.name,
      path: node.path,
      kind: "dir",
      loc: node.loc,
      files: node.files,
      dirty: node.dirty,
      agents: [...node.agents],
      children,
    };
  };
  return serialize(root, 0).children;
}

function normalizeProvider(agent, model = "") {
  const s = `${agent || ""} ${model || ""}`.toLowerCase();
  if (/gemini|agy|antigravity|neon|carbon/.test(s)) return "gemini";
  if (/openai|codex|chatgpt|gpt/.test(s)) return "openai";
  if (/grok|xai/.test(s)) return "grok";
  if (/deepseek/.test(s)) return "deepseek";
  if (/claude|anthropic|opus|sonnet|haiku/.test(s)) return "claude";
  return null;
}

const PROVIDER_LABEL = {
  claude: "Claude",
  gemini: "Gemini",
  openai: "Codex",
  grok: "Grok",
  deepseek: "DeepSeek",
};

function buildActivityMaps(root, worktrees, heartbeats = [], workingTasks = []) {
  // Check worktree paths longest-first so nested worktrees like `<root>/.worktrees/<name>/...` strip their worktree prefix before `<root>`.
  const wtPaths = [...(worktrees || [])]
    .map((wt) => {
      let real = wt.path;
      try { real = fs.realpathSync(wt.path); } catch {}
      return { raw: wt.path, real };
    })
    .flatMap((w) => (w.raw === w.real ? [w.raw] : [w.raw, w.real]))
    .sort((a, b) => b.length - a.length);

  const subRepoPrefixForWorktree = (wtDir) => {
    try {
      const dotGit = path.join(wtDir, ".git");
      if (!fs.existsSync(dotGit) || !fs.statSync(dotGit).isFile()) return "";
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (!m) return "";
      const gitDir = path.resolve(wtDir, m[1].trim());
      const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
      const idx = gitDir.indexOf(marker);
      if (idx <= 0) return "";
      const mainDir = gitDir.slice(0, idx);
      const pref = toPosix(path.relative(root, mainDir));
      return pref && !pref.startsWith("..") && !path.isAbsolute(pref) ? pref : "";
    } catch {
      return "";
    }
  };

  // Agents report paths as they typed them; resolve symlinks (macOS /var -> /private/var) like root was.
  const realOf = (p) => {
    try { return fs.realpathSync(p); } catch {
      const dir = path.dirname(p);
      return dir === p ? p : path.join(realOf(dir), path.basename(p));
    }
  };
  const relativize = (rawPath) => {
    if (!rawPath || typeof rawPath !== "string") return null;
    const typed = path.resolve(root, rawPath);
    const inside = (p) => { const rel = path.relative(root, p); return rel && !rel.startsWith("..") && !path.isAbsolute(rel); };
    const abs = inside(typed) || wtPaths.some((wp) => !path.relative(wp, typed).startsWith("..")) ? typed : realOf(typed);
    for (const wp of wtPaths) {
      const wtRel = toPosix(path.relative(wp, abs));
      if (wtRel && !wtRel.startsWith("..") && !path.isAbsolute(wtRel)) return wtRel;
    }
    const rootRel = toPosix(path.relative(root, abs));
    if (!rootRel || rootRel.startsWith("..") || path.isAbsolute(rootRel)) return null;
    // Also normalize nested `.worktrees/<name>/...` (including sub-repo worktrees like `app/.git/worktrees/<name>`).
    const nested = /^(\.worktrees\/[^/]+)\/(.+)$/.exec(rootRel);
    if (nested) {
      const pref = subRepoPrefixForWorktree(path.join(root, nested[1]));
      return pref ? `${pref}/${nested[2]}` : nested[2];
    }
    return rootRel;
  };

  const agentsByFile = new Map();
  const touchesByFile = new Map();
  const activeAgents = [];
  const activeProviders = new Set();

  const recordTouch = (relFile, touch) => {
    if (!relFile) return;
    if (!agentsByFile.has(relFile)) agentsByFile.set(relFile, []);
    if (touch.agent && !agentsByFile.get(relFile).includes(touch.agent)) agentsByFile.get(relFile).push(touch.agent);
    if (!touchesByFile.has(relFile)) touchesByFile.set(relFile, []);
    touchesByFile.get(relFile).push(touch);
  };

  for (const hb of heartbeats || []) {
    if (!hb?.agent && !hb?.provider) continue;
    const provider = hb.provider || normalizeProvider(hb.agent) || "claude";
    const agent = hb.agent || provider;
    activeProviders.add(provider);
    const relFile = relativize(hb.file);
    const hbMs = Date.parse(hb.at || "") || Date.now();
    activeAgents.push({ agent, provider, thread: hb.thread || null, tool: hb.tool || null, at: hb.at || new Date(hbMs).toISOString(), file: relFile });

    const seenInHb = new Set();
    if (Array.isArray(hb.touches)) {
      for (const t of hb.touches) {
        const rf = relativize(t.file);
        if (!rf) continue;
        seenInHb.add(rf);
        const ms = Date.parse(t.at || "") || hbMs;
        recordTouch(rf, { agent, provider, thread: hb.thread || null, kind: t.kind || "edit", tool: t.tool || null, at: t.at || new Date(ms).toISOString(), ms });
      }
    }
    if (relFile && !seenInHb.has(relFile)) {
      recordTouch(relFile, { agent, provider, thread: hb.thread || null, kind: hb.kind || "edit", tool: hb.tool || null, at: hb.at || new Date(hbMs).toISOString(), ms: hbMs });
    }
  }

  for (const t of workingTasks || []) {
    const p = normalizeProvider(t.agent, t.model);
    if (p) activeProviders.add(p);
  }
  const soleActiveProvider = activeProviders.size === 1 ? [...activeProviders][0] : null;
  return { agentsByFile, touchesByFile, activeAgents, soleActiveProvider };
}

// Fast incremental refresh of ONLY live agent session touches on an already-cached repo scan (<15ms).
export function refreshArchActivity(scan, { heartbeats = [], workingTasks = [] } = {}) {
  const act = buildActivityMaps(scan.root, scan.worktrees, heartbeats, workingTasks);
  scan.agentsByFile = act.agentsByFile;
  scan.touchesByFile = act.touchesByFile;
  scan.activeAgents = act.activeAgents;
  scan.soleActiveProvider = act.soleActiveProvider;
  return scan;
}

// Compute the full raw file graph once per repo (cached in hub.mjs), then project to any zoom level in <1ms.
export function scanRepoArch(tracker, { heartbeats = [], workingTasks = [] } = {}) {
  const root = fs.realpathSync(path.dirname(tracker));
  const custom = loadCustomArch(tracker);
  const rawFiles = listRepoFiles(root);
  const fileSet = new Set(rawFiles);
  const goModules = readGoModules(root, fileSet);
  const jsWorkspaces = readJsWorkspaces(root, fileSet);
  const goFilesByDir = new Map();
  for (const rel of rawFiles) {
    if (!rel.endsWith(".go") || rel.endsWith("_test.go")) continue;
    const d = path.posix.dirname(rel);
    if (!goFilesByDir.has(d)) goFilesByDir.set(d, []);
    goFilesByDir.get(d).push(rel);
  }
  const ctx = { fileSet, goModules, jsWorkspaces, goFilesByDir };

  const files = [];
  const fileMap = new Map();
  const fileEdges = [];
  const edgeSet = new Set();

  for (const rel of rawFiles) {
    const ext = path.extname(rel).toLowerCase();
    const lang = EXT_LANG[ext];
    if (!lang) continue;
    const full = path.join(root, rel);
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    let text;
    try { text = fs.readFileSync(full, "utf8"); } catch { continue; }
    const loc = text ? text.split("\n").length : 0;
    const info = { path: rel, lang, loc, inDeg: 0, outDeg: 0 };
    files.push(info);
    fileMap.set(rel, info);

    if (!custom?.edges) {
      for (const to of extractImports(rel, text, lang, ctx)) {
        const key = `${rel}\0${to}`;
        if (edgeSet.has(key)) continue;
        edgeSet.add(key);
        fileEdges.push({ from: rel, to });
      }
    }
  }

  // Merge custom/depcruise edges when .tracker/arch.json provides them.
  if (Array.isArray(custom?.edges)) {
    for (const e of custom.edges) {
      if (!e?.from || !e?.to || e.from === e.to) continue;
      if (!fileMap.has(e.from) || !fileMap.has(e.to)) continue;
      const key = `${e.from}\0${e.to}`;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      fileEdges.push({ from: e.from, to: e.to });
    }
  }

  for (const e of fileEdges) {
    const a = fileMap.get(e.from);
    const b = fileMap.get(e.to);
    if (a) a.outDeg += 1;
    if (b) b.inDeg += 1;
  }

  const worktrees = scanWorktrees(root);
  const dirtyByFile = new Map();
  const dirtyMtimeByFile = new Map();
  for (const wt of worktrees) {
    for (const rel of wt.dirtyFiles) {
      if (!dirtyByFile.has(rel)) dirtyByFile.set(rel, new Set());
      dirtyByFile.get(rel).add(wt.branch);
      const mtime = wt.dirtyMtimes?.[rel] || 0;
      if (mtime > (dirtyMtimeByFile.get(rel) || 0)) dirtyMtimeByFile.set(rel, mtime);
    }
  }

  const { agentsByFile, touchesByFile, activeAgents, soleActiveProvider } = buildActivityMaps(root, worktrees, heartbeats, workingTasks);

  const fileCycles = findCycles(files.map((f) => f.path), fileEdges);
  const langCounts = {};
  let totalLoc = 0;
  for (const f of files) {
    totalLoc += f.loc;
    langCounts[f.lang] = (langCounts[f.lang] || 0) + f.loc;
  }

  return {
    root,
    scannedAt: new Date().toISOString(),
    source: custom?.source || (custom?.layers ? "auto + arch.json" : "auto"),
    customLayers: Array.isArray(custom?.layers) ? custom.layers : [],
    customRules: Array.isArray(custom?.rules) ? custom.rules : [],
    customViolations: Array.isArray(custom?.violations) ? custom.violations : [],
    totalFiles: files.length,
    totalLoc,
    totalEdges: fileEdges.length,
    languages: Object.entries(langCounts).sort((a, b) => b[1] - a[1]).map(([lang, loc]) => ({ lang, loc })),
    files,
    fileEdges,
    fileCycles,
    worktrees,
    dirtyByFile,
    dirtyMtimeByFile,
    agentsByFile,
    touchesByFile,
    soleActiveProvider,
    activeAgents,
    tree: buildCodeTree(files, dirtyByFile, agentsByFile),
  };
}

// Project the cached raw scan to a compact, render-ready view at packages / subsystems / files zoom.
export function projectArch(scan, { level = "subsystems", scope = "", windowMin = 60 } = {}) {
  const cleanScope = scope ? scope.replace(/^\/+|\/+$/g, "") : "";
  const requestedLevel = ["packages", "subsystems", "files"].includes(level) ? level : "subsystems";
  const layerMeta = new Map(scan.customLayers.map((l) => [l.id, l]));

  const scopedFiles = cleanScope
    ? scan.files.filter((f) => f.path === cleanScope || f.path.startsWith(`${cleanScope}/`) || groupKeyFor(f.path, "subsystems", scan.customLayers) === cleanScope || groupKeyFor(f.path, "packages", scan.customLayers) === cleanScope)
    : scan.files;
  const scopedSet = new Set(scopedFiles.map((f) => f.path));

  let effectiveLevel = requestedLevel;
  if (cleanScope) {
    if (requestedLevel === "packages") {
      effectiveLevel = "subsystems";
    }
    if (effectiveLevel === "subsystems") {
      const subGroups = new Set(scopedFiles.map((f) => groupKeyFor(f.path, "subsystems", scan.customLayers)));
      if (subGroups.size <= 1) effectiveLevel = "files";
    }
  }

  const groupOf = (rel) => {
    if (effectiveLevel === "files") return rel;
    return groupKeyFor(rel, effectiveLevel, scan.customLayers);
  };

  const nowMs = Date.now();
  const winMin = Number.isFinite(windowMin) ? Math.max(0, windowMin) : 60;
  const cutoffMs = winMin > 0 ? nowMs - winMin * 60 * 1000 : 0;
  const liveCutoffMs = nowMs - 10 * 60 * 1000;

  const groups = new Map();
  const zoneMap = new Map(); // `${provider}\0${zoneBucket}` -> zone

  const zoneBucketFor = (nodeId) => (effectiveLevel === "packages" ? nodeId : groupKeyFor(nodeId, "packages", scan.customLayers));

  const addZoneHit = (provider, nodeId, relFile, kind, ms, inferred = false, thread = null) => {
    const bucket = zoneBucketFor(nodeId);
    const key = `${provider}\0${bucket}`;
    if (!zoneMap.has(key)) {
      zoneMap.set(key, {
        id: key,
        provider,
        bucket,
        label: PROVIDER_LABEL[provider] || (provider === "dirty" ? "Modified" : provider),
        nodes: new Set(),
        edits: new Set(),
        reads: new Set(),
        threads: new Set(),
        latestMs: 0,
        live: false,
        inferred,
      });
    }
    const z = zoneMap.get(key);
    z.nodes.add(nodeId);
    if (thread) z.threads.add(thread);
    if (kind === "edit") z.edits.add(relFile);
    else z.reads.add(relFile);
    if (ms > z.latestMs) z.latestMs = ms;
    if (!inferred) z.inferred = false;
    if (ms >= liveCutoffMs && !inferred) z.live = true;
  };

  const applyTouchToGroup = (g, id, relFile, t) => {
    if (t.agent) g.agents.add(t.agent);
    if (t.provider) {
      g.providers.add(t.provider);
      addZoneHit(t.provider, id, relFile, t.kind === "read" ? "read" : "edit", t.ms, false, t.thread);
    }
    if (t.kind !== "read") g.agentEdits += 1;
    if (t.ms > g.latestTouchMs) g.latestTouchMs = t.ms;
  };

  for (const f of scopedFiles) {
    const id = groupOf(f.path);
    if (!groups.has(id)) {
      const meta = layerMeta.get(id);
      groups.set(id, {
        id,
        label: meta?.label || (effectiveLevel === "files" ? path.posix.basename(id) : id),
        desc: meta?.desc || "",
        files: 0,
        loc: 0,
        langs: {},
        inDeg: 0,
        outDeg: 0,
        worktrees: new Set(),
        dirtyFiles: [],
        recentDirty: 0,
        agents: new Set(),
        providers: new Set(),
        agentEdits: 0,
        latestTouchMs: 0,
        isFile: effectiveLevel === "files",
      });
    }
    const g = groups.get(id);
    g.files += 1;
    g.loc += f.loc;
    g.langs[f.lang] = (g.langs[f.lang] || 0) + f.loc;

    const touches = (scan.touchesByFile?.get(f.path) || []).filter((t) => !cutoffMs || t.ms >= cutoffMs);
    let claimedByHook = false;
    for (const t of touches) {
      claimedByHook = true;
      applyTouchToGroup(g, id, f.path, t);
    }

    const wts = scan.dirtyByFile.get(f.path);
    if (wts) {
      g.dirtyFiles.push(f.path);
      for (const b of wts) g.worktrees.add(b);
      const mtime = scan.dirtyMtimeByFile?.get(f.path) || 0;
      const inWindow = !cutoffMs || (mtime > 0 && mtime >= cutoffMs);
      if (inWindow) {
        g.recentDirty += 1;
        if (mtime > g.latestTouchMs) g.latestTouchMs = mtime;
        if (!claimedByHook) {
          if (scan.soleActiveProvider) {
            g.providers.add(scan.soleActiveProvider);
            addZoneHit(scan.soleActiveProvider, id, f.path, "edit", mtime || nowMs, true);
          } else {
            addZoneHit("dirty", id, f.path, "edit", mtime || nowMs, false);
          }
        }
      }
    }
  }

  // Also map agent touches on brand-new worktree files or docs (not in main's tracked source list) onto their existing module/package node!
  if (effectiveLevel !== "files" && scan.touchesByFile) {
    for (const [relPath, list] of scan.touchesByFile) {
      if (scopedSet.has(relPath)) continue;
      if (cleanScope && !(relPath === cleanScope || relPath.startsWith(`${cleanScope}/`))) continue;
      const id = groupOf(relPath);
      const g = groups.get(id);
      if (!g) continue;
      for (const t of list) {
        if (cutoffMs && t.ms < cutoffMs) continue;
        applyTouchToGroup(g, id, relPath, t);
      }
    }
  }

  const edgeMap = new Map();
  for (const e of scan.fileEdges) {
    if (cleanScope && (!scopedSet.has(e.from) || !scopedSet.has(e.to))) continue;
    const from = groupOf(e.from);
    const to = groupOf(e.to);
    if (from === to || !groups.has(from) || !groups.has(to)) continue;
    const key = `${from}\0${to}`;
    if (!edgeMap.has(key)) edgeMap.set(key, { from, to, count: 0, samples: [] });
    const entry = edgeMap.get(key);
    entry.count += 1;
    if (entry.samples.length < 4) entry.samples.push(`${e.from} -> ${e.to}`);
  }

  const edges = [...edgeMap.values()].sort((a, b) => b.count - a.count);
  for (const e of edges) {
    groups.get(e.from).outDeg += 1;
    groups.get(e.to).inDeg += 1;
  }

  const nodeIds = [...groups.keys()];
  const cycles = findCycles(nodeIds, edges);
  const cycleNodes = new Set(cycles.flat());
  const cycleEdgeKeys = new Set();
  for (const c of cycles) {
    const set = new Set(c);
    for (const e of edges) if (set.has(e.from) && set.has(e.to)) cycleEdgeKeys.add(`${e.from}\0${e.to}`);
  }

  const violations = [
    ...evaluateRules(edges, scan.customRules),
    ...(effectiveLevel === "files" ? scan.customViolations.filter((v) => !cleanScope || (scopedSet.has(v.from) && scopedSet.has(v.to))) : []),
  ];
  const violationKeys = new Set(violations.map((v) => `${v.from}\0${v.to}`));

  // Compute topological layer column (0 = entrypoints/consumers, higher = core/foundations) for clean left-to-right flow.
  const depth = new Map(nodeIds.map((id) => [id, 0]));
  for (let pass = 0; pass < Math.min(8, nodeIds.length); pass++) {
    let changed = false;
    for (const e of edges) {
      if (cycleEdgeKeys.has(`${e.from}\0${e.to}`)) continue;
      const next = (depth.get(e.from) || 0) + 1;
      if (next > (depth.get(e.to) || 0)) {
        depth.set(e.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const maxNodes = effectiveLevel === "files" ? 400 : 80;
  let clusterLevel = "packages";
  if (effectiveLevel === "files") {
    if (cleanScope) {
      clusterLevel = "subsystems";
    } else {
      const subCount = new Set(scopedFiles.map((f) => groupKeyFor(f.path, "subsystems", scan.customLayers))).size;
      const pkgCount = new Set(scopedFiles.map((f) => groupKeyFor(f.path, "packages", scan.customLayers))).size;
      clusterLevel = (subCount <= 14 || pkgCount < 3) ? "subsystems" : "packages";
    }
  }
  const shortFileLabel = (relPath) => {
    const base = path.posix.basename(relPath);
    if (/^(index\.[jt]sx?|index\.mjs|index\.cjs|mod\.rs|lib\.rs|__init__\.py|main\.[a-z]+)$/i.test(base)) {
      const parent = path.posix.basename(path.posix.dirname(relPath));
      if (parent && parent !== "." && parent !== "src") return `${parent}/${base}`;
    }
    return base;
  };
  const customLayerIds = new Set((scan.customLayers || []).map((l) => l.id));
  const nodes = [...groups.values()]
    .map((g) => {
      const topLang = Object.entries(g.langs).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      const wts = [...g.worktrees];
      const cluster = customLayerIds.has(g.id) ? g.id : groupKeyFor(g.id, clusterLevel, scan.customLayers);
      let shortLabel = g.isFile ? shortFileLabel(g.id) : g.label;
      if (effectiveLevel === "subsystems" && cluster && g.id.startsWith(`${cluster}/`)) {
        shortLabel = g.id.slice(cluster.length + 1);
      }
      return {
        id: g.id,
        label: g.label,
        shortLabel,
        desc: g.desc,
        cluster,
        files: g.files,
        loc: g.loc,
        lang: topLang,
        inDeg: g.inDeg,
        outDeg: g.outDeg,
        col: depth.get(g.id) || 0,
        inCycle: cycleNodes.has(g.id),
        isHotspot: g.loc >= 1500 || (g.inDeg + g.outDeg >= 6 && g.inDeg >= 2 && g.outDeg >= 2),
        worktrees: wts,
        overlap: wts.length > 1,
        dirtyCount: g.dirtyFiles.length,
        recentDirty: g.recentDirty,
        dirtyFiles: g.dirtyFiles.slice(0, 8),
        agents: [...g.agents],
        providers: [...g.providers],
        agentEdits: g.agentEdits,
        latestTouchAt: g.latestTouchMs ? new Date(g.latestTouchMs).toISOString() : null,
        isFile: g.isFile,
      };
    })
    .sort((a, b) => ((b.inDeg + b.outDeg) - (a.inDeg + a.outDeg)) || (b.loc - a.loc))
    .slice(0, maxNodes);

  const kept = new Set(nodes.map((n) => n.id));
  const nodeCluster = new Map(nodes.map((n) => [n.id, n.cluster]));

  // Attach nested children (Packages -> Modules -> Files, Modules -> Files) and compact innerEdges for zoomable circle packing.
  const innerEdges = [];
  if (effectiveLevel !== "files") {
    const fileCycleSet = new Set(scan.fileCycles.flat());
    const makeFileLeaf = (f, parentCluster) => {
      const touches = (scan.touchesByFile?.get(f.path) || []).filter((t) => !cutoffMs || t.ms >= cutoffMs);
      const agents = [...new Set(touches.map((t) => t.agent).filter(Boolean))];
      const providers = [...new Set(touches.map((t) => t.provider).filter(Boolean))];
      const wts = [...(scan.dirtyByFile.get(f.path) || [])];
      const mtime = scan.dirtyMtimeByFile?.get(f.path) || 0;
      const inWinDirty = wts.length > 0 && (!cutoffMs || (mtime > 0 && mtime >= cutoffMs));
      if (inWinDirty && !providers.length && scan.soleActiveProvider) providers.push(scan.soleActiveProvider);
      return {
        id: f.path,
        label: path.posix.basename(f.path),
        shortLabel: shortFileLabel(f.path),
        cluster: parentCluster,
        files: 1,
        loc: f.loc,
        lang: f.lang,
        inDeg: f.inDeg,
        outDeg: f.outDeg,
        inCycle: fileCycleSet.has(f.path),
        worktrees: wts,
        overlap: wts.length > 1,
        dirtyCount: wts.length,
        dirtyFiles: wts.length ? [f.path] : [],
        agents,
        providers,
        isFile: true,
      };
    };

    const byNode = new Map(nodes.map((n) => [n.id, []]));
    for (const f of scopedFiles) {
      const gid = groupOf(f.path);
      if (byNode.has(gid)) byNode.get(gid).push(f);
    }

    const nestedIds = new Set();
    let leafBudget = 520;

    for (const node of nodes) {
      const memberFiles = byNode.get(node.id) || [];
      if (effectiveLevel === "subsystems") {
        const sorted = [...memberFiles].sort((a, b) => ((b.inDeg + b.outDeg) - (a.inDeg + a.outDeg)) || (b.loc - a.loc));
        const limit = Math.min(36, leafBudget);
        const picked = sorted.slice(0, limit).map((f) => makeFileLeaf(f, node.id));
        leafBudget = Math.max(0, leafBudget - picked.length);
        for (const ch of picked) nestedIds.add(ch.id);
        node.children = picked;
        if (sorted.length > picked.length) node.hiddenChildren = sorted.length - picked.length;
      } else if (effectiveLevel === "packages") {
        const subMap = new Map();
        for (const f of memberFiles) {
          const sid = groupKeyFor(f.path, "subsystems", scan.customLayers);
          if (!subMap.has(sid)) subMap.set(sid, []);
          subMap.get(sid).push(f);
        }
        // If a package only has 1 subsystem folder (same as package), pack its files directly inside the package ball!
        if (subMap.size <= 1) {
          const sorted = [...memberFiles].sort((a, b) => ((b.inDeg + b.outDeg) - (a.inDeg + a.outDeg)) || (b.loc - a.loc));
          const limit = Math.min(32, leafBudget);
          const picked = sorted.slice(0, limit).map((f) => makeFileLeaf(f, node.id));
          leafBudget = Math.max(0, leafBudget - picked.length);
          for (const ch of picked) nestedIds.add(ch.id);
          node.children = picked;
          if (sorted.length > picked.length) node.hiddenChildren = sorted.length - picked.length;
        } else {
          const subChildren = [...subMap.entries()].map(([sid, flist]) => {
            const loc = flist.reduce((s, f) => s + f.loc, 0);
            const inDeg = flist.reduce((s, f) => s + f.inDeg, 0);
            const outDeg = flist.reduce((s, f) => s + f.outDeg, 0);
            const shortLabel = sid.startsWith(`${node.id}/`) ? sid.slice(node.id.length + 1) : sid;
            const sortedF = [...flist].sort((a, b) => ((b.inDeg + b.outDeg) - (a.inDeg + a.outDeg)) || (b.loc - a.loc));
            const lim = Math.min(20, leafBudget);
            const leaves = sortedF.slice(0, lim).map((f) => makeFileLeaf(f, sid));
            leafBudget = Math.max(0, leafBudget - leaves.length);
            for (const lf of leaves) nestedIds.add(lf.id);
            nestedIds.add(sid);
            return {
              id: sid,
              label: sid,
              shortLabel,
              cluster: node.id,
              files: flist.length,
              loc,
              lang: leaves[0]?.lang || node.lang,
              inDeg,
              outDeg,
              inCycle: leaves.some((lf) => lf.inCycle),
              worktrees: [...new Set(leaves.flatMap((lf) => lf.worktrees))],
              overlap: leaves.some((lf) => lf.overlap),
              dirtyCount: leaves.reduce((s, lf) => s + lf.dirtyCount, 0),
              dirtyFiles: leaves.flatMap((lf) => lf.dirtyFiles).slice(0, 6),
              agents: [...new Set(leaves.flatMap((lf) => lf.agents))],
              providers: [...new Set(leaves.flatMap((lf) => lf.providers))],
              isFile: false,
              children: leaves,
              ...(sortedF.length > leaves.length ? { hiddenChildren: sortedF.length - leaves.length } : {}),
            };
          }).sort((a, b) => ((b.inDeg + b.outDeg) - (a.inDeg + a.outDeg)) || (b.loc - a.loc)).slice(0, 24);
          node.children = subChildren;
        }
      }
    }

    // Compact innerEdges: file-to-file edges (and sub-module-to-sub-module edges in packages view) for internal & cross-bubble wiring.
    const seenInner = new Set();
    if (effectiveLevel === "packages") {
      const subEdgeCounts = new Map();
      for (const e of scan.fileEdges) {
        const sFrom = groupKeyFor(e.from, "subsystems", scan.customLayers);
        const sTo = groupKeyFor(e.to, "subsystems", scan.customLayers);
        if (sFrom !== sTo && nestedIds.has(sFrom) && nestedIds.has(sTo)) {
          const k = `${sFrom}\0${sTo}`;
          subEdgeCounts.set(k, (subEdgeCounts.get(k) || 0) + 1);
        }
      }
      for (const [k, cnt] of [...subEdgeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 500)) {
        const [f, t] = k.split("\0");
        seenInner.add(k);
        innerEdges.push([f, t, cnt]);
      }
    }
    for (const e of scan.fileEdges) {
      if (innerEdges.length >= 1600) break;
      if (!nestedIds.has(e.from) || !nestedIds.has(e.to)) continue;
      const k = `${e.from}\0${e.to}`;
      if (seenInner.has(k)) continue;
      seenInner.add(k);
      innerEdges.push([e.from, e.to, 1]);
    }
  }

  const clusterStats = new Map();
  for (const n of nodes) {
    if (!clusterStats.has(n.cluster)) clusterStats.set(n.cluster, { id: n.cluster, nodes: 0, loc: 0 });
    const cs = clusterStats.get(n.cluster);
    cs.nodes += 1;
    cs.loc += n.loc;
  }
  const clusters = [...clusterStats.values()].sort((a, b) => b.loc - a.loc);
  const keptEdges = edges
    .filter((e) => kept.has(e.from) && kept.has(e.to))
    .slice(0, 1200)
    .map((e) => ({
      ...e,
      inCycle: cycleEdgeKeys.has(`${e.from}\0${e.to}`),
      violation: violationKeys.has(`${e.from}\0${e.to}`),
      crossCluster: nodeCluster.get(e.from) !== nodeCluster.get(e.to),
    }));

  const rawZones = [...zoneMap.values()]
    .map((z) => {
      const zoneNodes = [...z.nodes].filter((id) => kept.has(id));
      return {
        id: z.id,
        provider: z.provider,
        bucket: z.bucket,
        label: z.label,
        nodes: zoneNodes,
        edits: z.edits.size,
        reads: z.reads.size,
        threads: z.threads.size,
        files: [...z.edits, ...z.reads].slice(0, 8),
        latestAt: z.latestMs ? new Date(z.latestMs).toISOString() : null,
        live: z.live,
        inferred: z.inferred,
      };
    })
    .filter((z) => z.nodes.length > 0);
  const realAgentZones = rawZones.filter((z) => z.provider !== "dirty");
  const dirtyZones = rawZones.filter((z) => z.provider === "dirty");
  // Keep floating badges crisp: always show real agent zones, and only show unattributed git-dirty bubbles if <= 2 clusters (avoid plastering 10 dirty banners across a refactor).
  const agentZones = [...realAgentZones, ...(dirtyZones.length <= 2 ? dirtyZones : [])]
    .sort((a, b) => (Number(b.provider !== "dirty") - Number(a.provider !== "dirty")) || (b.edits - a.edits) || (b.reads - a.reads));

  const overlaps = nodes.filter((n) => n.overlap).map((n) => ({ id: n.id, worktrees: n.worktrees, dirtyCount: n.dirtyCount }));

  return {
    scannedAt: scan.scannedAt,
    source: scan.source,
    level: effectiveLevel,
    scope: cleanScope,
    windowMin: winMin,
    totalFiles: scan.totalFiles,
    totalLoc: scan.totalLoc,
    totalEdges: scan.totalEdges,
    languages: scan.languages.slice(0, 8),
    worktrees: scan.worktrees.map((w) => ({ id: w.id, branch: w.branch, isMain: w.isMain, dirtyCount: w.dirtyCount })),
    activeAgents: scan.activeAgents,
    agentZones,
    clusters,
    nodes,
    edges: keptEdges,
    innerEdges,
    cycles,
    fileCyclesCount: scan.fileCycles.length,
    fileCycles: scan.fileCycles.slice(0, 12),
    violations,
    overlaps,
    tree: scan.tree,
  };
}
