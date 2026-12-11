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
export const SEATS = 3;
export const INVITEES = 4;
const MAX_PRICE = ((1n << 63n) - 1n) / BigInt(SEATS);

export interface Deployment {
  id: string;
  host: string;
  wasmHash: string;
  startLedger: number;
  title: string;
  settlementHash?: string;
}

export interface Catalog {
  network: 'testnet';
  asset: { code: 'USDC'; issuer: string; contractId: string };
  checkouts: Deployment[];
}

export interface Terms {
  host: string;
  asset: string;
  seatPrice: bigint;
  cutoffLedger: number;
  invitees: string[];
}

export interface Funding {
  attendees: string[];
  ledger: number;
  total: bigint;
}

export interface Checkout {
  terms: Terms;
  approved: string[];
  funding: Funding | null;
  status: 'Open' | 'Funded' | 'Expired';
  latestLedger: number;
}

export interface Trustline {
  authorized: boolean;
  balance: bigint;
  spendable: bigint;
  receivable: bigint;
}

export function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isWallet(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value) && value !== ISSUER;
}

function isLedger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function walletList(value: unknown, max: number, exact = false): value is string[] {
  return Array.isArray(value) && (exact ? value.length === max : value.length <= max)
    && value.every(isWallet) && new Set(value).size === value.length;
}

export function parseCatalog(raw: unknown): Catalog {
  if (!isRecord(raw) || raw.network !== 'testnet' || !isRecord(raw.asset)
    || raw.asset.code !== 'USDC' || raw.asset.issuer !== ISSUER || raw.asset.contractId !== ASSET_ID
    || !Array.isArray(raw.checkouts)) {
    throw new Error('Invalid Testnet catalog or USDC asset identity.');
  }
  const checkouts = raw.checkouts.map((entry: unknown): Deployment => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !StrKey.isValidContract(entry.id)
      || !isWallet(entry.host) || !isHash(entry.wasmHash) || !isLedger(entry.startLedger)
      || typeof entry.title !== 'string' || !entry.title.trim()
      || (entry.settlementHash !== undefined && !isHash(entry.settlementHash))) {
      throw new Error('Invalid checkout deployment.');
    }
    return {
      id: entry.id, host: entry.host, wasmHash: entry.wasmHash, startLedger: entry.startLedger,
      title: entry.title, settlementHash: entry.settlementHash,
    };
  });
  if (new Set(checkouts.map(({ id }) => id)).size !== checkouts.length) {
    throw new Error('Duplicate checkouts in the catalog.');
  }
  return { network: 'testnet', asset: { code: 'USDC', issuer: ISSUER, contractId: ASSET_ID }, checkouts };
}

export async function assertTestnet(server: rpc.Server): Promise<void> {
  if ((await server.getNetwork()).passphrase !== NETWORK) {
    throw new Error('The RPC endpoint is not Stellar Testnet.');
  }
}

const instanceKey = (id: string) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(id).toScAddress(),
  key: xdr.ScVal.scvLedgerKeyContractInstance(),
  durability: xdr.ContractDataDurability.persistent,
}));

export async function verifyDeployment(server: rpc.Server, deployment: Deployment): Promise<void> {
  await assertTestnet(server);
  const checkoutKey = instanceKey(deployment.id);
  const assetKey = instanceKey(ASSET_ID);
  const { entries } = await server.getLedgerEntries(checkoutKey, assetKey);
  const executable = (key: xdr.LedgerKey) => {
    const entry = entries.find(({ key: found }) => found.equals(key))?.val;
    if (entry?.type !== 'contractData' || entry.value.val.type !== 'scvContractInstance') return undefined;
    return entry.value.val.value.executable;
  };
  const wasm = executable(checkoutKey);
  const asset = executable(assetKey);
  if (!wasm || !asset) {
    throw new Error('Checkout or asset not found. It may be archived or Testnet may have reset.');
  }
  if (wasm.type !== 'contractExecutableWasm' || wasm.value.toXDR('hex') !== deployment.wasmHash
    || asset.type !== 'contractExecutableStellarAsset') {
    throw new Error('The live contract or asset does not match the verified deployment.');
  }
}

export function termsXdr(terms: Terms): xdr.ScVal {
  const fields: [string, xdr.ScVal][] = [
    ['asset', Address.fromString(terms.asset).toScVal()],
    ['cutoff_ledger', xdr.ScVal.scvU32(terms.cutoffLedger)],
    ['host', Address.fromString(terms.host).toScVal()],
    ['invitees', addressesXdr(terms.invitees)],
    ['seat_price', nativeToScVal(terms.seatPrice, { type: 'i128' })],
  ];
  return xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}

export const addressesXdr = (addresses: string[]) => xdr.ScVal.scvVec(
  addresses.map((address) => Address.fromString(address).toScVal()),
);

export function decodeFunding(raw: unknown, terms: Terms): Funding {
  if (!isRecord(raw) || !walletList(raw.attendees, SEATS, true)
    || !raw.attendees.every((attendee) => terms.invitees.includes(attendee))
    || !isLedger(raw.ledger) || raw.ledger >= terms.cutoffLedger
    || raw.total !== terms.seatPrice * BigInt(SEATS)) {
    throw new Error('Invalid funded record.');
  }
  return { attendees: raw.attendees, ledger: raw.ledger, total: raw.total };
}

export function decodeCheckout(raw: unknown, deployment: Deployment, latestLedger: number): Checkout {
  if (!isRecord(raw) || !isRecord(raw.terms) || !walletList(raw.approved, INVITEES)) {
    throw new Error('Invalid checkout state.');
  }
  const { host, asset, seat_price: seatPrice, cutoff_ledger: cutoffLedger, invitees } = raw.terms;
  if (host !== deployment.host || asset !== ASSET_ID || typeof seatPrice !== 'bigint'
    || seatPrice <= 0n || seatPrice > MAX_PRICE || !isLedger(cutoffLedger)
    || cutoffLedger <= deployment.startLedger || !walletList(invitees, INVITEES, true)
    || invitees.includes(deployment.host) || !raw.approved.every((attendee) => invitees.includes(attendee))) {
    throw new Error('On-chain terms do not match the deployment.');
  }
  const terms = { host, asset, seatPrice, cutoffLedger, invitees };
  if (!Array.isArray(raw.funding)
    || !((raw.funding[0] === 'Unfunded' && raw.funding.length === 1) || (raw.funding[0] === 'Funded' && raw.funding.length === 2))) {
    throw new Error('Invalid funding state tag.');
  }
  const funding = raw.funding[0] === 'Funded' ? decodeFunding(raw.funding[1], terms) : null;
  const [status] = Array.isArray(raw.status) ? raw.status : [];
  if ((funding && (status !== 'Funded' || funding.ledger < deployment.startLedger || raw.approved.length))
    || (!funding && status !== 'Open' && status !== 'Expired')) {
    throw new Error('On-chain status and funding record disagree.');
  }
  return { terms, approved: raw.approved, funding, status, latestLedger };
}

async function readValue(server: rpc.Server, source: string, contract: string, method: string, ...args: xdr.ScVal[]) {
  const transaction = new TransactionBuilder(new Account(source, '0'), { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(0)
    .build();
  const simulation = await server.simulateTransaction(transaction);
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
    throw new Error(`Could not read ${method} from Testnet.`);
  }
  return { value: scValToNative(simulation.result.retval) as unknown, latestLedger: simulation.latestLedger };
}

export async function readCheckout(server: rpc.Server, deployment: Deployment): Promise<Checkout> {
  const { value, latestLedger } = await readValue(server, deployment.host, deployment.id, 'get_checkout');
  return decodeCheckout(value, deployment, latestLedger);
}

export async function readAllowance(server: rpc.Server, deployment: Deployment, attendee: string): Promise<bigint> {
  const { value } = await readValue(server, deployment.host, ASSET_ID, 'allowance',
    Address.fromString(attendee).toScVal(), Address.fromString(deployment.id).toScVal());
  if (typeof value !== 'bigint' || value < 0n) throw new Error('Invalid Testnet allowance.');
  return value;
}

export async function readTrustlines(server: rpc.Server, owners: string[]): Promise<Map<string, Trustline>> {
  const keys = owners.map((owner) => xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
    accountId: Keypair.fromPublicKey(owner).xdrAccountId(), asset: ASSET.toTrustLineXDRObject(),
  })));
  const { entries } = await server.getLedgerEntries(...keys);
  return new Map(entries.map((entry) => {
    if (entry.val.type !== 'trustline' || !entry.val.value.asset.equals(ASSET.toTrustLineXDRObject())) {
      throw new Error('Unexpected Testnet trustline.');
    }
    const line = entry.val.value;
    const owner = StrKey.encodeEd25519PublicKey(line.accountId.value.toXDR());
    const liabilities = line.ext.type === 'v1' ? line.ext.value.liabilities : undefined;
    return [owner, {
      authorized: (line.flags & 1) !== 0,
      balance: line.balance,
      spendable: line.balance - (liabilities?.selling ?? 0n),
      receivable: line.limit - line.balance - (liabilities?.buying ?? 0n),
    }];
  }));
}

export function formatUnits(amount: bigint): string {
  const sign = amount < 0n ? '-' : '';
  const units = amount < 0n ? -amount : amount;
  const whole = units / SCALE;
  const fraction = (units % SCALE).toString().padStart(7, '0').replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}
