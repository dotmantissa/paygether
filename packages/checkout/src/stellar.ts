import {
  Account, Address, Asset, BASE_FEE, Contract, Keypair, Networks, StrKey,
  TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';

export const NETWORK = Networks.TESTNET;
export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const ASSET = new Asset('USDC', ISSUER);
export const ASSET_ID = ASSET.contractId(NETWORK);
export const SCALE = 10_000_000n;
export const MAX_CAPACITY = 10;
export const MAX_RESERVATIONS = 24;
export const MAX_BOOKING_SECONDS = 7 * 86_400;
export const PAGE_SIZE = 12;
export const MAX_PRICE = ((1n << 63n) - 1n) / BigInt(MAX_CAPACITY);
export const SELECTIONS = ['FirstCome', 'Random', 'Manual'] as const;
const STATUSES = ['Open', 'Drawn', 'Funded', 'Expired', 'Cancelled'] as const;

export type Selection = typeof SELECTIONS[number];
export type EventStatus = typeof STATUSES[number];

export interface Deployment {
  network: 'testnet';
  directory: string;
  wasmHash: string;
}

export interface Listing {
  title: string;
  description: string;
  venue: string;
  startsAt: number;
  closesAt: number;
  seatPrice: bigint;
  minimum: number;
  capacity: number;
  selection: Selection;
}

export interface Terms {
  organizer: string;
  listing: Listing;
  cutoffLedger: number;
}

export interface EventRef {
  number: number;
  id: string;
}

export interface Funding {
  attendees: string[];
  ledger: number;
  total: bigint;
}

export interface EventSnapshot extends EventRef {
  terms: Terms;
  reservations: string[];
  draw: string[];
  funding: Funding | null;
  status: EventStatus;
}

export interface Trustline {
  authorized: boolean;
  balance: bigint;
  spendable: bigint;
  receivable: bigint;
}

export const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isWallet = (value: unknown): value is string => typeof value === 'string'
  && StrKey.isValidEd25519PublicKey(value) && value !== ISSUER;
export const isNumber = (value: unknown): value is number => typeof value === 'number'
  && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;

const isContract = (value: unknown): value is string => typeof value === 'string' && StrKey.isValidContract(value);
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const walletList = (value: unknown, limit: number): value is string[] => Array.isArray(value) && value.length <= limit
  && value.every(isWallet) && new Set(value).size === value.length;
const utf8 = new TextEncoder();
const validText = (value: string, max: number) => value.trim().length > 0 && utf8.encode(value).length <= max;

function tag<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (!Array.isArray(value) || value.length !== 1 || !allowed.includes(value[0])) throw new Error('Invalid on-chain state tag.');
  return value[0] as T;
}

export function parseDeployment(raw: unknown): Deployment {
  if (!record(raw) || raw.network !== 'testnet' || !isContract(raw.directory) || !isHash(raw.wasmHash)) {
    throw new Error('Invalid Testnet directory configuration.');
  }
  return { network: 'testnet', directory: raw.directory, wasmHash: raw.wasmHash };
}

export function parseUnits(value: string): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(value.trim());
  if (!match) throw new Error('Enter a USDC amount with up to seven decimal places.');
  const units = BigInt(match[1]) * SCALE + BigInt((match[2] ?? '').padEnd(7, '0'));
  if (units < 1n || units > MAX_PRICE) throw new Error('Enter a positive ticket price within the USDC limit.');
  return units;
}

export function formatUnits(amount: bigint): string {
  const units = amount < 0n ? -amount : amount;
  const fraction = (units % SCALE).toString().padStart(7, '0').replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${units / SCALE}${fraction ? `.${fraction}` : ''}`;
}

export function validateListing(listing: Listing, now?: number): Listing {
  if (!validText(listing.title, 96) || !validText(listing.description, 600) || !validText(listing.venue, 128)) {
    throw new Error('Enter a title, location, and description within their size limits.');
  }
  if (!isNumber(listing.minimum) || !isNumber(listing.capacity) || listing.minimum > listing.capacity || listing.capacity > MAX_CAPACITY) {
    throw new Error(`The minimum must be between 1 and capacity, with at most ${MAX_CAPACITY} tickets.`);
  }
  if (listing.seatPrice < 1n || listing.seatPrice > MAX_PRICE || !SELECTIONS.includes(listing.selection)) {
    throw new Error('Enter a valid ticket price and selection method.');
  }
  if (!Number.isSafeInteger(listing.closesAt) || listing.closesAt < 1 || !Number.isSafeInteger(listing.startsAt)
    || listing.startsAt < listing.closesAt || (now !== undefined && (listing.closesAt - now < 60
      || listing.closesAt - now > MAX_BOOKING_SECONDS || listing.startsAt - now > 366 * 86_400))) {
    throw new Error('Choose a closing time 1 minute to 7 days ahead and an event start after closing, within a year.');
  }
  return listing;
}

const symbol = (value: string) => xdr.ScVal.scvSymbol(value);
export const addressXdr = (address: string) => Address.fromString(address).toScVal();
export const addressesXdr = (addresses: string[]) => xdr.ScVal.scvVec(addresses.map(addressXdr));
export const directoryXdr = () => xdr.ScVal.scvVec([symbol('Directory'), addressXdr(ASSET_ID)]);

export function listingXdr(listing: Listing): xdr.ScVal {
  validateListing(listing);
  const fields = {
    capacity: xdr.ScVal.scvU32(listing.capacity),
    closes_at: nativeToScVal(BigInt(listing.closesAt), { type: 'u64' }),
    description: xdr.ScVal.scvString(listing.description),
    minimum: xdr.ScVal.scvU32(listing.minimum),
    seat_price: nativeToScVal(listing.seatPrice, { type: 'i128' }),
    selection: xdr.ScVal.scvVec([symbol(listing.selection)]),
    starts_at: nativeToScVal(BigInt(listing.startsAt), { type: 'u64' }),
    title: xdr.ScVal.scvString(listing.title),
    venue: xdr.ScVal.scvString(listing.venue),
  };
  return xdr.ScVal.scvMap(Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })));
}

export function decodeRef(raw: unknown): EventRef {
  if (!record(raw) || !isNumber(raw.number) || !isContract(raw.id)) throw new Error('Invalid event directory entry.');
  return { number: raw.number, id: raw.id };
}

export function decodeFunding(raw: unknown, terms: Terms): Funding {
  const { capacity, minimum, seatPrice } = terms.listing;
  if (!record(raw) || !walletList(raw.attendees, capacity) || raw.attendees.length < minimum
    || raw.attendees.includes(terms.organizer) || !isNumber(raw.ledger) || raw.ledger >= terms.cutoffLedger
    || raw.total !== seatPrice * BigInt(raw.attendees.length)) {
    throw new Error('Invalid settled roster, ledger, or total.');
  }
  return { attendees: raw.attendees, ledger: raw.ledger, total: raw.total };
}

export function decodeEvent(raw: unknown, reference: EventRef): EventSnapshot {
  if (!record(raw) || !record(raw.terms) || !record(raw.terms.listing)
    || raw.terms.asset !== ASSET_ID || !isWallet(raw.terms.organizer) || !isNumber(raw.terms.cutoff_ledger)
    || !walletList(raw.reservations, MAX_RESERVATIONS) || !walletList(raw.draw, MAX_RESERVATIONS)
    || [...raw.reservations, ...raw.draw].includes(raw.terms.organizer)) {
    throw new Error('Invalid on-chain event or USDC asset.');
  }
  const { title, description, venue, starts_at, closes_at, seat_price, minimum, capacity, selection } = raw.terms.listing;
  if (typeof title !== 'string' || typeof description !== 'string' || typeof venue !== 'string'
    || typeof starts_at !== 'bigint' || typeof closes_at !== 'bigint' || typeof seat_price !== 'bigint'
    || !isNumber(minimum) || !isNumber(capacity)) throw new Error('Invalid listing fields.');
  const listing = validateListing({ title, description, venue, startsAt: Number(starts_at), closesAt: Number(closes_at),
    seatPrice: seat_price, minimum, capacity, selection: tag(selection, SELECTIONS) });
  const terms = { organizer: raw.terms.organizer, cutoffLedger: raw.terms.cutoff_ledger, listing };
  const status = tag(raw.status, STATUSES);
  const settlement = Array.isArray(raw.funding) ? raw.funding : [];
  const funding = status === 'Funded' && settlement[0] === 'Funded' && settlement.length === 2
    ? decodeFunding(settlement[1], terms) : null;
  const { reservations, draw } = raw;
  if ((status === 'Funded' && (!funding || !funding.attendees.every((address) => reservations.includes(address))))
    || (status !== 'Funded' && (settlement[0] !== 'Unfunded' || settlement.length !== 1))
    || (draw.length > 0 && (listing.selection !== 'Random' || status === 'Open'
      || !reservations.every((address) => draw.includes(address))))
    || (draw.length === 0 && (status === 'Drawn' || (status === 'Funded' && listing.selection === 'Random')))) {
    throw new Error('The on-chain status and roster disagree.');
  }
  return { ...reference, terms, reservations, draw, funding, status };
}

export async function assertTestnet(server: rpc.Server): Promise<void> {
  if ((await server.getNetwork()).passphrase !== NETWORK) throw new Error('The RPC endpoint is not Stellar Testnet.');
}

const instanceKey = (id: string) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(id).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
  durability: xdr.ContractDataDurability.persistent,
}));

export async function verifyDeployment(server: rpc.Server, deployment: Deployment): Promise<void> {
  await assertTestnet(server);
  const directory = instanceKey(deployment.directory);
  const sac = instanceKey(ASSET_ID);
  const { entries } = await server.getLedgerEntries(directory, sac);
  const executable = (key: xdr.LedgerKey) => {
    const entry = entries.find(({ key: found }) => found.equals(key))?.val;
    return entry?.type === 'contractData' && entry.value.val.type === 'scvContractInstance' ? entry.value.val.value.executable : null;
  };
  const wasm = executable(directory);
  if (!wasm || executable(sac)?.type !== 'contractExecutableStellarAsset') {
    throw new Error('Directory or USDC is unavailable. Testnet may have reset or the state may need restoration.');
  }
  if (wasm.type !== 'contractExecutableWasm' || wasm.value.toXDR('hex') !== deployment.wasmHash
    || await readValue(server, deployment.directory, 'directory_asset') !== ASSET_ID) {
    throw new Error('The live directory code or asset does not match the configured deployment.');
  }
}

async function readValue(server: rpc.Server, contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const transaction = new TransactionBuilder(new Account(ISSUER, '0'), { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(contract).call(method, ...args)).setTimeout(0).build();
  const simulation = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationRestore(simulation)) throw new Error('Archived contract state needs to be restored before it can be read.');
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) throw new Error(`Could not read ${method} from Testnet.`);
  return scValToNative(simulation.result.retval);
}

export async function readPage(server: rpc.Server, deployment: Deployment, before = 0): Promise<EventRef[]> {
  const page = await readValue(server, deployment.directory, 'page', xdr.ScVal.scvU32(before), xdr.ScVal.scvU32(PAGE_SIZE));
  if (!Array.isArray(page) || page.length > PAGE_SIZE) throw new Error('Invalid event directory page.');
  const rows = page.map(decodeRef);
  if (rows.some((entry, index) => (before && entry.number >= before) || (index > 0 && entry.number !== rows[index - 1].number - 1))) {
    throw new Error('Invalid event directory order.');
  }
  return rows;
}

export async function lookupEvent(server: rpc.Server, deployment: Deployment, number: number): Promise<EventRef | null> {
  const id = await readValue(server, deployment.directory, 'lookup', xdr.ScVal.scvU32(number));
  return id == null ? null : decodeRef({ id, number });
}

export async function readEvent(server: rpc.Server, reference: EventRef): Promise<EventSnapshot> {
  return decodeEvent(await readValue(server, reference.id, 'get_event'), reference);
}

export async function previewRoster(server: rpc.Server, event: EventSnapshot): Promise<string[]> {
  const value = await readValue(server, event.id, 'preview');
  if (!walletList(value, event.terms.listing.capacity)) throw new Error('Invalid proposed roster.');
  return value;
}

export async function readAllowance(server: rpc.Server, reference: EventRef, attendee: string): Promise<bigint> {
  const value = await readValue(server, ASSET_ID, 'allowance', addressXdr(attendee), addressXdr(reference.id));
  if (typeof value !== 'bigint' || value < 0n) throw new Error('Invalid Testnet allowance.');
  return value;
}

export async function readTrustlines(server: rpc.Server, owners: string[]): Promise<Map<string, Trustline>> {
  if (!owners.length) return new Map();
  const asset = ASSET.toTrustLineXDRObject();
  const keys = [...new Set(owners)].map((owner) => xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
    accountId: Keypair.fromPublicKey(owner).xdrAccountId(), asset,
  })));
  const { entries } = await server.getLedgerEntries(...keys);
  return new Map(entries.map((entry) => {
    if (entry.val.type !== 'trustline' || !entry.val.value.asset.equals(asset)) throw new Error('Unexpected Testnet trustline.');
    const line = entry.val.value;
    const owner = StrKey.encodeEd25519PublicKey(line.accountId.value.toXDR());
    const liabilities = line.ext.type === 'v1' ? line.ext.value.liabilities : undefined;
    return [owner, { authorized: (line.flags & 1) !== 0, balance: line.balance,
      spendable: line.balance - (liabilities?.selling ?? 0n), receivable: line.limit - line.balance - (liabilities?.buying ?? 0n) }];
  }));
}
