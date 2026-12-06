// Pure registry rules, kept apart from the Worker so they run under node:test.
// A worker is one Colab runtime. It reports every ~20 s; a report answers with
// the commands queued for it since the last one (extend the lease, release).
export const LIVE_S = 90;      // no report for this long: shown as stale
export const FORGET_S = 600;   // no report for this long: dropped from the list
export const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const FIELDS = ["url", "name", "gpu", "lease", "jobs", "vllm", "uptime_s", "started", "notebook"];

export function beat(prev, body, now) {
  // A new runtime that reuses a name must not inherit the old one's queued commands (a release would stop it).
  if (prev && body?.started !== undefined && prev.started !== body.started) prev = undefined;
  const rec = { first_seen: prev?.first_seen ?? now, last_seen: now, commands: [] };
  for (const k of FIELDS) if (body?.[k] !== undefined) rec[k] = body[k];
  if (typeof rec.url !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(rec.url)) throw new Error("url must be an https origin");
  return { rec, commands: prev?.commands ?? [] };
}

export function command(rec, type, body) {
  if (type === "keep") {
    const minutes = Number(body?.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("minutes must be 1..1440");
    return { ...rec, commands: [...rec.commands.filter((c) => c.type !== "keep"), { type, minutes }] };
  }
  if (type === "release") return { ...rec, commands: [{ type }] };
  throw new Error("unknown command");
}

// What a reader sees: age, live or stale, and the lease counted down since the last report.
export function view(id, rec, now) {
  const age_s = Math.round(now - rec.last_seen);
  const { commands, ...rest } = rec;
  const lease_left_s = typeof rec.lease?.expires_in_s === "number" ? Math.max(0, rec.lease.expires_in_s - age_s) : null;
  return { id, ...rest, age_s, state: age_s <= LIVE_S ? "live" : "stale", lease_left_s, pending: commands.map((c) => c.type) };
}

export const forgotten = (rec, now) => now - rec.last_seen > FORGET_S;
