#!/usr/bin/env node
// Global work-tracker lifecycle hook (Claude Code UserPromptSubmit / PostToolUse).
// No-ops in <5ms outside tracked repos. Inside tracked repos, sends an in-memory heartbeat
// to the local hub (if running) and drains queued owner clicks exact-once into stdout.
import fs from "node:fs";
import path from "node:path";
import {
  detectThread,
  drainPending,
  findTracker,
  listRepos,
  readServer,
  registerRepo,
} from "./store.mjs";

function readStdinBrief(timeoutMs = 80) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.length > 64 * 1024) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

async function main() {
  let payload = null;
  try {
    const raw = await readStdinBrief();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {}

  const cwd = payload?.cwd || process.cwd();
  const tracker = findTracker(cwd);
  if (!tracker) return;

  const thread = payload?.session_id || detectThread(process.env) || null;
  const hub = readServer(process.env);
  if (hub) {
    try {
      const realTracker = path.join(fs.realpathSync(path.dirname(tracker)), ".tracker");
      const existing = listRepos(process.env).find((r) => r.tracker === realTracker);
      const slug = existing ? existing.slug : registerRepo(tracker, undefined, process.env).slug;
      await fetch(`http://127.0.0.1:${hub.port}/api/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Tracker-Token": hub.token },
        body: JSON.stringify({
          slug,
          thread,
          agent: "claude",
          tool: payload?.tool_name || null,
        }),
        signal: AbortSignal.timeout(150),
      });
    } catch {
      // Heartbeat is strictly best-effort and never delays or breaks the agent turn.
    }
  }

  const lines = drainPending(tracker, { thread, env: process.env });
  if (lines.length) {
    console.log(`Tracker updates from owner:\n${lines.map((l) => `- ${l}`).join("\n")}`);
  }
}

main().catch(() => {});
