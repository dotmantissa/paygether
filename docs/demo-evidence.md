# Testnet evidence

Verified December 11, 2026, on Stellar Testnet using protocol 30. The accounts were disposable fixtures, not workshop customers. The primary proof was signed with the Stellar SDK; no pilot or mainnet execution is claimed.

## Payment outcome

- Funded checkout: `CBVNY63VQRAVFS25ISLI3MICRLUHSB6I4AOMLIKL5LGX3F4UFOMPZOOU`; first ineligible ledger `6194655`.
- Host: `GCXHJYKVYICR622BIIMXQ54ZVCHGD5DWI4OLYSOKGC4TX53QEZB34VEM`.
- Testnet USDC SAC: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`; issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`.
- Wasm SHA-256: `85b2aaa764f74a711b8027e0df19eb40c1587fb68049ba1338be571b75a286ea`.

Four separate approval transactions set the checkout's allowance to 10 test USDC per wallet. They left all five USDC balances unchanged. The test prepared the initial settlement while all three selected wallets could pay, then [moved 20 test USDC](https://stellar.expert/explorer/testnet/tx/50e73348997d5e8938bf171dfff30be9f4323bdff5a8ea16ad23290a58f99560) from attendee 3 to the standby.

The original roster produced an [included failure](https://stellar.expert/explorer/testnet/tx/4d7e2fbe8b27d2a15b9c9cdcea5884cbdf51916dd90f5ddf5b7b18309e111bb1) at ledger `6187471`, not a simulation refusal. It emitted no committed transfer events. All USDC balances and allowances below remained unchanged, and the offer was still open. The failure did not waive network fees.

The host replaced attendee 3 with attendee 4. The [confirmed settlement](https://stellar.expert/explorer/testnet/tx/7de7df99eddcf14df1f9591c391f9d9f12ff8953e69f245d94c4bccddca2e4a3) at ledger `6187473` emitted one `cohort_funded` event and three matching SAC transfers. No approvals were repeated. The second settlement attempt was refused at preflight because the offer was already funded.

| Wallet | Original approval | USDC before and after failed attempt | USDC after funding | Allowance before and after failure → after funding |
| --- | --- | ---: | ---: | ---: |
| Host | — | 0 | 30 | — |
| `GDBLYP6MDPEZO2I4QPIKONYARQWSWKNEKZTFC4N76OWDHFL3ZA3IZFOZ` | [Approval 1](https://stellar.expert/explorer/testnet/tx/44dd9d302bcc585b43d34089a49124ffef6359a39bbb8e0d61b809b48195d0b7) | 25 | 15 | 10 → 0 |
| `GDFYJHZTZV44N54QLBCJLL2JYKKF46FSHZBDCH6EAMYBUAQKIFXZHUYF` | [Approval 2](https://stellar.expert/explorer/testnet/tx/9ed67bdb997ff79762ddd74e011aa72922b0365c52f9824a188eb69c04ace8ad) | 25 | 15 | 10 → 0 |
| `GD2W2JW4GHTMTQXE7D23YWAYEJSDY7NHOYG4JQCSSGILI27VDNTEN2VB` | [Approval 3](https://stellar.expert/explorer/testnet/tx/1bae6ccfc170fd5575be62a0684db8c9ce2b5a468b76d0df442bd90b48456e88) | 5 | 5 | 10 → 10 |
| `GC6YXI55C5LUDGEZ7MSSRYJYAGRJSYCJYVL6SH54NHVIFZ2CNM6ZW3WW` | [Approval 4](https://stellar.expert/explorer/testnet/tx/696582f0b419acfbc7ec62eecf9b96cfd95ef4a3548341fb7076ad683a4aa3ce) | 45 | 35 | 10 → 0 |

The funded roster is attendees 1, 2, and 4. The unused allowance cannot be spent by this already-funded contract and lapses at cutoff.

## Expired checkout

`CCODD4UMUOGJLHOFD5RUIZTPYQE23YDZAUQFYFSZ4UPMUSLI746OWTZR` received [one approval](https://stellar.expert/explorer/testnet/tx/acd3086e15b85bc8f574960dcad1f2da63fc804aae7036cd534834ff60c91084). It reached cutoff at ledger `6187479` with no funded record. All its allowances read zero; the host's balance was unchanged by this offer; a settlement was refused at preflight.

## Verify

Run `npm run demo:verify` to check current contract state and receipt events against the published catalog. Run `npm run demo:proof` to reproduce all balance and allowance assertions with new disposable Testnet wallets. The table is a historical observation; live reads can become unavailable after archival, RPC retention, or a Testnet reset.

Chromium checks covered live open, funded, and expired checkouts, unknown-link rejection, and reload of a pending hash without resubmission. The Varial adapter is implemented; interactive extension signing was not completed in these checks. The payment transactions above were signed and confirmed using the fixture CLI, independently of the browser.
