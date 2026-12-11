# PayGETHER

PayGETHER is an invite-only workshop checkout on Stellar Testnet. Four invited wallets may each approve one seat fee. The host selects three and settles all three fees in one Soroban invocation, directly from attendees to the host. If any debit fails, all three roll back. The host can substitute the standby without asking the other attendees to approve again.

An approval authorizes a charge before cutoff; it does not move USDC, reserve a balance, or guarantee a seat. PayGETHER has no backend, database, signer, or escrow balance. This is a Testnet demo, not a mainnet checkout or a validated pilot.

## How to run

Use Node **24.24.0** (`.nvmrc`) and npm **11.13.0**. Contract tests use Rust **1.99.0** (`rust-toolchain.toml`). Building deployable Wasm also requires [Stellar CLI **30.0.1**](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1). The locks pin Soroban SDK 30.0.0, Stellar SDK 17.5.0, Varial SDK 7.0.0, and Vite 8.4.2.

```sh
npm ci
npm run demo
```

Open the URL printed by Vite. The published catalog includes a funded and an expired checkout that do not require a wallet to inspect. The browser uses the official Testnet RPC by default. Override it with `VITE_STELLAR_RPC_URL` in the root `.env` (see `.env.example`), or `STELLAR_RPC_URL` in the CLI environment. Providers must serve Stellar Testnet; browser RPC URLs are public configuration, not secrets.

### Fresh interactive checkout

1. Run `npm run demo:fixture`. It builds the Wasm, funds five disposable accounts via Friendbot, sets up authorized USDC trustlines, and acquires 25 test USDC for each attendee via Testnet XLM liquidity. It writes a verified catalog to `.local/testnet.json` and prints the path to a wallet import file, mode `0600`, outside the repository. Testnet Friendbot and sufficient direct XLM/USDC liquidity are required.
2. Restart `npm run demo` to load the open checkout. Import the disposable keys into separate Varial accounts in a test-only browser profile and set Varial to **Stellar Testnet**. Do not publish or reuse those keys; remove the import file once you no longer need it. The operator owns this local app instance and must serve its reviewed catalog to anyone using the checkout link. An arbitrary contract ID in a link is not trusted.
3. Connect as each attendee and review and sign an approval (or revoke one while the offer is open). Connect as the host and select three payable attendees. Review the roster, host, exact total, and XLM fee; then sign and wait for the receipt. A pending or unknown transaction blocks another submission until reconciled.

### Tests and reproducible proof

```sh
cargo test --workspace --locked
npm test
npm run typecheck
npm run build
npm run demo:verify
npm run demo:proof
```

`demo:verify` is read-only and checks the registered Wasm, asset, live checkout state and funded receipt. It accepts an alternate catalog: `npm run demo:verify -- .local/testnet.json`. `demo:proof` creates new Testnet transactions using disposable source-account signatures. It checks unchanged balances and allowances after a failed settlement, the replacement roster and three debit events, and expiry on a second checkout. Public results are written to `.local/proof.json`. See [Testnet evidence](docs/demo-evidence.md) for the published run and exact hashes.

## Implementation

| Path | Responsibility |
| --- | --- |
| `contracts/cohort` | Immutable Soroban offer, bounded instance state, scoped approvals, one-shot atomic settlement, and tests against the SAC runtime. |
| `packages/checkout` | Shared Testnet catalog and XDR decoding, RPC reads, exact authorization-tree and signature checks, and receipt verification. |
| `apps/web` | Attendee and host views, Varial integration, review dialogs, and pending transaction tracking across reloads. |
| `scripts/testnet.ts` | Explicit fixture provisioning, end-to-end CLI proof, and read-only verification. |
| `deployments/testnet.json` | Public allowlist of checked contract IDs, Wasm hashes, hosts, and known settlement hashes. |

Each deployment fixes the host, SAC, price in seven-decimal integer units, first ineligible ledger, and four distinct invitees. The demo uses the [Circle Testnet USDC issuer](https://developers.circle.com/stablecoins/usdc-contract-addresses), not a ticker match. The browser checks the network, derives the SAC from that issuer, and compares the live Wasm hash and terms against the catalog before enabling actions.

- `get_checkout` returns the terms, recorded approvals, and funding status. Funded stays funded after cutoff; approval records are effective only while the offer is open.
- `approve_seat` and `revoke_seat` require the attendee's authorization for both the checkout call and the nested SAC `approve`. The spender is this checkout instance. The amount is exactly the seat price or zero, and the inclusive allowance expiry is `cutoff_ledger - 1`.
- `settle` requires the immutable host to authorize the exact three-wallet roster. The contract calls SAC `transfer_from` three times without catching failures and writes the funded record and `cohort_funded` event only after all transfers succeed. A second settlement is rejected, including if an unselected wallet still has an allowance.

The web adapter supports single-key classic Stellar accounts. It checks the expected source-account authorization tree before signing and verifies that the returned envelope has the exact Testnet transaction hash and a valid signature from that source. It persists the hash before sending once and does not interpret an RPC submission as success. The receipt checks the funded record against the unique event and three exact SAC transfers. Availability checks are advisory: balances, liabilities, trustline authorization, and allowances can change before inclusion.

## Limits

- Testnet only. No refunds, public registration, mixed prices, recurring charges, arbitrarily sized rosters, or attendance confirmation. Settlement proves token movement, not delivery of the workshop.
- A failed included transaction can still charge an XLM network fee. Recorded enrollment approvals never guarantee a funded seat.
- At creation, the instance and Wasm live through cutoff plus a 17,280-ledger receipt buffer, subject to network limits. Restoring archived state is an operator action. RPC history may expire, and Testnet resets can remove instances and receipts. A missing record is never treated as an open offer; use a new fixture for interactive signing.
