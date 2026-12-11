import { MAX_CAPACITY, MAX_RESERVATIONS, formatUnits } from '@paygether/checkout';
import type { EventSnapshot, Selection, Trustline } from '@paygether/checkout';
import type { Action, Prepared } from '@paygether/checkout/transactions';
import type { Wallet } from './wallet.ts';

const paths = {
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  back: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
  location: '<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  link: '<path d="M10 13a4 4 0 0 0 5.7.2l3-3a4 4 0 0 0-5.7-5.7l-1.7 1.7m2 4.8a4 4 0 0 0-5.7-.2l-3 3a4 4 0 0 0 5.7 5.7l1.7-1.7"/>',
  chair: '<rect x="6" y="3" width="12" height="10" rx="2"/><path d="M4 14h16v3H4zm2 3v4m12-4v4"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.5 6.8M20 5v6h-6"/>',
};
export const icon = (name: keyof typeof paths) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]);
export const eventLink = (number: number) => `?event=${number}`;
export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-5)}`;
export const amount = (units: bigint) => `${formatUnits(units)} test USDC`;
export const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const address = (value: string) => `<code class="address">${escape(value)}</code>`;

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
const month = new Intl.DateTimeFormat(undefined, { month: 'short' });
const day = new Intl.DateTimeFormat(undefined, { day: 'numeric' });
export const date = (seconds: number) => dateTime.format(seconds * 1000);

const labels: Record<EventSnapshot['status'], string> = {
  Open: 'Taking reservations', Drawn: 'Draw complete', Funded: 'Confirmed', Expired: 'Closed', Cancelled: 'Cancelled',
};
export const methods: Record<Selection, { name: string; detail: string }> = {
  FirstCome: { name: 'First come, first served', detail: 'Eligible reservations are selected in ledger confirmation order, up to capacity.' },
  Random: { name: 'Random draw', detail: 'The organizer closes the pool and records one on-chain draw. Withdrawals go to the next eligible wallet in that order.' },
  Manual: { name: 'Organizer selection', detail: 'The organizer selects which reserved wallets to charge, between the minimum and capacity.' },
};

const status = (event: EventSnapshot) => `<span class="status" data-status="${event.status}">${labels[event.status]}</span>`;
const active = (event: EventSnapshot) => event.status === 'Open' || event.status === 'Drawn';
const actionButton = (action: string, label: string, variant = 'primary') => `<button class="button ${variant}" type="button" data-action="${action}">${label}</button>`;

export function eventRow(event: EventSnapshot): string {
  const listing = event.terms.listing;
  return `<li><a class="event-row" href="${eventLink(event.number)}">
    <span class="date-tile"><span>${month.format(listing.startsAt * 1000)}</span><strong>${day.format(listing.startsAt * 1000)}</strong></span>
    <span class="row-copy"><strong>${escape(listing.title)}</strong><span>${escape(listing.venue)} · ${methods[listing.selection].name}</span></span>
    <span class="row-terms">${status(event)}<span>${amount(listing.seatPrice)} / seat</span></span>
    <span class="row-arrow">${icon('arrow')}</span>
  </a></li>`;
}

export function publishView(): string {
  return `<section class="page-heading"><a class="back" href="./#events">${icon('back')} All events</a><h1>List an event</h1>
    <p>Tell people what they’re joining, how many seats you need, and how you’ll select the group.</p></section>
    <div class="detail-layout publish-layout">
      <form id="publish-form" class="panel publish-form">
        <h2>Event details</h2>
        <label>Event name<input name="title" required maxlength="96" placeholder="e.g. Saturday printmaking"></label>
        <label>Location or online venue<input name="venue" required maxlength="128" placeholder="Studio name, city, or online"></label>
        <label>Description<textarea name="description" required maxlength="600" rows="4" placeholder="What will attendees do? What should they bring?"></textarea></label>
        <div class="fields two">
          <label>Event starts<input name="startsAt" type="datetime-local" required></label>
          <label>Reservations close<input name="closesAt" type="datetime-local" required></label>
        </div>
        <small>Times use your local timezone. Reservations must close within 7 days and no later than the event start.</small>
        <div class="form-divider"></div>
        <h2>Seats and payments</h2>
        <div class="fields three">
          <label>Price per seat <span class="input-unit"><input name="price" required inputmode="decimal" placeholder="15.00" maxlength="20"><span>USDC</span></span></label>
          <label>Minimum seats<input name="minimum" type="number" required min="1" max="${MAX_CAPACITY}" value="2"></label>
          <label>Capacity<input name="capacity" type="number" required min="1" max="${MAX_CAPACITY}" value="6"></label>
        </div>
        <fieldset><legend>How will seats be selected?</legend>
          ${Object.entries(methods).map(([method, copy]) => `<label class="choice"><input type="radio" name="selection" value="${method}" ${method === 'FirstCome' ? 'checked' : ''}><span><strong>${copy.name}</strong><small>${copy.detail}</small></span></label>`).join('')}
        </fieldset>
        <p id="publish-error" class="field-error" role="alert" hidden></p>
        <button class="button primary" type="submit">Review listing ${icon('arrow')}</button>
      </form>
      <aside class="quote-panel"><span class="mark">${icon('chair')}</span><h2>Set the minimum you need.</h2><p>No one is charged when they reserve. When you have enough eligible reservations, sign one transaction to confirm the group and collect payment.</p>
      <dl class="facts"><div><dt>Settlement</dt><dd>All selected payments or none</dd></div><div><dt>Network</dt><dd>Stellar Testnet</dd></div><div><dt>Recipient</dt><dd>Your connected wallet</dd></div></dl>
      <p class="small">Event details and wallet addresses are public and on-chain. Listing terms cannot be edited after publication; you may cancel before settlement.</p></aside>
    </div>`;
}

export interface Availability {
  line: Trustline | undefined;
  allowance: bigint | null;
}

function attendeePanel(event: EventSnapshot, wallet: Wallet | null, availability: Availability | null): string {
  const { terms, reservations, funding } = event;
  const listing = terms.listing;
  const isReserved = wallet && reservations.includes(wallet.address);
  const paid = wallet && funding?.attendees.includes(wallet.address);
  if (paid) return '<div class="action-state"><strong>Your seat is confirmed.</strong><p>Your payment is included in the settlement below.</p></div>';
  if (isReserved) {
    const text = !active(event) ? 'You were not charged. You can remove your remaining reservation.'
      : availability?.allowance !== null && availability && availability.allowance < listing.seatPrice
        ? 'Your USDC approval is no longer sufficient. Withdraw your reservation before reserving again.'
        : 'No payment has been taken. Your seat is confirmed only if you are selected and the group settles.';
    return `<div class="action-state"><strong>${active(event) ? 'Reservation recorded' : 'No charge for this wallet'}</strong><p>${text}</p></div>
      ${wallet.testnet ? actionButton('revoke', 'Withdraw reservation', 'outline') : '<p>Switch Varial to Stellar Testnet to withdraw.</p>'}`;
  }
  if (event.status !== 'Open') return `<p>${event.status === 'Drawn' ? 'The organizer has closed the reservation pool for the draw.' : 'This event is no longer taking reservations.'}</p>`;
  if (reservations.length >= MAX_RESERVATIONS) return '<p>The reservation pool is full. Check back if someone withdraws.</p>';
  if (!wallet) return actionButton('connect', 'Connect wallet to reserve');
  if (!wallet.testnet) return '<p>Switch Varial to Stellar Testnet to reserve a seat.</p>';
  if (availability && !availability.line?.authorized) return '<p>Add the Circle Testnet USDC asset in Varial and make sure its trustline is authorized before reserving.</p>';
  if (availability?.line && availability.line.spendable < listing.seatPrice) return `<p>Your wallet needs at least ${amount(listing.seatPrice)} available to reserve.</p>`;
  return actionButton('reserve', 'Reserve a seat');
}

function organizerPanel(event: EventSnapshot, selected: Set<string>, wallet: Wallet, availability: Availability | null): string {
  const { terms, reservations } = event;
  const { listing } = terms;
  if (!active(event)) return '';
  const count = selected.size;
  let control: string;
  if (!wallet.testnet) control = '<p>Switch Varial to Stellar Testnet to manage this event.</p>';
  else if (reservations.length < listing.minimum) control = '<p>Share the event link. Review and settlement unlock when the minimum is reached.</p>';
  else if (listing.selection === 'Random' && event.status === 'Open') {
    control = `<p>Running the draw freezes new reservations. It records the order but does not charge anyone.</p>${actionButton('draw', 'Review and run draw')}`;
  } else if (availability && !availability.line?.authorized) {
    control = '<p>The organizer wallet needs an authorized Circle Testnet USDC trustline to receive payments.</p>';
  } else if (listing.selection === 'Manual') {
    control = `<p>Choose ${listing.minimum} to ${listing.capacity} reserved wallets. Settlement checks the exact roster and available funds.</p>
      <div class="row-actions">${actionButton('select-all', 'Select up to capacity', 'outline')}${actionButton('clear', 'Clear selection', 'text-button')}</div>
      <fieldset class="roster"><legend>Reserved wallets</legend>
        ${reservations.map((walletAddress, index) => `<label class="choice roster-choice"><input type="checkbox" data-reservation="${walletAddress}" ${selected.has(walletAddress) ? 'checked' : ''}><span><strong>${address(walletAddress)}</strong><small>Reservation ${index + 1}</small></span></label>`).join('')}
      </fieldset>
      <p class="small" id="selected-count" aria-live="polite">${count} selected</p>
      <button class="button primary" type="button" data-action="settle" id="settle" ${count < listing.minimum || count > listing.capacity ? 'disabled' : ''}>Review settlement</button>`;
  } else {
    control = `<p>${event.status === 'Drawn' ? 'The draw is recorded. Review the eligible seats in draw order.' : 'Review the eligible seats in the order their reservations were confirmed.'}</p>${actionButton('settle', 'Review settlement')}`;
  }
  return `<section class="panel organizer"><h2>Organizer controls</h2>${control}
    ${wallet.testnet ? `<div class="cancel">${actionButton('cancel', 'Cancel event', 'text-button')}</div>` : ''}</section>`;
}

export function eventDetail(event: EventSnapshot, wallet: Wallet | null, availability: Availability | null, selected: Set<string>): string {
  const { terms, reservations, funding } = event;
  const { listing } = terms;
  const isOrganizer = wallet?.address === terms.organizer;
  const enough = reservations.length >= listing.minimum;
  const progressLabel = funding ? 'Confirmed seats' : 'Reservations recorded';
  const count = funding?.attendees.length ?? reservations.length;
  return `<section class="page-heading event-heading"><a class="back" href="./#events">${icon('back')} All events</a>
    <div class="event-title">${status(event)}<h1>${escape(listing.title)}</h1></div>
    <div class="event-meta"><span>${icon('calendar')} ${escape(date(listing.startsAt))}</span><span>${icon('location')} ${escape(listing.venue)}</span></div>
    <div class="row-actions">${actionButton('share', `${icon('link')} Copy event link`, 'outline')}${actionButton('refresh', `${icon('refresh')} Refresh`, 'text-button')}</div>
    </section>
    <div class="detail-layout">
      <aside class="panel booking">
        <p class="price"><strong>${formatUnits(listing.seatPrice)}</strong> <span>test USDC / seat</span></p>
        <div class="progress-copy"><span>${progressLabel}</span><strong>${count} / ${funding ? listing.capacity : listing.minimum}</strong></div>
        <progress value="${Math.min(count, funding ? listing.capacity : listing.minimum)}" max="${funding ? listing.capacity : listing.minimum}" aria-label="${progressLabel}"></progress>
        <p class="small">${funding ? `${funding.attendees.length} seats paid` : enough ? 'Minimum reached in recorded reservations' : `${listing.minimum - count} more to reach the minimum`} · ${listing.capacity} seats available to confirm</p>
        <dl class="facts"><div><dt>Reservations close</dt><dd>${escape(date(listing.closesAt))}</dd></div><div><dt>Payment</dt><dd>Only selected seats are charged</dd></div></dl>
        ${isOrganizer ? '<p class="small">You’re viewing this as the organizer.</p>' : attendeePanel(event, wallet, availability)}
        <p class="small booking-note">A reservation authorizes one payment. It neither holds funds nor guarantees a seat. Network fees are separate.</p>
      </aside>
      <div class="detail-main">
        <section class="panel"><h2>About this event</h2><p class="description">${escape(listing.description)}</p>
          <div class="method"><h3>${methods[listing.selection].name}</h3><p>${methods[listing.selection].detail}</p></div>
          <p class="small">Organized by ${address(terms.organizer)}</p>
        </section>
        ${isOrganizer ? organizerPanel(event, selected, wallet, availability) : ''}
        ${event.draw.length ? `<details class="panel"><summary>Draw order · ${event.draw.length} wallets</summary><ol class="address-list">${event.draw.map((walletAddress) => `<li>${address(walletAddress)}${reservations.includes(walletAddress) ? '' : ' <small>Withdrawn</small>'}</li>`).join('')}</ol><p class="small">The ledger-generated draw is not cryptographically unbiased against validators.</p></details>` : ''}
        ${funding ? `<section class="panel" id="receipt"><h2>Settlement receipt</h2><p><strong>${amount(funding.total)}</strong> paid to the organizer in ledger ${funding.ledger.toLocaleString()}.</p><ol class="address-list">${funding.attendees.map((walletAddress) => `<li>${address(walletAddress)}</li>`).join('')}</ol><p id="receipt-link" class="small" role="status">Verifying the USDC transfers…</p></section>` : ''}
      </div>
    </div>`;
}

export function reviewView(action: Action, prepared: Prepared, event: EventSnapshot | null): string {
  const details: [string, string][] = [];
  let copy: string;
  if (action.kind === 'publish') {
    const { listing } = action;
    copy = 'This publishes a public event with immutable terms. No seat payments are collected now.';
    details.push(['Title', escape(listing.title)], ['Venue', escape(listing.venue)], ['Description', escape(listing.description)],
      ['Starts', escape(date(listing.startsAt))], ['Closes', escape(date(listing.closesAt))], ['Seat price', amount(listing.seatPrice)],
      ['Seats', `${listing.minimum} minimum / ${listing.capacity} capacity`], ['Selection', methods[listing.selection].name], ['Recipient', address(action.organizer)]);
  } else if (event) {
    const { terms } = event;
    details.push(['Event', escape(terms.listing.title)], ['Event contract', address(event.id)]);
    switch (action.kind) {
      case 'reserve':
        copy = 'Allow this event contract to charge you once if your seat is selected. No USDC moves now.';
        details.push(['Approval', amount(terms.listing.seatPrice)], ['Organizer', address(terms.organizer)],
          ['Booking deadline', escape(date(terms.listing.closesAt))], ['Last allowance ledger', String(terms.cutoffLedger - 1)]);
        break;
      case 'revoke': copy = 'Remove this reservation and clear its USDC allowance.'; break;
      case 'draw': copy = 'Close the pool and record one draw order. New reservations and rerolls are blocked; this does not charge anyone.'; break;
      case 'cancel': copy = 'Cancel this event permanently. No reserved wallets will be charged.'; break;
      case 'settle':
        copy = 'Confirm these seats and charge each exact fee. If any charge fails, none of the USDC moves.';
        details.push(['Recipient', address(terms.organizer)], ['Per seat', amount(terms.listing.seatPrice)],
          ['Total', amount(terms.listing.seatPrice * BigInt(action.attendees.length))],
          ['Selected wallets', `<ol class="address-list">${action.attendees.map((walletAddress) => `<li>${address(walletAddress)}</li>`).join('')}</ol>`]);
        break;
    }
  } else {
    throw new Error('The reviewed event could not be loaded.');
  }
  details.push(['Maximum network fee', `${formatUnits(BigInt(prepared.transaction.fee))} test XLM`]);
  return `<p>${copy}</p><dl class="facts review-facts">${details.map(([key, value]) => `<div><dt>${key}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}
