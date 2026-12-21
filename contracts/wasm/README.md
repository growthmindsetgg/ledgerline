# Prebuilt contract wasms

Committed so the deploy script and judges do not need Rust.

| File | Source |
| --- | --- |
| `confidential_*_example.wasm` | OpenZeppelin `stellar-contracts` tag `v0.8.0` (commit `ddc327e`), `examples/confidential/*`, MIT. Built with `stellar contract build --package confidential-<name>-example` (Stellar CLI 30.1.0, Rust 1.100.1). |
| `audit_anchor.wasm` | `contracts/audit-anchor` in this repo. Rebuild with `pnpm build:contracts`. |
| `sealed_pay.wasm` | `contracts/sealed-pay` in this repo, built the same way (soroban-sdk 28, OpenZeppelin v0.8.0 crates). |
| `sip.wasm` | `contracts/sip` in this repo: the adjustable SIP ([docs/SIP-SPEC.md](../../docs/SIP-SPEC.md)). Rebuild with `pnpm build:contracts`. |
| `sip_mock_feed.wasm`, `sip_mock_venue.wasm` | `contracts/sip-mock-feed` and `contracts/sip-mock-venue`. **Test only**: a SEP-40 feed with simulated prices, and a venue that can be told to deliver less than it claims. |

`SHA256SUMS` lists the hash of each file. To check a rebuild:
`sha256sum -c SHA256SUMS`. The deploy script also records each uploaded
wasm's on-chain hash in `deployments/testnet.json`.
