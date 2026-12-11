import assert from 'node:assert/strict';
import test from 'node:test';
import { formListing, manualRoster, parseRoute, pendingKey, readPending } from '../src/state.ts';
import type { EventSnapshot } from '@paygether/checkout';

test('only numeric on-chain directory references are accepted from event links', () => {
  assert.deepEqual(parseRoute('?event=42'), { view: 'event', number: 42 });
  assert.deepEqual(parseRoute('?create=1'), { view: 'publish' });
  assert.deepEqual(parseRoute(''), { view: 'discover' });
  for (const invalid of ['0', '4294967296', '1e3', 'CAAAA', '-3']) assert.deepEqual(parseRoute(`?event=${invalid}`), { view: 'invalid' });
});

test('the publish form creates exact USDC terms and rejects invalid dates or modes', () => {
  const fields = new FormData();
  for (const [key, value] of Object.entries({ title: 'Printmaking ', description: 'Make a print.', venue: 'Studio', startsAt: '2026-12-13T20:00:00Z',
    closesAt: '2026-12-12T20:00:00Z', minimum: '2', capacity: '7', selection: 'Random', price: '3.0050010' })) fields.set(key, value);
  const now = Date.parse('2026-12-11T20:00:00Z') / 1000;
  assert.equal(formListing(fields, now).seatPrice, 30_050_010n);
  assert.equal(formListing(fields, now).title, 'Printmaking');
  fields.set('closesAt', 'not a date');
  assert.throws(() => formListing(fields, now), /closing time/);
  fields.set('selection', 'unknown');
  assert.throws(() => formListing(fields, now), /selected/);
});

test('manual review preserves ledger order and drops withdrawn picks', () => {
  const event = { reservations: ['first', 'second', 'third'] } as EventSnapshot;
  assert.deepEqual(manualRoster(event, new Set(['third', 'withdrawn', 'first'])), ['first', 'third']);
});

test('reload recovers an exact pending hash only for the same directory', () => {
  const id = 'directory';
  const entry = { hash: 'a'.repeat(64), firstLedger: 42, maxTime: 180, kind: 'reserve' };
  const store = new Map([[pendingKey(id), JSON.stringify(entry)]]);
  const storage = { getItem: (key: string) => store.get(key) ?? null };
  assert.deepEqual(readPending(storage, id), entry);
  assert.equal(readPending(storage, 'other-directory'), null);
  store.set(pendingKey(id), JSON.stringify({ ...entry, hash: 'changed' }));
  assert.equal(readPending(storage, id), null);
});
