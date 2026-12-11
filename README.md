# PayGETHER

PayGETHER is an event ticketing system with conditional USDC payments on Stellar. Organizers list events with a ticket price, minimum ticket count, capacity, and selection policy. Attendees authorize payment to reserve a ticket without paying upfront. Once enough eligible reservations exist, the organizer can confirm tickets and collect all selected payments in one atomic transaction. A confirmed ticket is recorded in the event’s settlement roster against the attendee’s wallet address.

The supplied deployment is **Stellar Testnet only**. Listings, reservations, and settlements are real ledger transactions using test USDC; the board is not populated with fixtures. Test funds have no monetary value. There is no mainnet deployment, escrow, refund mechanism, or guarantee that an organizer delivers an event.

## Run locally

Use Node **24.24.0** (`.nvmrc`) and npm **11.13.0**. The browser serves public listings without a wallet. To transact, install [Varial](https://varial.xyz/), switch it to Stellar Testnet, and fund its Stellar account with test XLM for fees. Add an authorized trustline to [Circle's Testnet USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses) on both the organizer and attendee accounts. Attendees also need enough test USDC for the ticket price.

```sh
npm ci
npm run dev
```

Open `http://localhost:5173/`. In **List an event**, connect Varial on Stellar Testnet to unlock the form. Fill out the details, review the immutable ticket terms, and sign the publication. The form locks again if wallet access is lost or the network changes; funding and trustline requirements are still checked before signing. Share the resulting link with attendees. Each attendee connects their own wallet to review and sign a ticket reservation, and can withdraw it before being charged. To confirm tickets, the organizer connects the publishing wallet, reviews the exact roster and total, and signs settlement when enough eligible reservations remain.

In **Explore**, search event names, venues, and descriptions by keyword and combine the search with date and reservation-status filters. The browser filters loaded listings immediately and searches older Testnet pages in batches of up to three when there are no matches. Use **Search older events** to continue beyond the loaded results. There is no off-chain search index.

The default directory and its Wasm hash are in [`deployments/testnet.json`](deployments/testnet.json). Set `VITE_STELLAR_RPC_URL` in the root `.env` to use another Testnet RPC; the CLI uses `STELLAR_RPC_URL`. These are public endpoint settings. To run against a different directory, set `PAYGETHER_DEPLOYMENT_FILE` to the path of a verified deployment JSON, then restart Vite or rebuild. See [`.env.example`](.env.example).

## Selection and payment rules

| Mode | Confirmed roster |
| --- | --- |
| First come, first served | The first eligible reservations in their on-chain confirmation order, up to capacity. |
| Random draw | The organizer records one Soroban PRNG shuffle after reaching the minimum. New reservations stop. The first eligible wallets in the saved draw order can settle, up to capacity. |
| Organizer selection | The exact reserved wallets the organizer reviews and signs for, between the minimum and capacity. |

- Each event supports 1–10 confirmed tickets and up to 24 recorded reservations, including standbys. One classic Stellar account can reserve one ticket per event. A reservation count is not a count of collectible payments.
- The directory contract deploys a separate Wasm instance for each listing. One event cannot spend another event’s allowance. The recipient, token, price, deadline, limits, and selection mode cannot be changed after publication.
- `reserve` grants the event an exact allowance on the Circle USDC Stellar Asset Contract. It does not hold a balance or guarantee a confirmed ticket. The event stops settling at the earlier of the chosen closing time and the allowance cutoff ledger. The closing time must be 1 minute to 7 days after publication. The allowance cutoff is derived from the booking window at publication and may differ from the closing time in wall-clock terms.
- `revoke` removes an unpaid reservation and clears the allowance, including after cancellation or if the reservation was not selected. The organizer can cancel an unsettled event before cutoff. A confirmed settlement cannot be repeated or cancelled through PayGETHER.
- `settle` binds the signed roster, checks the threshold and capacity, and calls USDC `transfer_from` for each selected wallet. Automatic modes reject a reviewed roster if eligibility changed. A depleted balance, revoked allowance, selling liabilities, or recipient trustline constraints can still cause a debit to fail. If any debit fails, all balance and allowance changes roll back; network fees are separate.
- The confirmed draw order is stored separately from payment, so a failed payment does not change it. Soroban PRNG seeds are ledger-derived and can be influenced by validators; this is not a high-stakes lottery or a proof of unbiased randomness.

## Repository

| Path | Responsibility |
| --- | --- |
| `contracts/cohort` | Soroban directory, per-event state, scoped approvals, selection and atomic settlement; native SAC tests. |
| `packages/checkout` | Shared XDR encoding and validation, Testnet reads, preparation and signature checks, and receipt verification. |
| `apps/web` | Vite event board, publish form, ticket reservation and confirmation views, and Varial signing. The home page lazy-loads a Three.js ticketing walkthrough with a static fallback for reduced motion or unavailable WebGL. |
| `scripts/testnet.ts` | Directory deployment, read-only verification, and integration tests with disposable Testnet accounts. |

There is no API server, database, or app-controlled signer. The browser verifies the network, directory Wasm hash and USDC contract, resolves event links through that directory, and verifies the simulated authorization tree and signed XDR before submitting. It stores pending hashes locally to reconcile uncertain submissions rather than resending. Funded state is on-chain; verifying the transaction hash and its exact USDC transfers requires an RPC that still retains the receipt. Event terms and participating wallet addresses are public.

The USDC issuer is `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`; the Testnet SAC derived from that issuer is `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. Prices use seven-decimal integer units. A Testnet reset can remove the configured directory. Expired persistent state may require restoration; replace or restore the deployment rather than using an unverified directory.

## Verify and deploy

Use the pinned Rust toolchain and [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1) for the Wasm build.

```sh
cargo test --workspace --locked
npm test
npm run typecheck
npm run build
npm run verify:testnet
npm run deploy:testnet
npm run test:testnet
```

`deploy:testnet` creates a clean directory and writes `.local/directory.json`. `test:testnet` creates its own directory, publishes events for all three selection modes, and checks USDC balances, allowances, and transfer receipts, including an underfunded settlement that must roll back. It requires Testnet Friendbot and direct XLM-to-USDC liquidity. The run saves public evidence to `.local/event-proof.json`; it does not seed the shared event board or use any user wallet. SDK-signed integration tests are separate from testing the Varial extension interactively.

The December 11, 2026 Testnet run verified no USDC moved on reservation, the saved draw order survived a withdrawal, and a failed debit left all balances and allowances unchanged. These transactions belong to the independent integration directory, not the default board:

| Ledger outcome | Transaction hash |
| --- | --- |
| First come: 3 tickets, 6 test USDC | `d3fac1c47984a24af9400f8bd3a18ff00fec86e64c5183089b7c6afd651ca9a0` |
| Random draw: 3 tickets, 6 test USDC | `1df9a0c3bd9c146a1c17b89324ab15018357901ecee7de62a038505dd87e2579` |
| Organizer selection: failed debit, no transfers | `40d95be720a586afcd03b793fa071b7164d1e3d96d07356bcdfdba7033bb6884` |
| Organizer selection retry: 2 tickets, 4 test USDC | `00929efa3d15f5ee64e827f38c93991a721756b6cd0151594c811f09bf3132c2` |
