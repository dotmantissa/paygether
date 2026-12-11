import { StrKey, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ASSET_ID, decodeFunding, decodeRef } from './stellar.ts';
import type { Deployment, EventRef, EventSnapshot } from './stellar.ts';

export interface VerifiedReceipt {
  hash: string;
  ledger: number;
}

function contractEvents(receipt: rpc.Api.GetSuccessfulTransactionResponse) {
  return receipt.events.contractEventsXdr.flat().map((event) => ({
    id: event.contractId ? StrKey.encodeContract(event.contractId.toXDR()) : undefined,
    topics: event.body.value.topics.map((topic) => scValToNative(topic) as unknown),
    value: scValToNative(event.body.value.data) as unknown,
  }));
}

export function publishedEvent(receipt: rpc.Api.GetSuccessfulTransactionResponse, deployment: Deployment): EventRef {
  const events = contractEvents(receipt).filter(({ id, topics }) => id === deployment.directory && topics[0] === 'event_published');
  if (events.length !== 1 || !receipt.returnValue) throw new Error('The publication event is unavailable.');
  const result = decodeRef(events[0].value);
  const returned = decodeRef(scValToNative(receipt.returnValue));
  if (result.number !== returned.number || result.id !== returned.id) throw new Error('Publication event and result disagree.');
  return result;
}

export function verifyReceipt(receipt: rpc.Api.GetSuccessfulTransactionResponse, event: EventSnapshot): VerifiedReceipt {
  const { terms, funding } = event;
  if (!funding || receipt.ledger !== funding.ledger) throw new Error('Receipt ledger does not match the funded record.');
  const events = contractEvents(receipt);
  const cohortEvents = events.filter(({ id, topics }) => id === event.id && topics[0] === 'cohort_funded');
  if (cohortEvents.length !== 1) throw new Error('Missing unique cohort funding event.');
  const eventFunding = decodeFunding(cohortEvents[0].value, terms);
  if (eventFunding.ledger !== funding.ledger || eventFunding.attendees.join(',') !== funding.attendees.join(',')) {
    throw new Error('Funding event does not match contract state.');
  }
  const transfers = events.filter(({ id, topics }) => id === ASSET_ID && topics[0] === 'transfer');
  if (transfers.length !== funding.attendees.length || funding.attendees.some((attendee) => !transfers.some(
    ({ topics, value }) => topics[1] === attendee && topics[2] === terms.organizer && value === terms.listing.seatPrice,
  ))) {
    throw new Error('The receipt does not contain the exact USDC transfers to the organizer.');
  }
  return { hash: receipt.txHash, ledger: receipt.ledger };
}

export async function findReceipt(server: rpc.Server, event: EventSnapshot): Promise<VerifiedReceipt> {
  const ledger = event.funding?.ledger;
  if (!ledger) throw new Error('Event has not funded.');
  const { events } = await server.getEvents({
    startLedger: ledger, endLedger: ledger + 1,
    filters: [{ type: 'contract', contractIds: [event.id], topics: [[xdr.ScVal.scvSymbol('cohort_funded').toXDR('base64')]] }],
  });
  const matches = events.filter((entry) => entry.ledger === ledger && entry.contractId?.contractId() === event.id);
  if (matches.length !== 1) throw new Error('Funding event is unavailable in the RPC retention window.');
  const hash = matches[0].txHash;
  const receipt = await server.getTransaction(hash);
  if (receipt.status !== rpc.Api.GetTransactionStatus.SUCCESS || receipt.txHash !== hash) {
    throw new Error('The successful settlement transaction is not available from this RPC.');
  }
  return verifyReceipt(receipt, event);
}
