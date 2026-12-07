---
name: colab-harness
description: Use a Google Colab GPU runtime (A100/L4/T4, Colab Pro) as a job server driven entirely from the local machine through a cloudflared tunnel: faster-whisper transcription, pyannote diarization, YouTube audio download, a vLLM OpenAI-compatible endpoint, LoRA training pushed to private Hugging Face repos, DSPy compiles, and a catalog of what was trained. The agent starts the runtime itself with Google's Colab CLI (no browser) and finds its URL itself; after one-time setup the user only says what to run. Use when the user asks to run, train, transcribe, diarize, or serve something on Colab, or asks what models were trained.
---

# colab-harness

After one-time setup the user's whole instruction is "run X on Colab". Everything
else is the agent's job, with no browser and no clicks:

```
  node colab.mjs start --gpu A100,L4     Google's Colab CLI asks for each GPU in order,
        │                                sends the keys as a private file, runs the
        │                                worker; it names it runner-YYMMDD-gpu-n
        ▼
  Colab worker (GPU) ──reports──▶ registry (Cloudflare, the user's own account)
        │                                │
        │                                ▼
        │                         node colab.mjs workers / connect
        ▼
  jobs: script / transcribe / vllm  ──▶  fetch  ──▶  workers release <id>
```

**Start every task with `node colab.mjs check`.** Every prerequisite comes
back as OK, WARN or MISSING with its fix, then the workers that are up, then
the next command. Exit 0: something to use. 1: configured, start a runtime.
2: setup incomplete; do the MISSING items in this order:
`recipes/setup-token.md`, `recipes/setup-hf.md`, `recipes/workers.md` (the
registry), `recipes/setup-starter.md` (the CLI). YouTube cookies only when a
download is needed. Anything that fails after that: `recipes/troubleshooting.md`.

**Starting a runtime** is `node colab.mjs start --gpu <list>` with the `cli`
starter (`uv tool install google-colab-cli`, one Google sign-in). It prints
`runtime up: <url> (<worker>)`; stop one with `colab stop -s <worker>` or
`node colab.mjs workers release <worker>`. Seen on Colab Pro (2026-12-06):
H100 refused (needs Pro+), A100 often full (HTTP 503 after about 3 minutes),
L4 up in seconds, so `A100,L4` falls through to L4. The playwright and chrome
starters remain only as fallbacks; they failed on cookie blocks and click
handling. Never ask the user for a URL or to press play.

All commands live in `scripts/colab.mjs`; `node colab.mjs --help` lists
them. Each task below has one recipe; read only the one you need.

| Task | Recipe |
|---|---|
| First-time setup: the shared token as a Colab secret | `recipes/setup-token.md` |
| How runtimes get started: the Colab CLI starter (default), the browser fallbacks | `recipes/setup-starter.md` |
| Hugging Face token: gated models (Gemma, pyannote) and pushing adapters to private repos | `recipes/setup-hf.md` |
| YouTube downloads: the cookie file | `recipes/setup-youtube-cookies.md` |
| Start a session, connect, keep it alive, survive a lost runtime (`--supervise`), release it, run several | `recipes/session.md` |
| The one-form notebook, the worker registry (Cloudflare), listing, extending and releasing workers | `recipes/workers.md` |
| Something failed: every error text seen so far, its cause and fix | `recipes/troubleshooting.md` |
| Transcribe, diarize, download from YouTube, the one-command pipeline | `recipes/transcribe-diarize.md` |
| Serve a model with vLLM and use it from any OpenAI client | `recipes/vllm.md` |
| Run a script on the VM: LoRA training, DSPy compile, anything; what a run must report (data ladder, validation curve, baselines, uncertainty); keep the result with `--push` (private HF repo); checkpoint/resume so a lost runtime costs minutes; the catalog of trained models (`models list/search/show`) | `recipes/train-and-scripts.md` |

## Hard rules for an agent

Each worker is its own CLI session; run several by starting several (`start` picks a free name).
Use only workers you started, under your own `--session`; another agent's free-looking worker may hold its job.
Read a worker's progress from the registry (`workers`), never from a copied tunnel URL.
For unattended Drive logs, a configured `RCLONE_CONFIG` secret can replace mount consent.
Let VM code consume it without displaying its value; verify a private write/read round trip.
Batch checkpoint publications to respect repository commit limits; never commit once per dependency.
Structured-output distillation pilots must exercise nested output and match training/serving token and JSON key order.

1. **Never type a credential into Colab or read one off a page.** The
   harness token is pasted by the user once; the YouTube cookie file is
   seeded by the user and never opened, printed, or copied by an agent.
   The CLI starter uploads the keys as a file the worker reads and deletes;
   it never prints them.
2. **A runtime costs compute units every minute.** Build the inputs first
   (dataset, scripts, config, a local dry run of the job script) and only
   then `start`; a VM waiting for data burns units and its idle lease
   (2026-12-01: a runtime sat idle while a dataset was still being
   synthesised). Before starting a session or a long job, state the cost: `connect` prints the GPU's rate
   as units per hour and as a share of the monthly allowance; `keep
   --dry-run --minutes N` prices a stretch of time; `cost` shows this
   month's total and the balance. End every task with `node colab.mjs
   release` (it prints the session's cost) unless the user asked to keep
   it, and while a runtime is up keep a session-local check every ~10
   minutes (`node colab.mjs sessions`). The VM's own lease kills it after
   30 idle minutes as the backstop.
3. **Do not run a GPU job while vLLM holds the GPU.** vLLM reserves 90% of
   memory; stop it before training or diarizing, or run them first.
4. **Collect before you stop.** `release` drains finished jobs it has not fetched and
   refuses while one is running; an idle-release watchdog must also hold while a transfer
   is in flight. The VM's disk is gone the moment it unassigns.
5. **Verify outputs, not exits.** A job is done when its files are fetched
   and read; `status` and `job <id>` show state, `fetch` brings files back.
   For progress on running jobs use `progress` (chat-friendly lines with
   bars), `--follow` (stream one job's log), or `ui` (the VM's dashboard).
6. **Training reports, not loss numbers.** Every fine-tune trains partially first — a
   25/50/100% data ladder — and reports the validation curve, both baselines (untrained and
   trivial), bootstrap intervals, a leakage check and its cost, via
   `examples/train_report.py`. Without the ladder you cannot say whether more data would
   help; without the curve you cannot say whether it overfitted; without intervals a
   6-point gap on a small eval set looks like progress. `recipes/train-and-scripts.md`.
7. **A long job must survive losing its runtime.** Colab can reclaim the VM
   mid-run whatever the lease says (seen: a 76-minute fine-tune killed at 46
   minutes, all of it lost). For anything over ~30 minutes, make the script
   checkpoint to a private hub repo and run it with `script … --supervise
   --resume-env …`, which renews the lease, restarts a dead runtime and
   resubmits in resume mode. `recipes/session.md` and
   `recipes/train-and-scripts.md` have both halves; one without the other
   only buys a restart from zero.

## What runs where

- `scripts/harness_server.py` runs on the VM: `/jobs` (kinds `shell`,
  `script`, `transcribe`, `diarize`, `youtube`), chunked `/uploads`,
  `/vllm/*`, a `/v1/*` proxy, `/lease`, `/shutdown`. Bearer token on every
  route, bound to loopback, reached only through the tunnel.
- `Colab_Harness.ipynb` is generated from the server by
  `scripts/build-notebook.mjs`; edit the server, rebuild, commit, never edit
  the notebook by hand. `node colab.mjs reload` hot-swaps the server on a
  running VM without touching the notebook.
- `examples/train_lora.py` and `examples/dspy_compile.py` are ready-made
  script jobs.

## Limits

- The quick tunnel URL is public but unguessable; the shared token is the
  gate. Cloudflare terminates TLS and can see the traffic; one request body
  is capped near 100 MB, which is why uploads are chunked.
- Colab's rules disallow web-service and remote-control patterns; a job
  server driven while the notebook is open is interactive compute, a vLLM
  left serving other tools is closer to the line. Open and close sessions.
- Everything on the VM disk dies with the runtime. Outputs come back with
  `fetch`; caches persist only if Drive is mounted (consent click) or once
  environment freezing exists (not built yet).

## Verified

Exercised live on Colab Pro on 2026-09-13: every job kind, vLLM throughput,
the kill switch, YouTube with a real cookie file, `--push` to a private
Hugging Face repo with the catalog card, `models sync` from the hub, and
the full zero-touch loop with the playwright starter (headless start,
secret prompts answered, bare `connect`, `release`). On 2026-12-06 the CLI
starter: A100 refused as full, L4 worker registered, about 4 minutes end to end.
Not yet verified: gated models through vLLM, the streamed `fetch` retry against a
slow tunnel, and the worker reopening a tunnel that stops answering from outside.
