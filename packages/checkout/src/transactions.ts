import {
  Account, Address, BASE_FEE, Contract, Keypair, Transaction, TransactionBuilder,
  nativeToScVal, rpc, xdr,
} from '@stellar/stellar-sdk';
import { ASSET_ID, NETWORK, addressXdr, addressesXdr, isWallet, listingXdr, validateListing } from './stellar.ts';
import type { Deployment, EventSnapshot, Listing } from './stellar.ts';

export type Action = { kind: 'publish'; organizer: string; listing: Listing }
  | { kind: 'reserve' | 'revoke'; attendee: string }
  | { kind: 'draw' | 'cancel' }
  | { kind: 'settle'; attendees: string[] };

export interface Prepared {
  transaction: Transaction;
  latestLedger: number;
  maxTime: number;
}

export interface Pending {
  hash: string;
  firstLedger: number;
  maxTime: number;
  kind: Action['kind'];
}

export type Outcome =
  | { status: 'confirmed'; receipt: rpc.Api.GetSuccessfulTransactionResponse }
  | { status: 'failed'; receipt: rpc.Api.GetFailedTransactionResponse }
  | { status: 'not-included' }
  | { status: 'pending' };

export class PreflightError extends Error {}
export class SubmissionError extends Error {}

export function hashOf(transaction: Transaction): string {
  return Array.from(transaction.hash(), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const contractFn = (id: string, method: string, args: xdr.ScVal[]) => new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(id).toScAddress(), functionName: method, args,
});

function invocation(fn: xdr.InvokeContractArgs, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn), subInvocations,
  });
}

function actionSpec(deployment: Deployment, event: EventSnapshot | null, action: Action) {
  if (action.kind === 'publish') {
    if (!isWallet(action.organizer)) throw new Error('A Stellar account is required to publish.');
    return { target: deployment.directory, source: action.organizer, method: 'publish',
      args: [addressXdr(action.organizer), listingXdr(action.listing)], children: [] };
  }
  if (!event) throw new Error('An event is required for this action.');
  const { terms, id: target, reservations } = event;
  const { minimum, capacity, seatPrice } = terms.listing;
  if (action.kind === 'settle') {
    if (action.attendees.length < minimum || action.attendees.length > capacity
      || new Set(action.attendees).size !== action.attendees.length
      || !action.attendees.every((attendee) => reservations.includes(attendee))) {
      throw new Error(`Select between ${minimum} and ${capacity} distinct reserved wallets.`);
    }
    return { target, source: terms.organizer, method: 'settle', args: [addressesXdr(action.attendees)], children: [] };
  }
  if (action.kind === 'draw' || action.kind === 'cancel') {
    return { target, source: terms.organizer, method: action.kind, args: [], children: [] };
  }
  if (!('attendee' in action) || !isWallet(action.attendee) || action.attendee === terms.organizer) {
    throw new Error('A valid attendee wallet is required.');
  }
  const args = [addressXdr(action.attendee)];
  const children = [invocation(contractFn(ASSET_ID, 'approve', [
    ...args, addressXdr(target),
    nativeToScVal(action.kind === 'reserve' ? seatPrice : 0n, { type: 'i128' }),
    xdr.ScVal.scvU32(terms.cutoffLedger - 1),
  ]))];
  return { target, source: action.attendee, method: action.kind, args, children };
}

export function validatePrepared(transaction: Transaction, deployment: Deployment, event: EventSnapshot | null, action: Action): void {
  const { target, source, method, args, children } = actionSpec(deployment, event, action);
  const fn = contractFn(target, method, args);
  const [operation] = transaction.operations;
  if (transaction.networkPassphrase !== NETWORK || transaction.source !== source || transaction.operations.length !== 1
    || operation?.type !== 'invokeHostFunction' || operation.source !== undefined
    || operation.func.type !== 'hostFunctionTypeInvokeContract' || !operation.func.value.equals(fn)
    || operation.auth?.length !== 1 || operation.auth[0].credentials.type !== 'sorobanCredentialsSourceAccount'
    || !operation.auth[0].rootInvocation.equals(invocation(fn, children))) {
    throw new Error('The simulated invocation or authorizations differ from the reviewed action.');
  }
}

export function simulationResult(simulation: rpc.Api.SimulateTransactionResponse) {
  if (rpc.Api.isSimulationError(simulation)) {
    const messages: Record<string, string> = {
      101: 'The listing is invalid.', 102: 'The booking window no longer satisfies the deadline rules.',
      105: 'This action is no longer open.', 106: 'This wallet must be eligible and have an authorized USDC trustline.',
      107: 'This wallet already has a reservation.', 108: 'This wallet has no unpaid reservation.',
      109: 'The reservation pool is full.', 110: 'The reviewed roster is not valid.',
      111: 'The minimum enrollment has not been reached.', 112: 'This action is unavailable in the current selection mode.',
      113: 'The eligible roster changed. Refresh and review it again.', 114: 'This wallet needs an authorized trustline and enough test USDC.',
    };
    const code = /Error\(Contract, #(\d+)\)/.exec(simulation.error)?.[1];
    throw new PreflightError((code && messages[code]) || 'Testnet preflight failed. Check the wallet balance, trustline, and event state before retrying.');
  }
  if (rpc.Api.isSimulationRestore(simulation)) {
    throw new PreflightError('Archived state must be restored before this action can be signed.');
  }
  if (!simulation.result) throw new PreflightError('Testnet returned no simulation result.');
  return simulation.result;
}

export async function prepareAction(server: rpc.Server, deployment: Deployment, event: EventSnapshot | null, action: Action): Promise<Prepared> {
  const { target, source, method, args } = actionSpec(deployment, event, action);
  const accountId = Keypair.fromPublicKey(source).xdrAccountId();
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
  const [close, { entries }] = await Promise.all([server.getLatestLedger(), server.getLedgerEntries(key)]);
  const entry = entries.find((item) => item.key.equals(key))?.val;
  if (entry?.type !== 'account') throw new PreflightError('This wallet has no funded Testnet XLM account.');
  const balance = entry.value;
  const account = new Account(source, balance.seqNum.toString());
  const now = Number(close.closeTime);
  if (!Number.isSafeInteger(now)) throw new Error('Testnet returned an invalid ledger time.');
  if (action.kind === 'publish') validateListing(action.listing, now);
  const activeTerms = event && action.kind !== 'revoke' && action.kind !== 'publish' ? event.terms : null;
  const maxTime = activeTerms ? Math.min(now + 180, activeTerms.listing.closesAt - 1) : now + 180;
  if (maxTime <= now) throw new PreflightError('The booking deadline has arrived. Refresh the event.');
  const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(target).call(method, ...args)).setTimebounds(0, maxTime);
  if (activeTerms) builder.setLedgerbounds(0, activeTerms.cutoffLedger - 1);
  const draft = builder.build();
  const simulation = await server.simulateTransaction(draft);
  simulationResult(simulation);
  const transaction = rpc.assembleTransaction(draft, simulation).build();
  validatePrepared(transaction, deployment, event, action);
  if (BigInt(transaction.fee) > 10_000_000n) throw new PreflightError('The simulated fee exceeds the 1 XLM safety limit.');

  const extension = balance.ext.type === 'v1' ? balance.ext.value : undefined;
  const sponsorship = extension?.ext.type === 'v2' ? extension.ext.value : undefined;
  const reserveUnits = 2 + balance.numSubEntries + (sponsorship?.numSponsoring ?? 0) - (sponsorship?.numSponsored ?? 0);
  const spendable = balance.balance - BigInt(reserveUnits) * BigInt(close.headerXdr.baseReserve) - (extension?.liabilities.selling ?? 0n);
  if (spendable < BigInt(transaction.fee)) throw new PreflightError('Insufficient spendable Testnet XLM for the transaction fee.');
  return { transaction, latestLedger: simulation.latestLedger, maxTime };
}

export function verifiedSignature(prepared: Transaction, signedXdr: string, signer: string): Transaction {
  const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK);
  const [signature] = signed.signatures;
  if (!(signed instanceof Transaction) || prepared.networkPassphrase !== NETWORK || signer !== prepared.source
    || hashOf(signed) !== hashOf(prepared) || signed.signatures.length !== 1 || !signature
    || !Keypair.fromPublicKey(signer).verify(signed.hash(), signature.signature)) {
    throw new Error('Varial did not return the unchanged Testnet transaction signed by the selected wallet.');
  }
  return signed;
}

export async function sendOnce(server: rpc.Server, signed: Transaction): Promise<void> {
  const result = await server.sendTransaction(signed);
  if (result.hash !== hashOf(signed)) throw new Error('RPC returned a different hash. Check the original transaction status.');
  if (result.status === 'ERROR') {
    const code = result.errorResult?.result.type;
    throw new SubmissionError(code === 'txInsufficientBalance' || code === 'txInsufficientFee'
      ? 'Testnet rejected the transaction for insufficient spendable XLM or fee.'
      : `Testnet rejected the submission${code ? ` (${code})` : ''}.`);
  }
}

export async function reconcile(server: Pick<rpc.Server, 'getTransaction'>, pending: Pending): Promise<Outcome> {
  const receipt = await server.getTransaction(pending.hash);
  if (receipt.txHash !== pending.hash) throw new Error('RPC returned a different receipt hash.');
  if (receipt.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'confirmed', receipt };
  if (receipt.status === rpc.Api.GetTransactionStatus.FAILED) return { status: 'failed', receipt };
  if (receipt.oldestLedger <= pending.firstLedger && receipt.latestLedgerCloseTime > pending.maxTime) {
    return { status: 'not-included' };
  }
  return { status: 'pending' };
}
