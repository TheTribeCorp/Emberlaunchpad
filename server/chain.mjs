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

/**
 * Confirm a website trade is real and return its XRP value for the earnings record.
 * The developer fee payment must be validated, sent by the trader to the token
 * owner, and match the fee amount. The trade must be a validated OfferCreate by
 * the same wallet on the same token.
 */
export async function verifyDevTradeOnChain({ network, side, issuer, currencyCode, traderAddress, owner, feeDrops, feeTxHash, tradeTxHash }) {
  let feeTx;
  try {
    feeTx = await rpc(network, 'tx', [{ transaction: feeTxHash }]);
  } catch (error) {
    throw new ApiError(422, `The fee payment could not be read from the ledger. ${error.message}`);
  }
  if (feeTx.validated !== true) throw new ApiError(422, 'The fee payment is not validated on the ledger yet.');
  if (feeTx.meta?.TransactionResult !== 'tesSUCCESS') throw new ApiError(422, 'The fee payment did not succeed on the ledger.');
  if (feeTx.TransactionType !== 'Payment') throw new ApiError(422, 'The fee transaction is not a payment.');
  if (feeTx.Account !== traderAddress) throw new ApiError(422, 'The fee payment was not sent by the trader wallet.');
  if (feeTx.Destination !== owner) throw new ApiError(422, 'The fee payment was sent to the wrong address.');
  if (typeof feeTx.Amount !== 'string' || String(feeTx.Amount) !== String(feeDrops)) {
    throw new ApiError(422, 'The fee payment amount does not match the developer fee.');
  }

  let tradeTx;
  try {
    tradeTx = await rpc(network, 'tx', [{ transaction: tradeTxHash }]);
  } catch (error) {
    throw new ApiError(422, `The trade could not be read from the ledger. ${error.message}`);
  }
  if (tradeTx.validated !== true) throw new ApiError(422, 'The trade is not validated on the ledger yet.');
  if (tradeTx.meta?.TransactionResult !== 'tesSUCCESS') throw new ApiError(422, 'The trade did not succeed on the ledger.');
  if (tradeTx.TransactionType !== 'OfferCreate') throw new ApiError(422, 'The trade transaction is not an offer.');
  if (tradeTx.Account !== traderAddress) throw new ApiError(422, 'The trade was not sent by the trader wallet.');
  const issuedMatches = (value) => value && value.currency === currencyCode && value.issuer === issuer;
  if (side === 'buy') {
    if (!issuedMatches(tradeTx.TakerPays)) throw new ApiError(422, 'The trade is not a buy of this token.');
    const tradeXrpDrops = BigInt(tradeTx.TakerGets);
    return { tradeXrpDrops, resolvedFeeDrops: BigInt(feeDrops) };
  }
  if (!issuedMatches(tradeTx.TakerGets)) throw new ApiError(422, 'The trade is not a sell of this token.');
  // For a sell, the XRP received is the change in the trader's XRP balance.
  let balanceChange = 0n;
  for (const node of tradeTx.meta?.AffectedNodes ?? []) {
    const data = node.ModifiedNode ?? node.DeletedNode ?? node.CreatedNode;
    if (!data || data.LedgerEntryType !== 'AccountRoot') continue;
    const account = data.FinalFields?.Account ?? data.NewFields?.Account;
    if (account !== traderAddress) continue;
    const before = BigInt(data.PreviousFields?.Balance ?? data.FinalFields?.Balance ?? '0');
    const after = BigInt(data.FinalFields?.Balance ?? '0');
    if (after > before) balanceChange = after - before;
  }
  return { tradeXrpDrops: balanceChange, resolvedFeeDrops: BigInt(feeDrops) };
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
