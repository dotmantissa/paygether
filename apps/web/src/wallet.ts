import { getAddress, getNetwork, isAllowed, isConnected, requestAccess, signTransaction } from '@stellar/varial-sdk';
import { StrKey } from '@stellar/stellar-sdk';
import type { Transaction } from '@stellar/stellar-sdk';
import { NETWORK } from '@paygether/checkout';
import { verifiedSignature } from '@paygether/checkout/transactions';

export interface Wallet {
  address: string;
  testnet: boolean;
}

export function isTestnetWallet(network: string, networkPassphrase: string): boolean {
  return network === 'TESTNET' && networkPassphrase === NETWORK;
}

async function detectWallet() {
  const detected = await isConnected();
  if (!detected.isConnected || detected.error) throw new Error('Install or unlock Varial Wallet, then connect again.');
}

export async function connectWallet(): Promise<Wallet> {
  await detectWallet();
  const access = await requestAccess();
  if (access.error || !StrKey.isValidEd25519PublicKey(access.address)) throw new Error('Varial did not share an account. Unlock it and grant access.');
  return readAuthorizedWallet();
}

async function walletIdentity(): Promise<Wallet> {
  const permission = await isAllowed();
  if (permission.error || !permission.isAllowed) throw new Error('Connect Varial and allow PayGETHER to access your wallet.');
  const [account, network] = await Promise.all([getAddress(), getNetwork()]);
  if (account.error || network.error || !StrKey.isValidEd25519PublicKey(account.address)) {
    throw new Error('Varial is disconnected or locked. Connect again before signing.');
  }
  return { address: account.address, testnet: isTestnetWallet(network.network, network.networkPassphrase) };
}

async function readAuthorizedWallet(): Promise<Wallet> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => reject(new Error('Varial didn’t respond. Unlock it and check your wallet again.')), 4000);
  });
  try {
    return await Promise.race([walletIdentity(), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

export async function readWallet(): Promise<Wallet> {
  await detectWallet();
  return readAuthorizedWallet();
}

export function watchWallet(update: (wallet: Wallet | null) => void): () => void {
  let timer: number | undefined;
  let reading = false;
  let stopped = false;
  const refresh = async () => {
    window.clearTimeout(timer);
    if (stopped || reading || document.hidden) return;
    reading = true;
    const current = await readWallet().catch(() => null);
    reading = false;
    if (stopped) return;
    update(current);
    if (current && !document.hidden) timer = window.setTimeout(refresh, 3000);
  };
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  void refresh();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
  };
}

export async function signWithWallet(transaction: Transaction): Promise<Transaction> {
  const live = await readWallet();
  if (!live.testnet) throw new Error('Switch Varial to Stellar Testnet before signing.');
  if (live.address !== transaction.source) throw new Error('The active Varial wallet changed. Reconnect and review again.');
  const result = await signTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK, address: live.address,
  });
  if (result.error || !result.signedTxXdr) throw new Error('Varial did not sign. No transaction was submitted.');
  return verifiedSignature(transaction, result.signedTxXdr, result.signerAddress);
}
