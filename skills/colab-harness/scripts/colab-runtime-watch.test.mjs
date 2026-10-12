import { test } from "node:test";
import assert from "node:assert/strict";
import { tunnelResponds, waitForRuntimeEnd } from "./colab-runtime-watch.mjs";

test("transient tunnel failures never close the notebook and success resets misses", async () => {
  const responses = [false, false, false, false, false, true, false, false, false, false, false, false];
  let probes = 0, ticks = 0;
  await waitForRuntimeEnd("https://runtime.invalid", {
    probe: async () => { assert.ok(probes < responses.length); return responses[probes++]; },
    wait: async () => {}, onTick: async () => { ticks++; },
  });
  assert.equal(probes, 12); assert.equal(ticks, 11);
});

test("only six consecutive failed probes end the watch", async () => {
  let probes = 0;
  await waitForRuntimeEnd("https://runtime.invalid", {
    probe: async () => { probes++; return false; }, wait: async () => {},
  });
  assert.equal(probes, 6);
});

test("accept the harness health response, never a stale tunnel error page", async () => {
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  assert.equal(await tunnelResponds("https://runtime.invalid", async () => json({ error: "unauthorized" }, 401)), true);
  assert.equal(await tunnelResponds("https://runtime.invalid", async () => json({ ok: true })), true);
  assert.equal(await tunnelResponds("https://runtime.invalid", async () => new Response("gone", { status: 530 })), false);
  assert.equal(await tunnelResponds("https://runtime.invalid", async () => json({ error: "other" }, 401)), false);
  assert.equal(await tunnelResponds("https://runtime.invalid", async () => { throw Error("timeout"); }), false);
});
