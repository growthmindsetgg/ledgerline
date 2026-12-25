# AGENTS.md

Instructions for people and coding agents who run or change this repository.

## Run it

Requirements: Node 24 (tested; 22.13 minimum, for built-in `node:sqlite`), pnpm 10, and internet access to Stellar testnet. Rust is **not** needed: prebuilt contract wasm is in `contracts/wasm/`.

```sh
pnpm install
pnpm judge          # headless end-to-end run on testnet with real proofs, 4 to 6 minutes
```

`pnpm install` may warn about an ignored build script for `msgpackr-extract`. It is an optional native speed-up with a JavaScript fallback, so nothing needs approving.

`pnpm judge` exits 0 only if every step succeeds and every expected refusal is refused by the contract. It prints a table of transactions and writes `.local/judge-run.json`.

Then the app:

```sh
pnpm dev:api        # http://localhost:8787 (first start on a fresh clone: see below)
pnpm dev:web        # http://localhost:5173, open this one
```

**Adjustable SIP.** `pnpm judge:sip` runs one honest buy through Soroswap testnet and each refusal in [docs/SIP-SPEC.md](docs/SIP-SPEC.md) on chain, about 7 minutes, and writes `deployments/sip-run.json` (hosted) or `.local/sip-<name>-run.json`. It needs the SIP keys from `pnpm sip:setup`, which issues the test assets, deploys the feeds and the SIP, and funds the pools for one app deployment (`--deployment hosted|canonical|local`, default hosted). Public ids go to `deployments/sip-testnet.json` (hosted) or `.local/sip-<name>.json`; keys only to `.local/sip-<name>-secrets.json`. Keep that file: without it the feeds cannot be updated and the keeper cannot run. The same command deploys the lending pool and seeds it; the deployer needs about 600 test XLM for the pool's code rent.

**Buy, sell, lend and borrow.** `pnpm judge:invest` does each one on testnet with new accounts, then each refusal in [docs/LEND-SPEC.md](docs/LEND-SPEC.md), and writes `deployments/invest-run.json` (hosted) or `.local/invest-run-<name>.json`. Same keys and `--deployment` option as above.

**First start on a fresh clone.** No admin keys are committed, so the first run of `pnpm judge` or `pnpm dev:api` deploys your own copy of the shared contracts to testnet into `.local/`. It takes one to two minutes. Both commands share that copy, and later runs reuse it. While it deploys, the web app shows "Can't reach the Ledgerline server" until the API prints `listening`.

## Check it

```sh
pnpm typecheck      # core, api, web, scripts
pnpm test           # policy engine and API (auth, RBAC, offboarding, audit chain, extraction, leases)
pnpm test:contracts # AuditAnchor, SealedPay, the SIP and the lending pool (needs Rust; optional)
pnpm judge:sealed   # SealedPay on testnet with real proofs, and attacks it must refuse
pnpm judge:sip      # the SIP on testnet: one Soroswap buy and every refusal in docs/SIP-SPEC.md
pnpm keep:contracts # restore archived testnet contracts and pay to keep them 90 days
pnpm judge:sponsor  # people holding 0 XLM join, are paid, invest, cash out and leave; then misuse of the fee account; add --hosted to run it with the live site's contracts, recurring buys included
pnpm judge:invest   # buy, sell, lend, borrow, repay and liquidate on testnet: docs/LEND-SPEC.md
```

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs `pnpm typecheck`, `pnpm test`, the site build and `cargo test --workspace` on every pull request and on pushes to `main` and `overnight`. The testnet runs are not in CI: they need network time and funded accounts, so run them by hand.

`pnpm test` runs offline: `packages/core/test/offline.mjs` refuses every outside connection. Each package's test script picks up its test files by pattern (`src/*.test.ts` in `packages/core` and `apps/api`, `test/*.test.ts` in `apps/web`), so a new test file there runs without being added to a list. A new package's test script should load `offline.mjs` too, and an API test that needs a deployment imports `made-up-deployment.ts`.

Each of our four contracts also has random attack tests (`contracts/*/src/attack.rs`). Changing a rule in a contract means changing it there too. `ATTACK_STEPS=5000 ATTACK_SEED=7 cargo test attack` runs longer and different attacks; a failure prints the seed and step that replay it.

## Environment variables

None are required. None hold secrets that ship with the repo.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | API port. The web dev server proxies `/api` to 8787. |
| `LEDGERLINE_HOST` | `127.0.0.1` | Where the plain Node server listens. By default only this computer can reach it; `0.0.0.0` in Docker or to open it to other machines. Not used on Vercel. |
| `LEDGERLINE_TRUST_PROXY` | unset | `1` only when one reverse proxy of your own stands in front of the plain Node server: rate limits then count the last address in `X-Forwarded-For`, the one that proxy added. Unset, the header is ignored there and the connection's own address counts. Not used on Vercel. |
| `LEDGERLINE_DB` | `data/ledgerline.db` | SQLite file; `:memory:` for tests. |
| `LEDGERLINE_DATA_KEY` | generated into `.secrets/data-key` | Base64 32-byte key that encrypts amounts, the texts that quote them, and server keys at rest. |
| `ANCHOR_EVERY_MS` | `300000` (5 min) | How often the audit-log head is anchored on chain (only when it changed). |
| `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) | unset | Enables Claude receipt extraction (`claude-opus-5-5`). Without it, a rule-based parser reads text receipts. |
| `LEDGERLINE_AI` | unset | `off` forces the rule-based parser; `on` uses Claude with credentials from an `ant auth login` profile. |
| `AI_DAILY_TOKEN_CAP` | `200000` | Claude tokens (input + output) each workspace may use per UTC day; past it the rule-based parser reads receipts. `0` stops all Claude calls. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | unset | Use a Turso (libSQL) database instead of the SQLite file. Set on Vercel by the Turso integration. |
| `LEDGERLINE_DEPLOYMENT`, `LEDGERLINE_DEPLOYER_SECRET`, `LEDGERLINE_ISSUER_SECRET` | unset | The deployment JSON and its two admin keys, instead of `.local/` or `.secrets/`. All three or none. Hosted instance only. |
| `CRON_SECRET` | unset | Bearer token Vercel sends to the cron routes. Required on Vercel. |
| `LEDGERLINE_SIP_KEEPER_SECRET`, `LEDGERLINE_SIP_FEED_A_SECRET`, `LEDGERLINE_SIP_FEED_B_SECRET` | `.local/sip-<name>-secrets.json` (not on Vercel) | The SIP keeper (holds only XLM) and the two feed updater keys. All three or none; their public keys must match the SIP deployment. Without them the Invest screen works but no buys run. |
| `LEDGERLINE_SIP_LIQUIDITY_SECRET` | `.local/sip-<name>-secrets.json`; on Vercel since 2026-12-24 | Optional. The account that funded the test pools; with it the keeper trades drifted pools back to the feeds, and unsafe loans are closed (`apps/api/src/loans.ts`). Without it, unsafe loans wait for someone else, buys on the Invest screen are refused once a pool drifts more than the slippage allows, and the job reports a problem. |
| `LEDGERLINE_SIP_DEPLOYMENT` | `deployments/sip-testnet.json` or `.local/sip-*.json` | SIP deployment JSON, used only when its tUSDC matches the app's. |
| `LEDGERLINE_SIP_KEEPER`, `SIP_KEEPER_EVERY_MS` | on, `120000` | `off` stops the local server's SIP keeper and the job that closes unsafe loans; how often the keeper runs. |

## Hosting on Vercel

The live site (https://ledgerline-stellar.vercel.app) is built locally from the branch `overnight` and uploaded with Vercel's Build Output API:

```sh
pnpm build:vercel        # .vercel/output: web app, the API as one Node function, routes, crons
vercel deploy --prebuilt --prod
# or both: pnpm deploy:vercel
```

The Vercel project is not connected to GitHub, so pushing does not deploy: a build from source would lack the bundled prover files. If the deploy output has no "Aliased" line (production auto-assignment is off after a rollback), run `vercel promote <deployment url>` and check the site serves the new `assets/index-*.js`.

`scripts/build-vercel.ts` bundles `apps/api/src/vercel.ts` with esbuild, and `apps/api/src/pdf-thread.ts` (the thread that reads PDFs) into a second file next to it. It keeps four packages on disk next to the bundle: bb.js, the two Noir wasm packages and the Linux build of `libsql`. It also ships the circuit files and bb.js's proving parameters (`~/.bb-crs`, downloaded the first time the API makes a proof locally). Every response carries the cross-origin isolation headers the in-browser prover needs.

How the hosted API differs from `pnpm dev:api` (details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#8-hosting-on-vercel)):

- Storage is Turso, through the same synchronous calls as `node:sqlite` (`apps/api/src/db.ts`).
- The deployment comes from environment variables and is never deployed on a cold start. Create one with `pnpm deploy:testnet --hosted` (writes `.hosted/`, gitignored), then add its JSON and keys, a fresh `LEDGERLINE_DATA_KEY` and `CRON_SECRET` as sensitive variables with `vercel env add`. Keep `.hosted/`: without the data key the encrypted columns cannot be read.
- Work for one Stellar account is serialized across instances by leases in the `locks` table, not only in process.
- Payments and operator setup run after the response through `waitUntil` (`background()` in `apps/api/src/util.ts`).
- Vercel crons call `/api/cron/payroll` every minute (scheduled runs; marking payments abandoned for 20 minutes, or 5 for the owner's own, for review; recording payments whose answer was lost, also those the SealedPay contract made; carrying on with a pay run or a payday that was cut off; then, last, paying approved claims once there is money set aside for them and trying again payments that failed with nothing sent), `/api/cron/anchor` every 5 minutes and `/api/cron/sip` every 2 minutes (updates the two simulated price feeds, then runs due SIP buys; does nothing until the three SIP keys are set). `/api/cron/loans` closes unsafe loans in the minutes between, with the same keys and the liquidity key.
- `/api/cron/keepalive` runs every hour and keeps the contracts from being archived: the shared ones, every company's own (token, allowlist and, with sealed claims on, its SealedPay contract), the SealedPay code and those behind Invest (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#8-hosting-on-vercel)). It also deletes company setups nobody finished. `pnpm keep:contracts` does the same by hand, for the live site's shared contracts and the copy behind `pnpm judge`. If payments fail with `txSorobanInvalid`, run it first.

## Layout

- `packages/core`: shared library (wallet, workspace helpers, policy engine, audit chain).
- `apps/api`: Hono API.
- `apps/web`: React app.
- `contracts/audit-anchor`, `contracts/sealed-pay`: Rust contracts. The app sends pay runs in parts of `PAYROLL_PART`; the contract's tests check that many fit the network's limits. Rebuilding sealed-pay changes its hash: update `contracts/wasm/`, `SHA256SUMS` and `SEALED_PAY_WASM_SHA256` in `packages/core/src/sealed.ts` together. If the old build was ever live, add its hash to `SEALED_PAY_EARLIER_SHA256`, or companies already using it are locked out.
- `contracts/lend`: the lending pool behind Lend and Borrow on the Invest screen ([docs/LEND-SPEC.md](docs/LEND-SPEC.md)). `packages/core/src/invest.ts` is its client, plus one-off buys and sells; the screens are in `apps/web/src/components/invest/`.
- `contracts/sip`: the adjustable SIP contract; `contracts/sip-mock-feed` and `contracts/sip-mock-venue` are its test mocks.
- `scripts/`: the judges (main, SealedPay, SIP, investing, covered fees), contract deploy, SIP setup, contract upkeep, the Vercel build and the test invoices.
- `docs/`: `ARCHITECTURE.md`, `SECURITY.md`, `DEMO.md`, `AI-AGENTS.md`, `ALERTS.md`, `FINDINGS.md`, `SIP-SPEC.md`, `LEND-SPEC.md`, `INVESTING-PLAN.md`, `CHANGES-2026-12-22.md` and `test-invoices/`.

## Rules for changes

- Never commit `.secrets/`, `.local/`, `.hosted/`, `.vercel/`, `data/` or any private key. Demo keys are generated at run time and funded by Friendbot.
- `deployments/testnet.json` is the canonical deployment. Only `pnpm deploy:testnet --canonical`, run by a maintainer with `.secrets/testnet.json`, may change it.
- Spending decisions belong to `packages/core/src/policy.ts` and the on-chain allowance, never to model output. Keep that boundary.
- Money only moves on Stellar. Do not add off-chain balance bookkeeping that could disagree with the chain.
- Never store a readable text that quotes an amount: seal it with `encText`, or mask it with `scrubAmounts` (`apps/api/src/crypto.ts`). That mask misses bare whole numbers, so words people type are sealed, or lose every number as in `appendAudit`.
