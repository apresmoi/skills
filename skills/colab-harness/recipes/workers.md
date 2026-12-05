# Workers: the one-form notebook and the registry

The notebook is one form and one play button. The user starts it; nobody
harnesses a browser. Each runtime then registers itself as a **worker** in a
small Cloudflare Worker (the registry), which is the one fixed address that
knows what is up.

```
user: opens the notebook in Colab, picks a GPU, presses play
  Colab worker ── every ~20 s: address, GPU, memory, jobs, time left ──▶ registry
  agent: node colab.mjs workers            # who is up, how long, how busy
  agent: node colab.mjs connect            # binds the newest live worker
  agent: node colab.mjs workers keep <id> --minutes 240    # applies within ~20 s
  agent: node colab.mjs workers release <id>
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

```bash
cd relay && npx wrangler deploy                       # prints the registry address
tr -d '\n' < ~/.colab-harness/token | npx wrangler secret put RELAY_TOKEN
node scripts/colab.mjs config set relay <address>
node scripts/build-notebook.mjs --personal            # ~/.colab-harness/Colab_Harness.ipynb with the address baked in
```

Upload that personal notebook to Colab once (File → Upload notebook). The
committed `Colab_Harness.ipynb` has no address; never commit the personal one.
Every registry request needs the harness token; without it the answer is 401.
Python's default client name is refused by Cloudflare (403), so callers send
`User-Agent: colab-harness`.

## Rules the registry applies

A worker silent for 90 s is listed as `stale` and skipped by `connect`; after
10 minutes it is forgotten. `keep` and `release` are queued and handed to the
worker on its next report, exactly once. Tests: `node --test relay/registry.test.mjs`.
