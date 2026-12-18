// A payer sends one HTTP request and settles the x402 challenge it gets back.
// The guard decides whether a call may be paid; the payer only does the paying.
import type { Session } from "@altananetwork/sdk";
import { checkBeforePay } from "./vet402.js";

export type PaidResponse = {
  status: number;
  body: string;
  /** Settlement tx hash from the PAYMENT-RESPONSE header, when the server sends one. */
  txHash?: string;
};

export interface Payer {
  readonly name: string;
  pay(url: string, body: unknown): Promise<PaidResponse>;
}

/** Decodes the base64 JSON PAYMENT-RESPONSE header (x402 v2) or X-PAYMENT-RESPONSE (v1). */
export function settlementTx(headers: Headers): string | undefined {
  const raw = headers.get("payment-response") ?? headers.get("x-payment-response");
  if (!raw) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    return decoded.transaction ?? decoded.txHash ?? undefined;
  } catch {
    return undefined;
  }
}

const jsonInit = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Pays from the Altana wallet with the errand's session key (ERC-1271 signature, EIP-3009 on USD₮). */
export class AltanaSessionPayer implements Payer {
  readonly name = "altana-session";
  constructor(
    private readonly client: { fetchWithX402(opts: { session: Session; url: string; init?: RequestInit; chainId?: number; preferRail?: "permit2" | "eip3009" }): Promise<Response> },
    private readonly session: Session,
    private readonly chainId: number,
  ) {}

  async pay(url: string, body: unknown): Promise<PaidResponse> {
    const init = jsonInit(body);
    const vet = await checkBeforePay(url, String(init.method || "GET").toUpperCase());
    if (vet.recommendation === "BLOCK") throw new Error(`vet402 BLOCK: ${url} refused before payment (resource ${vet.resourceId})`);
    const res = await this.client.fetchWithX402({
      session: this.session,
      url,
      init,
      chainId: this.chainId,
      preferRail: "eip3009",
    });
    return { status: res.status, body: await res.text(), txHash: settlementTx(res.headers) };
  }
}

/** Test payer: returns canned data and never touches a chain. */
export class FakePayer implements Payer {
  readonly name = "fake";
  calls: string[] = [];
  constructor(private readonly respond: (url: string, body: unknown) => unknown) {}

  async pay(url: string, body: unknown): Promise<PaidResponse> {
    this.calls.push(url);
    return { status: 200, body: JSON.stringify(this.respond(url, body)), txHash: `0xfake${this.calls.length}` };
  }
}
