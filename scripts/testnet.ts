import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Address, Asset, BASE_FEE, Horizon, Keypair, Operation, TransactionBuilder, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import type { Transaction } from '@stellar/stellar-sdk';
import {
  ASSET, NETWORK, RPC_URL, SCALE, SELECTIONS, assertTestnet, directoryXdr, formatUnits,
  lookupEvent, parseDeployment, previewRoster, readAllowance, readEvent, readPage, readTrustlines, verifyDeployment,
} from '@paygether/checkout';
import type { Deployment, EventSnapshot, Listing } from '@paygether/checkout';
import { findReceipt, publishedEvent, verifyReceipt } from '@paygether/checkout/receipt';
import { SubmissionError, hashOf, prepareAction, reconcile, sendOnce, simulationResult } from '@paygether/checkout/transactions';
import type { Action, Prepared } from '@paygether/checkout/transactions';

const server = new rpc.Server(process.env.STELLAR_RPC_URL || RPC_URL, { timeout: 20_000 });
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const WASM = 'target/wasm32v1-none/release/paygether_cohort.wasm';
const PUBLIC = 'deployments/testnet.json';
const EVIDENCE = '.local/event-proof.json';
const PRICE = 2n * SCALE;

async function retryRead<Result>(read: () => Promise<Result>): Promise<Result> {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); } catch (error) {
      const transient = error instanceof Error && /fetch failed|aborted|timed? ?out|account not found|no funded Testnet XLM account|\b(429|502|503|504)\b/i.test(error.message);
      if (!transient || attempt >= 3) throw error;
      await delay(500 * (attempt + 1));
    }
  }
}

async function writeJson(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(data, (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value, 2)}\n`);
  await rename(temp, file);
}

async function submit(prepared: Prepared, key: Keypair, kind: Action['kind']) {
  const { transaction, latestLedger: firstLedger, maxTime } = prepared;
  assert.equal(transaction.source, key.publicKey());
  assert.equal(transaction.networkPassphrase, NETWORK);
  transaction.sign(key);
  const hash = hashOf(transaction);
  console.log(`${kind}: ${hash}`);
  try { await sendOnce(server, transaction); } catch (error) {
    if (error instanceof SubmissionError) throw error;
    console.warn(`Submission response interrupted; looking up ${hash} without resending.`);
  }
  for (let attempt = 0; attempt < 90; attempt++) {
    const outcome = await retryRead(() => reconcile(server, { hash, firstLedger, maxTime, kind }));
    if (outcome.status !== 'pending') return outcome;
    await delay(2_000);
  }
  throw new Error(`Transaction ${hash} is pending or unknown. Check its status before retrying.`);
}

async function invokeDeployment(key: Keypair, operation: xdr.Operation) {
  const maxTime = Number((await retryRead(() => server.getLatestLedger())).closeTime) + 180;
  const draft = new TransactionBuilder(await retryRead(() => server.getAccount(key.publicKey())), { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(operation).setTimebounds(0, maxTime).build();
  const simulation = await retryRead(() => server.simulateTransaction(draft));
  if (rpc.Api.isSimulationError(simulation)) throw new Error(simulation.error);
  simulationResult(simulation);
  const transaction = rpc.assembleTransaction(draft, simulation).build();
  const outcome = await submit({ transaction, maxTime, latestLedger: simulation.latestLedger }, key, 'publish');
  assert.equal(outcome.status, 'confirmed', 'Deployment was not confirmed.');
  assert(outcome.receipt.returnValue, 'Missing deployment result.');
  return outcome.receipt;
}

async function fundXlm(address: string) {
  const url = new URL('https://friendbot.stellar.org/');
  url.searchParams.set('addr', address);
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await retryRead(() => fetch(url, { signal: AbortSignal.timeout(20_000) }));
    await response.body?.cancel();
    if (response.ok || (response.status === 400 && await horizon.loadAccount(address).catch(() => null))) return;
    if (response.status !== 429 && response.status < 500) throw new Error(`Friendbot refused a wallet (${response.status}).`);
    await delay(2_000 * (attempt + 1));
  }
  throw new Error('Testnet Friendbot is unavailable or rate-limited. No real funds are needed.');
}

async function classic(key: Keypair, operation: xdr.Operation) {
  const account = await retryRead(() => horizon.loadAccount(key.publicKey()));
  const transaction: Transaction = new TransactionBuilder(account, { fee: '1000', networkPassphrase: NETWORK })
    .addOperation(operation).setTimeout(180).build();
  transaction.sign(key);
  return (await horizon.submitTransaction(transaction)).hash;
}

async function provision(key: Keypair, attendee: boolean) {
  await fundXlm(key.publicKey());
  await classic(key, Operation.changeTrust({ line: ASSET }));
  if (attendee) {
    await classic(key, Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '50',
      destination: key.publicKey(), destAsset: ASSET, destAmount: '25', path: [] }));
  }
}

async function deploy(key: Keypair): Promise<Deployment> {
  const wasm = await readFile(WASM);
  const wasmHash = createHash('sha256').update(wasm).digest();
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
  if (!(await retryRead(() => server.getLedgerEntries(code))).entries.length) {
    const uploaded = await invokeDeployment(key, Operation.uploadContractWasm({ wasm }));
    const result = scValToNative(uploaded.returnValue!);
    assert(result instanceof Uint8Array && Buffer.from(result).equals(wasmHash), 'Uploaded hash differs from the local build.');
  }
  const receipt = await invokeDeployment(key, Operation.createCustomContract({
    address: Address.fromString(key.publicKey()), wasmHash, constructorArgs: [directoryXdr()],
  }));
  const deployment = parseDeployment({ network: 'testnet', directory: scValToNative(receipt.returnValue!), wasmHash: wasmHash.toString('hex') });
  await retryRead(() => verifyDeployment(server, deployment));
  assert.deepEqual(await retryRead(() => readPage(server, deployment)), []);
  console.log(`Verified directory: ${deployment.directory}`);
  return deployment;
}

async function execute(deployment: Deployment, key: Keypair, event: EventSnapshot | null, action: Action) {
  const outcome = await submit(await retryRead(() => prepareAction(server, deployment, event, action)), key, action.kind);
  assert.equal(outcome.status, 'confirmed', `${action.kind} did not confirm.`);
  return outcome.receipt;
}

async function prove() {
  const organizer = Keypair.random();
  const attendees = Array.from({ length: 4 }, () => Keypair.random());
  await Promise.all([provision(organizer, false), ...attendees.map((key) => provision(key, true))]);
  const deployment = await deploy(organizer);
  const evidence: { deployment: Deployment; events: Record<string, unknown>[] } = { deployment, events: [] };
  await writeJson(EVIDENCE, evidence);
  for (const selection of SELECTIONS) {
    const now = Number((await retryRead(() => server.getLatestLedger())).closeTime);
    const listing: Listing = { title: `Settlement verification: ${selection}`, description: 'On-chain integration test of conditional workshop payments.',
      venue: 'Testnet integration', startsAt: now + 10_800, closesAt: now + 7_200, seatPrice: PRICE, minimum: 2, capacity: 3, selection };
    const publication = await execute(deployment, organizer, null, { kind: 'publish', organizer: organizer.publicKey(), listing });
    const ref = publishedEvent(publication, deployment);
    assert.deepEqual(await retryRead(() => lookupEvent(server, deployment, ref.number)), ref);
    let event = await retryRead(() => readEvent(server, ref));
    assert.deepEqual(event.terms.listing, listing);
    const cohort = [organizer, ...attendees].map((key) => key.publicKey());
    const balancesBeforeReserve = await retryRead(() => readTrustlines(server, cohort));
    const reservations: string[] = [];
    for (const key of attendees) reservations.push((await execute(deployment, key, event, { kind: 'reserve', attendee: key.publicKey() })).txHash);
    assert.deepEqual(await retryRead(() => readTrustlines(server, cohort)), balancesBeforeReserve);
    const snapshot = await retryRead(() => readEvent(server, ref));
    const allowances = await Promise.all(snapshot.reservations.map((address) => retryRead(() => readAllowance(server, ref, address))));
    assert.deepEqual(allowances, [PRICE, PRICE, PRICE, PRICE]);
    event = snapshot;
    const entry: Record<string, unknown> = { selection, ...ref, publication: publication.txHash, reservations };
    evidence.events.push(entry);
    await writeJson(EVIDENCE, evidence);
    let roster: string[];
    if (selection === 'Random') {
      entry.draw = (await execute(deployment, organizer, event, { kind: 'draw' })).txHash;
      event = await retryRead(() => readEvent(server, ref));
      assert.equal(event.status, 'Drawn');
      assert.deepEqual(new Set(event.draw), new Set(event.reservations));
      const first = attendees.find((key) => key.publicKey() === event.draw[0])!;
      entry.withdrawal = (await execute(deployment, first, event, { kind: 'revoke', attendee: first.publicKey() })).txHash;
      roster = event.draw.slice(1);
      event = await retryRead(() => readEvent(server, ref));
      assert.deepEqual(await retryRead(() => previewRoster(server, event)), roster);
      assert.equal(await retryRead(() => readAllowance(server, ref, first.publicKey())), 0n);
    } else if (selection === 'FirstCome') {
      roster = await retryRead(() => previewRoster(server, event));
      assert.deepEqual(roster, event.reservations.slice(0, 3));
    } else {
      const bad = await manualFailure(deployment, organizer, event, attendees);
      entry.atomicFailure = bad.hash;
      roster = event.reservations.filter((address) => address !== bad.attendee).slice(0, 2);
    }
    const before = await retryRead(() => readTrustlines(server, [organizer.publicKey(), ...roster]));
    const settlement = await execute(deployment, organizer, event, { kind: 'settle', attendees: roster });
    event = await retryRead(() => readEvent(server, ref));
    assert.equal(event.status, 'Funded');
    assert.deepEqual(event.funding?.attendees, roster);
    const receipt = verifyReceipt(settlement, event);
    const after = await retryRead(() => readTrustlines(server, [organizer.publicKey(), ...roster]));
    assert.equal(after.get(organizer.publicKey())!.balance - before.get(organizer.publicKey())!.balance, PRICE * BigInt(roster.length));
    for (const address of roster) {
      assert.equal(before.get(address)!.balance - after.get(address)!.balance, PRICE);
      assert.equal(await retryRead(() => readAllowance(server, ref, address)), 0n);
    }
    if (selection === 'FirstCome') assert.deepEqual(await retryRead(() => findReceipt(server, event)), receipt);
    entry.settlement = receipt;
    entry.roster = roster;
    await writeJson(EVIDENCE, evidence);
  }
  assert.deepEqual((await retryRead(() => readPage(server, deployment))).map(({ number }) => number), [3, 2, 1]);
  assert.deepEqual((await retryRead(() => readPage(server, deployment, 3))).map(({ number }) => number), [2, 1]);
  console.log(`Verified ${SELECTIONS.join(', ')}. Public transaction evidence: ${EVIDENCE}`);
}

async function manualFailure(deployment: Deployment, organizer: Keypair, event: EventSnapshot, attendees: Keypair[]) {
  const roster = event.reservations.slice(0, 3);
  const prepared = await retryRead(() => prepareAction(server, deployment, event, { kind: 'settle', attendees: roster }));
  const spender = attendees.find((key) => key.publicKey() === roster[2])!;
  const owners = [organizer.publicKey(), ...event.reservations];
  const funds = await retryRead(() => readTrustlines(server, owners));
  await classic(spender, Operation.payment({ destination: roster[0], asset: ASSET,
    amount: formatUnits(funds.get(spender.publicKey())!.spendable - PRICE + 1n) }));
  const before = await retryRead(() => readTrustlines(server, owners));
  const outcome = await submit(prepared, organizer, 'settle');
  assert.equal(outcome.status, 'failed', 'The prepared underfunded settlement must be included and fail.');
  assert.deepEqual(await retryRead(() => readTrustlines(server, owners)), before);
  assert.equal((await retryRead(() => readEvent(server, event))).status, 'Open');
  for (const address of roster) assert.equal(await retryRead(() => readAllowance(server, event, address)), PRICE);
  return { hash: outcome.receipt.txHash, attendee: spender.publicKey() };
}

async function run() {
  await retryRead(() => assertTestnet(server));
  const [command, file] = process.argv.slice(2);
  if (command === 'deploy') {
    const source = Keypair.random();
    await fundXlm(source.publicKey());
    const target = file || '.local/directory.json';
    await writeJson(target, await deploy(source));
    console.log(`Wrote directory configuration to ${target}`);
  } else if (command === 'verify') {
    const deployment = parseDeployment(JSON.parse(await readFile(file || PUBLIC, 'utf8')));
    await retryRead(() => verifyDeployment(server, deployment));
    const refs = await retryRead(() => readPage(server, deployment));
    await Promise.all(refs.map((ref) => retryRead(() => readEvent(server, ref))));
    console.log(`Verified ${deployment.directory} and ${refs.length} event(s) on its newest page.`);
  } else if (command === 'proof') {
    await prove();
  } else {
    throw new Error('Usage: node scripts/testnet.ts deploy [output.json] | verify [deployment.json] | proof');
  }
}

run().catch((error: unknown) => {
  if (error instanceof Error) console.error(error.message);
  else console.error('Unexpected Testnet error.');
  process.exitCode = 1;
});
