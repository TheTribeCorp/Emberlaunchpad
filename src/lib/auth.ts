import { sign as signKeypair } from 'ripple-keypairs';
import { apiPost } from './api';
import type { AuthSession, NetworkKey, WalletConnection } from './types';
import { getNetwork } from './networks';

export function utf8ToHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildAuthMessage({
  address,
  statement,
  origin,
  chainId,
  nonce,
  issuedAt,
}: {
  address: string;
  statement: string;
  origin: string;
  chainId: string;
  nonce: string;
  issuedAt: string;
}): string {
  return [
    address,
    '',
    statement,
    '',
    `URI: ${origin}`,
    'Version: 1',
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join('\n');
}

interface NonceResponse {
  nonce: string;
  expiresAt: number;
  statement: string;
  networkId: number;
  chain: string;
}

export type AuthPurpose = 'launch' | 'edit' | 'escrow' | 'farm';

/**
 * Proves control of the connected wallet.
 * - Imported wallets sign the CAIP-122 message locally; the key never leaves the page.
 */
export async function signInWithWallet({
  connection,
  network,
  purpose,
  origin,
}: {
  connection: WalletConnection;
  network: NetworkKey;
  purpose: AuthPurpose;
  origin: string;
}): Promise<AuthSession> {
  if (connection.network !== network) {
    throw new Error(`Your wallet is on ${getNetwork(connection.network).label}. Switch to ${getNetwork(network).label} first.`);
  }

  const nonceResponse = await apiPost<NonceResponse>('/api/auth/nonce', {
    address: connection.address,
    network,
    purpose,
  });

  const issuedAt = new Date().toISOString();
  const message = buildAuthMessage({
    address: connection.address,
    statement: nonceResponse.statement,
    origin,
    chainId: getNetwork(network).chain,
    nonce: nonceResponse.nonce,
    issuedAt,
  });
  const signature = signKeypair(utf8ToHex(message), connection.wallet.privateKey);
  const proof = {
    mode: 'caip122',
    address: connection.address,
    publicKey: connection.wallet.publicKey,
    signature,
    message,
  };

  return apiPost<AuthSession>('/api/auth/verify', { nonce: nonceResponse.nonce, network, purpose, proof });
}

export async function uploadLogo(dataUrl: string, sessionToken: string): Promise<string> {
  const result = await apiPost<{ url: string }>('/api/assets', { dataUrl }, sessionToken);
  return result.url;
}

export function describeWalletError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? 'Wallet request failed.');
  }
  return 'Wallet request failed.';
}
