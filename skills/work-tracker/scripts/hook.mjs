#!/usr/bin/env node
// Global work-tracker lifecycle hook for Claude Code, Codex, Grok, and Antigravity (AGY).
// No-ops in <5ms outside tracked repos. Inside tracked repos, sends a best-effort in-memory
// heartbeat to the local hub and drains queued owner clicks exact-once on delivery-capable events.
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

function parseAgentArg(argv = process.argv.slice(2)) {
  const idx = argv.indexOf("--agent");
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1].toLowerCase() : null;
}

function detectAgent(payload, env = process.env, argAgent = null) {
  if (argAgent) return argAgent;
  if (payload && ("conversationId" in payload || "hookEventName" in payload || "workspacePaths" in payload)) return "agy";
  if (env.GROK_HOOK_EVENT || env.GROK_SESSION_ID || env.GROK_WORKSPACE_ROOT) return "grok";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "codex";
  if (env.ANTIGRAVITY_CONVERSATION_ID) return "agy";
  return "claude";
}

function canDeliverContext(agent, eventName) {
  if (agent === "agy") return eventName !== "PostToolUse";
  // Grok discards allowing UserPromptSubmit stdout; deliver on PostToolUse so clicks are never lost.
  if (agent === "grok") return eventName === "PostToolUse" || eventName === "PostToolUseFailure";
  return true;
}

function emitResponse(agent, eventName, lines) {
  const text = lines.length ? `Tracker updates from owner:\n${lines.map((l) => `- ${l}`).join("\n")}` : "";
  if (agent === "agy") {
    if (!text) {
      console.log("{}");
      return;
    }
    console.log(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: text } }],
    }));
    return;
  }
  if (!text) return;
  if (agent === "grok" || agent === "codex") {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName || "PostToolUse",
        additionalContext: text,
      },
    }));
    return;
  }
  console.log(text);
}

async function main() {
  let payload = null;
  try {
    const raw = await readStdinBrief();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {}

  const agent = detectAgent(payload, process.env, parseAgentArg());
  const eventName = payload?.hookEventName || payload?.hook_event_name || process.env.GROK_HOOK_EVENT || "";
  const cwd = payload?.cwd
    || (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0])
    || process.env.GROK_WORKSPACE_ROOT
    || process.env.CLAUDE_PROJECT_DIR
    || process.cwd();

  const tracker = findTracker(cwd);
  if (!tracker) {
    emitResponse(agent, eventName, []);
    return;
  }

  const thread = payload?.conversationId
    || payload?.session_id
    || process.env.GROK_SESSION_ID
    || detectThread(process.env)
    || null;
  const tool = payload?.toolCall?.name || payload?.tool_name || null;
  const rawArgs = payload?.toolCall?.args || payload?.tool_input || {};
  const file = rawArgs.file_path || rawArgs.Path || rawArgs.path || rawArgs.target_file || rawArgs.TargetFile || null;

  const hub = readServer(process.env);
  if (hub) {
    try {
      const realTracker = path.join(fs.realpathSync(path.dirname(tracker)), ".tracker");
      const existing = listRepos(process.env).find((r) => r.tracker === realTracker);
      const slug = existing ? existing.slug : registerRepo(tracker, undefined, process.env).slug;
      await fetch(`http://127.0.0.1:${hub.port}/api/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Tracker-Token": hub.token },
        body: JSON.stringify({ slug, thread, agent, tool, ...(typeof file === "string" ? { file } : {}) }),
        signal: AbortSignal.timeout(150),
      });
    } catch {
      // Heartbeat is strictly best-effort and never delays or breaks the agent turn.
    }
  }

  const lines = canDeliverContext(agent, eventName)
    ? drainPending(tracker, { thread, env: process.env })
    : [];
  emitResponse(agent, eventName, lines);
}

main().catch(() => {
  if (parseAgentArg() === "agy") console.log("{}");
});
