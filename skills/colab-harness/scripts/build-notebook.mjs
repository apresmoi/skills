#!/usr/bin/env node
// Generates Colab_Harness.ipynb from harness_server.py so the notebook and the
// server never drift. Run after editing the server:  node scripts/build-notebook.mjs
// The notebook is one form: a few fields, one play button, and a live status panel.
//   --personal   also bake the relay address from ~/.colab-harness/config.json and write
//                ~/.colab-harness/Colab_Harness.ipynb (the copy to upload to Colab; never committed)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = readFileSync(path.join(here, "harness_server.py"), "utf8");
const personal = process.argv.includes("--personal");
const home = path.join(homedir(), ".colab-harness");
let relay = "";
if (personal) {
  try { relay = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")).relay ?? ""; } catch { /* no config */ }
  if (!relay) { console.error("no relay configured: node colab.mjs config set relay <url>"); process.exit(1); }
}

const md = (text) => ({ cell_type: "markdown", metadata: {}, source: text });
const form = (text) => ({ cell_type: "code", metadata: { cellView: "form" }, execution_count: null, outputs: [], source: text });

const cells = [
  md(`# colab-harness worker

Pick a **GPU runtime** (Runtime → Change runtime type), fill the form if you want
something other than the defaults, and press **play**. The panel under the form
shows the address, the time left, the GPU and the jobs. Nothing else to do: the
worker registers itself, and whoever holds the token finds it in the worker list.

One-time setup: \`node colab.mjs init\` locally, then add the token in the 🔑 Secrets
panel as \`HARNESS_TOKEN\` (and \`HF_TOKEN\` for gated models and pushes), notebook
access on. Keep this tab open while the worker should live.
`),
  form(`#@title Start the worker { display-mode: "form" }
#@markdown ### Worker
WORKER_NAME = ""  #@param {type:"string"}
#@markdown Name in the worker list. Empty: made from the GPU.
LEASE_MINUTES = 30  #@param [30, 60, 120, 240, 480] {type:"raw"}
#@markdown Minutes to stay up while idle. Every job renews it; it can be extended remotely.
#@markdown ### Registry
REGISTER_WITH_RELAY = True  #@param {type:"boolean"}
RELAY_URL = "${relay}"  #@param {type:"string"}
#@markdown The worker registry address. Empty: the Colab secret HARNESS_RELAY.
PUBLISH_TO_HF = False  #@param {type:"boolean"}
#@markdown Also save the address to the private Hugging Face repo (the older way to be found).
#@markdown ### Storage
MOUNT_DRIVE = False  #@param {type:"boolean"}
#@markdown Mount Google Drive for model caches (needs a consent click every runtime).
DRIVE_CACHE_DIR = "colab-harness"  #@param {type:"string"}

import html, json, os, re, secrets, subprocess, sys, time, urllib.error, urllib.request
from pathlib import Path
from IPython.display import HTML, display

HARNESS_PORT = 8787
STATE = {"phase": "starting", "name": "-", "url": "-", "registry": "-", "gpu": "-", "memory": "-", "jobs": "-", "vllm": "-", "left": None}
EVENTS = []
PANEL = display(HTML("<i>starting…</i>"), display_id=True)

def render():
    left = STATE["left"]
    clock = "-" if left is None else ("%d:%02d:%02d" % (left // 3600, left % 3600 // 60, left % 60) if left > 0 else "expired")
    rows = [("Status", STATE["phase"]), ("Worker", STATE["name"]), ("Address", STATE["url"]), ("Registry", STATE["registry"]),
            ("Time left", clock), ("GPU", STATE["gpu"]), ("GPU memory", STATE["memory"]), ("Jobs", STATE["jobs"]), ("Model server", STATE["vllm"])]
    table = "".join("<tr><td style='padding:2px 14px 2px 0;opacity:.65'>%s</td><td><b>%s</b></td></tr>" % (k, html.escape(str(v))) for k, v in rows)
    log = "<br>".join(html.escape(e) for e in EVENTS[-12:])
    PANEL.update(HTML("<div style='font-family:ui-monospace,monospace;font-size:13px;line-height:1.5'><table>%s</table>"
                      "<div style='margin-top:8px;opacity:.75'>%s</div></div>" % (table, log)))

def say(text, phase=None):
    EVENTS.append(time.strftime("%H:%M:%S") + " " + text)
    if phase: STATE["phase"] = phase
    render()

def call(url, method="GET", body=None, token=None, timeout=10):
    req = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + (token or HARNESS_TOKEN), "Content-Type": "application/json", "User-Agent": "colab-harness"})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read())

local = lambda path, method="GET", body=None: call("http://127.0.0.1:%d%s" % (HARNESS_PORT, path), method, body, timeout=5)

# 1) Secrets. The token is generated locally by  node colab.mjs init  and stored once as a Colab secret.
def secret(name):
    try:
        from google.colab import userdata
        return userdata.get(name)
    except Exception:
        return None
HARNESS_TOKEN = secret("HARNESS_TOKEN")
TOKEN_FROM_SECRET = bool(HARNESS_TOKEN)
if not HARNESS_TOKEN:
    HARNESS_TOKEN = secrets.token_urlsafe(24)
    print("token: generated for this session (no HARNESS_TOKEN secret set):", HARNESS_TOKEN)
RELAY = (RELAY_URL or secret("HARNESS_RELAY") or "").rstrip("/") if REGISTER_WITH_RELAY else ""
env = dict(os.environ, HARNESS_TOKEN=HARNESS_TOKEN, HARNESS_PORT=str(HARNESS_PORT), HARNESS_ROOT="/content/harness", HARNESS_LEASE_MIN=str(LEASE_MINUTES))
if secret("HF_TOKEN"):
    env["HF_TOKEN"] = secret("HF_TOKEN")
else:
    say("no HF_TOKEN secret: gated models and pushes will fail")
if MOUNT_DRIVE:
    from google.colab import drive
    drive.mount("/content/drive")
    cache = Path("/content/drive/MyDrive") / DRIVE_CACHE_DIR
    (cache / "_hf_home").mkdir(parents=True, exist_ok=True)
    env["HF_HOME"] = os.environ["HF_HOME"] = str(cache / "_hf_home")

# 2) Dependencies.
say("installing dependencies", "installing")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "fastapi", "uvicorn", "httpx", "python-multipart", "faster-whisper"], check=True)
subprocess.run(["bash", "-c", "curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x /usr/local/bin/cloudflared"], check=True)
GPU = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip() or "cpu"
STATE["gpu"] = GPU if GPU != "cpu" else "none (pick a GPU runtime)"
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40]
WORKER_ID = slug(WORKER_NAME) or "%s-%s" % (slug(GPU.replace("NVIDIA", "")) or "cpu", secrets.token_hex(2))
STATE["name"] = WORKER_ID

# 3) The job server (generated from harness_server.py).
say("starting the job server")
SERVER_SRC = r'''${server.replace(/'''/g, "\\'\\'\\'")}'''
Path("/content/harness_server.py").write_text(SERVER_SRC)
server_log = open("/content/harness_server.log", "w")
server_proc = subprocess.Popen([sys.executable, "/content/harness_server.py"], env=env, stdout=server_log, stderr=subprocess.STDOUT)
for _ in range(60):
    try:
        local("/health"); break
    except Exception:
        time.sleep(1)
else:
    say("the job server did not come up; see /content/harness_server.log", "failed")
    raise SystemExit(1)

# 4) The tunnel. A quick tunnel can die on its own; the loop below reopens it.
def open_tunnel():
    log_path = "/content/cloudflared-%d.log" % int(time.time())
    proc = subprocess.Popen(["cloudflared", "tunnel", "--url", "http://127.0.0.1:%d" % HARNESS_PORT, "--no-autoupdate"],
                            stdout=open(log_path, "w"), stderr=subprocess.STDOUT)
    for _ in range(60):
        m = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", open(log_path).read())
        if m:
            return proc, m.group(0)
        time.sleep(1)
    return proc, None

say("opening the tunnel")
tunnel_proc, url = open_tunnel()
if not url:
    say("no tunnel address; see /content/cloudflared-*.log", "failed")
    raise SystemExit(1)
STATE["url"] = url

# 5) Being found: the registry, and optionally the private Hugging Face repo.
STATE_REPO, STATE_FILE = None, None
def publish_url(u, note="runtime up"):
    global STATE_REPO, STATE_FILE
    if not (PUBLISH_TO_HF or not RELAY) or not env.get("HF_TOKEN"):
        return
    try:
        from huggingface_hub import HfApi
        api = HfApi(token=env["HF_TOKEN"])
        STATE_REPO = api.whoami()["name"] + "/colab-harness-state"
        api.create_repo(STATE_REPO, repo_type="dataset", private=True, exist_ok=True)
        old, STATE_FILE = STATE_FILE, "runtimes/%d.json" % int(time.time())
        rec = {"url": u, "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "gpu": GPU, "token_from_secret": TOKEN_FROM_SECRET}
        api.upload_file(path_or_fileobj=json.dumps(rec).encode(), path_in_repo=STATE_FILE, repo_id=STATE_REPO, repo_type="dataset", commit_message=note)
        if old:
            try: api.delete_file(old, repo_id=STATE_REPO, repo_type="dataset", commit_message="stale tunnel retired")
            except Exception: pass
        say("address saved to " + STATE_REPO)
    except Exception as e:
        STATE_REPO = None
        say("could not save the address to Hugging Face: " + str(e)[:120])

def retire_url():
    try:
        if STATE_REPO and STATE_FILE:
            from huggingface_hub import HfApi
            HfApi(token=env["HF_TOKEN"]).delete_file(STATE_FILE, repo_id=STATE_REPO, repo_type="dataset", commit_message="runtime down")
    except Exception:
        pass

STARTED = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
def report(h):
    """Tell the registry we are alive; it answers with what was asked of us since the last report."""
    if not RELAY:
        STATE["registry"] = "off"; return
    try:
        body = {"url": url, "name": WORKER_ID, "gpu": h["gpu"], "lease": h["lease"], "jobs": h["jobs"], "started": STARTED,
                "vllm": {k: h["vllm"].get(k) for k in ("model", "ready")}, "uptime_s": h["uptime_s"]}
        answer = call("%s/workers/%s" % (RELAY, WORKER_ID), "PUT", body)
        if STATE["registry"] != "registered": say("registered as " + WORKER_ID)
        STATE["registry"] = "registered"
        for c in answer.get("commands", []):
            if c["type"] == "keep":
                local("/lease", "POST", {"minutes": c["minutes"]}); say("lease set to %d min from the registry" % c["minutes"])
            elif c["type"] == "release":
                local("/shutdown", "POST", {}); say("release asked from the registry")
    except Exception as e:
        if STATE["registry"] != "unreachable": say("registry unreachable: " + str(e)[:100])
        STATE["registry"] = "unreachable"

publish_url(url)
say("ready", "up")
if not TOKEN_FROM_SECRET:
    print("connect with: node colab.mjs connect", url, HARNESS_TOKEN)

# 6) Keep alive: refresh the panel, report to the registry, stop when the lease runs out.
def tunnel_answers(u):
    # Any reply from the harness (even 401) means the tunnel works; Cloudflare's own 5xx or no reply means it is dead.
    try:
        urllib.request.urlopen(u + "/health", timeout=15)
        return True
    except urllib.error.HTTPError as e:
        return e.code < 500
    except Exception:
        return False

tick = restarts = misses = 0
while True:
    try:
        if tick % 12 == 11:   # a quick tunnel can go dead while cloudflared keeps running, so probe it from outside
            misses = 0 if tunnel_answers(url) else misses + 1
            if misses >= 3:
                say("tunnel stopped answering; reopening"); tunnel_proc.kill(); tunnel_proc.wait(); misses = 0
        if tunnel_proc.poll() is not None:
            restarts += 1
            say("tunnel died (restart %d); reopening" % restarts)
            tunnel_proc, new_url = open_tunnel()
            if new_url:
                url = STATE["url"] = new_url; publish_url(url, "tunnel restarted"); say("new address " + url)
        h = local("/health"); L = h["lease"]
        STATE.update(left=L["expires_in_s"], memory="%s / %s" % (h["gpu"].get("memory_used", "?"), h["gpu"].get("memory_total", "?")),
                     jobs="%d running, %d queued, %d done, %d failed" % tuple(h["jobs"][k] for k in ("running", "queued", "done", "failed")),
                     vllm=h["vllm"].get("model") or "-")
        if tick % 4 == 0:
            report(h)
        render()
        if L["should_shutdown"]:
            say("release requested" if L["shutdown"] else "lease expired with nothing running", "stopping")
            retire_url()
            if RELAY:
                try: call("%s/workers/%s" % (RELAY, WORKER_ID), "DELETE")
                except Exception: pass
            from google.colab import runtime
            runtime.unassign()
            break
    except Exception as e:
        say("health check failed: " + str(e)[:100])
    tick += 1
    time.sleep(5)
`),
];

const nb = {
  nbformat: 4, nbformat_minor: 5,
  metadata: { colab: { name: "Colab_Harness.ipynb", provenance: [] }, kernelspec: { name: "python3", display_name: "Python 3" }, accelerator: "GPU" },
  cells,
};
const out = personal ? path.join(home, "Colab_Harness.ipynb") : path.join(here, "..", "Colab_Harness.ipynb");
if (personal) mkdirSync(home, { recursive: true });
writeFileSync(out, JSON.stringify(nb, null, 1) + "\n");
console.log("wrote", out, "with", cells.length, "cells");
