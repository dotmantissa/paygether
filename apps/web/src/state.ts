import { isHash } from '@paygether/checkout';
import type { Checkout, Trustline } from '@paygether/checkout';
import type { Pending } from '@paygether/checkout/transactions';

export interface Availability {
  trustlines: Map<string, Trustline>;
  allowances: Map<string, bigint>;
}

export function seatState(checkout: Checkout, attendee: string, availability: Availability | null) {
  const approved = checkout.approved.includes(attendee);
  if (checkout.status === 'Funded') {
    return { approved: false, eligible: false, label: checkout.funding?.attendees.includes(attendee) ? 'Funded seat' : 'Not selected' };
  }
  if (checkout.status === 'Expired') return { approved: false, eligible: false, label: 'Expired, no seat charge' };
  if (!availability) return { approved, eligible: false, label: 'Availability not checked' };
  const trustline = availability.trustlines.get(attendee);
  if (!trustline?.authorized) return { approved, eligible: false, label: 'Missing or unauthorized USDC trustline' };
  if (!approved) return { approved, eligible: false, label: 'Awaiting approval' };
  const eligible = trustline.spendable >= checkout.terms.seatPrice
    && (availability.allowances.get(attendee) ?? 0n) >= checkout.terms.seatPrice;
  return { approved, eligible, label: eligible ? 'Approved, not booked' : 'Needs funds or a valid allowance' };
}

export const pendingKey = (id: string) => `paygether:testnet:pending:${id}`;

function isPending(value: unknown): value is Pending {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Pending>;
  return isHash(candidate.hash)
    && typeof candidate.firstLedger === 'number' && Number.isSafeInteger(candidate.firstLedger) && candidate.firstLedger > 0
    && typeof candidate.maxTime === 'number' && Number.isSafeInteger(candidate.maxTime) && candidate.maxTime > 0
    && (candidate.kind === 'approve' || candidate.kind === 'revoke' || candidate.kind === 'settle');
}

export function readPending(storage: Pick<Storage, 'getItem'>, id: string): Pending | null {
  const saved = storage.getItem(pendingKey(id));
  if (saved === null) return null;
  const value: unknown = JSON.parse(saved);
  if (!isPending(value)) throw new Error('Saved transaction status is invalid. Verify earlier transactions before signing again.');
  return value;
}
