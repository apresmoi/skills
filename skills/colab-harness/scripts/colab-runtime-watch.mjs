export async function tunnelResponds(url, request = fetch) {
  try {
    const response = await request(url + "/health", { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.headers.get("content-type")?.includes("application/json")) return false;
    const body = await response.json();
    return response.status === 401 && body.error === "unauthorized" || response.ok && body.ok === true;
  } catch { return false; }
}

export async function waitForRuntimeEnd(url, {
  probe = tunnelResponds, wait = () => new Promise(resolve => setTimeout(resolve, 30000)),
  onTick = async () => {}, log = () => {},
} = {}) {
  let misses = 0;
  for (;;) {
    await wait();
    misses = await probe(url) ? 0 : misses + 1;
    if (misses) log(`runtime health unanswered (${misses}/6); keeping the notebook open`);
    if (misses >= 6) return;
    await onTick();
  }
}
