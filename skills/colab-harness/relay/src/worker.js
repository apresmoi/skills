// colab-relay: one fixed, token-locked address that knows which Colab runtimes are up.
//   PUT    /workers/:id           a runtime reports itself; the answer carries its queued commands
//   GET    /workers               the live list
//   POST   /workers/:id/keep      {minutes}  extend that runtime's lease on its next report
//   POST   /workers/:id/release   ask it to stop
//   DELETE /workers/:id           the runtime says goodbye
// Every request needs  Authorization: Bearer <RELAY_TOKEN>  (the harness token).
import { DurableObject } from "cloudflare:workers";
import { ID, beat, command, forgotten, view } from "./registry.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function sameToken(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export class Registry extends DurableObject {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const [, root, id, action] = pathname.split("/");
    const now = Date.now() / 1000, store = this.ctx.storage, method = request.method;
    if (root !== "workers") return json({ error: "not found" }, 404);
    if (!id) {
      if (method !== "GET") return json({ error: "method not allowed" }, 405);
      const workers = [];
      for (const [key, rec] of await store.list({ prefix: "w:" })) {
        if (forgotten(rec, now)) await store.delete(key);
        else workers.push(view(key.slice(2), rec, now));
      }
      return json({ workers: workers.sort((a, b) => a.first_seen - b.first_seen) });
    }
    if (!ID.test(id)) return json({ error: "bad worker id" }, 400);
    const key = `w:${id}`;
    try {
      if (method === "PUT" && !action) {
        const { rec, commands } = beat(await store.get(key), await request.json(), now);
        await store.put(key, rec);
        return json({ ok: true, commands });
      }
      if (method === "DELETE" && !action) { await store.delete(key); return json({ ok: true }); }
      if (method === "POST" && (action === "keep" || action === "release")) {
        const rec = await store.get(key);
        if (!rec) return json({ error: "no such worker" }, 404);
        await store.put(key, command(rec, action, await request.json().catch(() => ({}))));
        return json({ ok: true, queued: action });
      }
    } catch (e) {
      return json({ error: String(e.message ?? e) }, 400);
    }
    return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const given = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (!env.RELAY_TOKEN || !given || !(await sameToken(given, env.RELAY_TOKEN))) return json({ error: "unauthorized" }, 401);
    if (Number(request.headers.get("content-length") ?? 0) > 16384) return json({ error: "too large" }, 413);
    return env.REGISTRY.get(env.REGISTRY.idFromName("main")).fetch(request);
  },
};
