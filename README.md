# Otsukai (おつかい)

**Send your agent on an errand, with pocket money.**

In Japan, *otsukai* is the errand a child is sent on with a little money and a shopping list. Otsukai is the
same thing for an AI agent. You give it a question and a small allowance, granted as a session key on an
[Altana](https://altana.network) wallet on Celo. It buys the searches it needs from services on
[buy](https://usebuy.ai) over x402, one paid call at a time, and comes back with the answer, a receipt for
every call and the change. Then the key is revoked.

Built for Celo's [Agents Open for Business](https://www.loops.house/agents-open-for-business) hackathon,
Altana Smart Agentic Wallets track.

## Errands it runs well

- **Word on the street:** what people actually say about a bank, phone, course or neighbourhood, from Reddit, X and YouTube.
- **Is this video worth it:** what viewers say in the comments of a YouTube video before you spend an hour on it.

buy sells social search and comments, not general web search, so Otsukai sticks to errands those can answer.

## How an errand runs

1. **Pocket money.** `npm run errand` grants a fresh session key on the Altana wallet: a USD₮ spend cap equal to
   the allowance, one allowed contract call, x402 signing on USD₮ only, and a one-hour expiry. The grant is an
   onchain transaction carrying our attribution tag.
2. **The trip.** Gemini plans the errand and asks for one paid call at a time. Each call goes through the guard
   ([src/guard.ts](src/guard.ts)), which:
   - refuses any service not on the errand's list,
   - asks the service for its price first (an unpaid request answered with HTTP 402, which costs nothing),
   - refuses a call over $0.01, or one that would take the errand past its allowance,
   - pays with the session key and writes a receipt.
3. **Coming home.** The key is revoked in one transaction (also when the errand fails), and a report is written
   to `errands/<id>/report.html`: the answer, sources, every receipt with its Celoscan link, the change left, and
   the session key's grant and revoke transactions.

## What the chain enforces, and what the app enforces

- **Onchain, by Altana:** the session key's USD₮ spend cap and call allowlist for every `execute`, which signature
  checkers it may sign for (the USD₮ contract only), its expiry, and revocation.
- **In this app:** the per-errand service allowlist, the per-call limit and the running total before each x402
  payment. Altana's docs note that an x402 signature does not pass through `execute`, so the SDK checks the cap
  before signing, and so does our guard.

## Run it

Needs Node 20.12+.

```sh
npm install
npm run keys                      # writes the wallet keys into .env, prints public addresses only
npm run spike -- wallet           # the Altana wallet address and its balances
```

Fill in `.env`: `ATTRIBUTION_TAG` (from `loops project get --event agents-open-for-business`) and
`GEMINI_API_KEY` (and optionally `GEMINI_MODEL`, default `gemini-3.5-flash`). Fund the wallet with CELO (one-time KeyStore registration, ~9.1 CELO) and a little USD₮.
`VET402_API_KEY` (optional) checks a paid URL with vet402 before signing. Only a BLOCK decision skips that payment.
`VET402_BASE_URL` (optional) sets the API base for the check. Default `https://vet402.com/api/v1`. It must be https, or the check is skipped.
`VET402_TIMEOUT_MS` (optional) is a test knob. Use 1 to 5000 ms. The default is 5000.
When `VET402_API_KEY` is set, the key and each paid URL go to `VET402_BASE_URL`.
A BLOCK from that service skips the payment, so keep `VET402_BASE_URL` at the default unless you run your own.

```sh
npm run errand -- "What do Lagos students say about Kuda vs OPay?" --for "Ada, UNILAG" --cap 0.03
npm run errand -- "..." --for "..." --payer fake   # Gemini runs for real, payments are faked, nothing on chain
npm run errand -- revoke <errandId>                # revoke a key left live by a crashed run
```

Checks that cost nothing:

```sh
npm test                          # guard, agent loop and report, offline
npx tsx scripts/quotes.ts         # live prices from every allowed service, unpaid
npm run spike -- quote            # what a session grant would cost
```

## Layout

| File | What it does |
|---|---|
| [src/errand.ts](src/errand.ts) | The command: grant, run, revoke, report |
| [src/agent.ts](src/agent.ts) | Gemini tool loop, one paid call per turn |
| [src/guard.ts](src/guard.ts) | Allowlist, price check, cap, receipts |
| [src/routes.ts](src/routes.ts) | The five buy services Otsukai may use |
| [src/payer.ts](src/payer.ts) | Pays x402 with the Altana session key |
| [src/altana.ts](src/altana.ts) | Altana client with our attribution tag; session permissions |
| [src/report.ts](src/report.ts) | The HTML report |
| [src/spike.ts](src/spike.ts) | Step-by-step mainnet checks |
| [agent.json](agent.json) | ERC-8004 registration file |

## Status

Work in progress for the hackathon (Dec 4 to 7, 2026). See [PLAN.md](PLAN.md).
