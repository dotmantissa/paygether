import assert from 'node:assert/strict';
import test from 'node:test';
import { Account, Address, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ASSET_ID, NETWORK, SCALE, addressXdr, addressesXdr, decodeEvent, formatUnits, listingXdr, parseDeployment, parseUnits, validateListing } from '@paygether/checkout';
import type { Deployment, Listing } from '@paygether/checkout';
import { hashOf, reconcile, validatePrepared, verifiedSignature } from '@paygether/checkout/transactions';

const host = Keypair.random();
const attendees = Array.from({ length: 4 }, () => Keypair.random().publicKey());
const deployment: Deployment = { network: 'testnet', directory: StrKey.encodeContract(Buffer.alloc(32, 1)), wasmHash: 'f'.repeat(64) };
const reference = { number: 1, id: StrKey.encodeContract(Buffer.alloc(32, 2)) };
const listing: Listing = { title: 'Bookbinding', description: 'Sew your own notebook.', venue: 'Studio 2', startsAt: 3600,
  closesAt: 720, minimum: 2, capacity: 3, seatPrice: 10n * SCALE, selection: 'Manual' };
const terms = { organizer: host.publicKey(), asset: ASSET_ID, cutoff_ledger: 100, listing: scValToNative(listingXdr(listing)) as unknown };
const open = { terms, reservations: attendees, draw: [], status: ['Open'], funding: ['Unfunded'] };

test('validates the configured directory network, address and Wasm hash', () => {
  assert.deepEqual(parseDeployment(deployment), deployment);
  assert.throws(() => parseDeployment({ ...deployment, network: 'mainnet' }));
  assert.throws(() => parseDeployment({ ...deployment, directory: host.publicKey() }));
  assert.throws(() => parseDeployment({ ...deployment, wasmHash: 'bad' }));
});

test('decodes only the expected asset, bounds, funded roster and exact total', () => {
  const funding = { attendees: attendees.slice(0, 3), ledger: 90, total: 30n * SCALE };
  const state = { ...open, funding: ['Funded', funding], status: ['Funded'] };
  assert.deepEqual(decodeEvent(state, reference).terms, { organizer: terms.organizer, cutoffLedger: 100, listing });
  assert.throws(() => decodeEvent({ ...state, funding: ['Funded', { ...funding, total: 1n }] }, reference));
  assert.throws(() => decodeEvent({ ...state, funding: ['Funded', { ...funding, ledger: 100 }] }, reference));
  assert.throws(() => decodeEvent({ ...state, funding: ['Funded', { ...funding, attendees: [attendees[0], attendees[0], attendees[2]] }] }, reference));
  assert.throws(() => decodeEvent({ ...state, terms: { ...terms, asset: reference.id } }, reference));
  assert.throws(() => decodeEvent({ ...state, status: ['Open'] }, reference));
});

test('requires exact decimal amounts and contract-compatible listing terms', () => {
  assert.equal(parseUnits('1.9000001'), 19_000_001n);
  assert.equal(formatUnits(19_000_001n), '1.9000001');
  for (const invalid of ['0', '1e2', '1.00000001', '-1', '999999999999']) assert.throws(() => parseUnits(invalid));
  assert.throws(() => validateListing({ ...listing, minimum: 4 }, 0));
  assert.throws(() => validateListing({ ...listing, title: 'é'.repeat(50) }, 0));
  assert.throws(() => validateListing({ ...listing, closesAt: 20 }, 0));
});

function invocation(contract: string, method: string, args: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({ subInvocations, function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: method, args }),
  ) });
}

function transaction(source: string, target: string, method: string, args: xdr.ScVal[], children: xdr.SorobanAuthorizedInvocation[] = []) {
  return new TransactionBuilder(new Account(source, '42'), { fee: '100', networkPassphrase: NETWORK }).setTimeout(0)
    .addOperation(Operation.invokeContractFunction({ contract: target, function: method, args, auth: [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(target, method, args, children),
    })] })).build();
}

test('reservation review rejects changed spender, fee amount, or extra authorization', () => {
  const event = decodeEvent(open, reference);
  const attendee = attendees[0];
  const action = { kind: 'reserve', attendee } as const;
  const build = (price: bigint, spender: string, duplicate = false) => {
    const approval = invocation(ASSET_ID, 'approve', [addressXdr(attendee), addressXdr(spender), nativeToScVal(price, { type: 'i128' }), xdr.ScVal.scvU32(99)]);
    return transaction(attendee, reference.id, 'reserve', [addressXdr(attendee)], duplicate ? [approval, approval] : [approval]);
  };
  validatePrepared(build(listing.seatPrice, reference.id), deployment, event, action);
  assert.throws(() => validatePrepared(build(listing.seatPrice, deployment.directory), deployment, event, action));
  assert.throws(() => validatePrepared(build(listing.seatPrice + 1n, reference.id), deployment, event, action));
  assert.throws(() => validatePrepared(build(listing.seatPrice, reference.id, true), deployment, event, action));
});

test('publication and settlement bind the complete listing and ordered rosters', () => {
  const organizer = host.publicKey();
  const publish = transaction(organizer, deployment.directory, 'publish', [addressXdr(organizer), listingXdr(listing)]);
  validatePrepared(publish, deployment, null, { kind: 'publish', organizer, listing });
  assert.throws(() => validatePrepared(publish, deployment, null, { kind: 'publish', organizer, listing: { ...listing, capacity: 4 } }));
  const event = decodeEvent(open, reference);
  const roster = attendees.slice(0, 2);
  const settle = transaction(organizer, reference.id, 'settle', [addressesXdr(roster)]);
  validatePrepared(settle, deployment, event, { kind: 'settle', attendees: roster });
  assert.throws(() => validatePrepared(settle, deployment, event, { kind: 'settle', attendees: [...roster].reverse() }));
});

test('accepts only the reviewed Testnet body signed by the required account', () => {
  const build = (networkPassphrase = NETWORK, sequence = '10') => new TransactionBuilder(new Account(host.publicKey(), sequence), {
    fee: '100', networkPassphrase,
  }).addOperation(Operation.manageData({ name: 'test', value: null })).setTimeout(0).build();
  const prepared = build();
  const valid = build();
  valid.sign(host);
  assert.equal(hashOf(verifiedSignature(prepared, valid.toXDR(), host.publicKey())), hashOf(prepared));
  assert.throws(() => verifiedSignature(prepared, valid.toXDR(), attendees[0]));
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
