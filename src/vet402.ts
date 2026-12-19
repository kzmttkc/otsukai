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
// Resource ids are cached by API base, method, and URL. A found id is kept. A miss is asked
// again next time, so a record vet402 adds later is picked up without a restart. A failed
// decision drops that entry. A new id past 500 drops the oldest.
const CACHE_LIMIT = 500;
const ids = new Map<string, string>();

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
  return (env.VET402_BASE_URL ?? "https://vet402.com/api/v1").replace(/\/+$/, "");
}

// VET402_TIMEOUT_MS lets a test use a short budget. Anything else stays at 5 seconds.
function timeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.VET402_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TIMEOUT_MS;
  return n;
}

function cacheKey(base: string, method: string, url: string): string {
  return JSON.stringify([base, method, url]);
}

function rememberId(key: string, id: string): void {
  if (ids.has(key)) return;
  if (ids.size >= CACHE_LIMIT) {
    const oldest = ids.keys().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.set(key, id);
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
  const stored = cacheKey(base, method, url);
  let deciding = false;
  try {
    const signal = AbortSignal.timeout(timeoutMs(env));
    const headers = { Authorization: `Bearer ${apiKey}` };
    let id = ids.get(stored);
    if (!id) {
      const r = (await getJson(`${base}/resolve?method=${encodeURIComponent(method)}&q=${encodeURIComponent(url)}`, fetchFn, headers, signal)) as Resolved;
      id = r?.resource?.resource_id;
      if (!id) return { checked: false, note: missNote(r, url) };
      rememberId(stored, id);
    }
    deciding = true;
    const d = (await getJson(`${base}/resources/${id}/decision?role=payer`, fetchFn, headers, signal)) as {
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
