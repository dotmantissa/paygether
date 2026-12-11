import '@fontsource-variable/dm-sans';
import '@fontsource-variable/fraunces';
import '@fontsource-variable/fraunces/wght-italic.css';
import './style.css';

import { rpc } from '@stellar/stellar-sdk';
import { RPC_URL, lookupEvent, parseDeployment, previewRoster, readAllowance, readEvent, readPage, readTrustlines, verifyDeployment } from '@paygether/checkout';
import type { EventSnapshot } from '@paygether/checkout';
import { findReceipt, publishedEvent } from '@paygether/checkout/receipt';
import { SubmissionError, hashOf, prepareAction, reconcile, sendOnce } from '@paygether/checkout/transactions';
import type { Action, Pending, Prepared } from '@paygether/checkout/transactions';
import { formListing, manualRoster, parseRoute, pendingKey, readPending } from './state.ts';
import { connectWallet, readWallet, signWithWallet } from './wallet.ts';
import type { Wallet } from './wallet.ts';
import { escape, eventDetail, eventLink, eventRow, explorer, icon, publishView, reviewView, short } from './views.ts';
import type { Availability } from './views.ts';

declare const __PAYGETHER_DEPLOYMENT__: unknown;

const element = <Node extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as Node;
const main = element('main');
const dialog = element<HTMLDialogElement>('review');
const sign = element<HTMLButtonElement>('sign');
const walletButton = element<HTMLButtonElement>('wallet');
const deployment = parseDeployment(__PAYGETHER_DEPLOYMENT__);
const server = new rpc.Server(import.meta.env.VITE_STELLAR_RPC_URL || RPC_URL, { timeout: 15_000 });
const route = parseRoute(location.search);
const message = (error: unknown) => error instanceof Error ? error.message.split('\n')[0] : 'Unexpected error. Try again.';

let wallet: Wallet | null = null;
let event: EventSnapshot | null = null;
let availability: Availability | null = null;
let review: { action: Action; prepared: Prepared } | null = null;
let verified: Promise<void> | null = null;
let pending = readPending(localStorage, deployment.directory);
let polling = false;
let busy = false;
let detailRevision = 0;
let boardFilter = 'open';
let boardCursor = 0;
let boardErrors = 0;
let boardEvents: EventSnapshot[] = [];
let boardLoading = false;
let receiptLinks = new Map<string, Promise<string>>();
const selected = new Set<string>();

function checkNetwork() {
  verified ??= verifyDeployment(server, deployment).catch((error: unknown) => {
    verified = null;
    throw error;
  });
  return verified;
}

function notice(text: string, error = false) {
  const node = element('notice');
  node.textContent = text;
  node.hidden = !text;
  node.classList.toggle('error', error);
  if (error && !dialog.open) node.scrollIntoView({ block: 'nearest' });
}

function walletLabel() {
  walletButton.textContent = wallet ? short(wallet.address) : 'Connect wallet';
  walletButton.title = wallet ? `${wallet.address}${wallet.testnet ? '' : ' · Switch to Testnet'}` : 'Connect a Varial wallet';
  walletButton.setAttribute('aria-label', wallet ? `Check Varial wallet ${short(wallet.address)}` : 'Connect wallet');
}

async function connect() {
  if (walletButton.disabled) return wallet;
  walletButton.disabled = true;
  try {
    wallet = await connectWallet();
    walletLabel();
    if (!wallet.testnet) notice('Switch Varial to Stellar Testnet, then check your wallet again.', true);
    else notice('');
    if (event) await loadDetail(false);
    return wallet;
  } finally {
    walletButton.disabled = false;
  }
}

function boardView() {
  const list = element('event-list');
  const more = element<HTMLButtonElement>('more');
  const visible = boardEvents.filter((entry) => boardFilter === 'all' || entry.status === 'Open');
  const unavailable = boardErrors > 0 ? `<p class="small">${boardErrors} listing${boardErrors === 1 ? ' could' : 's could'} not be loaded. <button type="button" class="inline" data-action="reload-board">Try again</button>.</p>` : '';
  list.innerHTML = visible.length ? `<ul class="event-list">${visible.map(eventRow).join('')}</ul>${unavailable}` : `
    <div class="empty"><span class="mark">${icon('chair')}</span><div><h3>${boardEvents.length ? 'No open reservations on this page.' : 'The next room is yours to fill.'}</h3>
    <p>${boardEvents.length ? 'See all events or load older listings if available.' : 'No events are listed yet. Publish the first workshop and share its link.'}</p></div>
    ${boardEvents.length ? '' : '<a class="button outline" href="?create=1">List an event</a>'}</div>${unavailable}`;
  more.hidden = boardCursor <= 1;
  more.disabled = boardLoading;
}

async function loadBoard(reset = false) {
  if (boardLoading) return;
  boardLoading = true;
  if (reset) { boardCursor = 0; boardEvents = []; boardErrors = 0; }
  const list = element('event-list');
  const more = element<HTMLButtonElement>('more');
  list.setAttribute('aria-busy', 'true');
  more.disabled = true;
  try {
    await checkNetwork();
    const refs = await readPage(server, deployment, boardCursor);
    const result = await Promise.allSettled(refs.map((ref) => readEvent(server, ref)));
    result.forEach((entry) => { if (entry.status === 'fulfilled') boardEvents.push(entry.value); else boardErrors++; });
    boardCursor = refs.at(-1)?.number ?? 0;
    boardView();
  } catch (error) {
    if (boardEvents.length) notice(message(error), true);
    else list.innerHTML = `<div class="empty"><div><h3>Couldn’t read the event board.</h3><p>${escape(message(error))}</p></div><button class="button outline" type="button" data-action="reload-board">Retry</button></div>`;
  } finally {
    list.setAttribute('aria-busy', 'false');
    boardLoading = false;
    more.disabled = false;
  }
}

function renderDetail() {
  if (!event) return;
  const snapshot = event;
  main.innerHTML = eventDetail(snapshot, wallet, availability, selected);
  document.title = `${snapshot.terms.listing.title} — PayGETHER`;
  if (!snapshot.funding) return;
  let receipt = receiptLinks.get(snapshot.id);
  if (!receipt) {
    receipt = findReceipt(server, snapshot).then(({ hash }) => hash).catch((error: unknown) => {
      receiptLinks.delete(snapshot.id);
      throw error;
    });
    receiptLinks.set(snapshot.id, receipt);
  }
  const link = element('receipt-link');
  receipt.then((hash) => { link.innerHTML = `<a href="${explorer(hash)}" target="_blank" rel="noreferrer">View verified Testnet transaction ${icon('arrow')}</a>`; }, () => {
    link.textContent = 'The on-chain funding record is available above. The RPC could not verify the transaction receipt.';
  });
}

async function loadDetail(refresh = true) {
  if (route.view !== 'event') return;
  const revision = ++detailRevision;
  try {
    await checkNetwork();
    const ref = event ?? await lookupEvent(server, deployment, route.number);
    if (!ref) throw new Error('This event is not registered in the current Testnet directory.');
    const snapshot = refresh || !event ? await readEvent(server, ref) : event;
    const current = wallet;
    const booking = current?.testnet ? await Promise.all([
      readTrustlines(server, [current.address]),
      snapshot.reservations.includes(current.address) && !snapshot.funding?.attendees.includes(current.address)
        ? readAllowance(server, snapshot, current.address) : Promise.resolve(null),
    ]).then(([lines, allowance]) => ({ line: lines.get(current.address), allowance }), () => null) : null;
    if (revision !== detailRevision) return;
    event = snapshot;
    availability = booking;
    for (const address of selected) if (!snapshot.reservations.includes(address)) selected.delete(address);
    renderDetail();
  } catch (error) {
    if (revision !== detailRevision) return;
    if (event) notice(message(error), true);
    else main.innerHTML = `<section class="page-heading"><a class="back" href="./#events">${icon('back')} All events</a>
      <h1>Event unavailable</h1><p>${escape(message(error))}</p><button class="button outline" type="button" data-action="refresh">Try again</button></section>`;
  }
}

function showPending() {
  const node = element('pending');
  node.hidden = !pending;
  if (pending) node.innerHTML = `<div><strong>Waiting for Testnet</strong><p>Check this transaction before signing another. <a href="${explorer(pending.hash)}" target="_blank" rel="noreferrer">View hash</a></p></div><button class="button outline compact" id="check-pending" type="button">Check status</button>`;
}

function clearPending() {
  pending = null;
  localStorage.removeItem(pendingKey(deployment.directory));
  showPending();
}

async function pollPending() {
  if (!pending || polling) return;
  const current = pending;
  polling = true;
  try {
    await checkNetwork();
    for (let attempt = 0; attempt < 24; attempt++) {
      if (pending?.hash !== current.hash) return;
      const outcome = await reconcile(server, current);
      if (outcome.status === 'pending') {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      clearPending();
      if (outcome.status === 'confirmed') {
        if (current.kind === 'publish') {
          const result = publishedEvent(outcome.receipt, deployment);
          location.assign(eventLink(result.number));
          return;
        }
        const confirmed: Record<Exclude<Action['kind'], 'publish'>, string> = {
          reserve: 'Reservation recorded. No USDC was charged.', revoke: 'Reservation withdrawn.',
          draw: 'Draw order recorded. No USDC was charged.', cancel: 'Event cancelled. No USDC was charged.', settle: 'Settlement confirmed.',
        };
        notice(confirmed[current.kind]);
      } else {
        notice(outcome.status === 'failed' ? 'Testnet rejected the transaction. No seat payments moved.' : 'The transaction expired without confirmation.', true);
      }
      if (route.view === 'event') await loadDetail();
      if (route.view === 'discover') await loadBoard(true);
      return;
    }
  } catch (error) {
    notice(message(error), true);
  } finally {
    polling = false;
  }
}

async function preview(action: Action, snapshot: EventSnapshot | null) {
  pending = readPending(localStorage, deployment.directory) ?? pending;
  if (pending) throw new Error('Check the pending transaction before preparing another.');
  const live = await readWallet();
  if (!live.testnet) throw new Error('Switch Varial to Stellar Testnet before preparing a transaction.');
  if (live.address !== wallet?.address) throw new Error('The active wallet changed. Reconnect and try again.');
  await checkNetwork();
  const prepared = await prepareAction(server, deployment, snapshot, action);
  if (prepared.transaction.source !== live.address) throw new Error('This action belongs to a different wallet.');
  review = { action, prepared };
  element('review-details').innerHTML = `${reviewView(action, prepared, snapshot)}<p id="review-error" class="field-error" role="alert" hidden></p>`;
  dialog.showModal();
}

async function signReviewed() {
  const current = review;
  if (!current || busy || sign.disabled) return;
  sign.disabled = true;
  const back = dialog.querySelector('form button') as HTMLButtonElement;
  const errorNode = element('review-error');
  back.disabled = true;
  errorNode.hidden = true;
  try {
    if (pending || readPending(localStorage, deployment.directory)) throw new Error('Another transaction is already pending.');
    if (Number((await server.getLatestLedger()).closeTime) >= current.prepared.maxTime) throw new Error('This review expired. Go back and prepare it again.');
    const signed = await signWithWallet(current.prepared.transaction);
    if (readPending(localStorage, deployment.directory)) throw new Error('Another transaction is already pending. Nothing was submitted.');
    const record: Pending = { hash: hashOf(signed), firstLedger: current.prepared.latestLedger, maxTime: current.prepared.maxTime, kind: current.action.kind };
    localStorage.setItem(pendingKey(deployment.directory), JSON.stringify(record));
    pending = record;
    showPending();
    dialog.close();
    notice('');
    try {
      await sendOnce(server, signed);
    } catch (error) {
      if (error instanceof SubmissionError) {
        clearPending();
        notice(message(error), true);
        return;
      }
      notice('The submission response was interrupted. Checking the original hash.', true);
    }
    void pollPending();
  } catch (error) {
    errorNode.textContent = message(error);
    errorNode.hidden = false;
  } finally {
    sign.disabled = false;
    back.disabled = false;
  }
}

async function serialize(button: HTMLButtonElement, next: () => Promise<void>, errorHandler = (text: string) => notice(text, true)) {
  if (busy) return;
  busy = true;
  button.disabled = true;
  try { await next(); } catch (error) { errorHandler(message(error)); }
  finally { button.disabled = false; busy = false; }
}

walletButton.addEventListener('click', () => void connect().catch((error: unknown) => notice(message(error), true)));
sign.addEventListener('click', () => void signReviewed());
dialog.addEventListener('cancel', (cancel) => { if (sign.disabled) cancel.preventDefault(); });
dialog.addEventListener('close', () => { review = null; });
element('pending').addEventListener('click', (click) => {
  if ((click.target as HTMLElement).closest('#check-pending')) void pollPending();
});
addEventListener('storage', (change) => {
  if (change.key !== pendingKey(deployment.directory)) return;
  pending = readPending(localStorage, deployment.directory);
  showPending();
  if (pending) void pollPending();
});

main.addEventListener('submit', (submission) => {
  const form = submission.target as HTMLFormElement;
  if (form.id !== 'publish-form') return;
  submission.preventDefault();
  const error = element('publish-error');
  error.hidden = true;
  void serialize(form.querySelector('button[type="submit"]')!, async () => {
    const listing = formListing(new FormData(form), Math.floor(Date.now() / 1000));
    const current = wallet ?? await connect();
    if (!current) throw new Error('Connect the organizer’s wallet to publish.');
    await preview({ kind: 'publish', organizer: current.address, listing }, null);
  }, (text) => { error.textContent = text; error.hidden = false; });
});

main.addEventListener('change', (change) => {
  const input = change.target as HTMLInputElement;
  if (!event || !input.dataset.reservation) return;
  if (input.checked) selected.add(input.dataset.reservation); else selected.delete(input.dataset.reservation);
  const { minimum, capacity } = event.terms.listing;
  element('selected-count').textContent = `${selected.size} selected${selected.size > capacity ? ` · maximum ${capacity}` : ''}`;
  element<HTMLButtonElement>('settle').disabled = selected.size < minimum || selected.size > capacity;
});

main.addEventListener('click', (click) => {
  const button = (click.target as Element).closest<HTMLButtonElement>('button');
  if (!button) return;
  if (button.dataset.filter) {
    boardFilter = button.dataset.filter;
    for (const filter of main.querySelectorAll<HTMLButtonElement>('[data-filter]')) filter.setAttribute('aria-pressed', String(filter === button));
    if (!boardLoading) boardView();
    return;
  }
  const action = button.dataset.action;
  if (!action || busy) return;
  void serialize(button, async () => {
    if (action === 'more' || action === 'reload-board') return loadBoard(action === 'reload-board');
    if (action === 'refresh') { notice(''); return loadDetail(); }
    if (action === 'connect') { await connect(); return; }
    if (!event) return;
    if (action === 'share') {
      await navigator.clipboard.writeText(new URL(eventLink(event.number), location.href).href);
      notice('Event link copied.');
    } else if (action === 'select-all' || action === 'clear') {
      selected.clear();
      if (action === 'select-all') event.reservations.slice(0, event.terms.listing.capacity).forEach((address) => selected.add(address));
      for (const input of main.querySelectorAll<HTMLInputElement>('[data-reservation]')) input.checked = selected.has(input.dataset.reservation!);
      element('selected-count').textContent = `${selected.size} selected`;
      element<HTMLButtonElement>('settle').disabled = selected.size < event.terms.listing.minimum;
    } else if (action === 'reserve' || action === 'revoke') {
      if (!wallet) throw new Error('Connect your wallet first.');
      await preview({ kind: action, attendee: wallet.address }, await readEvent(server, event));
    } else if (action === 'draw' || action === 'cancel') {
      await preview({ kind: action }, await readEvent(server, event));
    } else if (action === 'settle') {
      const latest = await readEvent(server, event);
      const attendees = latest.terms.listing.selection === 'Manual' ? manualRoster(latest, selected) : await previewRoster(server, latest);
      if (attendees.length < latest.terms.listing.minimum) throw new Error('Fewer than the minimum number of eligible reservations remain.');
      await preview({ kind: 'settle', attendees }, latest);
    }
  });
});

if (route.view === 'discover') {
  main.append(element<HTMLTemplateElement>('discover').content.cloneNode(true));
  element('explore-link').setAttribute('aria-current', 'page');
  if (location.hash === '#events') element('events').scrollIntoView();
  void loadBoard();
  const scene = element('seat-scene');
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    void import('./scene.ts').then(({ mountScene }) => mountScene(scene, element('motion'))).catch(() => {});
  }
} else if (route.view === 'publish') {
  element('publish-link').setAttribute('aria-current', 'page');
  document.title = 'List an event — PayGETHER';
  main.innerHTML = publishView();
} else if (route.view === 'event') {
  main.innerHTML = '<section class="page-heading" aria-busy="true"><h1>Loading event…</h1><p>Reading the organizer’s terms from Stellar Testnet.</p></section>';
  void loadDetail();
} else {
  main.innerHTML = '<section class="page-heading"><h1>Invalid event link</h1><p>Open the exact link shared by the organizer, or <a href="./#events">browse events</a>.</p></section>';
}

void readWallet().then((current) => {
  wallet ??= current;
  walletLabel();
  if (event) void loadDetail(false);
}, () => {});
showPending();
if (pending) void pollPending();
