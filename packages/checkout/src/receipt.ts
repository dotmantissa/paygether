import { StrKey, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ASSET_ID, decodeFunding } from './stellar.ts';
import type { Checkout, Deployment } from './stellar.ts';

export interface VerifiedReceipt {
  hash: string;
  ledger: number;
}

export function verifyReceipt(receipt: rpc.Api.GetSuccessfulTransactionResponse, deployment: Deployment, checkout: Checkout): VerifiedReceipt {
  const { terms, funding } = checkout;
  if (!funding || receipt.ledger !== funding.ledger) throw new Error('Receipt ledger does not match the funded record.');
  const events = receipt.events.contractEventsXdr.flat().map((event) => ({
    id: event.contractId ? StrKey.encodeContract(event.contractId.toXDR()) : undefined,
    topics: event.body.value.topics.map((topic) => scValToNative(topic) as unknown),
    value: scValToNative(event.body.value.data) as unknown,
  }));
  const cohortEvents = events.filter(({ id, topics }) => id === deployment.id && topics[0] === 'cohort_funded');
  if (cohortEvents.length !== 1) throw new Error('Missing unique cohort funding event.');
  const eventFunding = decodeFunding(cohortEvents[0].value, terms);
  if (eventFunding.ledger !== funding.ledger || eventFunding.attendees.join(',') !== funding.attendees.join(',')) {
    throw new Error('Funding event does not match contract state.');
  }
  const transfers = events.filter(({ id, topics }) => id === ASSET_ID && topics[0] === 'transfer');
  if (transfers.length !== funding.attendees.length || funding.attendees.some((attendee) => !transfers.some(
    ({ topics, value }) => topics[1] === attendee && topics[2] === terms.host && value === terms.seatPrice,
  ))) {
    throw new Error('The receipt does not contain three exact USDC transfers to the host.');
  }
  return { hash: receipt.txHash, ledger: receipt.ledger };
}

export async function findReceipt(server: rpc.Server, deployment: Deployment, checkout: Checkout): Promise<VerifiedReceipt> {
  const ledger = checkout.funding?.ledger;
  if (!ledger) throw new Error('Checkout has not funded.');
  let hash = deployment.settlementHash;
  if (!hash) {
    const { events } = await server.getEvents({
      startLedger: ledger, endLedger: ledger + 1,
      filters: [{ type: 'contract', contractIds: [deployment.id], topics: [[xdr.ScVal.scvSymbol('cohort_funded').toXDR('base64')]] }],
    });
    const matches = events.filter((event) => event.ledger === ledger && event.contractId?.contractId() === deployment.id);
    if (matches.length !== 1) throw new Error('Funding event is unavailable in the RPC retention window.');
    hash = matches[0].txHash;
  }
  const receipt = await server.getTransaction(hash);
  if (receipt.status !== rpc.Api.GetTransactionStatus.SUCCESS || receipt.txHash !== hash) {
    throw new Error('The successful settlement transaction is not available from this RPC.');
  }
  return verifyReceipt(receipt, deployment, checkout);
}
