// Runs the architecture scan off the hub's event loop: file walk, import parsing, git worktree
// status and agent session tails can take seconds on big repos with many worktrees.
import { parentPort, workerData } from "node:worker_threads";
import { refreshArchActivity, scanRepoArch } from "./arch.mjs";
import { recentAgentActivity } from "./usage.mjs";

const { tracker, heartbeats, workingTasks, windowMs } = workerData;
const scan = scanRepoArch(tracker, { heartbeats, workingTasks });
let sessions = [];
try {
  sessions = recentAgentActivity(tracker, { windowMs, worktreePaths: (scan.worktrees || []).map((w) => w.path) });
} catch {}
if (sessions.length) refreshArchActivity(scan, { heartbeats: [...heartbeats, ...sessions], workingTasks });
parentPort.postMessage({ scan, sessions });
