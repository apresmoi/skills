// Worker names for the CLI starter: runner-YYMMDD-gpu-n, free in the registry, among the CLI's sessions, and among
// starters running at the same moment (each claims its name with a lock file created exclusively).
import { writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";

export async function claimName(dir, gpu, taken, day = new Date().toISOString().slice(2, 10).replaceAll("-", "")) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const name = `runner-${day}-${gpu.toLowerCase()}-${n}`;
    if (taken.has(name)) continue;
    try { await writeFile(path.join(dir, `${name}.lock`), String(process.pid), { flag: "wx" }); return name; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
}

export const releaseName = (dir, name) => rm(path.join(dir, `${name}.lock`), { force: true });

export const sessionNames = (text) => [...text.matchAll(/^\[([\w-]+)\]/gm)].map((m) => m[1]);
