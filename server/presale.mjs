/**
 * Ember presale (resale) launches.
 *
 * A presale raises XRP from contributors into a per-presale escrow account that
 * the developer does not control. At the end:
 * - If the soft cap is not met, the escrow sends every contribution back.
 * - If the soft cap is met, the token goes live 1 hour after the presale ends:
 *   the raised XRP and the LP tokens open the AMM pool, investors get their
 *   tokens, and the dev tokens are locked in a timed escrow for 2 weeks or
 *   1 month. The issuer and pool/escrow keys are then blackholed.
 *
 * Splits: dev picks up to 50% of supply. The rest is split evenly between
 * presale investors and the AMM pool.
 */
import crypto from 'node:crypto';
import { Client, Wallet } from 'xrpl';
import {
  ApiError,
  BLACKHOLE_ADDRESS,
  LAUNCH_DOMAIN,
  NETWORK_MAP,
  PRESALE_FEE_DROPS,
  PRESALE_GO_LIVE_DELAY_SECONDS,
  PRESALE_LOCK_DAYS,
  PRESALE_MAX_DEV_PERCENT,
  PRESALE_MAX_DURATION_HOURS,
  PRESALE_MAX_GOAL_XRP,
  PRESALE_MILESTONES,
  PRESALE_MIN_CONTRIBUTION_DROPS,
  PRESALE_MIN_DURATION_HOURS,
  PRESALE_MIN_GOAL_XRP,
  domainToHex,
  dropsToXrpString,
  isAddress,
  isNetwork,
  isValidHash,
  normalizeTokenMeta,
  tickerToCurrency,
} from './config.mjs';
import { getReserves, rpc } from './chain.mjs';
import { getFeeInfo } from './fees.mjs';
import { ESCROW_CANCEL_WINDOW_SECONDS, unixToRipple } from './escrow.mjs';
import {
  getPresale,
  getToken,
  insertDevEscrow,
  insertPresale,
  insertPresaleContribution,
  insertToken,
  listEscrowsByOwner,
  listPresaleContributions,
  listPresales,
  updatePresale,
  updatePresaleContribution,
  updateTokenLaunchInfo,
} from './db.mjs';
import { postPresaleAlert, postTokenListing } from './channel.mjs';
import { syncTokenToRegistrySafe } from './toml-registry.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';

const FEE_BUFFER_DROPS = 200_000n;
const TOKEN_PAYMENT_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  if (error && typeof error === 'object') {
    const maybe = error;
    if (maybe.data?.engine_result_message) return String(maybe.data.engine_result_message);
    if (maybe.data?.message) return String(maybe.data.message);
    if (maybe.message) return String(maybe.message);
  }
  return 'The ledger rejected this step.';
}

/* ---------- Supply split ---------- */

/** Dev gets up to 50%. The rest is split evenly between investors and the AMM pool. */
export function splitPresaleSupply(supply, devPercent) {
  const total = BigInt(supply);
  const pct = BigInt(Math.max(0, Math.min(PRESALE_MAX_DEV_PERCENT, Math.round(devPercent))));
  const dev = (total * pct) / 100n;
  const remainder = total - dev;
  const lp = remainder / 2n;
  const investors = remainder - lp;
  const remainingPercent = 100 - Number(pct);
  const lpPercent = Math.floor(remainingPercent / 2);
  return {
    dev,
    investors,
    lp,
    devPercent: Number(pct),
    investorPercent: remainingPercent - lpPercent,
    lpPercent,
  };
}

/* ---------- Input helpers ---------- */

function parseXrpAmount(value, label, min, max) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const raw = String(value).trim().replace(/,/g, '');
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) {
    throw new ApiError(400, `${label} must be an XRP amount with up to 6 decimals.`);
  }
  const [whole, frac = ''] = raw.split('.');
  const drops = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  const xrp = Number(raw);
  if (!Number.isFinite(xrp) || xrp < min || xrp > max) {
    throw new ApiError(400, `${label} must be from ${min} to ${max} XRP.`);
  }
  return drops;
}

export function parseContributionDrops(value) {
  const raw = String(value ?? '').trim().replace(/,/g, '');
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  const drops = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  if (drops < PRESALE_MIN_CONTRIBUTION_DROPS) return null;
  return drops;
}

/** XRP the launcher needs to make a presale live (fee + on-ledger reserves). */
export async function presaleSetupInfo(network, devPercent) {
  const reserves = await getReserves(network);
  const base = BigInt(reserves.baseDrops);
  const inc = BigInt(reserves.incDrops);
  // Issuer: base reserve + tx fee buffer (it sends the token payments).
  const issuerFunding = base + 200_000n;
  // Escrow/pool: base + 3 owner reserves (LP trust line, dev token escrow, AMM) + fee buffer.
  const escrowFunding = base + 3n * inc + 150_000n;
  const devTrustReserve = devPercent > 0 ? inc : 0n;
  const feeBuffer = 100_000n;
  const total = PRESALE_FEE_DROPS + issuerFunding + escrowFunding + devTrustReserve + feeBuffer;
  return {
    issuerFundingDrops: issuerFunding.toString(),
    escrowFundingDrops: escrowFunding.toString(),
    devTrustReserveDrops: devTrustReserve.toString(),
    feeBufferDrops: feeBuffer.toString(),
    feeDrops: PRESALE_FEE_DROPS.toString(),
    totalDrops: total.toString(),
    reservesLive: reserves.live,
  };
}

/* ---------- Draft creation (DB row + issuer/escrow keys) ---------- */

export async function createPresaleDraft(input) {
  if (!isNetwork(input.network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(input.owner)) throw new ApiError(400, 'Enter a valid XRPL address.');
  const meta = normalizeTokenMeta(input);

  const ticker = String(input.ticker ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(ticker)) {
    throw new ApiError(400, 'Ticker must be 3 to 20 letters or numbers.');
  }
  if (ticker === 'XRP') throw new ApiError(400, 'XRP is reserved and cannot be a ticker.');

  const supplyRaw = String(input.supply ?? '').trim().replace(/[,_\s]/g, '');
  if (!/^\d{1,18}$/.test(supplyRaw)) throw new ApiError(400, 'Supply must be a whole number.');
  const supply = BigInt(supplyRaw);
  if (supply < 1n || supply > 1_000_000_000_000_000n) {
    throw new ApiError(400, 'Supply is outside the supported range.');
  }

  const devPercent = Number(input.devPercent ?? 0);
  if (!Number.isInteger(devPercent) || devPercent < 0 || devPercent > PRESALE_MAX_DEV_PERCENT) {
    throw new ApiError(400, `Dev allocation must be a whole number from 0% to ${PRESALE_MAX_DEV_PERCENT}%.`);
  }

  const goalDrops = parseXrpAmount(input.goalXrp, 'Funding goal', PRESALE_MIN_GOAL_XRP, PRESALE_MAX_GOAL_XRP);
  if (goalDrops === null) throw new ApiError(400, 'Enter the funding goal in XRP.');
  const softCapDrops =
    parseXrpAmount(input.softCapXrp, 'Soft cap', PRESALE_MIN_GOAL_XRP, PRESALE_MAX_GOAL_XRP) ?? goalDrops;
  if (softCapDrops > goalDrops) throw new ApiError(400, 'Soft cap cannot be more than the funding goal.');

  const durationHours = Number(input.durationHours);
  if (
    !Number.isInteger(durationHours) ||
    durationHours < PRESALE_MIN_DURATION_HOURS ||
    durationHours > PRESALE_MAX_DURATION_HOURS
  ) {
    throw new ApiError(400, `Presale duration must be ${PRESALE_MIN_DURATION_HOURS} to ${PRESALE_MAX_DURATION_HOURS} hours.`);
  }

  const devLockDays = Number(input.devLockDays);
  if (!PRESALE_LOCK_DAYS.includes(devLockDays)) {
    throw new ApiError(400, 'Dev token lock must be 2 weeks or 1 month.');
  }

  const tradingFee = Number(input.tradingFee ?? 300);
  if (!Number.isInteger(tradingFee) || tradingFee < 0 || tradingFee > 1000) {
    throw new ApiError(400, 'Trading fee must be a whole number from 0 to 1000.');
  }

  const split = splitPresaleSupply(supply, devPercent);
  if (split.lp <= 0n) throw new ApiError(400, 'The AMM pool must receive some token supply.');
  if (split.investors <= 0n) throw new ApiError(400, 'Presale investors must receive some token supply.');

  const feeInfo = getFeeInfo(input.network);
  if (!isAddress(feeInfo.feeAddress)) throw new ApiError(500, 'The fee wallet address is not ready.');
  const setup = await presaleSetupInfo(input.network, devPercent);

  const issuerWallet = Wallet.generate();
  const escrowWallet = Wallet.generate();
  const currencyCode = tickerToCurrency(ticker);
  const now = new Date().toISOString();

  const presale = insertPresale({
    id: crypto.randomUUID(),
    network: input.network,
    owner: input.owner,
    telegramUserId: input.telegramUserId ? String(input.telegramUserId) : null,
    issuer: issuerWallet.classicAddress,
    escrow: escrowWallet.classicAddress,
    currencyCode,
    ...meta,
    ticker,
    supply: supply.toString(),
    devPercent,
    investorPercent: split.investorPercent,
    lpPercent: split.lpPercent,
    devTokens: split.dev.toString(),
    investorTokens: split.investors.toString(),
    lpTokens: split.lp.toString(),
    goalDrops: goalDrops.toString(),
    softCapDrops: softCapDrops.toString(),
    raisedDrops: '0',
    durationHours,
    devLockDays,
    tradingFee,
    status: 'draft',
    feeDrops: setup.feeDrops,
    feeAddress: feeInfo.feeAddress,
    funding: setup,
    issuerSeedEnc: encryptSecret(issuerWallet.seed),
    escrowSeedEnc: encryptSecret(escrowWallet.seed),
    createdAt: now,
    updatedAt: now,
  });

  return {
    presale,
    setup: {
      issuer: presale.issuer,
      escrow: presale.escrow,
      currencyCode,
      feeAddress: feeInfo.feeAddress,
      devTrustRequired: split.dev > 0n,
      launchDomain: LAUNCH_DOMAIN || null,
      ...setup,
    },
  };
}

/* ---------- Transaction helpers ---------- */

async function submitWalletTx(client, wallet, tx) {
  const maxAttempts = 4;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(1500 * attempt);
    try {
      const prepared = await client.autofill({ ...tx, Account: wallet.address });
      if (prepared.Fee != null) {
        prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
      }
      if (prepared.LastLedgerSequence != null) {
        prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
      }
      const sequence = Number(prepared.Sequence);
      const signed = wallet.sign(prepared);
      const response = await client.submitAndWait(signed.tx_blob, { failHard: true });
      const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
      if (code !== 'tesSUCCESS') {
        throw new Error(
          `Transaction failed on-ledger with ${code ?? 'an unknown error'}${response.result?.engine_result_message ? `: ${response.result.engine_result_message}` : ''}.`,
        );
      }
      return { hash: response.result?.hash ?? signed.hash, sequence };
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      const retryable =
        /telCAN_NOT_QUEUE|telINSUFFICIENT_FEE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
          message,
        );
      if (!retryable || attempt === maxAttempts - 1) throw error;
    }
  }
  throw lastError;
}

async function readValidatedTx(network, hash, label) {
  let tx;
  try {
    tx = await rpc(network, 'tx', [{ transaction: String(hash).toUpperCase() }]);
  } catch (error) {
    throw new ApiError(422, `${label} could not be read from the ledger. ${error.message}`);
  }
  if (tx.validated !== true) throw new ApiError(422, `${label} is not validated on the ledger yet.`);
  if (tx.meta?.TransactionResult !== 'tesSUCCESS') {
    throw new ApiError(422, `${label} did not succeed on the ledger.`);
  }
  return tx;
}

/** Confirm the launcher's setup payments and dev trust line on the ledger. */
export async function verifyPresaleSetupTxs(presale, txs) {
  const clean = {};
  const required = ['fundIssuer', 'fundEscrow', 'feePayment'];
  if (BigInt(presale.devTokens ?? '0') > 0n) required.push('devTrust');
  for (const key of required) {
    if (!isValidHash(txs?.[key])) throw new ApiError(400, `Setup transaction "${key}" is missing or invalid.`);
    clean[key] = String(txs[key]).toUpperCase();
  }
  const funding = presale.funding ?? {};
  const checkPayment = async (key, destination, minimumDrops, exact, label) => {
    const tx = await readValidatedTx(presale.network, clean[key], label);
    if (tx.TransactionType !== 'Payment') throw new ApiError(422, `${label} is not a payment.`);
    if (tx.Account !== presale.owner) throw new ApiError(422, `${label} was not sent by the launcher wallet.`);
    if (tx.Destination !== destination) throw new ApiError(422, `${label} was sent to the wrong address.`);
    const amount = BigInt(String(tx.Amount ?? '0'));
    if (exact ? amount !== minimumDrops : amount < minimumDrops) {
      throw new ApiError(422, `${label} amount is not correct.`);
    }
  };
  await checkPayment('fundIssuer', presale.issuer, BigInt(funding.issuerFundingDrops), false, 'Issuer funding');
  await checkPayment('fundEscrow', presale.escrow, BigInt(funding.escrowFundingDrops), false, 'Escrow funding');
  await checkPayment('feePayment', presale.feeAddress, BigInt(funding.feeDrops ?? PRESALE_FEE_DROPS), true, 'Presale service fee');
  if (clean.devTrust) {
    const tx = await readValidatedTx(presale.network, clean.devTrust, 'Dev trust line');
    if (tx.TransactionType !== 'TrustSet' || tx.Account !== presale.owner) {
      throw new ApiError(422, 'The dev trust line transaction is not correct.');
    }
    const limit = tx.LimitAmount ?? {};
    if (
      limit.currency !== presale.currencyCode ||
      limit.issuer !== presale.issuer ||
      Number(limit.value ?? 0) < Number(presale.devTokens)
    ) {
      throw new ApiError(422, 'The dev trust line does not match this token.');
    }
  }
  return clean;
}

/**
 * Run the issuer and pool setup transactions, then make the presale live.
 * Safe to call again after a timeout: finished steps are skipped.
 */
export async function finishPresaleActivation(presale, txs = {}) {
  const fresh = getPresale(presale.id);
  if (!fresh) throw new Error('Presale not found.');
  if (fresh.status !== 'draft') return fresh;
  const net = NETWORK_MAP[fresh.network];
  if (!net) throw new Error('Unknown network.');
  const issuerWallet = Wallet.fromSeed(decryptSecret(fresh.issuerSeedEnc));
  const escrowWallet = Wallet.fromSeed(decryptSecret(fresh.escrowSeedEnc));
  const merged = { ...fresh.txs, ...txs };
  const client = new Client(net.wss);
  await client.connect();
  try {
    if (!merged.issuerRipple) {
      merged.issuerRipple = (
        await submitWalletTx(client, issuerWallet, { TransactionType: 'AccountSet', SetFlag: 8 })
      ).hash;
      updatePresale(fresh.id, { txs_json: merged });
    }
    if (!merged.issuerLock) {
      merged.issuerLock = (
        await submitWalletTx(client, issuerWallet, { TransactionType: 'AccountSet', SetFlag: 17 })
      ).hash;
      updatePresale(fresh.id, { txs_json: merged });
    }
    if (LAUNCH_DOMAIN && !merged.issuerDomain) {
      merged.issuerDomain = (
        await submitWalletTx(client, issuerWallet, {
          TransactionType: 'AccountSet',
          Domain: domainToHex(LAUNCH_DOMAIN),
        })
      ).hash;
      updatePresale(fresh.id, { txs_json: merged });
    }
    if (!merged.poolTrust) {
      const limit = (BigInt(fresh.lpTokens) + BigInt(fresh.devTokens)).toString();
      merged.poolTrust = (
        await submitWalletTx(client, escrowWallet, {
          TransactionType: 'TrustSet',
          LimitAmount: { currency: fresh.currencyCode, issuer: fresh.issuer, value: limit },
        })
      ).hash;
      updatePresale(fresh.id, { txs_json: merged });
    }
    const nowUnix = Math.floor(Date.now() / 1000);
    const endsAt = nowUnix + fresh.durationHours * 3600;
    const updated = updatePresale(fresh.id, {
      status: 'live',
      txs_json: merged,
      fee_tx_hash: merged.feePayment ?? null,
      starts_at: nowUnix,
      ends_at: endsAt,
      launch_at: null,
      milestones: '',
      error: null,
    });
    console.log(
      `[presale] $${fresh.ticker} is live on ${net.label}: goal ${dropsToXrpString(fresh.goalDrops)} XRP, ends ${new Date(endsAt * 1000).toISOString()}`,
    );
    void postPresaleAlert(updated, 'live').catch((error) => {
      console.error('[presale] live alert failed:', error?.message ?? error);
    });
    return updated;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

/** Create a presale from a server-held wallet (the Telegram bot wallet). */
export async function createPresaleFromWallet({ input, wallet }) {
  if (!(wallet instanceof Wallet)) throw new Error('The wallet is not available.');
  const { presale, setup } = await createPresaleDraft({ ...input, owner: wallet.address });
  const net = NETWORK_MAP[presale.network];
  const client = new Client(net.wss);
  await client.connect();
  const txs = {};
  try {
    txs.fundIssuer = (
      await submitWalletTx(client, wallet, {
        TransactionType: 'Payment',
        Destination: presale.issuer,
        Amount: setup.issuerFundingDrops,
      })
    ).hash;
    txs.fundEscrow = (
      await submitWalletTx(client, wallet, {
        TransactionType: 'Payment',
        Destination: presale.escrow,
        Amount: setup.escrowFundingDrops,
      })
    ).hash;
    txs.feePayment = (
      await submitWalletTx(client, wallet, {
        TransactionType: 'Payment',
        Destination: setup.feeAddress,
        Amount: setup.feeDrops,
      })
    ).hash;
    if (BigInt(presale.devTokens) > 0n) {
      txs.devTrust = (
        await submitWalletTx(client, wallet, {
          TransactionType: 'TrustSet',
          LimitAmount: {
            currency: presale.currencyCode,
            issuer: presale.issuer,
            value: presale.devTokens,
          },
        })
      ).hash;
    }
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
  return finishPresaleActivation(presale, txs);
}

/* ---------- Contributions ---------- */

let presaleQueue = Promise.resolve();

function withPresaleLock(fn) {
  const run = presaleQueue.then(fn, fn);
  presaleQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function tokenLineExists(client, address, issuer, currencyCode) {
  try {
    const response = await client.request({ command: 'account_lines', account: address, peer: issuer });
    return (response.result?.lines ?? []).some(
      (line) => line.currency === currencyCode && line.account === issuer,
    );
  } catch {
    return false;
  }
}

async function readTokenBalance(client, address, issuer, currencyCode) {
  try {
    const response = await client.request({ command: 'account_lines', account: address, peer: issuer });
    const line = (response.result?.lines ?? []).find(
      (item) => item.currency === currencyCode && item.account === issuer,
    );
    return line ? String(line.balance) : '0';
  } catch {
    return '0';
  }
}

function wholeTokens(value) {
  const raw = String(value ?? '0').split('.')[0];
  try {
    return BigInt(raw || '0');
  } catch {
    return 0n;
  }
}

/**
 * Send an XRP contribution to the presale escrow from a user wallet.
 * The first contribution also opens the token trust line so the user can
 * receive tokens at launch.
 */
export async function contributeToPresale({ presaleId, wallet, amountDrops, telegramUserId }) {
  if (!(wallet instanceof Wallet)) throw new Error('The wallet is not available.');
  const drops = BigInt(amountDrops ?? 0);
  if (drops < PRESALE_MIN_CONTRIBUTION_DROPS) {
    throw new Error(
      `The minimum contribution is ${dropsToXrpString(PRESALE_MIN_CONTRIBUTION_DROPS)} XRP.`,
    );
  }
  return withPresaleLock(async () => {
    let presale = getPresale(presaleId);
    if (!presale) throw new Error('Presale not found.');
    const nowUnix = Math.floor(Date.now() / 1000);
    if (presale.status !== 'live') {
      throw new Error(presale.status === 'filled' ? 'This presale is already full.' : 'This presale is not live.');
    }
    if (presale.endsAt && nowUnix >= presale.endsAt) throw new Error('This presale has ended.');
    const raised = BigInt(presale.raisedDrops);
    const goal = BigInt(presale.goalDrops);
    if (raised >= goal) throw new Error('This presale is already full.');
    const remaining = goal - raised;
    if (drops > remaining) {
      throw new Error(`The presale is almost full. You can contribute up to ${dropsToXrpString(remaining)} XRP.`);
    }
    const net = NETWORK_MAP[presale.network];
    if (!net) throw new Error('Unknown network.');

    const client = new Client(net.wss);
    await client.connect();
    let trustHash = null;
    let payHash = null;
    try {
      let balance = 0n;
      let ownerCount = 0n;
      try {
        const info = await client.request({
          command: 'account_info',
          account: wallet.address,
          ledger_index: 'validated',
        });
        balance = BigInt(info.result?.account_data?.Balance ?? '0');
        ownerCount = BigInt(info.result?.account_data?.OwnerCount ?? 0);
      } catch {
        throw new Error('This wallet is not funded on the XRP Ledger yet.');
      }
      let base = 1_000_000n;
      let inc = 200_000n;
      try {
        const state = await client.request({ command: 'server_state' });
        const ledger = state.result?.state?.validated_ledger;
        if (ledger?.reserve_base) base = BigInt(ledger.reserve_base);
        if (ledger?.reserve_inc) inc = BigInt(ledger.reserve_inc);
      } catch {
        /* use default reserves */
      }
      const hasLine = await tokenLineExists(client, wallet.address, presale.issuer, presale.currencyCode);
      const reserveNeeded = base + (ownerCount + (hasLine ? 0n : 1n)) * inc;
      const needed = reserveNeeded + drops + FEE_BUFFER_DROPS;
      if (balance < needed) {
        throw new Error(
          `Not enough XRP. Your wallet needs at least ${dropsToXrpString(needed)} XRP to keep its reserve and contribute ${dropsToXrpString(drops)} XRP${hasLine ? '' : ' (this includes the new trust line reserve)'}.`,
        );
      }
      if (!hasLine) {
        trustHash = (
          await submitWalletTx(client, wallet, {
            TransactionType: 'TrustSet',
            LimitAmount: { currency: presale.currencyCode, issuer: presale.issuer, value: '1000000000000000' },
          })
        ).hash;
      }
      payHash = (
        await submitWalletTx(client, wallet, {
          TransactionType: 'Payment',
          Destination: presale.escrow,
          Amount: drops.toString(),
        })
      ).hash;
    } finally {
      try {
        await client.disconnect();
      } catch {
        /* ignore */
      }
    }

    const contribution = insertPresaleContribution({
      id: crypto.randomUUID(),
      presaleId,
      network: presale.network,
      telegramUserId: telegramUserId ? String(telegramUserId) : null,
      address: wallet.address,
      drops: drops.toString(),
      status: 'confirmed',
      trustTxHash: trustHash,
      contributeTxHash: payHash,
    });

    // Re-read after the payment so the total is right even after a slow ledger.
    presale = getPresale(presaleId);
    const previousRaised = BigInt(presale.raisedDrops);
    let newRaised = previousRaised + drops;
    const filled = newRaised >= goal;
    if (filled) newRaised = goal;
    const fields = { raised_drops: newRaised.toString() };
    if (filled) {
      const fillAt = Math.floor(Date.now() / 1000);
      fields.status = 'filled';
      fields.filled_at = fillAt;
      fields.ends_at = fillAt;
      fields.launch_at = fillAt + PRESALE_GO_LIVE_DELAY_SECONDS;
    }
    const existing = new Set(
      String(presale.milestones || '')
        .split(',')
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0),
    );
    const percent = goal > 0n ? Number((newRaised * 100n) / goal) : 0;
    const reached = [];
    for (const milestone of PRESALE_MILESTONES) {
      if (existing.has(milestone)) continue;
      if ((milestone >= 100 && filled) || percent >= milestone) {
        existing.add(milestone);
        reached.push(milestone);
      }
    }
    if (reached.length) {
      fields.milestones = [...existing].sort((a, b) => a - b).join(',');
    }
    const updated = updatePresale(presaleId, fields);
    console.log(
      `[presale] $${presale.ticker}: ${dropsToXrpString(drops)} XRP from ${wallet.address}; raised ${dropsToXrpString(updated.raisedDrops)} / ${dropsToXrpString(goal)} XRP`,
    );
    for (const milestone of reached) {
      try {
        await postPresaleAlert(updated, 'milestone', { percent: milestone });
      } catch (error) {
        console.error('[presale] milestone alert failed:', error?.message ?? error);
      }
    }
    return { presale: updated, contribution, txHash: payHash, trustHash };
  });
}

/* ---------- Finalizing: launch or refund ---------- */

async function getAmmInfo(client, currencyCode, issuer) {
  try {
    const response = await client.request({
      command: 'amm_info',
      asset: { currency: 'XRP' },
      asset2: { currency: currencyCode, issuer },
      ledger_index: 'validated',
    });
    return response.result?.amm ?? null;
  } catch {
    return null;
  }
}

async function findAmmCreateHash(client, poolAddress) {
  try {
    const response = await client.request({
      command: 'account_tx',
      account: poolAddress,
      ledger_index_min: -1,
      ledger_index_max: -1,
      limit: 200,
      binary: false,
    });
    const entry = (response.result?.transactions ?? []).find(
      (item) => (item.tx_json ?? item.tx ?? item).TransactionType === 'AMMCreate',
    );
    return entry?.hash ?? entry?.tx_json?.hash ?? null;
  } catch {
    return null;
  }
}

function publicTxs(txs) {
  const out = {};
  for (const [key, value] of Object.entries(txs ?? {})) {
    if (typeof value === 'string' && /^[A-Fa-f0-9]{64}$/.test(value)) out[key] = value.toUpperCase();
  }
  return out;
}

/** Launch the token from the raised XRP. Idempotent: safe to run again after a crash. */
async function launchPresale(presaleInput) {
  let p = getPresale(presaleInput.id);
  if (!p) return null;
  if (p.status === 'launched') return p;
  if (p.status === 'filled') p = updatePresale(p.id, { status: 'launching', error: null });
  const net = NETWORK_MAP[p.network];
  if (!net) throw new Error('Unknown network.');
  const txs = { ...p.txs };
  const issuerWallet = Wallet.fromSeed(decryptSecret(p.issuerSeedEnc));
  const escrowWallet = Wallet.fromSeed(decryptSecret(p.escrowSeedEnc));
  const raised = BigInt(p.raisedDrops);
  const investorTokens = BigInt(p.investorTokens);
  const lpTokens = BigInt(p.lpTokens);
  const devTokens = BigInt(p.devTokens);
  const contributions = listPresaleContributions(p.id).filter((c) => c.status === 'confirmed');

  const client = new Client(net.wss);
  await client.connect();
  try {
    /* 1. Investor tokens: send each wallet its share of the raise. */
    const byAddress = new Map();
    for (const c of contributions) {
      const entry = byAddress.get(c.address) ?? { total: 0n, rows: [] };
      entry.total += BigInt(c.drops);
      entry.rows.push(c);
      byAddress.set(c.address, entry);
    }
    for (const [address, entry] of byAddress) {
      const share = raised > 0n ? (investorTokens * entry.total) / raised : 0n;
      for (const row of entry.rows) {
        updatePresaleContribution(row.id, { tokens: share.toString() });
      }
      if (share <= 0n) continue;
      const pending = entry.rows.filter(
        (row) => !row.token_tx_hash && Number(row.token_failures ?? 0) < TOKEN_PAYMENT_ATTEMPTS,
      );
      if (!pending.length) continue;
      const held = wholeTokens(await readTokenBalance(client, address, p.issuer, p.currencyCode));
      if (held >= share) {
        for (const row of pending) updatePresaleContribution(row.id, { token_tx_hash: 'already-held' });
        continue;
      }
      try {
        const sent = await submitWalletTx(client, issuerWallet, {
          TransactionType: 'Payment',
          Destination: address,
          Amount: { currency: p.currencyCode, issuer: p.issuer, value: share.toString() },
        });
        for (const row of pending) {
          updatePresaleContribution(row.id, { token_tx_hash: sent.hash, token_error: null });
        }
      } catch (error) {
        const message = errorMessage(error);
        console.error(`[presale] $${p.ticker}: investor payment to ${address} failed: ${message}`);
        for (const row of pending) {
          updatePresaleContribution(row.id, {
            token_error: message,
            token_failures: Number(row.token_failures ?? 0) + 1,
          });
        }
      }
    }

    /* 2. Dev token escrow + LP tokens + AMM pool. */
    const ammBefore = await getAmmInfo(client, p.currencyCode, p.issuer);
    if (devTokens > 0n && !txs.devEscrow && !ammBefore) {
      const want = lpTokens + devTokens;
      let have = wholeTokens(await readTokenBalance(client, p.escrow, p.issuer, p.currencyCode));
      if (have < want) {
        await submitWalletTx(client, issuerWallet, {
          TransactionType: 'Payment',
          Destination: p.escrow,
          Amount: { currency: p.currencyCode, issuer: p.issuer, value: (want - have).toString() },
        });
      }
      const nowUnix = Math.floor(Date.now() / 1000);
      const launchUnix = p.launchAt ?? nowUnix;
      const finishUnix = launchUnix + p.devLockDays * 86400;
      const cancelUnix = finishUnix + ESCROW_CANCEL_WINDOW_SECONDS;
      const sent = await submitWalletTx(client, escrowWallet, {
        TransactionType: 'EscrowCreate',
        Destination: p.owner,
        Amount: { currency: p.currencyCode, issuer: p.issuer, value: devTokens.toString() },
        FinishAfter: unixToRipple(finishUnix),
        CancelAfter: unixToRipple(cancelUnix),
      });
      txs.devEscrow = sent.hash;
      txs.devEscrowSequence = sent.sequence;
      txs.devEscrowFinishAfter = finishUnix;
      txs.devEscrowCancelAfter = cancelUnix;
      txs.devEscrowBeginAt = launchUnix;
      updatePresale(p.id, { txs_json: txs });
    }

    let amm = ammBefore ?? (await getAmmInfo(client, p.currencyCode, p.issuer));
    let ammHash = p.ammCreateHash || (typeof txs.ammCreate === 'string' ? txs.ammCreate : null);
    if (!amm) {
      const have = wholeTokens(await readTokenBalance(client, p.escrow, p.issuer, p.currencyCode));
      if (have < lpTokens) {
        await submitWalletTx(client, issuerWallet, {
          TransactionType: 'Payment',
          Destination: p.escrow,
          Amount: { currency: p.currencyCode, issuer: p.issuer, value: (lpTokens - have).toString() },
        });
      }
      const sent = await submitWalletTx(client, escrowWallet, {
        TransactionType: 'AMMCreate',
        Amount: raised.toString(),
        Amount2: { currency: p.currencyCode, issuer: p.issuer, value: lpTokens.toString() },
        TradingFee: p.tradingFee,
      });
      ammHash = sent.hash;
      amm = await getAmmInfo(client, p.currencyCode, p.issuer);
    } else if (!ammHash) {
      ammHash = await findAmmCreateHash(client, p.escrow);
    }
    if (!ammHash) throw new Error('The pool exists, but the pool creation transaction was not found yet.');
    txs.ammCreate = ammHash;

    /* 3. Token record. */
    const nowUnix = Math.floor(Date.now() / 1000);
    const nowIso = new Date(nowUnix * 1000).toISOString();
    let token = getToken(p.network, p.issuer);
    if (!token) {
      const lp = amm?.lp_token ?? {};
      token = insertToken({
        id: crypto.randomUUID(),
        network: p.network,
        issuer: p.issuer,
        owner: p.owner,
        pool: p.escrow,
        name: p.name,
        ticker: p.ticker,
        description: p.description,
        logoUrl: p.logoUrl,
        bannerUrl: null,
        website: p.website,
        twitter: p.twitter,
        telegram: p.telegram,
        supply: p.supply,
        liquidityXrp: dropsToXrpString(raised),
        devPercent: p.devPercent,
        poolPercent: p.lpPercent,
        tradingFee: p.tradingFee,
        currencyCode: p.currencyCode,
        lpTokenCurrency: lp.currency ?? '',
        lpTokenIssuer: lp.issuer ?? '',
        txs,
        ammCreateHash: ammHash,
        feePercent: 0,
        feeXrp: dropsToXrpString(p.feeDrops),
        feeDrops: p.feeDrops,
        feeTxHash: p.feeTxHash,
        feeAddress: p.feeAddress,
        source: 'presale',
        telegramUserId: p.telegramUserId,
        buySlippage: null,
        sellSlippage: null,
        issuerSeedEnc: p.issuerSeedEnc,
        poolSeedEnc: p.escrowSeedEnc,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
    const tokenId = p.tokenId ?? token.id;
    if (!p.tokenId) updatePresale(p.id, { token_id: tokenId });

    /* 4. Dev token escrow record (2 weeks or 1 month lock). */
    if (devTokens > 0n && typeof txs.devEscrow === 'string') {
      const exists = listEscrowsByOwner(p.owner, p.network).some(
        (row) => row.create_tx_hash === txs.devEscrow,
      );
      if (!exists) {
        insertDevEscrow({
          id: crypto.randomUUID(),
          network: p.network,
          tokenId,
          telegramUserId: p.telegramUserId,
          owner: p.escrow,
          destination: p.owner,
          issuer: p.issuer,
          currencyCode: p.currencyCode,
          ticker: p.ticker,
          amount: devTokens.toString(),
          finishAfter: Number(txs.devEscrowFinishAfter ?? nowUnix + p.devLockDays * 86400),
          cancelAfter: Number(txs.devEscrowCancelAfter ?? nowUnix + p.devLockDays * 86400 + ESCROW_CANCEL_WINDOW_SECONDS),
          beginAt: Number(txs.devEscrowBeginAt ?? nowUnix),
          sequence: Number(txs.devEscrowSequence),
          createTxHash: txs.devEscrow,
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }

    /* 5. Blackhole the issuer and pool/escrow keys. */
    if (!txs.lockIssuerKey) {
      txs.lockIssuerKey = (
        await submitWalletTx(client, issuerWallet, {
          TransactionType: 'SetRegularKey',
          RegularKey: BLACKHOLE_ADDRESS,
        })
      ).hash;
      updatePresale(p.id, { txs_json: txs });
    }
    if (!txs.lockIssuerMaster) {
      txs.lockIssuerMaster = (
        await submitWalletTx(client, issuerWallet, { TransactionType: 'AccountSet', SetFlag: 4 })
      ).hash;
      updatePresale(p.id, { txs_json: txs });
    }
    if (!txs.lockPoolKey) {
      txs.lockPoolKey = (
        await submitWalletTx(client, escrowWallet, {
          TransactionType: 'SetRegularKey',
          RegularKey: BLACKHOLE_ADDRESS,
        })
      ).hash;
      updatePresale(p.id, { txs_json: txs });
    }
    if (!txs.lockPoolMaster) {
      txs.lockPoolMaster = (
        await submitWalletTx(client, escrowWallet, { TransactionType: 'AccountSet', SetFlag: 4 })
      ).hash;
      updatePresale(p.id, { txs_json: txs });
    }

    const updated = updatePresale(p.id, {
      status: 'launched',
      token_id: tokenId,
      amm_create_hash: ammHash,
      txs_json: txs,
      launched_at: nowUnix,
      error: null,
    });
    updateTokenLaunchInfo(tokenId, {
      txs,
      ammCreateHash: ammHash,
      lpTokenCurrency: amm?.lp_token?.currency,
      lpTokenIssuer: amm?.lp_token?.issuer,
    });
    console.log(`[presale] $${p.ticker} launched on ${net.label}: issuer ${p.issuer}, pool ${dropsToXrpString(raised)} XRP`);

    const savedToken = getToken(p.network, p.issuer);
    if (savedToken) {
      syncTokenToRegistrySafe(savedToken, `presale $${p.ticker}`);
      void postTokenListing(savedToken, { escrowLockedTokens: Number(devTokens) }).catch((error) => {
        console.error('[presale] listing post failed:', error?.message ?? error);
      });
    }
    void postPresaleAlert(updated, 'launched').catch((error) => {
      console.error('[presale] launched alert failed:', error?.message ?? error);
    });
    return updated;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

/** Send every contribution back to the wallet that sent it. Idempotent per contribution row. */
async function refundPresale(presaleInput) {
  const p = getPresale(presaleInput.id);
  if (!p) return null;
  const net = NETWORK_MAP[p.network];
  if (!net) throw new Error('Unknown network.');
  const escrowWallet = Wallet.fromSeed(decryptSecret(p.escrowSeedEnc));
  const contributions = listPresaleContributions(p.id).filter((c) => c.status === 'confirmed');
  const client = new Client(net.wss);
  await client.connect();
  let failed = false;
  try {
    for (const c of contributions) {
      try {
        const sent = await submitWalletTx(client, escrowWallet, {
          TransactionType: 'Payment',
          Destination: c.address,
          Amount: String(c.drops),
        });
        updatePresaleContribution(c.id, {
          status: 'refunded',
          refund_tx_hash: sent.hash,
          error: null,
        });
      } catch (error) {
        failed = true;
        const message = errorMessage(error);
        console.error(`[presale] $${p.ticker}: refund to ${c.address} failed: ${message}`);
        updatePresaleContribution(c.id, { error: message });
      }
    }
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (failed) throw new Error('Some refunds failed. The bot will try again.');
  const updated = updatePresale(p.id, {
    status: 'refunded',
    refunded_at: Math.floor(Date.now() / 1000),
    error: null,
  });
  console.log(`[presale] $${p.ticker} failed the soft cap. ${contributions.length} refund(s) sent.`);
  void postPresaleAlert(updated, 'refunded').catch((error) => {
    console.error('[presale] refunded alert failed:', error?.message ?? error);
  });
  return updated;
}

/* ---------- Monitor: deadlines, launches and refunds ---------- */

let processing = false;

export async function processPresales() {
  if (processing) return;
  processing = true;
  try {
    await withPresaleLock(async () => {
      const nowUnix = Math.floor(Date.now() / 1000);

      for (const p of listPresales({ statuses: ['live'], limit: 200 })) {
        if (!p.endsAt || nowUnix < p.endsAt) continue;
        if (BigInt(p.raisedDrops) >= BigInt(p.softCapDrops)) {
          const launchAt = p.endsAt + PRESALE_GO_LIVE_DELAY_SECONDS;
          updatePresale(p.id, { status: 'filled', filled_at: nowUnix, launch_at: launchAt, error: null });
          console.log(`[presale] $${p.ticker} met the soft cap. Launch at ${new Date(launchAt * 1000).toISOString()}`);
        } else {
          updatePresale(p.id, { status: 'failed', error: null });
          console.log(`[presale] $${p.ticker} missed the soft cap. Refunds start now.`);
        }
      }

      for (const p of listPresales({ statuses: ['filled', 'launching'], limit: 200 })) {
        if (p.launchAt == null || nowUnix < p.launchAt) continue;
        try {
          await launchPresale(p);
        } catch (error) {
          const message = errorMessage(error);
          console.error(`[presale] launch $${p.ticker} failed: ${message}`);
          updatePresale(p.id, { error: message });
        }
      }

      for (const p of listPresales({ statuses: ['failed'], limit: 200 })) {
        try {
          await refundPresale(p);
        } catch (error) {
          const message = errorMessage(error);
          console.error(`[presale] refund $${p.ticker} failed: ${message}`);
          updatePresale(p.id, { error: message });
        }
      }
    });
  } finally {
    processing = false;
  }
}

/* ---------- Public view (no secrets) ---------- */

export function presaleView(p) {
  if (!p) return null;
  const goal = BigInt(p.goalDrops ?? '0');
  const raised = BigInt(p.raisedDrops ?? '0');
  const progress = goal > 0n ? Math.min(100, Number((raised * 10000n) / goal) / 100) : 0;
  return {
    id: p.id,
    network: p.network,
    owner: p.owner,
    issuer: p.issuer,
    escrow: p.escrow,
    currencyCode: p.currencyCode,
    name: p.name,
    ticker: p.ticker,
    description: p.description,
    logoUrl: p.logoUrl,
    website: p.website,
    twitter: p.twitter,
    telegram: p.telegram,
    supply: p.supply,
    devPercent: p.devPercent,
    investorPercent: p.investorPercent,
    lpPercent: p.lpPercent,
    devTokens: p.devTokens,
    investorTokens: p.investorTokens,
    lpTokens: p.lpTokens,
    goalDrops: p.goalDrops,
    goalXrp: dropsToXrpString(p.goalDrops),
    softCapDrops: p.softCapDrops,
    softCapXrp: dropsToXrpString(p.softCapDrops),
    raisedDrops: p.raisedDrops,
    raisedXrp: dropsToXrpString(p.raisedDrops),
    progress,
    durationHours: p.durationHours,
    devLockDays: p.devLockDays,
    tradingFee: p.tradingFee,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    launchAt: p.launchAt,
    status: p.status,
    milestones: String(p.milestones || '')
      .split(',')
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0),
    feeDrops: p.feeDrops,
    feeXrp: dropsToXrpString(p.feeDrops),
    feeAddress: p.feeAddress,
    feeTxHash: p.feeTxHash,
    txs: publicTxs(p.txs),
    ammCreateHash: p.ammCreateHash,
    tokenId: p.tokenId,
    error: p.error,
    filledAt: p.filledAt,
    launchedAt: p.launchedAt,
    refundedAt: p.refundedAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}
