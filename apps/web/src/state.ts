import { SELECTIONS, isHash, isNumber, parseUnits, validateListing } from '@paygether/checkout';
import type { EventSnapshot, Listing } from '@paygether/checkout';
import type { Pending } from '@paygether/checkout/transactions';

export type Route = { view: 'discover' | 'publish' | 'invalid' } | { view: 'event'; number: number };

export interface EventFilters {
  status: 'open' | 'all';
  query: string;
  dateRange: 'any' | 'week' | 'month';
}

const searchable = (text: string) => text.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').toLowerCase();

export function filterEvents(events: EventSnapshot[], filters: EventFilters, now = Date.now() / 1000): EventSnapshot[] {
  const words = searchable(filters.query).split(/\s+/u).filter(Boolean);
  const latest = now + (filters.dateRange === 'week' ? 7 : 30) * 86_400;
  return events.filter(({ status, terms: { listing } }) => {
    if (filters.status === 'open' && status !== 'Open') return false;
    if (filters.dateRange !== 'any' && (listing.startsAt < now || listing.startsAt > latest)) return false;
    if (!words.length) return true;
    const text = searchable(`${listing.title} ${listing.venue} ${listing.description}`);
    return words.every((word) => text.includes(word));
  });
}

export function parseRoute(query: string): Route {
  const params = new URLSearchParams(query);
  if (params.get('create') === '1') return { view: 'publish' };
  const number = params.get('event');
  if (number === null) return { view: 'discover' };
  if (!/^\d{1,10}$/.test(number) || !isNumber(Number(number))) return { view: 'invalid' };
  return { view: 'event', number: Number(number) };
}

export function formListing(fields: Pick<FormData, 'get'>, now: number): Listing {
  const text = (name: string) => String(fields.get(name) ?? '').trim();
  const selection = SELECTIONS.find((value) => value === text('selection'));
  if (!selection) throw new Error('Choose how tickets will be selected.');
  return validateListing({ title: text('title'), description: text('description'), venue: text('venue'),
    startsAt: new Date(text('startsAt')).getTime() / 1000, closesAt: new Date(text('closesAt')).getTime() / 1000,
    seatPrice: parseUnits(text('price')), minimum: Number(text('minimum')), capacity: Number(text('capacity')), selection }, now);
}

export function manualRoster(event: EventSnapshot, selected: Set<string>): string[] {
  return event.reservations.filter((address) => selected.has(address));
}

const kinds: Pending['kind'][] = ['publish', 'reserve', 'revoke', 'draw', 'cancel', 'settle'];
export const pendingKey = (directory: string) => `paygether:testnet:event-v1:pending:${directory}`;

export function readPending(storage: Pick<Storage, 'getItem'>, directory: string): Pending | null {
  try {
    const value = JSON.parse(storage.getItem(pendingKey(directory)) || 'null') as Pending | null;
    if (value && isHash(value.hash) && isNumber(value.firstLedger) && Number.isSafeInteger(value.maxTime)
      && value.maxTime > 0 && kinds.includes(value.kind)) return value;
  } catch {
    return null;
  }
  return null;
}
