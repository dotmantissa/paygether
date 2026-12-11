import {
  Address, BASE_FEE, Contract, Keypair, Transaction, TransactionBuilder,
  nativeToScVal, rpc, xdr,
} from '@stellar/stellar-sdk';
import { ASSET_ID, NETWORK, SEATS, addressesXdr } from './stellar.ts';
import type { Checkout, Deployment, Terms } from './stellar.ts';

export type Action = { kind: 'approve' | 'revoke'; attendee: string } | { kind: 'settle'; attendees: string[] };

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

const addressVal = (address: string) => Address.fromString(address).toScVal();
const contractFn = (id: string, method: string, args: xdr.ScVal[]) => new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(id).toScAddress(), functionName: method, args,
});

function invocation(fn: xdr.InvokeContractArgs, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn), subInvocations,
  });
}

function actionSpec(deployment: Deployment, terms: Terms, action: Action) {
  if (action.kind === 'settle') {
    if (action.attendees.length !== SEATS || new Set(action.attendees).size !== SEATS
      || !action.attendees.every((attendee) => terms.invitees.includes(attendee))) {
      throw new Error('Select three distinct invited wallets.');
    }
    const args = [addressesXdr(action.attendees)];
    return { source: terms.host, method: 'settle', args, children: [] };
  }
  if (!terms.invitees.includes(action.attendee)) throw new Error('This wallet is not invited.');
  const args = [addressVal(action.attendee)];
  const children = [invocation(contractFn(ASSET_ID, 'approve', [
    ...args, addressVal(deployment.id),
    nativeToScVal(action.kind === 'approve' ? terms.seatPrice : 0n, { type: 'i128' }),
    xdr.ScVal.scvU32(terms.cutoffLedger - 1),
  ]))];
  return { source: action.attendee, method: action.kind === 'approve' ? 'approve_seat' : 'revoke_seat', args, children };
}

export function validatePrepared(transaction: Transaction, deployment: Deployment, terms: Terms, action: Action): void {
  const { source, method, args, children } = actionSpec(deployment, terms, action);
  const fn = contractFn(deployment.id, method, args);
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
  if (rpc.Api.isSimulationError(simulation)) throw new PreflightError(simulation.error);
  if (rpc.Api.isSimulationRestore(simulation)) {
    throw new PreflightError('Archived state must be restored before this action can be signed.');
  }
  if (!simulation.result) throw new PreflightError('Testnet returned no simulation result.');
  return simulation.result;
}

export async function prepareAction(server: rpc.Server, deployment: Deployment, checkout: Checkout, action: Action): Promise<Prepared> {
  const { source, method, args } = actionSpec(deployment, checkout.terms, action);
  const accountId = Keypair.fromPublicKey(source).xdrAccountId();
  const [account, close, { entries }] = await Promise.all([
    server.getAccount(source), server.getLatestLedger(),
    server.getLedgerEntries(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }))),
  ]);
  const maxTime = Number(close.closeTime) + 180;
  if (!Number.isSafeInteger(maxTime)) throw new Error('Testnet returned an invalid ledger time.');
  const draft = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(deployment.id).call(method, ...args))
    .setTimebounds(0, maxTime)
    .setLedgerbounds(0, checkout.terms.cutoffLedger - 1)
    .build();
  const simulation = await server.simulateTransaction(draft);
  simulationResult(simulation);
  const transaction = rpc.assembleTransaction(draft, simulation).build();
  validatePrepared(transaction, deployment, checkout.terms, action);

  const entry = entries[0]?.val;
  if (entry?.type !== 'account') throw new PreflightError('This wallet has no funded Testnet XLM account.');
  const balance = entry.value;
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
