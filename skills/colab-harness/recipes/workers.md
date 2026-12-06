# Workers: the one-form notebook and the registry

The notebook is one form and one play button. `node colab.mjs start` runs the
same worker code through Google's Colab CLI, so nobody presses play or harnesses
a browser; a user can still start one by hand from the notebook. Each runtime then registers itself as a **worker** in a
small Cloudflare Worker (the registry), which is the one fixed address that
knows what is up.

```
     You                     Agent on your machine
      │                        │                 │
      │ colab.mjs start        │ who is up?      │ jobs and data
      ▼                        ▼ keep, release   │ (direct tunnel)
┌───────────┐   reports   ┌────────────┐         │
│   Colab   │ ──────────▶ │  Registry  │         │
│   worker  │ ◀────────── │ Cloudflare │         │
│   (GPU)   │   commands  └────────────┘         │
│           │ ◀──────────────────────────────────┘
└───────────┘
      │ models, checkpoints, big datasets
      ▼
┌───────────┐
│  Hugging  │
│   Face    │
└───────────┘
```

```bash
node colab.mjs workers                              # who is up, how long, how busy
node colab.mjs connect                              # binds the newest live worker
node colab.mjs workers keep <id> --minutes 240      # applies within ~20 s
node colab.mjs workers release <id>
```

Jobs and data still go straight to the worker's own tunnel; the registry only
lists workers and passes on `keep` and `release`. Models and large datasets
belong on Hugging Face (private repos); the tunnel caps one upload at 100 MB.

## The form

| Field | Meaning |
|---|---|
| WORKER_NAME | name in the list; empty makes one from the GPU |
| LEASE_MINUTES | idle minutes before it stops itself; every job renews it |
| REGISTER_WITH_RELAY, RELAY_URL | the registry; empty URL reads the Colab secret `HARNESS_RELAY` |
| PUBLISH_TO_HF | also save the address to `<user>/colab-harness-state` (the older way) |
| MOUNT_DRIVE, DRIVE_CACHE_DIR | Drive for model caches (a consent click per runtime) |

The panel under the form shows status, address, registry state, time left,
GPU memory, jobs and the last events. Keep the tab open: the same cell is the
lease watchdog.

## One-time setup

Needs a Cloudflare account (the free plan is enough) and the harness token
(`recipes/setup-token.md`). The registry is deployed to the user's own
account; nothing in this skill names an account or an address.

**Agent rule.** A Cloudflare login can reach accounts that are not the user's
(a team that invited them). Show the account list and get the user's choice
before deploying; never pick one silently, even when there is only one.

```bash
node colab.mjs relay setup                          # lists the Cloudflare accounts this login can reach
node colab.mjs relay setup --account <id> --yes    # deploys relay/ there, locks it with the harness token, saves the address
node colab.mjs relay address | pbcopy
```

**User does this part.** In Colab: 🔑 Secrets → add `HARNESS_RELAY`, paste the
address, notebook access on. From then on the notebook opened from GitHub
registers by itself. `node colab.mjs check` shows `worker registry: OK`.

Alternative without the second secret: `node scripts/build-notebook.mjs --personal`
writes `~/.colab-harness/Colab_Harness.ipynb` with the address baked in; upload
it to Colab once (File → Upload notebook) and never commit it.

Every registry request needs the harness token; without it the answer is 401.
Python's default client name is refused by Cloudflare (403), so callers send
`User-Agent: colab-harness`.

## Rules the registry applies

A worker silent for 90 s is listed as `stale` and skipped by `connect`; after
10 minutes it is forgotten. `keep` and `release` are queued and handed to the
worker on its next report, exactly once. Tests: `node --test relay/registry.test.mjs`.
