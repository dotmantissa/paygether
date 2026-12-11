import './style.css';
import { rpc } from '@stellar/stellar-sdk';
import {
  ASSET_ID, ISSUER, RPC_URL, SEATS, assertTestnet, formatUnits, parseCatalog, readAllowance, readCheckout,
  readTrustlines, verifyDeployment,
} from '@paygether/checkout';
import type { Checkout, Deployment } from '@paygether/checkout';
import { findReceipt } from '@paygether/checkout/receipt';
import type { VerifiedReceipt } from '@paygether/checkout/receipt';
import { SubmissionError, hashOf, prepareAction, reconcile, sendOnce } from '@paygether/checkout/transactions';
import type { Action, Pending, Prepared } from '@paygether/checkout/transactions';
import { pendingKey, readPending, seatState } from './state.ts';
import type { Availability } from './state.ts';
import { connectWallet, signWithWallet } from './wallet.ts';
import type { Wallet } from './wallet.ts';

declare const __PAYGETHER_CATALOG__: unknown;

const element = <Node extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as Node;
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]);
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-5)}`;
const amount = (units: bigint) => `${formatUnits(units)} test USDC`;
const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const linkFor = (id: string) => `?checkout=${encodeURIComponent(id)}`;
const summary = (error: unknown) => error instanceof Error ? error.message.split('\n')[0] : 'Unexpected error.';
const addressCode = (address: string) => `<code class="address">${escape(address)}</code>`;

const catalog = parseCatalog(__PAYGETHER_CATALOG__);
const requested = new URLSearchParams(location.search).get('checkout');
const deployment = requested === null ? catalog.checkouts[0] : catalog.checkouts.find(({ id }) => id === requested);
const offers = element('offers');
offers.innerHTML = catalog.checkouts.map(({ id, title }) =>
  `<a href="${linkFor(id)}" ${id === deployment?.id ? 'aria-current="page"' : ''}>${escape(title)}</a>`).join('');
offers.hidden = catalog.checkouts.length < 2 && Boolean(deployment);

function notice(text: string, error = false) {
  const region = element('notice');
  region.textContent = text;
  region.classList.toggle('error', error);
  region.hidden = !text;
}

if (deployment) start(deployment);
else {
  element('stage').textContent = 'Checkout unavailable';
  element('panel').setAttribute('aria-busy', 'false');
  element('panel').innerHTML = '<h2>Unknown checkout link</h2><p>Open one of the verified Testnet checkouts. This link cannot request a signature.</p>';
}

function start(deployment: Deployment) {
  const server = new rpc.Server(import.meta.env.VITE_STELLAR_RPC_URL || RPC_URL, { timeout: 20_000 });
  const connect = element<HTMLButtonElement>('connect');
  const dialog = element<HTMLDialogElement>('review');
  const pendingRegion = element('pending');
  const panel = element('panel');
  const termsRegion = element('terms');
  const receiptRegion = element('receipt');
  const selected = new Set<string>();
  const storageKey = pendingKey(deployment.id);
  let checkout: Checkout | null = null;
  let availability: Availability | null = null;
  let receipt: VerifiedReceipt | null = null;
  let wallet: Wallet | null = null;
  let pending: Pending | null = null;
  let storageError = false;
  let working = false;
  let checking = false;
  let connecting = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let review: { action: Action; prepared: Prepared } | null = null;

  element('title').textContent = deployment.title;
  document.title = `${deployment.title} — PayGETHER`;

  function loadPending() {
    try {
      pending = readPending(localStorage, deployment.id);
      storageError = false;
    } catch {
      storageError = true;
    }
  }

  function render() {
    const focusId = document.activeElement?.id;
    const blocked = working || pending !== null || storageError;
    connect.disabled = connecting || working;
    connect.hidden = !checkout;
    connect.textContent = connecting ? 'Opening Varial…' : wallet ? `Varial · ${short(wallet.address)}` : 'Connect Varial';
    panel.setAttribute('aria-busy', String(working));
    pendingRegion.hidden = !pending && !storageError;
    pendingRegion.innerHTML = storageError
      ? '<strong>Transaction tracking unavailable.</strong> Restore browser storage and verify earlier transactions before signing.'
      : pending ? `<strong>Pending / unknown.</strong> Don’t submit another transaction. <a href="${explorer(pending.hash)}" target="_blank" rel="noreferrer">View ${short(pending.hash)}</a> <button type="button" class="secondary" id="check" ${checking ? 'disabled' : ''}>${checking ? 'Checking…' : 'Check now'}</button>` : '';
    if (!checkout) return;

    const { terms, funding, status, latestLedger } = checkout;
    element('stage').textContent = status === 'Funded' ? 'Funded · 3 of 3 seats'
      : status === 'Expired' ? 'Expired · no seat fees moved' : 'Open · 3 seats required';
    element('stage').dataset.state = status.toLowerCase();
    termsRegion.hidden = false;
    termsRegion.innerHTML = `<h2 id="terms-title">Offer terms</h2><dl>
      <div><dt>Seat price</dt><dd class="price">${amount(terms.seatPrice)}</dd></div>
      <div><dt>Host and recipient</dt><dd>${addressCode(terms.host)}</dd></div>
      <div><dt>First ineligible ledger</dt><dd><strong>${terms.cutoffLedger.toLocaleString('en-US')}</strong><small>Last checked at ledger ${latestLedger.toLocaleString('en-US')}</small></dd></div>
    </dl><details><summary>Contract and asset IDs</summary>
      <dl><div><dt>Checkout contract</dt><dd>${addressCode(deployment.id)}</dd></div>
      <div><dt>USDC issuer</dt><dd>${addressCode(ISSUER)}</dd></div>
      <div><dt>USDC asset contract</dt><dd>${addressCode(ASSET_ID)}</dd></div></dl></details>
      <div class="buttons"><button type="button" class="secondary" id="share">Copy checkout link</button><button type="button" class="secondary" id="refresh" ${working ? 'disabled' : ''}>Refresh</button></div>`;

    if (status !== 'Open') {
      const label = wallet && terms.invitees.includes(wallet.address) ? seatState(checkout, wallet.address, null).label : '';
      panel.innerHTML = `<h2>${label || (funding ? 'The cohort is funded' : 'Enrollment closed')}</h2><p>${funding
        ? `${amount(funding.total)} paid directly to the host. This checkout cannot charge again.`
        : 'The cutoff passed without a settlement. No seat fees moved and allowances have expired.'}</p>`;
    } else if (!wallet) {
      panel.innerHTML = '<h2>Check your invitation</h2><p>Connect Varial on Testnet to see your invitation or manage this checkout as the host.</p><p class="rule">Approval authorizes one seat fee until cutoff. It does not move funds now, reserve a balance, or guarantee a seat.</p>';
    } else if (!wallet.testnet) {
      panel.innerHTML = '<h2>Switch Varial to Testnet</h2><p>This checkout never signs on mainnet. Change the network in Varial, then reconnect.</p>';
    } else if (wallet.address === terms.host) {
      renderHost(checkout, blocked);
    } else if (terms.invitees.includes(wallet.address)) {
      const state = seatState(checkout, wallet.address, availability);
      const enabled = !blocked && (state.approved || availability?.trustlines.get(wallet.address)?.authorized);
      panel.innerHTML = `<h2>Your seat</h2><p class="status-label">${escape(state.label)}</p>
        <p class="rule">Approval authorizes one seat fee until cutoff. It does not move funds now, reserve a balance, or guarantee a seat.</p>
        <button type="button" id="attendee-action" ${enabled ? '' : 'disabled'}>${state.approved ? 'Review revocation' : 'Review approval'}</button>`;
    } else {
      panel.innerHTML = `<h2>This wallet isn’t invited</h2><p>Connect one of the four invited wallets. The invite list cannot be changed.</p>${addressCode(wallet.address)}`;
    }

    receiptRegion.hidden = !funding;
    if (funding) {
      const tx = receipt ? `<a class="address" href="${explorer(receipt.hash)}" target="_blank" rel="noreferrer">${receipt.hash}</a>`
        : 'The funded record is live. The transaction events could not be verified from this RPC.';
      receiptRegion.innerHTML = `<h2 id="receipt-title">Settlement receipt</h2>
        <p>${receipt ? 'Three USDC transfers verified against the funded record.' : 'Contract state only.'}</p>
        <dl><div><dt>Ledger</dt><dd>${funding.ledger.toLocaleString('en-US')}</dd></div><div><dt>Total</dt><dd>${amount(funding.total)}</dd></div>
        <div><dt>Transaction hash</dt><dd>${tx}</dd></div></dl>
        <h3>Funded wallets</h3><ol>${funding.attendees.map((attendee) => `<li>${addressCode(attendee)}</li>`).join('')}</ol>`;
    }
    if (focusId && document.activeElement === document.body) element(focusId)?.focus({ preventScroll: true });
  }

  function renderHost(current: Checkout, blocked: boolean) {
    const { terms } = current;
    const total = terms.seatPrice * BigInt(SEATS);
    const hostLine = availability?.trustlines.get(terms.host);
    const canReceive = Boolean(hostLine?.authorized && hostLine.receivable >= total);
    for (const attendee of selected) if (!seatState(current, attendee, availability).eligible) selected.delete(attendee);
    const rows = terms.invitees.map((attendee, index) => {
      const state = seatState(current, attendee, availability);
      const checked = selected.has(attendee);
      const disabled = blocked || !state.eligible || (!checked && selected.size === SEATS);
      return `<label class="invite"><input type="checkbox" id="invite-${index}" value="${attendee}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
        <span>${addressCode(attendee)}<small>${escape(state.label)}</small></span></label>`;
    }).join('');
    panel.innerHTML = `<h2>Settle the workshop</h2><p>Select three approved wallets that can pay at the last check. Eligibility can change before settlement.</p>
      <fieldset><legend>Invited wallets</legend>${rows}</fieldset>
      <p class="rule"><strong>${selected.size} of ${SEATS} selected</strong> · ${amount(total)} to the host</p>
      ${canReceive ? '' : '<p>The host needs an authorized USDC trustline with room for the full amount.</p>'}
      <button type="button" id="host-action" ${blocked || !canReceive || selected.size !== SEATS ? 'disabled' : ''}>Review settlement</button>`;
  }

  async function refresh() {
    try {
      await verifyDeployment(server, deployment);
      checkout = await readCheckout(server, deployment);
      availability = null;
      receipt = null;
      if (checkout.status === 'Open') {
        const { host, invitees } = checkout.terms;
        const [trustlines, allowances] = await Promise.all([
          readTrustlines(server, [host, ...invitees]),
          Promise.all(invitees.map(async (attendee) => [attendee, await readAllowance(server, deployment, attendee)] as const)),
        ]);
        availability = { trustlines, allowances: new Map(allowances) };
      } else if (checkout.funding) {
        receipt = await findReceipt(server, deployment, checkout).catch(() => null);
      }
    } catch (error) {
      checkout = null;
      termsRegion.hidden = true;
      receiptRegion.hidden = true;
      element('stage').textContent = 'Live state unavailable';
      element('stage').removeAttribute('data-state');
      panel.innerHTML = `<h2>Couldn’t read this checkout</h2><p>${escape(summary(error))}</p>${deployment.settlementHash
        ? `<p><a href="${explorer(deployment.settlementHash)}" target="_blank" rel="noreferrer">Historical Testnet receipt</a> (not verified live)</p>` : ''}
        <button type="button" class="secondary" id="retry-read">Try again</button>`;
      throw error;
    } finally {
      render();
    }
  }

  async function checkPending(continuePolling = false) {
    if (checking || !pending || storageError) return;
    const current = pending;
    checking = true;
    render();
    try {
      await assertTestnet(server);
      const outcome = await reconcile(server, current);
      if (outcome.status === 'pending') {
        if (continuePolling) pollTimer = setTimeout(() => void checkPending(true), 4_000);
        return;
      }
      if (readPending(localStorage, deployment.id)?.hash === current.hash) localStorage.removeItem(storageKey);
      loadPending();
      await refresh();
      if (outcome.status === 'confirmed') notice('Transaction confirmed on Testnet.');
      else if (outcome.status === 'failed') notice('Testnet recorded a failure. No seat fees moved; a network fee can apply.', true);
      else notice('The signed transaction expired without inclusion. Refresh and review before trying again.');
    } catch (error) {
      notice(`Couldn’t check the saved transaction: ${summary(error)}`, true);
    } finally {
      checking = false;
      render();
    }
  }

  async function perform(work: () => Promise<void>, message = '') {
    if (working) return;
    working = true;
    notice(message);
    render();
    try { await work(); } catch (error) { notice(summary(error), true); }
    finally { working = false; render(); }
  }

  function openReview(action: Action) {
    void perform(async () => {
      loadPending();
      if (pending || storageError || !wallet?.testnet) throw new Error('Check wallet and saved transaction status before signing.');
      await refresh();
      if (checkout?.status !== 'Open') throw new Error('This checkout is not open.');
      const { terms } = checkout;
      if (action.kind === 'settle') {
        if (wallet.address !== terms.host || action.attendees.some((attendee) => !seatState(checkout!, attendee, availability).eligible)) {
          throw new Error('A selected wallet can no longer pay. Refresh the roster and choose a replacement.');
        }
      } else if (wallet.address !== action.attendee) throw new Error('Reconnect the invited wallet.');
      const prepared = await prepareAction(server, deployment, checkout, action);
      if (prepared.transaction.source !== wallet.address) throw new Error('The active wallet cannot sign this action.');
      review = { action, prepared };
      const title = action.kind === 'settle' ? 'Settle three seats' : action.kind === 'approve' ? 'Approve one seat fee' : 'Revoke your approval';
      const detail = action.kind === 'settle'
        ? `<p>Transfer ${amount(terms.seatPrice)} from each wallet below, ${amount(terms.seatPrice * BigInt(SEATS))} in total, directly to the host.</p><ol>${action.attendees.map((attendee) => `<li>${addressCode(attendee)}</li>`).join('')}</ol>`
        : action.kind === 'approve' ? `<p>Allow this checkout to charge up to ${amount(terms.seatPrice)} once, through ledger ${terms.cutoffLedger - 1}. No seat fee moves now.</p>`
          : '<p>Set this checkout’s allowance to zero. This cannot reverse a settlement already confirmed.</p>';
      element('review-title').textContent = title;
      element('review-details').innerHTML = `${detail}<dl><div><dt>Host</dt><dd>${addressCode(terms.host)}</dd></div>
        <div><dt>Checkout</dt><dd>${addressCode(deployment.id)}</dd></div><div><dt>Testnet fee</dt><dd>Up to ${formatUnits(BigInt(prepared.transaction.fee))} XLM</dd></div></dl>`;
      notice('');
      dialog.showModal();
    }, 'Preparing the transaction on Testnet…');
  }

  element('cancel-review').addEventListener('click', () => { dialog.close(); review = null; });
  element('sign').addEventListener('click', () => {
    const current = review;
    if (!current || working) return;
    dialog.close();
    review = null;
    void perform(async () => {
      loadPending();
      if (pending || storageError) throw new Error('Resolve the saved transaction status before signing.');
      const signed = await signWithWallet(current.prepared.transaction);
      const send = async () => {
        if (readPending(localStorage, deployment.id)) throw new Error('Another transaction is already tracked for this checkout.');
        const tracked = { hash: hashOf(signed), firstLedger: current.prepared.latestLedger, maxTime: current.prepared.maxTime, kind: current.action.kind };
        localStorage.setItem(storageKey, JSON.stringify(tracked));
        loadPending();
        render();
        try {
          await sendOnce(server, signed);
        } catch (error) {
          if (error instanceof SubmissionError) {
            localStorage.removeItem(storageKey);
            loadPending();
            await refresh();
            throw error;
          }
          notice('Submission status is unknown. Check the original hash before taking another action.', true);
        }
      };
      if (navigator.locks) await navigator.locks.request(storageKey, send);
      else await send();
      void checkPending(true);
    }, 'Waiting for Varial…');
  });

  connect.addEventListener('click', async () => {
    if (connecting || working) return;
    connecting = true;
    notice('');
    render();
    try {
      wallet = await connectWallet();
      selected.clear();
      await refresh();
    } catch (error) {
      wallet = null;
      notice(summary(error), true);
    } finally {
      connecting = false;
      render();
    }
  });

  panel.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
    if (target.checked && selected.size < SEATS) selected.add(target.value);
    else selected.delete(target.value);
    render();
  });
  panel.addEventListener('click', (event) => {
    const id = (event.target as HTMLElement).id;
    if (id === 'retry-read') void perform(refresh);
    if (id === 'host-action') openReview({ kind: 'settle', attendees: [...selected] });
    if (id === 'attendee-action' && wallet && checkout) {
      openReview({ kind: checkout.approved.includes(wallet.address) ? 'revoke' : 'approve', attendee: wallet.address });
    }
  });
  termsRegion.addEventListener('click', (event) => {
    const id = (event.target as HTMLElement).id;
    if (id === 'refresh') void perform(refresh);
    if (id === 'share') {
      const url = new URL(linkFor(deployment.id), location.href).href;
      void navigator.clipboard?.writeText(url).then(() => notice('Verified checkout link copied.'), () => notice(url));
      if (!navigator.clipboard) notice(url);
    }
  });
  pendingRegion.addEventListener('click', (event) => {
    if ((event.target as HTMLElement).id === 'check') {
      clearTimeout(pollTimer);
      void checkPending(true);
    }
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey) return;
    loadPending();
    render();
    void checkPending(true);
  });
  loadPending();
  void perform(refresh);
  void checkPending(true);
}
