/**
 * Ember dev escrow.
 *
 * A launched token can lock the developer's dev claim tokens in an XRPL token
 * escrow until a release time. When the time passes, the bot sends EscrowFinish
 * and the tokens move to the developer's wallet.
 *
 * Token escrow needs:
 * - the issuer's Allow Trust Line Locking flag (asfAllowTrustLineLocking = 17)
 * - a FinishAfter time and a CancelAfter time (CancelAfter is required for tokens)
 */
import crypto from 'node:crypto';
import { Client } from 'xrpl';
import { LSF_ALLOW_TRUST_LINE_LOCKING, NETWORK_MAP, isNetwork } from './config.mjs';
import { rpc } from './chain.mjs';

// Message shown for old tokens whose issuer did not turn on Allow Trust Line Locking.
export const TOKEN_ESCROW_FLAG_MESSAGE =
  'This token cannot be escrowed. Its issuer did not turn on Allow Trust Line Locking.';

// Seconds between the Unix epoch (1970) and the Ripple epoch (2000-01-01).
export const RIPPLE_EPOCH_OFFSET = 946_684_800;
// Keep the escrow cancellable for a year after release if the finish never happens.
export const ESCROW_CANCEL_WINDOW_SECONDS = 365 * 24 * 60 * 60;
// Minimum release delay from the moment the escrow is created.
export const ESCROW_MIN_DELAY_SECONDS = 12;
// Token escrows need a CancelAfter time. Use the largest value so a claim-later
// escrow stays claimable for as long as the ledger allows.
export const ESCROW_MAX_CANCEL_AFTER = 0xffffffff;

/**
 * Make a new PREIMAGE-SHA-256 crypto-condition for a claim-later escrow.
 * The condition goes on the ledger. Keep the fulfillment secret; it releases the tokens.
 */
export function createClaimCondition() {
  const preimage = crypto.randomBytes(32);
  const hash = crypto.createHash('sha256').update(preimage).digest();
  const condition = Buffer.concat([
    Buffer.from('A0258020', 'hex'),
    hash,
    Buffer.from('810120', 'hex'),
  ])
    .toString('hex')
    .toUpperCase();
  const fulfillment = Buffer.concat([Buffer.from('A0228020', 'hex'), preimage])
    .toString('hex')
    .toUpperCase();
  return { condition, fulfillment };
}

export function unixToRipple(unixSeconds) {
  return Number(unixSeconds) - RIPPLE_EPOCH_OFFSET;
}

export function rippleToUnix(rippleSeconds) {
  return Number(rippleSeconds) + RIPPLE_EPOCH_OFFSET;
}

/** True when the token issuer allows its trust line tokens in escrow. Defaults to true if the lookup fails. */
export async function issuerAllowsTokenEscrow({ network, issuer }) {
  try {
    const info = await rpc(network, 'account_info', [{ account: issuer, ledger_index: 'validated' }]);
    return (Number(info.account_data?.Flags ?? 0) & LSF_ALLOW_TRUST_LINE_LOCKING) !== 0;
  } catch {
    return true;
  }
}

/**
 * Lock a user's tokens in a native XRPL token escrow until FinishAfter.
 * The same wallet is the destination, so the tokens return to it at release.
 */
export async function createTokenEscrow({
  network,
  wallet,
  destination,
  issuer,
  currencyCode,
  amount,
  finishAfterUnix,
  cancelAfterUnix,
}) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const client = new Client(NETWORK_MAP[network].wss);
  await client.connect();
  try {
    const tx = {
      TransactionType: 'EscrowCreate',
      Account: wallet.address,
      Destination: destination ?? wallet.address,
      Amount: {
        currency: currencyCode,
        issuer,
        value: String(amount),
      },
      FinishAfter: unixToRipple(finishAfterUnix),
      CancelAfter: unixToRipple(cancelAfterUnix),
    };
    const prepared = await client.autofill(tx);
    if (prepared.Fee != null) prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
    if (prepared.LastLedgerSequence != null) {
      prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
    }
    const sequence = prepared.Sequence;
    const signed = wallet.sign(prepared);
    let response;
    try {
      response = await client.submitAndWait(signed.tx_blob, { failHard: true });
    } catch (error) {
      const detail = String(error?.message ?? error);
      if (/tecNO_PERMISSION/.test(detail)) throw new Error(TOKEN_ESCROW_FLAG_MESSAGE);
      throw new Error(`EscrowCreate failed: ${detail}`);
    }
    const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
    if (code === 'tecNO_PERMISSION') throw new Error(TOKEN_ESCROW_FLAG_MESSAGE);
    if (code !== 'tesSUCCESS') {
      const detail = response.result?.engine_result_message ?? '';
      throw new Error(`EscrowCreate failed with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
    }
    return { hash: response.result?.hash ?? signed.hash, sequence };
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

/** Send EscrowFinish for a token escrow. Add condition and fulfillment for a conditional escrow. */
export async function finishTokenEscrow({ network, wallet, owner, sequence, condition, fulfillment }) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const client = new Client(NETWORK_MAP[network].wss);
  await client.connect();
  try {
    const tx = {
      TransactionType: 'EscrowFinish',
      Account: wallet.address,
      Owner: owner,
      OfferSequence: Number(sequence),
    };
    if (condition && fulfillment) {
      tx.Condition = condition;
      tx.Fulfillment = fulfillment;
    }
    const prepared = await client.autofill(tx);
    const signed = wallet.sign(prepared);
    const response = await client.submitAndWait(signed.tx_blob);
    const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
    if (code !== 'tesSUCCESS') {
      const detail = response.result?.engine_result_message ?? '';
      throw new Error(`EscrowFinish failed with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
    }
    return response.result?.hash ?? signed.hash;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}
