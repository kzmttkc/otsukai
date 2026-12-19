// The guard stands between the agent and the wallet. For every paid call it:
//   1. refuses routes that are not on this errand's allowlist,
//   2. asks the service for its price (an unpaid request answered with 402, which costs nothing),
//   3. refuses when the price is over the per-call limit or would take the errand past its cap,
//   4. pays, and writes a receipt.
// Altana's session cap is the hard limit underneath; this guard keeps the agent well inside it
// and makes every refusal explainable.
//
// Known gap: the price is read from the unpaid 402, and the payer then signs whatever the second 402
// asks. A service that raised its price in between would be paid the new price. Altana's SDK still
// checks the session's spend cap before it signs, so the allowance itself can't be passed.
import type { Payer } from "./payer.js";
import { Vet402BlockError } from "./vet402.js";
import { ROUTES, type RouteId } from "./routes.js";
import { TOKENS, CHAIN_ID } from "./config.js";

export type Receipt = {
  n: number;
  route: RouteId;
  what: string;
  priceUsd: number;
  status: "paid" | "refused" | "failed";
  reason?: string;
  txHash?: string;
  at: string;
};

export type Quote = { atomic: bigint; usd: number };

/** USD₮ has 6 decimals, so 1 USD = 1_000_000 atomic units. */
export const toUsd = (atomic: bigint) => Number(atomic) / 1_000_000;
export const toAtomic = (usd: number) => BigInt(Math.round(usd * 1_000_000));

type Accept = { network?: string; asset?: string; amount?: string; maxAmountRequired?: string };

/** Reads the USD₮ price on Celo mainnet out of a 402 answer (x402 v2 header, or the v1 JSON body). */
export function priceFrom402(headers: Headers, body: string): Quote | undefined {
  const candidates: Accept[] = [];
  const header = headers.get("payment-required");
  if (header) {
    try {
      candidates.push(...(JSON.parse(Buffer.from(header, "base64").toString("utf8")).accepts ?? []));
    } catch { /* fall through to the body */ }
  }
  try {
    candidates.push(...(JSON.parse(body).accepts ?? []));
  } catch { /* not JSON */ }

  const onCelo = (a: Accept) => a.network === `eip155:${CHAIN_ID}` || a.network === "celo";
  const match = candidates.find((a) => onCelo(a) && a.asset?.toLowerCase() === TOKENS.USDT.toLowerCase());
  const amount = match?.amount ?? match?.maxAmountRequired;
  if (!amount) return undefined;
  const atomic = BigInt(amount);
  return { atomic, usd: toUsd(atomic) };
}

export type QuoteFn = (url: string, body: unknown) => Promise<Quote | undefined>;

/** Asks a route for its price without paying: the first, unpaid request is answered with 402. */
export const quoteOverHttp: QuoteFn = async (url, body) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (res.status !== 402) return undefined;
  return priceFrom402(res.headers, text);
};

export type GuardOptions = {
  capUsd: number;
  maxPerCallUsd: number;
  allowed: readonly RouteId[];
  payer: Payer;
  quote?: QuoteFn;
};

export class Guard {
  readonly receipts: Receipt[] = [];
  private spentAtomic = 0n;
  private readonly cap: bigint;
  private readonly maxPerCall: bigint;
  private readonly quote: QuoteFn;

  constructor(private readonly opts: GuardOptions) {
    this.cap = toAtomic(opts.capUsd);
    this.maxPerCall = toAtomic(opts.maxPerCallUsd);
    this.quote = opts.quote ?? quoteOverHttp;
  }

  get spentUsd() { return toUsd(this.spentAtomic); }
  get leftUsd() { return toUsd(this.cap - this.spentAtomic); }
  get capUsd() { return this.opts.capUsd; }
  get allowed() { return this.opts.allowed; }

  /** Pays for one call if the rules allow it. Never throws for a refusal: the agent reads the reason. */
  async call(route: RouteId, args: Record<string, string>): Promise<{ ok: true; body: string } | { ok: false; reason: string }> {
    const what = Object.values(args).join(" · ");
    const refuse = (reason: string) => {
      this.record({ route, what, priceUsd: 0, status: "refused", reason });
      return { ok: false as const, reason };
    };

    if (!this.opts.allowed.includes(route) || !ROUTES[route]) return refuse(`${route} is not on this errand's list`);

    const spec = ROUTES[route];
    const body = spec.toBody(args);
    const quote = await this.quote(spec.url, body);
    if (!quote) return refuse("the service did not quote a USD₮ price on Celo");
    if (quote.atomic > this.maxPerCall) return refuse(`price $${quote.usd} is over the $${this.opts.maxPerCallUsd} per-call limit`);
    if (this.spentAtomic + quote.atomic > this.cap) {
      return refuse(`price $${quote.usd} would pass the cap: $${this.leftUsd.toFixed(4)} left`);
    }

    let res;
    try {
      res = await this.opts.payer.pay(spec.url, body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // Raised before any signature, so nothing was spent. The agent reads it as a refusal.
      if (err instanceof Vet402BlockError) return refuse(reason);
      // We can't tell whether the payment settled before the error, so we count it as spent:
      // overcounting only shrinks this errand's budget, undercounting could take it past the cap.
      this.spentAtomic += quote.atomic;
      this.record({ route, what, priceUsd: quote.usd, status: "failed", reason: `${reason} (counted as spent)` });
      return { ok: false, reason: `payment failed: ${reason}` };
    }

    // Count the money as spent whenever it may have moved: a settled tx, or any 2xx answer.
    const paid = res.txHash !== undefined || (res.status >= 200 && res.status < 300);
    if (paid) this.spentAtomic += quote.atomic;

    if (res.status < 200 || res.status >= 300) {
      this.record({ route, what, priceUsd: paid ? quote.usd : 0, status: "failed", reason: `HTTP ${res.status}`, txHash: res.txHash });
      return { ok: false, reason: `the service answered HTTP ${res.status}` };
    }
    this.record({ route, what, priceUsd: quote.usd, status: "paid", txHash: res.txHash });
    return { ok: true, body: res.body };
  }

  private record(r: Omit<Receipt, "n" | "at">) {
    this.receipts.push({ ...r, n: this.receipts.length + 1, at: new Date().toISOString() });
  }
}
