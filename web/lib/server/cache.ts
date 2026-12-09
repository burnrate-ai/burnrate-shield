// A fetch wrapper that caches successful GET responses for a short time and collapses concurrent identical
// requests into one. Handed to the CoinGecko adapter as `fetchImpl`, so the adapter code stays untouched.
// Keys are URLs only; request headers (which carry the API key) are never stored or returned.

const TTL_MS = 30_000;
const MAX_ENTRIES = 500;

interface Entry { at: number; res: Promise<{ status: number; body: string }> }
const store = new Map<string, Entry>();

export const cachedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const now = Date.now();
  let e = store.get(url);
  if (!e || now - e.at > TTL_MS) {
    const res = fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(12_000) })
      .then(async (r) => ({ status: r.status, body: await r.text() }));
    e = { at: now, res };
    store.set(url, e);
    // Never keep failures: the next call retries for real.
    res.then((r) => { if (r.status >= 400) store.delete(url); }, () => store.delete(url));
    if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value!);
  }
  const r = await e.res;
  return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;
