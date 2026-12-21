/**
 * An optional check against vet402 (https://vet402.com/docs/api) before a paid call is signed.
 * Off unless VET402_API_KEY is set. vet402 probes x402 seller URLs and returns a decision
 * about paying one URL.
 *
 * Only BLOCK stops the call: the payer throws Vet402BlockError before it signs. ALLOW and WARN
 * go ahead. A URL vet402 does not list for this method, an unknown recommendation, or no answer
 * within one 5 second budget for the whole check: the call goes ahead as before.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
// Every paid call here settles on Celo mainnet, so only a Celo listing of the URL is asked about.
const NETWORK = encodeURIComponent("eip155:42220");
const CACHE_TTL_MS = 60 * 60 * 1_000;
// Resource ids are cached by API base, method, and URL. Each entry stores the id with the
// time it was stored and expires after 1 hour. An entry older than 1 hour is a miss and is
// resolved again. A miss is asked again next time, so a record vet402 adds later is picked up
// without a restart. A failed decision drops that entry. A new id past 500 drops the oldest.
const CACHE_LIMIT = 500;
const ids = new Map<string, { id: string; at: number }>();

export type Vet402Check = { checked: boolean; recommendation?: string; resourceId?: string; note?: string };

export class Vet402BlockError extends Error {
  readonly url: string;
  readonly resourceId: string;

  constructor(url: string, resourceId: string) {
    super(`vet402 BLOCK: ${url} refused before payment (resource ${resourceId})`);
    this.name = "Vet402BlockError";
    this.url = url;
    this.resourceId = resourceId;
  }
}

export function resetVet402Cache(): void {
  ids.clear();
}

type Resolved = {
  resource?: { resource_id?: string };
  endpoints?: { canonical_url?: string; method?: string }[];
  method_fallback?: { matched_method?: string };
} | null;

function api(env: NodeJS.ProcessEnv): string {
  const configured = env.VET402_BASE_URL?.trim();
  const base = configured ? configured : "https://vet402.com/api/v1";
  return base.replace(/\/+$/, "");
}

// VET402_TIMEOUT_MS is a test knob. Only a finite number with 0 < n <= 5000 is used.
// Anything else (empty, 0, negative, NaN, or larger than 5000) stays at 5 seconds.
function timeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.VET402_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > DEFAULT_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS;
  return n;
}

function cacheKey(base: string, method: string, url: string): string {
  return JSON.stringify([base, method, url]);
}

function cachedId(key: string): string | undefined {
  const hit = ids.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    ids.delete(key);
    return undefined;
  }
  return hit.id;
}

function rememberId(key: string, id: string): void {
  const now = Date.now();
  const existing = ids.get(key);
  if (existing && now - existing.at <= CACHE_TTL_MS) return;
  if (existing) ids.delete(key);
  if (ids.size >= CACHE_LIMIT) {
    const oldest = ids.keys().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.set(key, { id, at: now });
}

async function getJson(url: string, fetchFn: typeof fetch, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const res = await fetchFn(url, { headers, signal });
  if (!res.ok) throw new Error(`vet402 HTTP ${res.status}`);
  return res.json();
}

/**
 * Only a record for this method counts. A decision made from another method's record is not
 * used, so the URL is treated as not listed and only the method vet402 has is noted.
 */
function missNote(r: Resolved, url: string): string {
  const other = r?.method_fallback?.matched_method ?? r?.endpoints?.find((e) => e.canonical_url === url)?.method;
  return other ? `vet402: method mismatch (only ${other} on record)` : "vet402: url not listed";
}

// env defaults to process.env. AltanaSessionPayer leaves that default. A test passes its own env
// object, so a test env does not pick up an outside key.
export async function checkBeforePay(url: string, method: string, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch): Promise<Vet402Check> {
  const apiKey = env.VET402_API_KEY?.trim();
  if (!apiKey) return { checked: false };
  const base = api(env);
  // The key is sent as a bearer token, so a base URL without TLS is never called.
  if (!/^https:\/\//i.test(base)) return { checked: false, note: "vet402: VET402_BASE_URL must be https" };
  const stored = cacheKey(base, method, url);
  let deciding = false;
  try {
    const signal = AbortSignal.timeout(timeoutMs(env));
    const headers = { Authorization: `Bearer ${apiKey}` };
    let id = cachedId(stored);
    if (!id) {
      const r = (await getJson(`${base}/resolve?method=${encodeURIComponent(method)}&network=${NETWORK}&q=${encodeURIComponent(url)}`, fetchFn, headers, signal)) as Resolved;
      // resource and method_fallback are exclusive in the API. If both ever arrive, treat it as a miss.
      id = r?.method_fallback ? undefined : r?.resource?.resource_id;
      if (!id) return { checked: false, note: missNote(r, url) };
      rememberId(stored, id);
    }
    deciding = true;
    const d = (await getJson(`${base}/resources/${encodeURIComponent(id)}/decision?role=payer&network=${NETWORK}`, fetchFn, headers, signal)) as {
      recommendation?: string;
    } | null;
    const recommendation = String(d?.recommendation ?? "").trim().toUpperCase();
    if (recommendation !== "ALLOW" && recommendation !== "WARN" && recommendation !== "BLOCK") {
      return { checked: false, note: "vet402: unknown recommendation" };
    }
    return { checked: true, recommendation, resourceId: id };
  } catch (e) {
    if (deciding) ids.delete(stored);
    return { checked: false, note: `vet402: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
}
