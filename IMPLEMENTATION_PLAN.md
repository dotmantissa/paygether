# PayGETHER implementation plan and handoff

Checkpoint: December 11, 2026. This snapshot includes public event reservations and the subsequent verified frontend refinements. No implementation task is currently unfinished.

## Implemented

- [x] Publish organizer-owned events to a public Soroban directory. Each listing has its own contract and immutable price, threshold, capacity, deadline, and selection policy.
- [x] Reserve a seat with a revocable, event-scoped Testnet USDC allowance. No payment moves on reservation. Settle the eligible roster atomically by reservation order, saved random draw, or organizer selection. Use `contracts/cohort` for contract rules and `packages/checkout` for the shared XDR and receipt checks.
- [x] Ship the Vite event board and event detail, Varial transaction review, and a Three.js ticketing walkthrough with a static fallback. Public browsing needs no wallet. Search name, venue, and description with date and reservation-status filters; older events load in bounded batches.
- [x] Keep the organizer form locked until Varial grants access to a valid Stellar Testnet account. Recheck that wallet while the organizer page is visible, relock on access or network changes, preserve the in-page draft, and invalidate stale signing reviews. The wallet gate is separate from the balance and trustline checks before signing.

## Previous verification

- Contract tests, lint, formatting, and optimized Wasm build passed. All three settlement modes and failed-debit rollback were verified through Stellar Testnet RPC. The public deployment config is in [`deployments/testnet.json`](deployments/testnet.json); the proof hashes for the separate integration directory are in [`README.md`](README.md#verify-and-deploy).
- For the latest frontend changes, typecheck, all 13 Node tests, and the Vite production build passed. Chromium checks covered public browsing, single-edge field focus, and the organizer gate at 320px, 390px, and 1440px, including wallet absence, wrong network, stalled reads, and relocking. The build has an existing chunk-size advisory.

## Resume after reinstall

1. Clone `dotmantissa/paygether` on `main`. Use Node 24.24.0 (`.nvmrc`) and npm 11.13.0. Run `npm ci` and `npm run dev` from the repository root. Rust and Stellar CLI are only needed for the contract commands documented in the README.
2. Open `http://localhost:5173/#events` and confirm the board and filters work without a wallet. Open `http://localhost:5173/?create=1` and confirm the form starts locked. Connect Varial on Stellar Testnet to exercise the form without signing anything.
3. Run `npm run verify:testnet` to check the recorded deployment before attempting writes. If the directory is missing after a Testnet reset, follow the README to verify or replace it before transacting. Do not redeploy or run the write-producing Testnet proof just to resume local work.
4. Continue with the next requested change from this baseline. Recreate the ignored local `TASKS.md` as a recovery checklist if needed. Local environment settings, wallet access, and browser artifacts are not included; use [`.env.example`](.env.example) and your existing secure wallet setup.
