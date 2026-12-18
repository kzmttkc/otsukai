import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBeforePay } from "../src/vet402.js";
import { Guard, toAtomic } from "../src/guard.js";
import { AltanaSessionPayer } from "../src/payer.js";
import { ROUTES, type RouteId } from "../src/routes.js";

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
        assert.equal(href, `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      assert.equal(href, `${VET_BASE}/resources/${id}/decision?role=payer`);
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
    assert.equal(String(url), `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`);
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
    assert.match(href, /\/decision\?role=payer$/);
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
    `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`,
  ]);
  assert.equal(calls.filter((url) => url.includes("/decision?")).length, 3);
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
          assert.equal(url, `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`);
          return json({ resource: { resource_id: id } });
        }
        assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer`);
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
        assert.equal(url, `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      if (url.includes("/decision?")) {
        assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer`);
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
