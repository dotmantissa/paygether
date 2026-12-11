import { getAddress, getNetwork, isConnected, requestAccess, signTransaction } from '@stellar/varial-sdk';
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

export async function connectWallet(): Promise<Wallet> {
  const detected = await isConnected();
  if (!detected.isConnected || detected.error) throw new Error('Install or unlock Varial Wallet, then connect again.');
  const access = await requestAccess();
  if (access.error || !StrKey.isValidEd25519PublicKey(access.address)) throw new Error('Varial did not share an account. Unlock it and grant access.');
  return readWallet();
}

export async function readWallet(): Promise<Wallet> {
  const [account, network] = await Promise.all([getAddress(), getNetwork()]);
  if (account.error || network.error || !StrKey.isValidEd25519PublicKey(account.address)) {
    throw new Error('Varial is disconnected or locked. Connect again before signing.');
  }
  return { address: account.address, testnet: isTestnetWallet(network.network, network.networkPassphrase) };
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
