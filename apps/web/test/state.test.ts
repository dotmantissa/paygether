import assert from 'node:assert/strict';
import test from 'node:test';
import { pendingKey, readPending, seatState } from '../src/state.ts';
import type { Checkout } from '@paygether/checkout';

const attendee = 'attendee';
const checkout: Checkout = {
  terms: { host: 'host', asset: 'asset', cutoffLedger: 100, invitees: [attendee], seatPrice: 10n },
  status: 'Open', funding: null, approved: [attendee], latestLedger: 50,
};

test('does not confuse approval with a funded or currently payable seat', () => {
  const allowance = new Map([[attendee, 10n]]);
  const trustlines = new Map([[attendee, { authorized: true, balance: 15n, spendable: 9n, receivable: 100n }]]);
  const availability = { allowances: allowance, trustlines };
  assert.equal(seatState(checkout, attendee, availability).label, 'Needs funds or a valid allowance');
  trustlines.set(attendee, { ...trustlines.get(attendee)!, spendable: 10n });
  assert.deepEqual(seatState(checkout, attendee, availability), { approved: true, eligible: true, label: 'Approved, not booked' });
  allowance.set(attendee, 0n);
  assert.equal(seatState(checkout, attendee, availability).eligible, false);
  trustlines.clear();
  assert.equal(seatState(checkout, attendee, availability).label, 'Missing or unauthorized USDC trustline');
  assert.equal(seatState({ ...checkout, status: 'Expired' }, attendee, null).label, 'Expired, no seat charge');
  assert.equal(seatState({ ...checkout, status: 'Funded', funding: { attendees: [attendee], ledger: 52, total: 30n } }, attendee, null).label, 'Funded seat');
});

test('reload recovers the pending hash and rejects malformed saved status', () => {
  const id = 'checkout';
  const entry = { hash: 'a'.repeat(64), firstLedger: 42, maxTime: 180, kind: 'approve' };
  const store = new Map([[pendingKey(id), JSON.stringify(entry)]]);
  const storage = { getItem: (key: string) => store.get(key) ?? null };
  assert.deepEqual(readPending(storage, id), entry);
  assert.equal(readPending(storage, 'other-checkout'), null);
  store.set(pendingKey(id), JSON.stringify({ ...entry, hash: 'changed' }));
  assert.throws(() => readPending(storage, id), /invalid/);
});
