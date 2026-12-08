// Counts agent session tokens off the hub's event loop: new or growing session logs are re-read,
// and Antigravity's conversation index is queried through a blocking subprocess.
import { parentPort, workerData } from "node:worker_threads";
import { collect } from "./usage.mjs";

const { tracker, since, cacheFile } = workerData;
parentPort.postMessage(collect(tracker, new Date(since), undefined, { cacheFile, writeFile: false }));
