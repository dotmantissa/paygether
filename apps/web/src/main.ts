import { rpc } from '@stellar/stellar-sdk';
import { RPC_URL, lookupEvent, parseDeployment, previewRoster, readAllowance, readEvent, readPage, readTrustlines, verifyDeployment } from '@paygether/checkout';
import type { EventSnapshot } from '@paygether/checkout';
import { findReceipt, publishedEvent } from '@paygether/checkout/receipt';
import { SubmissionError, hashOf, prepareAction, reconcile, sendOnce } from '@paygether/checkout/transactions';
import type { Action, Pending, Prepared } from '@paygether/checkout/transactions';
import { filterEvents, formListing, manualRoster, parseRoute, pendingKey, readPending } from './state.ts';
import type { EventFilters, Route } from './state.ts';
import { connectWallet, readWallet, signWithWallet, watchWallet } from './wallet.ts';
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
const homeTitle = document.title;
const appPath = new URL('./', location.href).pathname;
const message = (error: unknown) => error instanceof Error ? error.message.split('\n')[0] : 'Unexpected error. Try again.';
const defaultBoardFilters: EventFilters = { status: 'open', query: '', dateRange: 'any' };
const searchPageLimit = 3;

let route: Route;
let routeQuery: string | undefined;
let disposeScene: (() => void) | undefined;
let wallet: Wallet | null = null;
let walletVersion = 0;
let walletConnecting = false;
let publishWalletChecked = false;
let publishWalletError = '';
let stopPublishWallet: (() => void) | undefined;
let event: EventSnapshot | null = null;
let availability: Availability | null = null;
let review: { action: Action; prepared: Prepared } | null = null;
let verified: Promise<void> | null = null;
let pending = readPending(localStorage, deployment.directory);
let polling = false;
let busy = false;
let detailRevision = 0;
let boardFilters = defaultBoardFilters;
let boardSearchTimer: number | undefined;
let boardCursor = 0;
let boardErrors = 0;
let boardFailure = '';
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

const canPublish = () => route.view === 'publish' && publishWalletChecked && !walletConnecting && wallet?.testnet === true;

function syncPublishAccess(focus = false) {
  if (route.view !== 'publish') return;
  const gate = element('publish-gate');
  const form = element<HTMLFormElement>('publish-form');
  const unlock = canPublish();
  const gateFocused = gate.contains(document.activeElement);
  const formFocused = form.contains(document.activeElement);
  const staleReview = review?.action.kind === 'publish' && (!unlock || review.action.organizer !== wallet?.address);
  if (staleReview) {
    review = null;
    dialog.close();
    if (unlock) {
      const error = element('publish-error');
      error.textContent = 'The active Varial account changed. Review the listing again.';
      error.hidden = false;
    }
  }
  gate.hidden = unlock;
  form.hidden = form.inert = !unlock;
  const recipient = element('publish-recipient');
  recipient.textContent = unlock && wallet ? short(wallet.address) : 'Your connected wallet';
  recipient.title = unlock && wallet ? wallet.address : '';

  const status = element('publish-wallet-status');
  const explanation = unlock ? 'Varial is connected to Stellar Testnet.' : walletConnecting ? 'Approve the connection in Varial.'
    : !publishWalletChecked ? 'Checking your Varial wallet…'
    : publishWalletError || (wallet ? 'Switch Varial to Stellar Testnet, then check your wallet again.'
      : 'Connect Varial on Stellar Testnet to unlock the event form.');
  if (status.textContent !== explanation) status.textContent = explanation;
  const connectButton = element<HTMLButtonElement>('publish-connect');
  connectButton.disabled = walletConnecting;
  connectButton.textContent = walletConnecting ? 'Connecting…' : wallet && publishWalletChecked ? 'Check wallet' : 'Connect wallet';
  if (unlock && (gateFocused || focus || staleReview)) element('publish-form-title').focus();
  if (!unlock && (formFocused || focus || staleReview)) connectButton.focus();
}

function setWallet(current: Wallet | null, focus = false) {
  if (wallet?.address !== current?.address || wallet?.testnet !== current?.testnet) {
    wallet = current;
    walletVersion++;
    walletLabel();
  }
  if (route.view === 'publish') {
    publishWalletChecked = true;
    if (wallet?.testnet) publishWalletError = '';
    syncPublishAccess(focus);
  }
}

function watchPublishWallet() {
  if (route.view === 'publish' && !walletConnecting) stopPublishWallet = watchWallet(setWallet);
}

function restoreWallet() {
  if (route.view === 'publish') return;
  const version = walletVersion;
  void readWallet().then((current) => {
    if (route.view === 'publish' || version !== walletVersion) return;
    setWallet(current);
    if (event) void loadDetail(false);
  }, () => {});
}

async function connect(focus = false) {
  if (walletConnecting) return;
  const origin = route;
  stopPublishWallet?.();
  stopPublishWallet = undefined;
  walletVersion++;
  walletConnecting = true;
  walletButton.disabled = true;
  syncPublishAccess();
  let current: Wallet | null = null;
  let failure = '';
  try {
    current = await connectWallet();
  } catch (error) {
    failure = message(error);
  } finally {
    walletConnecting = false;
    walletButton.disabled = false;
  }
  if (route.view === 'publish') publishWalletError = failure;
  setWallet(current, focus && origin === route);
  if (route.view === 'publish') watchPublishWallet();
  else if (origin === route) {
    const feedback = failure || (current?.testnet === false ? 'Switch Varial to Stellar Testnet, then check your wallet again.' : '');
    notice(feedback, Boolean(feedback));
  }
  if (event) await loadDetail(false);
}

const isBoardSearch = (filters = boardFilters) => Boolean(filters.query.trim()) || filters.dateRange !== 'any';

function syncBoardFilters() {
  const query = element<HTMLInputElement>('event-query');
  if (query.value !== boardFilters.query) query.value = boardFilters.query;
  element<HTMLSelectElement>('event-date').value = boardFilters.dateRange;
  for (const button of main.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === boardFilters.status));
  }
}

function cancelBoardSearch() {
  window.clearTimeout(boardSearchTimer);
  boardSearchTimer = undefined;
}

function scheduleBoardSearch() {
  cancelBoardSearch();
  if (boardLoading || boardFailure || boardCursor <= 1 || !isBoardSearch() || filterEvents(boardEvents, boardFilters).length) return;
  const origin = route;
  boardSearchTimer = window.setTimeout(() => {
    boardSearchTimer = undefined;
    if (origin === route) void loadBoard();
  }, 250);
}

function setBoardFilters(filters: EventFilters) {
  if (filters.query === boardFilters.query && filters.dateRange === boardFilters.dateRange && filters.status === boardFilters.status) return;
  boardFilters = filters;
  syncBoardFilters();
  scheduleBoardSearch();
  boardView();
}

function boardView() {
  const list = element('event-list');
  const more = element<HTMLButtonElement>('more');
  const visible = filterEvents(boardEvents, boardFilters);
  const searching = isBoardSearch();
  const loading = boardLoading || boardSearchTimer !== undefined;
  const hasOlder = boardCursor > 1;
  const incomplete = Boolean(boardFailure || boardErrors);
  const results = `${visible.length} ${visible.length === 1 ? 'result' : 'results'}`;
  element('event-summary').textContent = loading ? (searching ? 'Searching events…' : 'Reading events from Stellar Testnet…')
    : `${results}${incomplete ? ' · Some events couldn’t be loaded' : hasOlder ? ' in loaded events' : ''}`;
  element('clear-event-filters').hidden = !searching && boardFilters.status === defaultBoardFilters.status;

  const warning = boardFailure ? `<p class="small board-warning">Couldn’t read ${hasOlder ? 'older events' : 'the event board'}. ${escape(boardFailure)} <button type="button" class="inline" data-action="retry-board">Try again</button></p>`
    : boardErrors ? `<p class="small board-warning">${boardErrors} ${boardErrors === 1 ? 'listing' : 'listings'} could not be loaded. <button type="button" class="inline" data-action="reload-board">Try again</button></p>` : '';
  const emptyBoard = !searching && !boardEvents.length && !hasOlder && !incomplete;
  const title = incomplete ? 'Results are incomplete' : searching ? (hasOlder ? 'No matches in loaded events' : 'No matching events')
    : emptyBoard ? 'No events listed yet' : 'No events taking reservations';
  const suggestion = incomplete ? 'Try again to check events that couldn’t be loaded.'
    : searching ? `${hasOlder ? 'Search older events or try' : 'Try'} a different keyword, date, or reservation status.`
    : emptyBoard ? 'List an event and share the link so guests can reserve tickets.'
    : hasOlder ? 'Load older events or switch to All events.' : 'Switch to All events to see closed listings.';
  list.setAttribute('aria-busy', String(loading));
  list.innerHTML = (visible.length ? `<ul class="event-list">${visible.map(eventRow).join('')}</ul>` : loading ? '' : `
    <div class="empty"><span class="mark">${icon('ticket')}</span><div><h3>${title}</h3><p>${suggestion}</p></div>
    ${emptyBoard ? '<a class="button outline" href="?create=1">List an event</a>' : ''}</div>`) + (loading ? '' : warning);
  more.textContent = searching ? 'Search older events' : 'Load older events';
  more.hidden = !hasOlder || Boolean(boardFailure);
  more.disabled = loading;
}

async function loadBoard(reset = false) {
  if (route.view !== 'discover' || boardLoading) return;
  const origin = route;
  const filters = boardFilters;
  const limit = isBoardSearch(filters) ? searchPageLimit : 1;
  cancelBoardSearch();
  boardLoading = true;
  boardFailure = '';
  if (reset) { boardCursor = 0; boardEvents = []; boardErrors = 0; }
  boardView();
  try {
    await checkNetwork();
    for (let page = 0; page < limit && origin === route; page++) {
      const refs = await readPage(server, deployment, boardCursor);
      if (origin !== route) return;
      const result = await Promise.allSettled(refs.map((ref) => readEvent(server, ref)));
      if (origin !== route) return;
      const listings = result.flatMap((entry) => entry.status === 'fulfilled' ? [entry.value] : []);
      boardEvents.push(...listings);
      boardErrors += refs.length - listings.length;
      boardCursor = refs.at(-1)?.number ?? 0;
      if (boardCursor <= 1 || filters !== boardFilters || filterEvents(listings, filters).length) break;
    }
  } catch (error) {
    if (origin === route) boardFailure = message(error) || 'The RPC request failed.';
  } finally {
    if (origin === route) {
      boardLoading = false;
      if (filters !== boardFilters) scheduleBoardSearch();
      boardView();
    }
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
  const origin = route;
  if (origin.view !== 'event') return;
  const previous = event;
  const revision = ++detailRevision;
  const isCurrent = () => origin === route && revision === detailRevision;
  try {
    await checkNetwork();
    if (!isCurrent()) return;
    const ref = previous ?? await lookupEvent(server, deployment, origin.number);
    if (!isCurrent()) return;
    if (!ref) throw new Error('This event is not registered in the current Testnet directory.');
    const snapshot = refresh || !previous ? await readEvent(server, ref) : previous;
    if (!isCurrent()) return;
    const current = wallet;
    const booking = current?.testnet ? await Promise.all([
      readTrustlines(server, [current.address]),
      snapshot.reservations.includes(current.address) && !snapshot.funding?.attendees.includes(current.address)
        ? readAllowance(server, snapshot, current.address) : Promise.resolve(null),
    ]).then(([lines, allowance]) => ({ line: lines.get(current.address), allowance }), () => null) : null;
    if (!isCurrent()) return;
    event = snapshot;
    availability = booking;
    for (const address of selected) if (!snapshot.reservations.includes(address)) selected.delete(address);
    renderDetail();
    if (!previous && location.hash === '#receipt') fragment()?.scrollIntoView();
  } catch (error) {
    if (!isCurrent()) return;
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

async function pollPending(origin = route) {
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
          if (route === origin && route.view === 'publish') {
            navigate(new URL(eventLink(result.number), location.href));
            return;
          }
          const link = document.createElement('a');
          link.href = eventLink(result.number);
          link.textContent = 'View your event';
          notice('Event published. ');
          element('notice').append(link);
        } else {
          const confirmed: Record<Exclude<Action['kind'], 'publish'>, string> = {
            reserve: 'Ticket reservation recorded. No USDC was charged.', revoke: 'Reservation withdrawn.',
            draw: 'Draw order recorded. No USDC was charged.', cancel: 'Event cancelled. No USDC was charged.', settle: 'Tickets confirmed. Payments collected.',
          };
          notice(confirmed[current.kind]);
        }
      } else {
        notice(outcome.status === 'failed' ? 'Testnet rejected the transaction. No ticket payments moved.' : 'The transaction expired without confirmation.', true);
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

async function preview(action: Action, snapshot: EventSnapshot | null, origin: Route) {
  if (origin !== route) return;
  if (sign.disabled) throw new Error('Finish the open Varial request before preparing another transaction.');
  pending = readPending(localStorage, deployment.directory) ?? pending;
  if (pending) throw new Error('Check the pending transaction before preparing another.');
  const version = walletVersion;
  const live = await readWallet().catch((error: unknown) => {
    if (action.kind === 'publish' && origin === route && version === walletVersion) setWallet(null);
    throw error;
  });
  if (origin !== route) return;
  if (action.kind === 'publish' && version === walletVersion) setWallet(live);
  if (!live.testnet) throw new Error('Switch Varial to Stellar Testnet before preparing a transaction.');
  if (live.address !== wallet?.address || (action.kind === 'publish' && (!canPublish() || live.address !== action.organizer))) {
    throw new Error('The active wallet changed. Check your wallet and try again.');
  }
  await checkNetwork();
  if (origin !== route) return;
  const prepared = await prepareAction(server, deployment, snapshot, action);
  if (origin !== route) return;
  if (action.kind === 'publish' && (!canPublish() || live.address !== wallet?.address)) {
    throw new Error('The active wallet changed. Review the listing again.');
  }
  if (prepared.transaction.source !== live.address) throw new Error('This action belongs to a different wallet.');
  review = { action, prepared };
  element('review-details').innerHTML = `${reviewView(action, prepared, snapshot)}<p id="review-error" class="field-error" role="alert" hidden></p>`;
  dialog.showModal();
}

async function signReviewed() {
  const current = review;
  if (!current || busy || sign.disabled) return;
  const origin = route;
  sign.disabled = true;
  const back = dialog.querySelector('form button') as HTMLButtonElement;
  const errorNode = element('review-error');
  back.disabled = true;
  errorNode.hidden = true;
  try {
    if (pending || readPending(localStorage, deployment.directory)) throw new Error('Another transaction is already pending.');
    if (Number((await server.getLatestLedger()).closeTime) >= current.prepared.maxTime) throw new Error('This review expired. Go back and prepare it again.');
    if (review !== current || !dialog.open) return;
    const signed = await signWithWallet(current.prepared.transaction);
    if (review !== current || !dialog.open) return;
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
    void pollPending(origin);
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
  const origin = route;
  busy = true;
  button.disabled = true;
  try { await next(); } catch (error) { if (origin === route) errorHandler(message(error)); }
  finally { if (origin === route) { button.disabled = false; busy = false; } }
}

walletButton.addEventListener('click', () => void connect());
sign.addEventListener('click', () => void signReviewed());
dialog.addEventListener('cancel', (cancel) => { if (sign.disabled) cancel.preventDefault(); });
dialog.addEventListener('close', () => { if (!dialog.open) review = null; });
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
  if (!canPublish() || !wallet) return;
  const origin = route;
  const organizer = wallet.address;
  const error = element('publish-error');
  error.hidden = true;
  void serialize(form.querySelector('button[type="submit"]')!, async () => {
    const listing = formListing(new FormData(form), Math.floor(Date.now() / 1000));
    await preview({ kind: 'publish', organizer, listing }, null, origin);
  }, (text) => {
    if (!canPublish()) return;
    error.textContent = text;
    error.hidden = false;
  });
});

main.addEventListener('input', (change) => {
  const input = change.target as HTMLInputElement;
  if (input.id === 'event-query') setBoardFilters({ ...boardFilters, query: input.value });
});

main.addEventListener('change', (change) => {
  const input = change.target as HTMLInputElement;
  if (input.id === 'event-date') {
    const dateRange = input.value;
    if (dateRange === 'any' || dateRange === 'week' || dateRange === 'month') setBoardFilters({ ...boardFilters, dateRange });
    return;
  }
  if (!event || !input.dataset.reservation) return;
  if (input.checked) selected.add(input.dataset.reservation); else selected.delete(input.dataset.reservation);
  const { minimum, capacity } = event.terms.listing;
  element('selected-count').textContent = `${selected.size} selected${selected.size > capacity ? ` · maximum ${capacity}` : ''}`;
  element<HTMLButtonElement>('settle').disabled = selected.size < minimum || selected.size > capacity;
});

main.addEventListener('click', (click) => {
  const button = (click.target as Element).closest<HTMLButtonElement>('button');
  if (!button) return;
  const filter = button.dataset.filter;
  if (filter === 'open' || filter === 'all') {
    setBoardFilters({ ...boardFilters, status: filter });
    return;
  }
  const action = button.dataset.action;
  if (action === 'connect-publish') {
    void connect(true);
    return;
  }
  if (action === 'clear-event-filters') {
    setBoardFilters(defaultBoardFilters);
    element('event-query').focus();
    return;
  }
  if (action === 'more' || action === 'reload-board' || action === 'retry-board') {
    void loadBoard(action === 'reload-board');
    return;
  }
  if (!action || busy) return;
  const origin = route;
  void serialize(button, async () => {
    if (action === 'refresh') { notice(''); return loadDetail(); }
    if (action === 'connect') { await connect(); return; }
    if (!event) return;
    if (action === 'share') {
      await navigator.clipboard.writeText(new URL(eventLink(event.number), location.href).href);
      if (origin === route) notice('Event link copied.');
    } else if (action === 'select-all' || action === 'clear') {
      selected.clear();
      if (action === 'select-all') event.reservations.slice(0, event.terms.listing.capacity).forEach((address) => selected.add(address));
      for (const input of main.querySelectorAll<HTMLInputElement>('[data-reservation]')) input.checked = selected.has(input.dataset.reservation!);
      element('selected-count').textContent = `${selected.size} selected`;
      element<HTMLButtonElement>('settle').disabled = selected.size < event.terms.listing.minimum;
    } else if (action === 'reserve' || action === 'revoke') {
      if (!wallet) throw new Error('Connect your wallet first.');
      await preview({ kind: action, attendee: wallet.address }, await readEvent(server, event), origin);
    } else if (action === 'draw' || action === 'cancel') {
      await preview({ kind: action }, await readEvent(server, event), origin);
    } else if (action === 'settle') {
      const latest = await readEvent(server, event);
      if (origin !== route) return;
      const attendees = latest.terms.listing.selection === 'Manual' ? manualRoster(latest, selected) : await previewRoster(server, latest);
      if (attendees.length < latest.terms.listing.minimum) throw new Error('Fewer than the minimum number of eligible reservations remain.');
      await preview({ kind: 'settle', attendees }, latest, origin);
    }
  });
});

function renderLocation() {
  if (routeQuery === location.search) return false;
  routeQuery = location.search;
  route = parseRoute(routeQuery);
  cancelBoardSearch();
  stopPublishWallet?.();
  stopPublishWallet = undefined;
  disposeScene?.();
  disposeScene = undefined;
  if (dialog.open) dialog.close();
  review = null;
  event = null;
  availability = null;
  selected.clear();
  busy = false;
  notice('');
  document.title = homeTitle;
  element('explore-link').removeAttribute('aria-current');
  element('publish-link').removeAttribute('aria-current');

  if (route.view === 'discover') {
    main.replaceChildren(element<HTMLTemplateElement>('discover').content.cloneNode(true));
    element('explore-link').setAttribute('aria-current', 'page');
    boardLoading = false;
    syncBoardFilters();
    void loadBoard(true);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const origin = route;
      const scene = element('seat-scene');
      const motion = element<HTMLButtonElement>('motion');
      void import('./scene.ts').then(({ mountScene }) => {
        if (origin === route) disposeScene = mountScene(scene, motion);
      }).catch(() => {});
    }
  } else if (route.view === 'publish') {
    element('publish-link').setAttribute('aria-current', 'page');
    document.title = 'List an event — PayGETHER';
    main.innerHTML = publishView();
    publishWalletChecked = false;
    publishWalletError = '';
    syncPublishAccess();
    watchPublishWallet();
  } else if (route.view === 'event') {
    document.title = 'Event — PayGETHER';
    main.innerHTML = '<section class="page-heading" aria-busy="true"><h1>Loading event…</h1><p>Reading the organizer’s terms from Stellar Testnet.</p></section>';
    void loadDetail();
  } else {
    document.title = 'Invalid event link — PayGETHER';
    main.innerHTML = '<section class="page-heading"><h1>Invalid event link</h1><p>Open the exact link shared by the organizer, or <a href="./#events">browse events</a>.</p></section>';
  }
  return true;
}

function fragment() {
  return document.getElementById(location.hash.slice(1));
}

function navigate(url: URL) {
  if (url.href !== location.href) history.pushState(null, '', url);
  const changed = renderLocation();
  const target = fragment();
  if (changed) (target ?? main).focus({ preventScroll: true });
  if (target) target.scrollIntoView();
  else scrollTo(0, 0);
}

document.addEventListener('click', (click) => {
  if (click.defaultPrevented || click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return;
  const link = click.target instanceof Element ? click.target.closest('a[href]') : null;
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download') || (link.target && link.target.toLowerCase() !== '_self')) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || (url.pathname !== location.pathname && url.pathname !== appPath)) return;
  if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
  click.preventDefault();
  navigate(url);
});

addEventListener('popstate', () => {
  if (renderLocation()) main.focus({ preventScroll: true });
});

showPending();
renderLocation();
fragment()?.scrollIntoView();
restoreWallet();
if (pending) void pollPending();
