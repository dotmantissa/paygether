import assert from 'node:assert/strict';
import test from 'node:test';
import { Account, Keypair, Networks, Operation, TransactionBuilder, rpc, scValToNative } from '@stellar/stellar-sdk';
import { ASSET_ID, ISSUER, NETWORK, SCALE, decodeCheckout, formatUnits, parseCatalog, termsXdr } from '@paygether/checkout';
import { hashOf, reconcile, verifiedSignature } from '@paygether/checkout/transactions';

const host = Keypair.random();
const invitees = Array.from({ length: 4 }, () => Keypair.random().publicKey());
const deployment = { id: ASSET_ID, host: host.publicKey(), wasmHash: 'f'.repeat(64), startLedger: 40, title: 'Workshop' };
const terms = { host: host.publicKey(), asset: ASSET_ID, seatPrice: 10n * SCALE, cutoffLedger: 100, invitees };

test('rejects a catalog with a substituted issuer, invalid hash or duplicate ID', () => {
  const catalog = { network: 'testnet', asset: { code: 'USDC', issuer: ISSUER, contractId: ASSET_ID }, checkouts: [deployment] };
  assert.equal(parseCatalog(catalog).checkouts[0].id, deployment.id);
  assert.throws(() => parseCatalog({ ...catalog, asset: { ...catalog.asset, issuer: host.publicKey() } }));
  assert.throws(() => parseCatalog({ ...catalog, checkouts: [{ ...deployment, wasmHash: 'bad' }] }));
  assert.throws(() => parseCatalog({ ...catalog, checkouts: [deployment, deployment] }));
});

test('decodes only the expected financial terms and exact funded total and roster', () => {
  const funding = { attendees: invitees.slice(0, 3), ledger: 90, total: 30n * SCALE };
  const state = {
    terms: scValToNative(termsXdr(terms)), approved: [],
    funding: ['Funded', funding], status: ['Funded'],
  };
  assert.deepEqual(decodeCheckout(state, deployment, 110).terms, terms);
  assert.throws(() => decodeCheckout({ ...state, funding: ['Funded', { ...funding, total: 1n }] }, deployment, 110));
  assert.throws(() => decodeCheckout({ ...state, funding: ['Funded', { ...funding, ledger: 100 }] }, deployment, 110));
  assert.throws(() => decodeCheckout({ ...state, funding: ['Funded', { ...funding, attendees: [invitees[0], invitees[0], invitees[2]] }] }, deployment, 110));
  assert.throws(() => decodeCheckout({ ...state, status: ['Open'] }, deployment, 110));
  assert.equal(formatUnits(19_000_001n), '1.9000001');
  assert.equal(formatUnits(30n * SCALE), '30');
});

test('accepts only the reviewed Testnet body signed by the required account', () => {
  const build = (networkPassphrase = NETWORK, sequence = '10') => new TransactionBuilder(new Account(host.publicKey(), sequence), {
    fee: '100', networkPassphrase,
  }).addOperation(Operation.manageData({ name: 'test', value: null })).setTimeout(0).build();
  const prepared = build();
  const valid = build();
  valid.sign(host);
  assert.equal(hashOf(verifiedSignature(prepared, valid.toXDR(), host.publicKey())), hashOf(prepared));
  assert.throws(() => verifiedSignature(prepared, valid.toXDR(), invitees[0]));
  assert.throws(() => verifiedSignature(prepared, prepared.toXDR(), host.publicKey()));
  const changed = build(NETWORK, '11');
  changed.sign(host);
  assert.throws(() => verifiedSignature(prepared, changed.toXDR(), host.publicKey()));
  const wrongNetwork = build(Networks.PUBLIC);
  wrongNetwork.sign(host);
  assert.throws(() => verifiedSignature(prepared, wrongNetwork.toXDR(), host.publicKey()));
});

test('does not release an unknown transaction until its deadline passes with complete RPC history', async () => {
  const tracked = { hash: 'b'.repeat(64), firstLedger: 100, maxTime: 1000, kind: 'settle' } as const;
  const getTransaction = async (oldestLedger: number, latestLedgerCloseTime: number) => ({
    status: rpc.Api.GetTransactionStatus.NOT_FOUND as const, txHash: tracked.hash,
    latestLedger: 200, oldestLedger, latestLedgerCloseTime, oldestLedgerCloseTime: 10,
  });
  assert.equal((await reconcile({ getTransaction: () => getTransaction(90, 1000) }, tracked)).status, 'pending');
  assert.equal((await reconcile({ getTransaction: () => getTransaction(101, 1001) }, tracked)).status, 'pending');
  assert.equal((await reconcile({ getTransaction: () => getTransaction(100, 1001) }, tracked)).status, 'not-included');
});
