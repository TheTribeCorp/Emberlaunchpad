import {
  ApiError,
  BLACKHOLE_ADDRESS,
  LSF_ALLOW_TRUST_LINE_LOCKING,
  LSF_DISABLE_MASTER,
  NETWORK_MAP,
} from './config.mjs';

const reservesCache = new Map();

export async function rpc(networkKey, method, params = []) {
  const net = NETWORK_MAP[networkKey];
  if (!net) throw new Error(`Unknown network: ${networkKey}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(net.rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`XRPL RPC returned HTTP ${response.status}`);
    const json = await response.json();
    if (json.error || json.result?.error) {
      const error = new Error(
        json.result?.error_message ?? json.error_message ?? json.result?.error ?? json.error,
      );
      error.rpcCode = json.result?.error ?? json.error;
      throw error;
    }
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Read live reserve values. Falls back to the well-known mainnet values if the RPC is down. */
export async function getReserves(networkKey) {
  const cached = reservesCache.get(networkKey);
  if (cached && Date.now() - cached.at < 15_000) return cached.value;

  try {
    const result = await rpc(networkKey, 'server_state');
    const ledger = result.state?.validated_ledger;
    const value = {
      baseDrops: String(ledger?.reserve_base ?? '1000000'),
      incDrops: String(ledger?.reserve_inc ?? '200000'),
      live: true,
    };
    reservesCache.set(networkKey, { at: Date.now(), value });
    return value;
  } catch {
    return { baseDrops: '1000000', incDrops: '200000', live: false };
  }
}

export async function getAccountBalanceDrops(network, address) {
  try {
    const info = await rpc(network, 'account_info', [{ account: address, ledger_index: 'validated' }]);
    return BigInt(info.account_data?.Balance ?? '0');
  } catch (error) {
    if (error.rpcCode === 'actNotFound') return 0n;
    throw error;
  }
}

/** Confirm the launch fee payment is validated on-ledger and matches the expected amount. */
export async function verifyFeePaymentOnChain({ network, hash, owner, feeAddress, feeDrops }) {
  let tx;
  try {
    tx = await rpc(network, 'tx', [{ transaction: hash }]);
  } catch (error) {
    throw new ApiError(422, `The launch fee payment could not be read from the ledger. ${error.message}`);
  }
  if (tx.validated !== true) {
    throw new ApiError(422, 'The launch fee payment is not validated on the ledger yet.');
  }
  if (tx.meta?.TransactionResult !== 'tesSUCCESS') {
    throw new ApiError(422, 'The launch fee payment did not succeed on the ledger.');
  }
  if (tx.TransactionType !== 'Payment') {
    throw new ApiError(422, 'The launch fee transaction is not a payment.');
  }
  if (tx.Account !== owner) {
    throw new ApiError(422, 'The launch fee payment was not sent by the launcher wallet.');
  }
  if (tx.Destination !== feeAddress) {
    throw new ApiError(422, 'The launch fee payment was sent to the wrong address.');
  }
  if (String(tx.Amount) !== String(feeDrops)) {
    throw new ApiError(422, 'The launch fee payment amount is not the expected launch fee.');
  }
  return { hash: tx.hash ?? hash, feeDrops: String(feeDrops) };
}

function isBlackholed(accountData) {
  const flags = Number(accountData?.Flags ?? 0) >>> 0;
  return (
    (flags & LSF_DISABLE_MASTER) !== 0 &&
    accountData?.RegularKey === BLACKHOLE_ADDRESS
  );
}

/**
 * Confirm on-ledger that the launch is real and un-ruggable:
 * - issuer and LP account are blackholed
 * - both have no signer list
 * - a token/XRP AMM exists and the blackholed LP account holds its LP tokens
 */
export async function verifyLaunchOnChain({ network, issuer, pool, currencyCode }) {
  let issuerInfo;
  let poolInfo;
  let ammInfo;
  let issuerSigners;
  let poolSigners;

  try {
    [issuerInfo, poolInfo, ammInfo, issuerSigners, poolSigners] = await Promise.all([
      rpc(network, 'account_info', [{ account: issuer, ledger_index: 'validated' }]),
      rpc(network, 'account_info', [{ account: pool, ledger_index: 'validated' }]),
      rpc(network, 'amm_info', [
        {
          asset: { currency: 'XRP' },
          asset2: { currency: currencyCode, issuer },
          ledger_index: 'validated',
        },
      ]),
      rpc(network, 'account_objects', [
        { account: issuer, type: 'signer_list', ledger_index: 'validated' },
      ]),
      rpc(network, 'account_objects', [
        { account: pool, type: 'signer_list', ledger_index: 'validated' },
      ]),
    ]);
  } catch (error) {
    throw new ApiError(
      422,
      `The launch could not be verified on the ${NETWORK_MAP[network]?.label ?? network} ledger yet. ${error.message}`,
    );
  }

  if (!isBlackholed(issuerInfo.account_data)) {
    throw new ApiError(422, 'The issuer account is not blackholed on the ledger.');
  }
  if (!isBlackholed(poolInfo.account_data)) {
    throw new ApiError(422, 'The LP account is not blackholed on the ledger.');
  }
  if ((issuerSigners.account_objects?.length ?? 0) > 0 || (poolSigners.account_objects?.length ?? 0) > 0) {
    throw new ApiError(422, 'A blackholed account still has a signer list.');
  }
  if ((Number(issuerInfo.account_data?.Flags ?? 0) & LSF_ALLOW_TRUST_LINE_LOCKING) === 0) {
    throw new ApiError(
      422,
      'The issuer did not turn on Allow Trust Line Locking, so this token cannot be used in escrow.',
    );
  }

  const amm = ammInfo.amm;
  const lp = amm?.lp_token;
  if (!amm || !lp?.currency || !lp?.issuer) {
    throw new ApiError(422, 'The token/XRP AMM pool was not found on the ledger.');
  }

  let lpLine = null;
  try {
    const lines = await rpc(network, 'account_lines', [
      { account: pool, peer: lp.issuer, ledger_index: 'validated' },
    ]);
    lpLine = (lines.lines ?? []).find(
      (line) => line.currency === lp.currency && line.account === lp.issuer,
    );
  } catch {
    lpLine = null;
  }
  if (!lpLine || !(Number(lpLine.balance) > 0)) {
    throw new ApiError(422, 'The blackholed LP account does not hold the pool LP tokens.');
  }

  return {
    lpTokenCurrency: lp.currency,
    lpTokenIssuer: lp.issuer,
    ammAccount: amm.account ?? lp.issuer,
    lpBalance: lpLine.balance,
  };
}
