import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claimName, releaseName, sessionNames } from "./cli-names.mjs";

test("starters running at once never get the same name", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "names-"));
  const names = await Promise.all([1, 2, 3, 4].map(() => claimName(dir, "L4", new Set(), "261207")));
  assert.equal(new Set(names).size, 4);
  await rm(dir, { recursive: true });
});

test("names held by CLI sessions or the registry are skipped, released names come back", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "names-"));
  const taken = new Set(sessionNames("[runner-261207-l4-1] gpu-l4 | Hardware: L4\n"));
  const a = await claimName(dir, "L4", taken, "261207");
  assert.equal(a, "runner-261207-l4-2");
  await releaseName(dir, a);
  assert.equal(await claimName(dir, "L4", taken, "261207"), "runner-261207-l4-2");
  await rm(dir, { recursive: true });
});
