#!/usr/bin/env node
// Starts a worker with Google's official Colab CLI (`colab`, pip/uv package google-colab-cli): no browser at all.
// For each GPU in order it asks for a runtime (`colab new`), sends the worker its keys as a private file, and runs
// the same worker code as the notebook (`colab exec`), which registers itself with the worker registry.
//
//   node colab-cli-start.mjs --session default --gpu A100,L4
//
// One-time setup: `uv tool install google-colab-cli`, then any `colab` command (e.g. `colab usage`) asks for a
// Google sign-in once. H100 needs Pro+; A100 is often full (HTTP 503), so the order falls through quickly.
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { openSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { claimName, releaseName, sessionNames } from "./cli-names.mjs";

const run = promisify(execFile);
// Background supervisors run with a bare PATH, so find the CLI where uv installs it.
const COLAB = [process.env.COLAB_BIN, path.join(os.homedir(), ".local", "bin", "colab")].find((p) => p && existsSync(p)) ?? "colab";
const HOME = path.join(os.homedir(), ".colab-harness");
const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const NOTEBOOK = path.join(SCRIPTS, "..", "Colab_Harness.ipynb");
const GPUS = ["H100", "G4", "A100", "L4", "T4"];
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const session = arg("--session", "default");
const wanted = arg("--gpu", "A100,L4").split(",").map((g) => g.trim().toUpperCase()).filter(Boolean);
if (!/^[\w-]{1,40}$/.test(session) || !wanted.length || wanted.some((g) => !GPUS.includes(g))) throw new Error(`--gpu takes a comma list of ${GPUS.join(", ")}`);
const log = (msg) => console.error(`[cli-start ${new Date().toTimeString().slice(0, 8)}] ${msg}`);
const colab = (...args) => run(COLAB, args, { cwd: os.tmpdir(), timeout: 10 * 60000, maxBuffer: 4 << 20 }).then((r) => r.stdout + r.stderr, (e) => `${e.stdout ?? ""}${e.stderr ?? ""}${e.message}`);
const workers = async () => JSON.parse((await run(process.execPath, [path.join(SCRIPTS, "colab.mjs"), "workers", "--json"], { timeout: 60000 })).stdout).filter((w) => w.state === "live");

const answers = async (url) => {
  const token = (await readFile(path.join(HOME, "token"), "utf8")).trim();
  return fetch(url + "/health", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) }).then((r) => r.ok, () => false);
};

async function nameFor(gpu, live) {
  const taken = new Set([...live.map((w) => w.id), ...sessionNames(await colab("sessions"))]);
  return claimName(path.join(HOME, "cli-start"), gpu, taken);
}
const unlock = (name) => releaseName(path.join(HOME, "cli-start"), name);

// The notebook's worker cell, with the worker name filled in and its secret() reading the uploaded key file first.
async function workerCode(name) {
  const cell = JSON.parse(await readFile(NOTEBOOK, "utf8")).cells.find((c) => c.cell_type === "code");
  let code = [].concat(cell.source).join("");
  code = code.replace('WORKER_NAME = ""', `WORKER_NAME = ${JSON.stringify(name)}`);
  code = code.replace("def secret(name):\n", "def secret(name):\n    if name in _CLI_SECRETS: return _CLI_SECRETS[name]\n");
  if (!code.includes("_CLI_SECRETS[name]")) throw new Error("the notebook's secret() changed; update colab-cli-start.mjs");
  return 'import json as _j, os as _o\n_CLI_SECRETS = _j.load(open("/content/.harness-secrets.json")); _o.remove("/content/.harness-secrets.json")\n' + code;
}

async function keys() {
  const config = JSON.parse(await readFile(path.join(HOME, "config.json"), "utf8"));
  const keys = { HARNESS_TOKEN: (await readFile(path.join(HOME, "token"), "utf8")).trim() };
  if (config.relay) keys.HARNESS_RELAY = config.relay;
  const hf = process.env.HF_TOKEN ?? await readFile(path.join(os.homedir(), ".cache", "huggingface", "token"), "utf8").catch(() => "");
  if (hf.trim()) keys.HF_TOKEN = hf.trim();
  return keys;
}

const live = await workers();
let up = null;
for (const gpu of wanted) {
  const name = await nameFor(gpu, live);
  log(`asking for ${gpu} as ${name}`);
  // Standard shape only: high-RAM shapes are scarcer and Colab answers 503 for them more often.
  const made = await colab("new", "-s", name, "--gpu", gpu, ...(process.env.COLAB_HIGH_MEM ? ["--high-mem"] : []));
  await unlock(name);   // from here the CLI's own session list holds the name, or the runtime was refused
  if (!/Session READY/.test(made)) { log(`${gpu}: ${made.match(/\[colab\] (Backend[^\n]*)/)?.[1]?.slice(0, 120) ?? made.trim().split("\n").pop()}`); continue; }
  const dir = path.join(HOME, "cli-start"); await mkdir(dir, { recursive: true, mode: 0o700 });
  const secrets = path.join(dir, `${name}.keys.json`), code = path.join(dir, `${name}.py`);
  await writeFile(secrets, JSON.stringify(await keys()), { mode: 0o600 });
  const sent = await colab("upload", "-s", name, secrets, "/content/.harness-secrets.json");
  await rm(secrets, { force: true });
  if (!/Uploaded/.test(sent)) { log(`${gpu}: could not send the keys`); await colab("stop", "-s", name); continue; }
  await writeFile(code, await workerCode(name), { mode: 0o600 });
  // The worker cell loops until its lease ends; `colab exec` stays attached for that long, so it runs detached.
  const out = openSync(path.join(dir, `${name}.log`), "a");
  spawn(COLAB, ["exec", "-s", name, "-f", code], { cwd: os.tmpdir(), detached: true, stdio: ["ignore", out, out] }).unref();
  const t0 = Date.now();
  while (Date.now() - t0 < 5 * 60000 && !up) {
    await new Promise((r) => setTimeout(r, 5000));
    const w = (await workers()).find((x) => x.id === name);
    if (w && await answers(w.url)) up = { ...w, name, gpu };   // registered is not enough: a new tunnel needs seconds
  }
  if (up) break;
  log(`${gpu}: the worker did not register in 5 minutes; stopping that runtime (log: ${path.join(dir, `${name}.log`)})`);
  await colab("stop", "-s", name);
}
if (!up) { console.error(`no runtime from ${wanted.join(", ")}`); process.exit(1); }
await writeFile(path.join(HOME, session === "default" ? "last-start.json" : `last-start-${session}.json`),
  JSON.stringify({ url: up.url, gpu: up.gpu?.name ?? up.gpu, worker: up.name, started: new Date().toISOString(), starter: "cli" }) + "\n", { mode: 0o600 });
console.log(`runtime up: ${up.url} (${up.name})`);
