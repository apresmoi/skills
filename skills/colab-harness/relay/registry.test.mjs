import test from "node:test";
import assert from "node:assert/strict";
import { beat, command, forgotten, view } from "./src/registry.js";

const body = { url: "https://a-b.trycloudflare.com", gpu: { name: "NVIDIA L4" }, lease: { expires_in_s: 1800 }, secret: "x" };

test("a report is stored without unknown fields and a bad address is refused", () => {
  const { rec, commands } = beat(undefined, body, 100);
  assert.equal(rec.url, body.url); assert.equal(rec.secret, undefined); assert.deepEqual(commands, []);
  assert.throws(() => beat(undefined, { url: "http://evil" }, 100));
});

test("a queued command is handed over exactly once, on the next report", () => {
  let { rec } = beat(undefined, body, 100);
  rec = command(command(rec, "keep", { minutes: 60 }), "keep", { minutes: 120 });
  const second = beat(rec, body, 120);
  assert.deepEqual(second.commands, [{ type: "keep", minutes: 120 }]);
  assert.equal(second.rec.first_seen, 100);
  assert.deepEqual(beat(second.rec, body, 140).commands, []);
  assert.throws(() => command(rec, "keep", { minutes: 0 }));
});

test("a new runtime under an old name starts with no queued commands", () => {
  const { rec } = beat(undefined, { ...body, started: "t1" }, 100);
  const queued = command(rec, "release");
  assert.deepEqual(beat(queued, { ...body, started: "t2" }, 200).commands, []);
  assert.equal(beat(queued, { ...body, started: "t2" }, 200).rec.first_seen, 200);
  assert.deepEqual(beat(queued, { ...body, started: "t1" }, 200).commands, [{ type: "release" }]);
});

test("the list counts the lease down and marks silence as stale, then forgets", () => {
  const { rec } = beat(undefined, body, 100);
  assert.deepEqual([view("w", rec, 130).state, view("w", rec, 130).lease_left_s], ["live", 1770]);
  assert.equal(view("w", rec, 300).state, "stale");
  assert.equal(forgotten(rec, 300), false); assert.equal(forgotten(rec, 800), true);
});
