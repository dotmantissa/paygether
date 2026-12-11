import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Address, Asset, BASE_FEE, Horizon, Keypair, Operation, Transaction, TransactionBuilder,
  rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import {
  ASSET, ASSET_ID, ISSUER, NETWORK, RPC_URL, SCALE, assertTestnet, parseCatalog,
  readAllowance, readCheckout, readTrustlines, termsXdr, verifyDeployment,
} from '@paygether/checkout';
import type { Catalog, Deployment } from '@paygether/checkout';
import { findReceipt, verifyReceipt } from '@paygether/checkout/receipt';
import {
  PreflightError, SubmissionError, hashOf, prepareAction, reconcile, sendOnce, simulationResult,
} from '@paygether/checkout/transactions';
import type { Action, Pending } from '@paygether/checkout/transactions';

const PRICE = 10n * SCALE;
const WASM = 'target/wasm32v1-none/release/paygether_cohort.wasm';
const PUBLIC_CATALOG = 'deployments/testnet.json';
const LOCAL_CATALOG = '.local/testnet.json';
const server = new rpc.Server(process.env.STELLAR_RPC_URL || RPC_URL, { timeout: 20_000 });
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');

function catalog(checkouts: Deployment[]): Catalog {
  return { network: 'testnet', asset: { code: 'USDC', issuer: ISSUER, contractId: ASSET_ID }, checkouts };
}

async function writePublic(name: string, data: unknown) {
  const content = JSON.stringify(data, (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value, 2);
  await mkdir('.local', { recursive: true });
  await writeFile(`${name}.${process.pid}.tmp`, `${content}\n`);
  await rename(`${name}.${process.pid}.tmp`, name);
}

function sign(transaction: Transaction, key: Keypair): Transaction {
  assert.equal(transaction.source, key.publicKey());
  assert.equal(transaction.networkPassphrase, NETWORK);
  transaction.sign(key);
  return transaction;
}

async function awaitTransaction(pending: Pending) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const outcome = await reconcile(server, pending);
    if (outcome.status !== 'pending') return outcome;
    await delay(2_000);
  }
  throw new Error(`Transaction ${pending.hash} is pending or unknown. Check it before retrying.`);
}

async function submit(transaction: Transaction, latestLedger: number, maxTime: number) {
  const pending = { hash: hashOf(transaction), firstLedger: latestLedger, maxTime, kind: 'settle' } as const;
  console.log(`Testnet transaction: ${pending.hash}`);
  await sendOnce(server, transaction);
  return awaitTransaction(pending);
}

async function invokeDeployment(key: Keypair, operation: xdr.Operation) {
  const latest = await server.getLatestLedger();
  const maxTime = Number(latest.closeTime) + 180;
  const draft = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(operation).setTimebounds(0, maxTime).build();
  const simulation = await server.simulateTransaction(draft);
  simulationResult(simulation);
  const signed = sign(rpc.assembleTransaction(draft, simulation).build(), key);
  const outcome = await submit(signed, simulation.latestLedger, maxTime);
  assert.equal(outcome.status, 'confirmed', 'Deployment did not confirm.');
  assert(outcome.receipt.returnValue, 'Missing deployment return value.');
  return outcome.receipt;
}

async function fundXlm(pubkey: string) {
  const url = new URL('https://friendbot.stellar.org/');
  url.searchParams.set('addr', pubkey);
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    await response.body?.cancel();
    if (response.ok) return;
    if (response.status === 400 && await horizon.loadAccount(pubkey).catch(() => null)) return;
    if (response.status !== 429 && response.status < 500) throw new Error(`Friendbot refused a wallet (${response.status}).`);
    await delay(2_000 * (attempt + 1));
  }
  throw new Error('Friendbot is unavailable or rate-limited. No real funds are needed.');
}

async function classic(key: Keypair, operation: xdr.Operation): Promise<string> {
  const account = await horizon.loadAccount(key.publicKey());
  const transaction = new TransactionBuilder(account, { fee: '1000', networkPassphrase: NETWORK })
    .addOperation(operation).setTimeout(0).build();
  const result = await horizon.submitTransaction(sign(transaction, key));
  return result.hash;
}

async function fundWallets(host: Keypair, attendees: Keypair[]) {
  for (const key of [host, ...attendees]) {
    await fundXlm(key.publicKey());
    await classic(key, Operation.changeTrust({ line: ASSET }));
    if (key !== host) {
      await classic(key, Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(), sendMax: '50', destination: key.publicKey(), destAsset: ASSET, destAmount: '25', path: [],
      }));
    }
    console.log(`Funded Testnet wallet and authorized the USDC trustline: ${key.publicKey()}`);
  }
}

async function uploadWasm(host: Keypair, wasm: Uint8Array) {
  const wasmHash = createHash('sha256').update(wasm).digest();
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
  if (!(await server.getLedgerEntries(key)).entries.length) {
    const receipt = await invokeDeployment(host, Operation.uploadContractWasm({ wasm }));
    const uploaded = receipt.returnValue && scValToNative(receipt.returnValue) as unknown;
    assert(uploaded instanceof Uint8Array && Buffer.from(uploaded).equals(wasmHash), 'Uploaded Wasm hash differs from the build.');
  }
  return wasmHash;
}

async function deploy(host: Keypair, invitees: string[], wasmHash: Buffer, window: number, title: string) {
  const { sequence } = await server.getLatestLedger();
  const terms = {
    host: host.publicKey(), asset: ASSET_ID, seatPrice: PRICE, cutoffLedger: sequence + window, invitees,
  };
  const receipt = await invokeDeployment(host, Operation.createCustomContract({
    address: Address.fromString(terms.host), wasmHash, constructorArgs: [termsXdr(terms)],
  }));
  const id = scValToNative(receipt.returnValue!) as unknown;
  assert.equal(typeof id, 'string');
  const deployment = parseCatalog(catalog([{
    id: id as string, host: terms.host, wasmHash: wasmHash.toString('hex'), startLedger: receipt.ledger, title,
  }])).checkouts[0];
  await verifyDeployment(server, deployment);
  assert.deepEqual((await readCheckout(server, deployment)).terms, terms);
  console.log(`${title}: ${deployment.id} (cutoff ${terms.cutoffLedger})`);
  return { deployment, cutoff: terms.cutoffLedger, hash: receipt.txHash };
}

async function runAction(deployment: Deployment, signer: Keypair, action: Action) {
  const checkout = await readCheckout(server, deployment);
  const { transaction, latestLedger, maxTime } = await prepareAction(server, deployment, checkout, action);
  const outcome = await submit(sign(transaction, signer), latestLedger, maxTime);
  assert.equal(outcome.status, 'confirmed', `${action.kind} did not confirm.`);
  return outcome.receipt;
}

async function snapshot(deployment: Deployment) {
  const checkout = await readCheckout(server, deployment);
  const { host, invitees } = checkout.terms;
  const owners = [host, ...invitees];
  const [balances, allowances] = await Promise.all([
    readTrustlines(server, owners),
    Promise.all(invitees.map((attendee) => readAllowance(server, deployment, attendee))),
  ]);
  return {
    status: checkout.status, funding: checkout.funding, approved: checkout.approved,
    balances: Object.fromEntries(owners.map((owner) => {
      const line = balances.get(owner);
      assert(line?.authorized, `No authorized USDC trustline for ${owner}.`);
      return [owner, line.balance];
    })),
    allowances: Object.fromEntries(invitees.map((attendee, index) => [attendee, allowances[index]])),
  };
}

async function prove(host: Keypair, attendees: Keypair[], wasmHash: Buffer) {
  const invitees = attendees.map((key) => key.publicKey());
  const main = await deploy(host, invitees, wasmHash, 7_200, 'Weekend Design Workshop');
  const expired = await deploy(host, invitees, wasmHash, 22, 'Unfilled Workshop');
  await writePublic('.local/proof-in-progress.json', { main, expired });
  const expireApproval = await runAction(expired.deployment, attendees[0], { kind: 'approve', attendee: invitees[0] });
  const initial = await snapshot(main.deployment);
  const approvals: Record<string, string> = {};
  for (const key of attendees) {
    const wallet = key.publicKey();
    approvals[wallet] = (await runAction(main.deployment, key, { kind: 'approve', attendee: wallet })).txHash;
  }
  const approved = await snapshot(main.deployment);
  assert.deepEqual(approved.balances, initial.balances);
  assert.deepEqual(approved.approved, invitees);
  assert(Object.values(approved.allowances).every((allowance) => allowance === PRICE));

  const roster = { kind: 'settle', attendees: invitees.slice(0, 3) } as const;
  const prepared = await prepareAction(server, main.deployment, await readCheckout(server, main.deployment), roster);
  const signed = sign(prepared.transaction, host);
  const drain = await classic(attendees[2], Operation.payment({ destination: invitees[3], asset: ASSET, amount: '20' }));
  for (let attempt = 0; attempt < 30; attempt++) {
    const drainReceipt = await server.getTransaction(drain);
    if (drainReceipt.status === rpc.Api.GetTransactionStatus.SUCCESS) break;
    if (attempt === 29) throw new Error(`RPC has not observed the classic Testnet payment ${drain}.`);
    await delay(1_000);
  }
  const before = await snapshot(main.deployment);
  assert(before.balances[invitees[2]] < PRICE);
  let failure: { kind: string; hash: string; reason?: string; ledger?: number };
  try {
    const result = await submit(signed, prepared.latestLedger, prepared.maxTime);
    assert.equal(result.status, 'failed', 'Expected the underfunded settlement to fail on-chain.');
    failure = { kind: 'included failure', hash: result.receipt.txHash, ledger: result.receipt.ledger };
    assert.equal(result.receipt.events.contractEventsXdr.flat().length, 0);
  } catch (error) {
    if (!(error instanceof SubmissionError)) throw error;
    failure = { kind: 'submission rejection', hash: hashOf(signed), reason: error.message };
  }
  const after = await snapshot(main.deployment);
  assert.deepEqual(after, before, 'The failed attempt must leave every balance, allowance and approval unchanged.');
  console.log(`Underfunded roster: ${failure.kind}; no seat fees moved.`);

  const replacement = [invitees[0], invitees[1], invitees[3]];
  const settlement = await runAction(main.deployment, host, { kind: 'settle', attendees: replacement });
  main.deployment.settlementHash = settlement.txHash;
  const checkout = await readCheckout(server, main.deployment);
  const final = await snapshot(main.deployment);
  const receipt = verifyReceipt(settlement, main.deployment, checkout);
  assert.deepEqual(await findReceipt(server, { ...main.deployment, settlementHash: undefined }, checkout), receipt);
  assert.deepEqual(checkout.funding?.attendees, replacement);
  assert.equal(final.balances[host.publicKey()] - before.balances[host.publicKey()], 3n * PRICE);
  for (const wallet of invitees) {
    const spent = replacement.includes(wallet) ? PRICE : 0n;
    assert.equal(before.balances[wallet] - final.balances[wallet], spent);
    assert.equal(before.allowances[wallet] - final.allowances[wallet], spent);
  }
  await assert.rejects(() => prepareAction(server, main.deployment, checkout, roster), PreflightError);
  console.log(`Verified settlement and three exact SAC debits: ${receipt.hash}`);

  for (let attempt = 0; (await server.getLatestLedger()).sequence < expired.cutoff; attempt++) {
    if (attempt === 150) throw new Error('Testnet did not reach the recorded cutoff.');
    await delay(3_000);
  }
  const unfilled = await snapshot(expired.deployment);
  assert.equal(unfilled.status, 'Expired');
  assert.equal(unfilled.funding, null);
  assert.equal(unfilled.balances[host.publicKey()], final.balances[host.publicKey()]);
  assert(Object.values(unfilled.allowances).every((allowance) => allowance === 0n));
  await assert.rejects(async () => prepareAction(server, expired.deployment, await readCheckout(server, expired.deployment), roster), PreflightError);
  await writePublic('.local/proof.json', {
    network: 'testnet', asset: catalog([]).asset, main, expired, approvals, drain, failure, receipt,
    before, after, final, expireApproval: expireApproval.txHash, unfilled,
  });
  await writePublic(LOCAL_CATALOG, catalog([main.deployment, expired.deployment]));
  console.log('Verified the expired checkout. Public evidence: .local/proof.json');
}

async function verify(path: string) {
  const config = parseCatalog(JSON.parse(await readFile(path, 'utf8')) as unknown);
  for (const deployment of config.checkouts) {
    await verifyDeployment(server, deployment);
    const checkout = await readCheckout(server, deployment);
    if (checkout.funding) {
      const receipt = await findReceipt(server, deployment, checkout);
      console.log(`${deployment.id}: ${checkout.status}, verified ${receipt.hash} (ledger ${receipt.ledger})`);
    } else {
      console.log(`${deployment.id}: ${checkout.status} at ledger ${checkout.latestLedger}, no settlement`);
    }
  }
}

async function main() {
  const [command, path, ...extra] = process.argv.slice(2);
  if (extra.length || !['fixture', 'proof', 'verify'].includes(command) || (path && command !== 'verify')) {
    throw new Error('Usage: node scripts/testnet.ts fixture | proof | verify [catalog.json]');
  }
  await assertTestnet(server);
  if (command === 'verify') return verify(path ?? PUBLIC_CATALOG);
  const wasm = await readFile(WASM);
  const host = Keypair.random();
  const attendees = Array.from({ length: 4 }, () => Keypair.random());
  if (command === 'fixture') {
    const directory = await mkdtemp('/tmp/paygether-wallets-');
    const file = join(directory, 'wallets.json');
    await writeFile(file, JSON.stringify({ network: 'testnet', host: host.secret(), attendees: attendees.map((key) => key.secret()) }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(`Disposable Varial import keys (outside the repository; do not share): ${file}`);
  }
  await fundWallets(host, attendees);
  const wasmHash = await uploadWasm(host, wasm);
  if (command === 'proof') return prove(host, attendees, wasmHash);
  const { deployment } = await deploy(host, attendees.map((key) => key.publicKey()), wasmHash, 7_200, 'Workshop Demo');
  await writePublic(LOCAL_CATALOG, catalog([deployment]));
  console.log(`Public local catalog: ${LOCAL_CATALOG}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
