import { Client, isValidClassicAddress, type SubmittableTransaction, type Wallet } from 'xrpl';
import { getNetwork } from './networks';
import type { NetworkKey, PresaleSetup, PresaleSetupStepId } from './types';

export const PRESALE_SETUP_STEPS: Array<{ id: PresaleSetupStepId; label: string }> = [
  { id: 'fundIssuer', label: 'Fund the issuer account' },
  { id: 'fundEscrow', label: 'Fund the presale escrow account' },
  { id: 'feePayment', label: 'Pay the 2 XRP service fee' },
  { id: 'devTrust', label: 'Open your dev token trust line' },
];

/* eslint-disable @typescript-eslint/no-explicit-any */

async function submitLocalTx(
  client: Client,
  wallet: Wallet,
  tx: Record<string, unknown>,
): Promise<string> {
  const maxAttempts = 4;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
    try {
      const prepared = (await client.autofill({
        ...tx,
        Account: wallet.address,
      } as unknown as SubmittableTransaction)) as unknown as Record<string, unknown>;
      if (prepared.Fee != null) {
        prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
      }
      if (prepared.LastLedgerSequence != null) {
        prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
      }
      const signed = wallet.sign(prepared as unknown as SubmittableTransaction);
      const response = (await client.submitAndWait(signed.tx_blob, { failHard: true })) as unknown as {
        result?: {
          hash?: string;
          meta?: { TransactionResult?: string };
          engine_result?: string;
          engine_result_message?: string;
        };
      };
      const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
      if (code !== 'tesSUCCESS') {
        throw new Error(
          `Transaction failed on-ledger with ${code ?? 'an unknown error'}${response.result?.engine_result_message ? `: ${response.result.engine_result_message}` : ''}.`,
        );
      }
      return response.result?.hash ?? signed.hash;
    } catch (error) {
      lastError = error;
      const message = String((error as { message?: unknown })?.message ?? error);
      const retryable =
        /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
          message,
        );
      if (!retryable || attempt === maxAttempts - 1) throw error;
    }
  }
  throw lastError;
}

/**
 * Run the launcher-side setup transactions for a presale:
 * fund the issuer, fund the escrow, pay the service fee and open the dev trust line.
 * The Ember API then runs the issuer and pool setup and makes the presale live.
 */
export async function executePresaleSetup({
  network,
  wallet,
  setup,
  onStep,
}: {
  network: NetworkKey;
  wallet: Wallet;
  setup: PresaleSetup;
  onStep?: (id: PresaleSetupStepId, status: 'active' | 'done' | 'error', error?: string) => void;
}): Promise<Partial<Record<PresaleSetupStepId, string>>> {
  if (!isValidClassicAddress(setup.issuer) || !isValidClassicAddress(setup.escrow)) {
    throw new Error('The presale accounts are not ready. Try again.');
  }
  if (!isValidClassicAddress(setup.feeAddress)) {
    throw new Error('The fee wallet address is not ready. Reload the page and try again.');
  }
  const client = new Client(getNetwork(network).wss);
  await client.connect();
  const txs: Partial<Record<PresaleSetupStepId, string>> = {};
  try {
    const run = async (id: PresaleSetupStepId, tx: Record<string, unknown>) => {
      onStep?.(id, 'active');
      try {
        const hash = await submitLocalTx(client, wallet, tx);
        txs[id] = hash;
        onStep?.(id, 'done');
        return hash;
      } catch (error) {
        onStep?.(id, 'error', error instanceof Error ? error.message : 'The transaction failed.');
        throw error;
      }
    };

    await run('fundIssuer', {
      TransactionType: 'Payment',
      Destination: setup.issuer,
      Amount: setup.issuerFundingDrops,
    });
    await run('fundEscrow', {
      TransactionType: 'Payment',
      Destination: setup.escrow,
      Amount: setup.escrowFundingDrops,
    });
    await run('feePayment', {
      TransactionType: 'Payment',
      Destination: setup.feeAddress,
      Amount: setup.feeDrops,
    });
    if (setup.devTrustRequired) {
      await run('devTrust', {
        TransactionType: 'TrustSet',
        LimitAmount: {
          currency: setup.currencyCode,
          issuer: setup.issuer,
          value: '1000000000000000',
        },
      });
    }
    return txs;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore disconnect errors */
    }
  }
}
