import assert from 'node:assert/strict';
import test from 'node:test';
import { filterEvents, formListing, manualRoster, parseRoute, pendingKey, readPending } from '../src/state.ts';
import type { EventSnapshot } from '@paygether/checkout';

function listedEvent(number: number, startsAt: number, status: EventSnapshot['status'] = 'Open'): EventSnapshot {
  return {
    number, id: 'event-contract', status, funding: null, reservations: [], draw: [],
    terms: { organizer: 'organizer', cutoffLedger: 100, listing: {
      title: 'Café Cinema', venue: 'Terrace Hall', description: 'A silent film series.', startsAt,
      closesAt: startsAt - 3600, seatPrice: 100_000_000n, minimum: 2, capacity: 4, selection: 'FirstCome',
    } },
  };
}

test('only numeric on-chain directory references are accepted from event links', () => {
  assert.deepEqual(parseRoute('?event=42'), { view: 'event', number: 42 });
  assert.deepEqual(parseRoute('?create=1'), { view: 'publish' });
  assert.deepEqual(parseRoute(''), { view: 'discover' });
  for (const invalid of ['0', '4294967296', '1e3', 'CAAAA', '-3']) assert.deepEqual(parseRoute(`?event=${invalid}`), { view: 'invalid' });
});

test('event search combines title, venue and description keywords with reservation status', () => {
  const closed = listedEvent(3, 100, 'Expired');
  const open = listedEvent(2, 100);
  const other = listedEvent(1, 100);
  other.terms.listing.description = 'A comedy screening.';
  const events = [closed, open, other];
  const filters = { status: 'open', query: '  CAFE  terrace SILENT  ', dateRange: 'any' } as const;
  assert.deepEqual(filterEvents(events, filters), [open]);
  assert.deepEqual(filterEvents(events, { ...filters, status: 'all' }), [closed, open]);
  assert.deepEqual(filterEvents(events, { ...filters, query: 'cin' }), [open, other]);
  assert.deepEqual(filterEvents(events, { ...filters, query: ' \u00a0 ' }), [open, other]);
  assert.deepEqual(filterEvents(events, { ...filters, query: 'not a match' }), []);
});

test('event date ranges include their boundaries and preserve directory order', () => {
  const now = 1_800_000_000;
  const day = 86_400;
  const events = [
    listedEvent(6, now + 31 * day), listedEvent(5, now + 30 * day), listedEvent(4, now + 8 * day),
    listedEvent(3, now + 7 * day), listedEvent(2, now), listedEvent(1, now - 1, 'Expired'),
  ];
  const filters = { status: 'all', query: 'cafe' } as const;
  const numbers = (dateRange: 'any' | 'week' | 'month') => filterEvents(events, { ...filters, dateRange }, now).map(({ number }) => number);
  assert.deepEqual(numbers('any'), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(numbers('week'), [3, 2]);
  assert.deepEqual(numbers('month'), [5, 4, 3, 2]);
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
