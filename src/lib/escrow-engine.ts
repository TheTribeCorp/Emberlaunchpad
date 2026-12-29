import { Client, type Wallet } from 'xrpl';
import { getNetwork } from './networks';
import type { NetworkKey } from './types';

export const RIPPLE_EPOCH_OFFSET = 946_684_800;
export const ESCROW_CANCEL_WINDOW_SECONDS = 365 * 24 * 60 * 60;
export const ESCROW_MIN_DELAY_SECONDS = 30;

export const TOKEN_ESCROW_FLAG_MESSAGE =
  'This token cannot be escrowed. Its issuer did not turn on Allow Trust Line Locking.';

export interface EscrowHolding {
  issuer: string;
  currencyCode: string;
  ticker: string;
  name: string;
  balance: string;
  logoUrl: string | null;
  tokenId: string | null;
  lockable?: boolean;
  lockMessage?: string | null;
}

export interface EscrowRow {
  id: string;
  network: NetworkKey;
  owner: string;
  issuer: string;
  currencyCode: string;
  ticker: string | null;
  amount: string;
  beginAt: number;
  finishAfter: number;
  cancelAfter: number;
  sequence: number;
  createTxHash: string | null;
  finishTxHash: string | null;
  status: string;
  createdAt: string;
}

function unixToRipple(seconds: number): number {
  return seconds - RIPPLE_EPOCH_OFFSET;
}

function issuedValue(raw: string): string {
  const clean = raw.trim().replace(/,/g, '');
  if (!/^\d{1,16}(\.\d{1,12})?$/.test(clean)) throw new Error('Enter a valid token amount.');
  if (!(Number(clean) > 0)) throw new Error('Enter a token amount above zero.');
  if (clean.includes('.')) return clean.replace(/0+$/, '').replace(/\.$/, '');
  return clean;
}

function resultCode(result: unknown): string | null {
  const value = result as { meta?: { TransactionResult?: string }; engine_result?: string } | undefined;
  return value?.meta?.TransactionResult ?? value?.engine_result ?? null;
}

/** Lock tokens in a native XRPL token escrow. The same wallet gets them back at release. */
export async function createEscrowOnChain({
  network,
  wallet,
  issuer,
  currencyCode,
  amount,
  finishAfterUnix,
  cancelAfterUnix,
}: {
  network: NetworkKey;
  wallet: Wallet;
  issuer: string;
  currencyCode: string;
  amount: string;
  finishAfterUnix: number;
  cancelAfterUnix: number;
}): Promise<{ txHash: string; sequence: number }> {
  const client = new Client(getNetwork(network).wss);
  await client.connect();
  try {
    const prepared = await client.autofill({
      TransactionType: 'EscrowCreate',
      Account: wallet.address,
      Destination: wallet.address,
      Amount: {
        currency: currencyCode,
        issuer,
        value: issuedValue(amount),
      },
      FinishAfter: unixToRipple(finishAfterUnix),
      CancelAfter: unixToRipple(cancelAfterUnix),
    });
    const sequence = Number((prepared as unknown as { Sequence?: number }).Sequence ?? 0);
    const signed = wallet.sign(prepared);
    let response;
    try {
      response = await client.submitAndWait(signed.tx_blob, { failHard: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The ledger rejected the escrow.';
      if (/tecNO_PERMISSION/.test(detail)) throw new Error(TOKEN_ESCROW_FLAG_MESSAGE);
      throw new Error(`Escrow failed: ${detail}`);
    }
    const result = response.result as unknown as { hash?: string } | undefined;
    const code = resultCode(response.result);
    if (code === 'tecNO_PERMISSION') throw new Error(TOKEN_ESCROW_FLAG_MESSAGE);
    if (code !== 'tesSUCCESS') {
      throw new Error(`Escrow failed on-ledger with ${code ?? 'an unknown error'}.`);
    }
    return { txHash: result?.hash ?? signed.hash, sequence };
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

/** Claim an escrow after its end date. The tokens return to the owner wallet. */
export async function finishEscrowOnChain({
  network,
  wallet,
  owner,
  sequence,
}: {
  network: NetworkKey;
  wallet: Wallet;
  owner: string;
  sequence: number;
}): Promise<{ txHash: string }> {
  const client = new Client(getNetwork(network).wss);
  await client.connect();
  try {
    const prepared = await client.autofill({
      TransactionType: 'EscrowFinish',
      Account: wallet.address,
      Owner: owner,
      OfferSequence: Number(sequence),
    });
    const signed = wallet.sign(prepared);
    let response;
    try {
      response = await client.submitAndWait(signed.tx_blob, { failHard: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The ledger rejected the claim.';
      throw new Error(`Claim failed: ${detail}`);
    }
    const result = response.result as unknown as { hash?: string } | undefined;
    const code = resultCode(response.result);
    if (code !== 'tesSUCCESS') {
      throw new Error(`Claim failed on-ledger with ${code ?? 'an unknown error'}.`);
    }
    return { txHash: result?.hash ?? signed.hash };
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}
