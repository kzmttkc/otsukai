import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { checkBeforePay, resetVet402Cache, Vet402BlockError } from "../src/vet402.js";
import { Guard, toAtomic } from "../src/guard.js";
import { AltanaSessionPayer } from "../src/payer.js";
import { ROUTES, type RouteId } from "../src/routes.js";

beforeEach(() => {
  resetVet402Cache();
});

const VET_BASE = "https://vet402.test/api/v1";
const VET_KEY = "test-key";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function envWith(base = VET_BASE) {
  return { VET402_API_KEY: VET_KEY, VET402_BASE_URL: base };
}

function assertBearer(init?: RequestInit) {
  assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${VET_KEY}`);
}

test("no key: fetch is not called", async () => {
  let called = false;
  const fetchFn: typeof fetch = async () => {
    called = true;
    throw new Error("fetch called");
  };
  const absent = await checkBeforePay("https://seller.example/no-key", "GET", {}, fetchFn);
  const blank = await checkBeforePay("https://seller.example/blank-key", "GET", { VET402_API_KEY: "   " }, fetchFn);
  assert.deepEqual(absent, { checked: false });
  assert.deepEqual(blank, { checked: false });
  assert.equal(called, false);
});

test("ALLOW, WARN, and BLOCK are returned with role=payer and a bearer token", async () => {
  for (const recommendation of ["ALLOW", "WARN", "BLOCK"]) {
    const seller = `https://seller.example/${recommendation}`;
    const id = `res_${recommendation.toLowerCase()}`;
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      const href = String(url);
      calls.push(href);
      assertBearer(init);
      assert.ok(init?.signal);
      if (href.includes("/resolve?")) {
        assert.equal(href, `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      assert.equal(href, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
      return json({ recommendation });
    };
    const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    assert.deepEqual(result, { checked: true, recommendation, resourceId: id });
    assert.equal(calls.length, 2);
  }
});

test("resolve without a resource is not checked", async () => {
  const seller = "https://seller.example/unlisted";
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assertBearer(init);
    assert.equal(String(url), `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, "POST", envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: "vet402: url not listed" });
  assert.equal(calls.length, 1);
});

test("a record for another method is not used", async () => {
  const seller = "https://seller.example/method-mismatch";
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assertBearer(init);
    return json({
      endpoints: [{ canonical_url: seller, method: "GET" }],
      method_fallback: { matched_method: "GET" },
    });
  };
  const result = await checkBeforePay(seller, "POST", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, "vet402: method mismatch (only GET on record)");
  assert.equal(calls.length, 1);
});

test("HTTP 500 fails open", async () => {
  const seller = "https://seller.example/http-500";
  const fetchFn: typeof fetch = async (url, init) => {
    assertBearer(init);
    assert.match(String(url), /\/resolve\?/);
    return new Response("down", { status: 500 });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, "vet402: vet402 HTTP 500");
});

test("timeout fails open", async () => {
  const seller = "https://seller.example/timeout";
  const fetchFn: typeof fetch = async (_url, init) => {
    assertBearer(init);
    assert.ok(init?.signal);
    assert.equal(init.signal.aborted, false);
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(typeof result.note, "string");
  assert.match(result.note ?? "", /^vet402: The operation was aborted due to timeout/);
});

test("second call does not resolve again", async () => {
  const seller = "https://seller.example/cached";
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const href = String(url);
    calls.push(href);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer k");
    if (href.includes("/resolve?")) {
      const method = new URL(href).searchParams.get("method");
      return json({ resource: { resource_id: `res_${method}` } });
    }
    assert.match(href, /\/decision\?role=payer&network=eip155%3A42220$/);
    return json({ recommendation: "ALLOW" });
  };
  const env = { VET402_API_KEY: "k", VET402_BASE_URL: `${VET_BASE}/` };
  const first = await checkBeforePay(seller, "GET", env, fetchFn);
  const second = await checkBeforePay(seller, "GET", env, fetchFn);
  const otherMethod = await checkBeforePay(seller, "POST", env, fetchFn);
  assert.equal(first.resourceId, "res_GET");
  assert.equal(second.resourceId, "res_GET");
  assert.equal(otherMethod.resourceId, "res_POST");
  assert.deepEqual(calls.filter((url) => url.includes("/resolve?")), [
    `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
  ]);
  assert.equal(calls.filter((url) => url.includes("/decision?")).length, 3);
});

test("lowercase block is treated as BLOCK", async () => {
  const seller = "https://seller.example/block-lower";
  const id = "res_block_lower";
  const fetchFn: typeof fetch = async (url, init) => {
    assertBearer(init);
    if (String(url).includes("/resolve?")) return json({ resource: { resource_id: id } });
    return json({ recommendation: " block " });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.deepEqual(result, { checked: true, recommendation: "BLOCK", resourceId: id });
});

test("an unknown recommendation fails open with a note", async () => {
  const seller = "https://seller.example/maybe";
  const fetchFn: typeof fetch = async (url, init) => {
    assertBearer(init);
    if (String(url).includes("/resolve?")) return json({ resource: { resource_id: "res_maybe" } });
    return json({ recommendation: "MAYBE" });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: "vet402: unknown recommendation" });
});

test("decision HTTP 500 drops the cached id so the next call resolves again", async () => {
  const seller = "https://seller.example/decision-500";
  let decisions = 0;
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const href = String(url);
    calls.push(href);
    assertBearer(init);
    if (href.includes("/resolve?")) return json({ resource: { resource_id: "res_d500" } });
    decisions += 1;
    if (decisions === 1) return new Response("down", { status: 500 });
    return json({ recommendation: "ALLOW" });
  };
  const env = envWith();
  const first = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(first.checked, false);
  assert.equal(first.note, "vet402: vet402 HTTP 500");
  const second = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.deepEqual(second, { checked: true, recommendation: "ALLOW", resourceId: "res_d500" });
  const third = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(third.checked, true);
  assert.equal(calls.filter((url) => url.includes("/resolve?")).length, 2);
  assert.equal(calls.filter((url) => url.includes("/decision?")).length, 3);
});

test("a decision network error drops the cached id", async () => {
  const seller = "https://seller.example/decision-network";
  let decisions = 0;
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes("/resolve?")) return json({ resource: { resource_id: "res_net" } });
    decisions += 1;
    if (decisions === 1) throw new TypeError("network down");
    return json({ recommendation: "WARN" });
  };
  const env = envWith();
  const first = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(first.checked, false);
  assert.match(first.note ?? "", /network down/);
  const second = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.deepEqual(second, { checked: true, recommendation: "WARN", resourceId: "res_net" });
  assert.equal(calls.filter((url) => url.includes("/resolve?")).length, 2);
});

test("the id cache is keyed by base url, method, and url", async () => {
  const seller = "https://seller.example/base-key";
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes("/resolve?")) {
      const id = href.startsWith("https://other.test/") ? "res_b" : "res_a";
      return json({ resource: { resource_id: id } });
    }
    return json({ recommendation: "ALLOW" });
  };
  const first = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  const again = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  const other = await checkBeforePay(seller, "GET", envWith("https://other.test/api/v1"), fetchFn);
  assert.equal(first.resourceId, "res_a");
  assert.equal(again.resourceId, "res_a");
  assert.equal(other.resourceId, "res_b");
  assert.deepEqual(calls.filter((url) => url.includes("/resolve?")), [
    `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
    `https://other.test/api/v1/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
  ]);
});

test("resolve encodes the method", async () => {
  const seller = "https://seller.example/encode-method";
  const method = "FOO BAR/baz";
  let href = "";
  const fetchFn: typeof fetch = async (url) => {
    href = String(url);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, method, envWith(), fetchFn);
  assert.equal(result.note, "vet402: url not listed");
  assert.equal(href, `${VET_BASE}/resolve?method=${encodeURIComponent(method)}&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
});

test("the id cache drops the oldest entry past 500", async () => {
  const fetchFn: typeof fetch = async (url) => {
    const href = String(url);
    if (href.includes("/resolve?")) {
      const q = new URL(href).searchParams.get("q") ?? "";
      return json({ resource: { resource_id: `id:${q}` } });
    }
    return json({ recommendation: "ALLOW" });
  };
  const env = envWith();
  for (let i = 0; i < 500; i++) {
    const result = await checkBeforePay(`https://seller.example/cap/${i}`, "GET", env, fetchFn);
    assert.equal(result.resourceId, `id:https://seller.example/cap/${i}`);
  }
  await checkBeforePay("https://seller.example/cap/500", "GET", env, fetchFn);
  let resolves = 0;
  const counting: typeof fetch = async (url, init) => {
    if (String(url).includes("/resolve?")) resolves += 1;
    return fetchFn(url, init);
  };
  await checkBeforePay("https://seller.example/cap/1", "GET", env, counting);
  assert.equal(resolves, 0);
  await checkBeforePay("https://seller.example/cap/0", "GET", env, counting);
  assert.equal(resolves, 1);
});

const HOUR_MS = 60 * 60 * 1000;

async function withClock<T>(start: number, run: (advance: (ms: number) => void) => Promise<T>): Promise<T> {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    return await run((ms) => {
      now += ms;
    });
  } finally {
    Date.now = realNow;
  }
}

test("a cached id older than 1 hour is resolved again", async () => {
  const seller = "https://seller.example/cache-old";
  let resolves = 0;
  const fetchFn: typeof fetch = async (url) => {
    if (String(url).includes("/resolve?")) {
      resolves += 1;
      return json({ resource: { resource_id: `res_old_${resolves}` } });
    }
    return json({ recommendation: "ALLOW" });
  };
  await withClock(1_700_000_000_000, async (advance) => {
    const first = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    advance(HOUR_MS + 1);
    const second = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    assert.equal(first.resourceId, "res_old_1");
    assert.equal(second.resourceId, "res_old_2");
    assert.equal(resolves, 2);
  });
});

test("a cached id younger than 1 hour is not resolved again", async () => {
  const seller = "https://seller.example/cache-young";
  let resolves = 0;
  const fetchFn: typeof fetch = async (url) => {
    if (String(url).includes("/resolve?")) {
      resolves += 1;
      return json({ resource: { resource_id: "res_young" } });
    }
    return json({ recommendation: "ALLOW" });
  };
  await withClock(1_700_000_000_000, async (advance) => {
    const first = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    advance(HOUR_MS - 1);
    const second = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    assert.equal(first.resourceId, "res_young");
    assert.equal(second.resourceId, "res_young");
    assert.equal(resolves, 1);
  });
});

test("bad VET402_TIMEOUT_MS values fall back to 5000 and the check returns", async () => {
  const bad = ["", "0", "-1", "abc", "1e20", "6000"];
  const seen: number[] = [];
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => {
    seen.push(ms);
    return orig.call(AbortSignal, ms);
  };
  try {
    for (const raw of bad) {
      const seller = `https://seller.example/timeout-knob/${encodeURIComponent(raw || "empty")}`;
      const fetchFn: typeof fetch = async (url, init) => {
        assert.equal(init?.signal?.aborted, false, raw);
        if (String(url).includes("/resolve?")) return json({ resource: { resource_id: "res_knob" } });
        return json({ recommendation: "ALLOW" });
      };
      const result = await checkBeforePay(seller, "GET", { ...envWith(), VET402_TIMEOUT_MS: raw }, fetchFn);
      assert.deepEqual(result, { checked: true, recommendation: "ALLOW", resourceId: "res_knob" });
    }
    assert.deepEqual(seen, [5_000, 5_000, 5_000, 5_000, 5_000, 5_000]);
  } finally {
    AbortSignal.timeout = orig;
  }
});

test("an empty or whitespace VET402_BASE_URL uses the default resolve URL", async () => {
  const seller = "https://seller.example/default-base";
  const expected = `https://vet402.com/api/v1/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`;
  for (const base of ["", "   "]) {
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (url) => {
      seen.push(String(url));
      return json({ endpoints: [] });
    };
    const result = await checkBeforePay(seller, "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: base }, fetchFn);
    assert.equal(result.note, "vet402: url not listed");
    assert.deepEqual(seen, [expected]);
  }
});

function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error("missing signal"));
      return;
    }
    const abort = () => {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function withDeadline<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${ms}ms`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

test("a fetch that hangs until abort fails open within one 5 second budget", async () => {
  const timeoutMs = 300;
  const env = { ...envWith(), VET402_TIMEOUT_MS: String(timeoutMs) };
  const seller = "https://seller.example/hang-budget";
  const started = Date.now();
  const result = await withDeadline(5_500, checkBeforePay(seller, "GET", env, (_url, init) => hangUntilAbort(init)));
  const elapsed = Date.now() - started;
  assert.equal(result.checked, false);
  assert.match(result.note ?? "", /aborted due to timeout/);
  assert.ok(elapsed < 5_500, `elapsed ${elapsed}`);
  assert.ok(elapsed < timeoutMs + 1_000, `elapsed ${elapsed}`);

  const signals: AbortSignal[] = [];
  const shared = "https://seller.example/shared-budget";
  const fetchFn: typeof fetch = (url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    signals.push(signal);
    if (String(url).includes("/resolve?")) return Promise.resolve(json({ resource: { resource_id: "res_budget" } }));
    return hangUntilAbort(init);
  };
  const startedShared = Date.now();
  const second = await withDeadline(5_500, checkBeforePay(shared, "POST", env, fetchFn));
  const elapsedShared = Date.now() - startedShared;
  assert.equal(second.checked, false);
  assert.match(second.note ?? "", /aborted due to timeout/);
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.ok(elapsedShared < 5_500, `elapsed ${elapsedShared}`);
  assert.ok(elapsedShared < timeoutMs + 1_000, `elapsed ${elapsedShared}`);
});

type PaidCall = { url: string; init?: RequestInit };

function recordingPayer() {
  const paid: PaidCall[] = [];
  const client = {
    fetchWithX402: async (opts: { url: string; init?: RequestInit }) => {
      paid.push({ url: opts.url, init: opts.init });
      return new Response("paid", { status: 200 });
    },
  };
  // The session is never read: BLOCK returns first, and the stand-in client does not sign.
  const payer = new AltanaSessionPayer(client, {} as never, 42220);
  return { payer, paid };
}

function guardFor(payer: AltanaSessionPayer, route: RouteId) {
  return new Guard({
    capUsd: 0.02,
    maxPerCallUsd: 0.01,
    allowed: [route],
    payer,
    quote: async () => ({ atomic: toAtomic(0.005), usd: 0.005 }),
  });
}

const routeArgs: Record<RouteId, Record<string, string>> = {
  reddit_search: { query: "kuda", time_range: "year" },
  reddit_comments: { post_id: "t3_abc" },
  x_search: { query: "kuda" },
  youtube_search: { query: "kuda" },
  youtube_comments: { video_id: "abcdefghijk" },
};

// pay() reads process.env. Put the test key on for one call, then put the old values back.
async function withVetEnv(fn: () => Promise<void>) {
  const keys = ["VET402_API_KEY", "VET402_BASE_URL"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const origFetch = globalThis.fetch;
  process.env.VET402_API_KEY = VET_KEY;
  process.env.VET402_BASE_URL = VET_BASE;
  try {
    await fn();
  } finally {
    globalThis.fetch = origFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test("no key: a paid call does not ask vet402", async () => {
  const keys = ["VET402_API_KEY", "VET402_BASE_URL"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const origFetch = globalThis.fetch;
  let called = false;
  delete process.env.VET402_API_KEY;
  delete process.env.VET402_BASE_URL;
  globalThis.fetch = async () => {
    called = true;
    throw new Error("fetch called");
  };
  const { payer, paid } = recordingPayer();
  try {
    const res = await payer.pay("https://seller.example/pay-no-key", { query: "kuda" });
    assert.equal(res.status, 200);
    assert.equal(paid.length, 1);
    assert.equal(paid[0].url, "https://seller.example/pay-no-key");
    assert.equal(called, false);
  } finally {
    globalThis.fetch = origFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("ALLOW and WARN still pay", async () => {
  const cases: { recommendation: "ALLOW" | "WARN"; route: RouteId }[] = [
    { recommendation: "ALLOW", route: "reddit_search" },
    { recommendation: "WARN", route: "x_search" },
  ];
  await withVetEnv(async () => {
    for (const item of cases) {
      const seller = ROUTES[item.route].url;
      const id = `res_pay_${item.recommendation.toLowerCase()}`;
      const fetched: string[] = [];
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        fetched.push(url);
        assertBearer(init);
        if (url.includes("/resolve?")) {
          assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
          return json({ resource: { resource_id: id } });
        }
        assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
        return json({ recommendation: item.recommendation });
      };
      const { payer, paid } = recordingPayer();
      const guard = guardFor(payer, item.route);
      const result = await guard.call(item.route, routeArgs[item.route]);
      assert.equal(result.ok, true, item.recommendation);
      assert.equal(paid.length, 1);
      assert.equal(paid[0].url, seller);
      assert.equal(paid[0].init?.method, "POST");
      assert.equal(fetched.some((url) => url === seller), false);
      assert.equal(guard.spentUsd, 0.005);
      assert.equal(guard.receipts.length, 1);
    }
  });
});

test("BLOCK is a refusal: no payment, no signature, allowance unchanged", async () => {
  const route: RouteId = "youtube_search";
  const seller = ROUTES[route].url;
  const id = "res_paid_block";
  await withVetEnv(async () => {
    const fetched: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      fetched.push(url);
      assertBearer(init);
      if (url.includes("/resolve?")) {
        assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      if (url.includes("/decision?")) {
        assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
        return json({ recommendation: "BLOCK" });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const { payer, paid } = recordingPayer();
    const guard = guardFor(payer, route);
    const spentBefore = guard.spentUsd;
    const leftBefore = guard.leftUsd;
    const receiptsBefore = guard.receipts.length;
    const result = await guard.call(route, routeArgs[route]);
    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.match(result.reason, /vet402 BLOCK/);
    assert.match(result.reason, new RegExp(id));
    assert.equal(paid.length, 0);
    assert.equal(fetched.some((url) => url === seller), false);
    assert.equal(guard.spentUsd, spentBefore);
    assert.equal(guard.leftUsd, leftBefore);
    assert.equal(guard.receipts.length, receiptsBefore + 1);
    assert.equal(guard.receipts.at(-1)?.status, "refused");
    assert.equal(guard.receipts.at(-1)?.priceUsd, 0);
    assert.equal(fetched.filter((url) => url.includes("/resolve?")).length, 1);
  });
});

test("guard refuses a Vet402BlockError with nothing spent, and a lookalike Error counts as spent", async () => {
  const route: RouteId = "reddit_comments";
  const url = ROUTES[route].url;
  const thrown = new Vet402BlockError(url, "res_guard_block");
  assert.equal(thrown.name, "Vet402BlockError");
  assert.equal(thrown.url, url);
  assert.equal(thrown.resourceId, "res_guard_block");
  assert.equal(thrown.message, `vet402 BLOCK: ${url} refused before payment (resource res_guard_block)`);

  const quote = async () => ({ atomic: toAtomic(0.005), usd: 0.005 });
  const guard = new Guard({
    capUsd: 0.02,
    maxPerCallUsd: 0.01,
    allowed: [route],
    payer: { name: "block", pay: async () => { throw thrown; } },
    quote,
  });
  const refused = await guard.call(route, routeArgs[route]);
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? "" : refused.reason, thrown.message);
  assert.equal(guard.spentUsd, 0);
  assert.equal(guard.receipts.at(-1)?.status, "refused");
  assert.equal(guard.receipts.at(-1)?.priceUsd, 0);

  const guard2 = new Guard({
    capUsd: 0.02,
    maxPerCallUsd: 0.01,
    allowed: [route],
    payer: { name: "lookalike", pay: async () => { throw new Error("vet402 BLOCK: forged refusal"); } },
    quote,
  });
  const failed = await guard2.call(route, routeArgs[route]);
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? "" : failed.reason, /^payment failed: vet402 BLOCK/);
  assert.equal(guard2.spentUsd, 0.005);
  assert.equal(guard2.receipts.at(-1)?.status, "failed");
  assert.equal(guard2.receipts.at(-1)?.priceUsd, 0.005);
  assert.match(guard2.receipts.at(-1)?.reason ?? "", /counted as spent/);
});

test("a missing resource, HTTP 500, or a timeout still pays and does not throw", async () => {
  const cases: { name: string; respond: () => Response }[] = [
    { name: "unlisted", respond: () => json({ endpoints: [] }) },
    { name: "http-500", respond: () => new Response("down", { status: 500 }) },
    {
      name: "timeout",
      respond: () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    },
  ];
  await withVetEnv(async () => {
    for (const item of cases) {
      const seller = `https://seller.example/pay-${item.name}`;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        assertBearer(init);
        assert.match(url, /\/resolve\?method=POST/);
        assert.equal(new URL(url).searchParams.get("q"), seller);
        return item.respond();
      };
      const { payer, paid } = recordingPayer();
      const res = await payer.pay(seller, { query: "kuda" });
      assert.equal(res.status, 200, item.name);
      assert.equal(paid.length, 1, item.name);
      assert.equal(paid[0].url, seller, item.name);
      assert.equal(paid[0].init?.method, "POST");
    }
  });
});

test("a resource that arrives with method_fallback is not used", async () => {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    calls.push(String(url));
    return json({ resource: { resource_id: "res_get" }, method_fallback: { matched_method: "GET" } });
  };
  const result = await checkBeforePay("https://seller.example/both", "POST", envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: "vet402: method mismatch (only GET on record)" });
  assert.equal(calls.length, 1);
});

test("the resource id is encoded in the decision path", async () => {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    calls.push(String(url));
    return String(url).includes("/resolve?") ? json({ resource: { resource_id: "a/../b?c#d" } }) : json({ recommendation: "ALLOW" });
  };
  await checkBeforePay("https://seller.example/encoded", "GET", envWith(), fetchFn);
  assert.equal(calls[1], `${VET_BASE}/resources/a%2F..%2Fb%3Fc%23d/decision?role=payer&network=eip155%3A42220`);
});

test("a base URL without https is never called", async () => {
  let called = false;
  const fetchFn: typeof fetch = async () => {
    called = true;
    return json({});
  };
  for (const base of ["http://vet402.test/api/v1", "vet402.test/api/v1"]) {
    const result = await checkBeforePay("https://seller.example/plain", "GET", envWith(base), fetchFn);
    assert.deepEqual(result, { checked: false, note: "vet402: VET402_BASE_URL must be https" });
  }
  assert.equal(called, false);
});
