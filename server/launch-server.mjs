import { Client, Wallet } from 'xrpl';
import {
  BLACKHOLE_ADDRESS,
  LAUNCH_DOMAIN,
  MAX_SUPPLY,
  MIN_SUPPLY,
  NETWORK_MAP,
  domainToHex,
  dropsToXrpString,
  isAddress,
  launchFeeDrops,
  parseLiquidity,
  tickerToCurrency,
  tierMaxDevPercent,
} from './config.mjs';
import { getReserves } from './chain.mjs';
import {
  ESCROW_CANCEL_WINDOW_SECONDS,
  ESCROW_MAX_CANCEL_AFTER,
  ESCROW_MIN_DELAY_SECONDS,
  createClaimCondition,
  unixToRipple,
} from './escrow.mjs';
import {
  isSniperEnabled,
  recordSniperTrade,
  sniperFirstBuy,
  sniperTrustLine,
} from './sniper.mjs';

export const DEFAULT_TRADING_FEE = 300;

export class ServerLaunchError extends Error {
  constructor(message, stepId, txs = {}, extra = {}) {
    super(message);
    this.name = 'ServerLaunchError';
    this.stepId = stepId;
    this.txs = txs;
    Object.assign(this, extra);
  }
}

export function splitSupply(supply, devPercent) {
  const total = BigInt(supply);
  const pct = BigInt(Math.max(0, Math.min(100, Math.round(devPercent))));
  const dev = (total * pct) / 100n;
  return { dev, pool: total - dev };
}

/** XRP the launcher wallet must hold for a launch, including the 20% fee on the pool liquidity. */
export function estimateServerLaunch({
  liquidityDrops,
  devPercent,
  baseDrops,
  incDrops,
  feeDrops = launchFeeDrops(liquidityDrops),
  escrow = false,
  claimLater = false,
}) {
  const issuerFunding = baseDrops + 25_000n;
  const poolFunding = liquidityDrops + baseDrops + 3n * incDrops + 25_000n;
  // Every dev mode opens one trust line in the creator wallet.
  const devTrustReserve = devPercent > 0 ? incDrops : 0n;
  const escrowReserve = 0n;
  // Claim later locks the tokens in escrow. It needs no separate account.
  const claimFunding = 0n;
  const ownerFeeBuffer = 75_000n;
  const requiredSpendable =
    issuerFunding + poolFunding + feeDrops + devTrustReserve + escrowReserve + claimFunding + ownerFeeBuffer;
  return {
    issuerFunding,
    poolFunding,
    feeDrops,
    devTrustReserve,
    escrowReserve,
    claimFunding,
    ownerFeeBuffer,
    requiredSpendable,
    // Total wallet balance needed when the wallet has no other reserves or trust lines.
    walletMinimum: baseDrops + requiredSpendable,
  };
}

export async function getLaunchReserves(network) {
  const reserves = await getReserves(network);
  return { baseDrops: BigInt(reserves.baseDrops), incDrops: BigInt(reserves.incDrops), live: reserves.live };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  if (error instanceof ServerLaunchError) return error.message;
  if (error && typeof error === 'object') {
    const maybe = error;
    if (maybe.data?.engine_result_message) return String(maybe.data.engine_result_message);
    if (maybe.data?.message) return String(maybe.data.message);
    if (maybe.message) return String(maybe.message);
  }
  return 'The ledger rejected this step.';
}

async function submitLocalTx(client, wallet, tx, feeOverride) {
  const maxAttempts = 4;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(1500 * attempt);
    try {
      const prepared = await client.autofill({ ...tx, Account: wallet.address });
      if (feeOverride) {
        prepared.Fee = feeOverride;
      } else if (prepared.Fee != null) {
        // Prefer a slightly higher fee to improve inclusion on a busy mainnet.
        prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
      }
      // Give the transaction more time to be included than autofill's default.
      if (prepared.LastLedgerSequence != null) {
        prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
      }
      const signed = wallet.sign(prepared);
      const response = await client.submitAndWait(signed.tx_blob, { failHard: true });
      const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
      if (code !== 'tesSUCCESS') {
        throw new Error(
          `Transaction failed on-ledger with ${code ?? 'an unknown error'}${response.result?.engine_result_message ? `: ${response.result.engine_result_message}` : ''}.`,
        );
      }
      return response.result?.hash ?? signed.hash;
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      const retryable =
        /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
          message,
        );
      if (!retryable || attempt === maxAttempts - 1) throw error;
    }
  }
  throw lastError;
}

async function waitForValidated(client, hash, timeoutMs = 75_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await client.request({ command: 'tx', transaction: hash });
      const result = response.result;
      if (result?.validated === true) {
        const code = result.meta?.TransactionResult ?? result.result;
        if (code !== 'tesSUCCESS') {
          throw new ServerLaunchError(`Transaction failed on-ledger with ${String(code)}.`, null, {});
        }
        return;
      }
    } catch (error) {
      if (error instanceof ServerLaunchError) throw error;
    }
    await sleep(1500);
  }
  throw new ServerLaunchError(`Transaction ${hash.slice(0, 10)}… was not validated in time.`, null, {});
}

/**
 * Runs a full launch from a server-held XRPL wallet (the Telegram bot wallet).
 * The issuer and LP wallets are generated in memory, used, blackholed, and dropped.
 */
export async function executeServerLaunch(input, onStep) {
  const net = NETWORK_MAP[input.network];
  if (!net) throw new ServerLaunchError('Unknown network.', null, {});
  const tradingFee = input.tradingFee ?? DEFAULT_TRADING_FEE;
  const ticker = String(input.ticker ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(ticker) || ticker === 'XRP') {
    throw new ServerLaunchError('Ticker must be 3 to 20 letters or numbers, and not XRP.', null, {});
  }
  const supplyRaw = String(input.supply ?? '').trim();
  if (!/^\d{1,18}$/.test(supplyRaw)) throw new ServerLaunchError('Supply must be a whole number.', null, {});
  const supply = BigInt(supplyRaw);
  if (supply < MIN_SUPPLY || supply > MAX_SUPPLY) {
    throw new ServerLaunchError('Supply is outside the supported range.', null, {});
  }
  const liquidity = parseLiquidity(input.liquidityXrp);
  if (!liquidity) throw new ServerLaunchError('Liquidity must be 10 XRP or more, with up to 6 decimals.', null, {});
  const devPercent = Number(input.devPercent);
  const maxDev = tierMaxDevPercent(liquidity.xrp);
  if (!Number.isInteger(devPercent) || devPercent < 0 || devPercent > maxDev) {
    throw new ServerLaunchError(`${liquidity.xrp} XRP liquidity allows a dev claim of up to ${maxDev}%.`, null, {});
  }
  if (!Number.isInteger(tradingFee) || tradingFee < 0 || tradingFee > 1000) {
    throw new ServerLaunchError('Trading fee must be between 0% and 1%.', null, {});
  }
  if (!isAddress(input.feeAddress)) throw new ServerLaunchError('The fee wallet address is not valid.', null, {});
  if (!(input.wallet instanceof Wallet)) throw new ServerLaunchError('The bot wallet is not available.', null, {});

  const launchDomain = LAUNCH_DOMAIN;
  const feeDrops = launchFeeDrops(liquidity.drops);
  const currencyCode = tickerToCurrency(ticker);
  const { dev: devTokens, pool: poolTokens } = splitSupply(supply, devPercent);
  if (poolTokens <= 0n) throw new ServerLaunchError('The pool must receive some token supply.', null, {});

  // Dev escrow: lock the dev claim tokens until a release time.
  let escrowRequestedUnix = null;
  if (input.escrow?.finishAfter) {
    if (devTokens <= 0n) {
      throw new ServerLaunchError('A dev escrow needs a dev claim above 0%.', null, {});
    }
    const ms = Date.parse(String(input.escrow.finishAfter));
    if (!Number.isFinite(ms)) {
      throw new ServerLaunchError('The escrow release time is not valid.', null, {});
    }
    escrowRequestedUnix = Math.floor(ms / 1000);
  }
  const escrowEnabled = escrowRequestedUnix !== null;
  // Claim later: issue the dev tokens to the creator wallet, then lock them in an
  // escrow with a secret condition. The tokens are not in any wallet or trust line
  // until the creator claims them, so they do not show in holder lists.
  const claimLater = Boolean(input.claimLater) && devTokens > 0n && !escrowEnabled;

  const client = new Client(net.wss);
  await client.connect();
  let txs = {};
  let currentStep = null;
  let checkpoint = null;

  try {
    const resume = input.resume ?? null;
    if (resume?.txs) txs = { ...resume.txs };
    const completed = new Set(resume?.completedSteps ?? []);
    let escrowMeta = resume?.escrowMeta ?? null;
    let ammCreateHash = resume?.ammCreateHash ?? null;
    let sniper = resume?.sniper ?? null;
    let claimCondition = claimLater ? resume?.claimCondition ?? null : null;
    let claimFulfillment = claimLater ? resume?.claimFulfillment ?? null : null;
    let claimMeta = resume?.claimMeta ?? null;

    let reserveBase = 1_000_000n;
    let reserveInc = 200_000n;
    try {
      const state = await client.request({ command: 'server_state' });
      const ledger = state.result?.state?.validated_ledger;
      if (ledger?.reserve_base) reserveBase = BigInt(ledger.reserve_base);
      if (ledger?.reserve_inc) reserveInc = BigInt(ledger.reserve_inc);
    } catch {
      /* use default reserves */
    }

    let ownerBalance = 0n;
    let ownerCount = 0n;
    if (!resume) {
      try {
        const info = await client.request({
          command: 'account_info',
          account: input.wallet.address,
          ledger_index: 'validated',
        });
        ownerBalance = BigInt(info.result?.account_data?.Balance ?? '0');
        ownerCount = BigInt(info.result?.account_data?.OwnerCount ?? 0);
      } catch {
        throw new ServerLaunchError(
          'This wallet has no XRP on the selected network. Fund it first, then launch again.',
          null,
          {},
          { code: 'INSUFFICIENT_XRP' },
        );
      }
    }

    const costs = estimateServerLaunch({
        liquidityDrops: liquidity.drops,
        devPercent,
        baseDrops: reserveBase,
        incDrops: reserveInc,
        feeDrops,
        escrow: escrowEnabled,
        claimLater,
      });
      if (!resume) {
        const ownerReserve = reserveBase + ownerCount * reserveInc;
        const spendable = ownerBalance - ownerReserve;
        if (spendable < costs.requiredSpendable) {
        const shortfall = costs.requiredSpendable - spendable;
        throw new ServerLaunchError(
          `Not enough spendable XRP. Add ${dropsToXrpString(shortfall)} XRP. You need ${dropsToXrpString(costs.requiredSpendable)} XRP available for this launch.`,
          null,
          {},
          {
            code: 'INSUFFICIENT_XRP',
            shortfallDrops: shortfall.toString(),
            requiredSpendableDrops: costs.requiredSpendable.toString(),
            ownerReserveDrops: ownerReserve.toString(),
          },
        );
      }
    }

    const issuerWallet = resume?.issuerSeed ? Wallet.fromSeed(resume.issuerSeed) : Wallet.generate();
    const poolWallet = resume?.poolSeed ? Wallet.fromSeed(resume.poolSeed) : Wallet.generate();
    if (claimLater && !claimCondition) {
      const generated = createClaimCondition();
      claimCondition = generated.condition;
      claimFulfillment = generated.fulfillment;
    }

    checkpoint = {
      issuerSeed: issuerWallet.seed,
      poolSeed: poolWallet.seed,
      claimCondition,
      claimFulfillment,
      claimMeta,
      completedSteps: [...completed],
      txs: { ...txs },
      escrowMeta,
      ammCreateHash,
      sniper,
    };
    const saveCheckpoint = () => {
      checkpoint.completedSteps = [...completed];
      checkpoint.txs = { ...txs };
      checkpoint.escrowMeta = escrowMeta;
      checkpoint.ammCreateHash = ammCreateHash;
      checkpoint.sniper = sniper;
      checkpoint.claimCondition = claimCondition;
      checkpoint.claimFulfillment = claimFulfillment;
      checkpoint.claimMeta = claimMeta;
      input.onCheckpoint?.(checkpoint);
    };
    saveCheckpoint();

    const submitOwnerTx = async (tx) => {
      const maxAttempts = 4;
      let lastError;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) await sleep(1500 * attempt);
        try {
          const prepared = await client.autofill({ ...tx, Account: input.wallet.address });
          if (prepared.Fee != null) {
            prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
          }
          if (prepared.LastLedgerSequence != null) {
            prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
          }
          const signed = input.wallet.sign(prepared);
          const response = await client.submitAndWait(signed.tx_blob, { failHard: true });
          const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
          if (code !== 'tesSUCCESS') {
            throw new Error(
              `Transaction failed on-ledger with ${code ?? 'an unknown error'}${response.result?.engine_result_message ? `: ${response.result.engine_result_message}` : ''}.`,
            );
          }
          return response.result?.hash ?? signed.hash;
        } catch (error) {
          lastError = error;
          const message = String(error?.message ?? error);
          const retryable =
            /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
              message,
            );
          if (!retryable || attempt === maxAttempts - 1) throw error;
        }
      }
      throw lastError;
    };

    const submitOwnerTxDetailed = async (tx) => {
      const maxAttempts = 4;
      let lastError;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) await sleep(1500 * attempt);
        try {
          const prepared = await client.autofill({ ...tx, Account: input.wallet.address });
          if (prepared.LastLedgerSequence != null) {
            prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
          }
          const sequence = Number(prepared.Sequence);
          const signed = input.wallet.sign(prepared);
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
            /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
              message,
            );
          if (!retryable || attempt === maxAttempts - 1) throw error;
        }
      }
      throw lastError;
    };

    const run = async (id, action) => {
      currentStep = id;
      if (completed.has(id)) {
        onStep?.({ id, status: 'done', hash: txs[id] });
        currentStep = null;
        return txs[id];
      }
      onStep?.({ id, status: 'active' });
      try {
        const hash = await action();
        txs[id] = hash;
        completed.add(id);
        onStep?.({ id, status: 'done', hash });
        currentStep = null;
        saveCheckpoint();
        return hash;
      } catch (error) {
        const message = errorMessage(error);
        onStep?.({ id, status: 'error', error: message });
        saveCheckpoint();
        throw new ServerLaunchError(message, id, { ...txs }, { cause: error });
      }
    };

    await run('fundIssuer', () =>
      submitOwnerTx({
        TransactionType: 'Payment',
        Destination: issuerWallet.address,
        Amount: costs.issuerFunding.toString(),
      }),
    );

    await run('fundPool', () =>
      submitOwnerTx({
        TransactionType: 'Payment',
        Destination: poolWallet.address,
        Amount: costs.poolFunding.toString(),
      }),
    );

    await run('feePayment', () =>
      submitOwnerTx({
        TransactionType: 'Payment',
        Destination: input.feeAddress,
        Amount: feeDrops.toString(),
      }),
    );

    await run('issuerRipple', () =>
      submitLocalTx(client, issuerWallet, {
        TransactionType: 'AccountSet',
        SetFlag: 8, // asfDefaultRipple
      }),
    );

    // Allow this issuer's tokens to be held in escrow (asfAllowTrustLineLocking).
    if (escrowEnabled || claimLater) {
      await run('issuerLock', () =>
        submitLocalTx(client, issuerWallet, {
          TransactionType: 'AccountSet',
          SetFlag: 17, // asfAllowTrustLineLocking
        }),
      );
    }

    // Link the issuer account to the launchpad domain. This must happen
    // before the issuer master key is disabled.
    if (launchDomain) {
      await run('issuerDomain', () =>
        submitLocalTx(client, issuerWallet, {
          TransactionType: 'AccountSet',
          Domain: domainToHex(launchDomain),
        }),
      );
    }

    await run('poolTrust', () =>
      submitLocalTx(client, poolWallet, {
        TransactionType: 'TrustSet',
        LimitAmount: {
          currency: currencyCode,
          issuer: issuerWallet.address,
          value: poolTokens.toString(),
        },
      }),
    );

    if (devTokens > 0n) {
      await run('devTrust', () =>
        submitOwnerTx({
          TransactionType: 'TrustSet',
          LimitAmount: {
            currency: currencyCode,
            issuer: issuerWallet.address,
            value: devTokens.toString(),
          },
        }),
      );
    }

    await run('issuePool', () =>
      submitLocalTx(client, issuerWallet, {
        TransactionType: 'Payment',
        Destination: poolWallet.address,
        Amount: {
          currency: currencyCode,
          issuer: issuerWallet.address,
          value: poolTokens.toString(),
        },
      }),
    );

    if (devTokens > 0n) {
      await run('issueDev', () =>
        submitLocalTx(client, issuerWallet, {
          TransactionType: 'Payment',
          Destination: input.wallet.address,
          Amount: {
            currency: currencyCode,
            issuer: issuerWallet.address,
            value: devTokens.toString(),
          },
        }),
      );
    }

    // Lock the dev claim tokens in escrow until the release time.
    if (escrowEnabled) {
      const nowUnix = Math.floor(Date.now() / 1000);
      const releaseUnix = Math.max(escrowRequestedUnix, nowUnix + ESCROW_MIN_DELAY_SECONDS);
      const cancelUnix = releaseUnix + ESCROW_CANCEL_WINDOW_SECONDS;
      if (!completed.has('devEscrow')) {
        let sequence = null;
        const hash = await run('devEscrow', async () => {
          const sent = await submitOwnerTxDetailed({
            TransactionType: 'EscrowCreate',
            Destination: input.wallet.address,
            Amount: {
              currency: currencyCode,
              issuer: issuerWallet.address,
              value: devTokens.toString(),
            },
            FinishAfter: unixToRipple(releaseUnix),
            CancelAfter: unixToRipple(cancelUnix),
          });
          sequence = sent.sequence;
          return sent.hash;
        });
        escrowMeta = {
          sequence,
          txHash: hash,
          owner: input.wallet.address,
          issuer: issuerWallet.address,
          currencyCode,
          amount: devTokens.toString(),
          finishAfterUnix: releaseUnix,
          cancelAfterUnix: cancelUnix,
        };
        saveCheckpoint();
      } else {
        onStep?.({ id: 'devEscrow', status: 'done', hash: txs.devEscrow });
      }
    }

    // Claim later: lock the dev tokens in a conditional escrow. Only the secret
    // fulfillment can release them, and they are not in a trust line while locked.
    if (claimLater) {
      if (!completed.has('devEscrow')) {
        let sequence = null;
        const hash = await run('devEscrow', async () => {
          const sent = await submitOwnerTxDetailed({
            TransactionType: 'EscrowCreate',
            Destination: input.wallet.address,
            Amount: {
              currency: currencyCode,
              issuer: issuerWallet.address,
              value: devTokens.toString(),
            },
            Condition: claimCondition,
            CancelAfter: ESCROW_MAX_CANCEL_AFTER,
          });
          sequence = sent.sequence;
          return sent.hash;
        });
        claimMeta = {
          sequence,
          txHash: hash,
          owner: input.wallet.address,
          issuer: issuerWallet.address,
          currencyCode,
          amount: devTokens.toString(),
          condition: claimCondition,
          cancelAfter: ESCROW_MAX_CANCEL_AFTER,
        };
        saveCheckpoint();
      } else {
        onStep?.({ id: 'devEscrow', status: 'done', hash: txs.devEscrow });
      }
    }

    // Sniper steps never stop a launch. Failures are reported in the result.
    // Sniping needs a Telegram user, because each user has their own sniper wallet.
    const sniperEnabled = isSniperEnabled(input.network) && Boolean(input.telegramUserId);
    const runSniper = async (id, action) => {
      if (!sniperEnabled) return null;
      if (completed.has(id)) {
        onStep?.({ id, status: 'done', ...(txs[id] ? { hash: txs[id] } : {}) });
        return { ok: true };
      }
      currentStep = id;
      onStep?.({ id, status: 'active' });
      try {
        const value = await action();
        if (id === 'snipe') txs.snipe = value.txHash;
        completed.add(id);
        onStep?.({ id, status: 'done', ...(value.txHash ? { hash: value.txHash } : {}) });
        saveCheckpoint();
        return { ok: true, ...value };
      } catch (error) {
        const message = errorMessage(error);
        onStep?.({ id, status: 'error', error: message });
        saveCheckpoint();
        return { ok: false, error: message };
      } finally {
        currentStep = null;
      }
    };
    const sniperArgs = {
      telegramUserId: input.telegramUserId,
      network: input.network,
      issuer: issuerWallet.address,
      currencyCode,
    };

    // Open the sniper trust line for the new token before the pool exists.
    const sniperTrust = await runSniper('snipeTrust', () => sniperTrustLine(client, sniperArgs));

    if (!completed.has('ammCreate')) {
      ammCreateHash = await run('ammCreate', () =>
        submitLocalTx(
          client,
          poolWallet,
          {
            TransactionType: 'AMMCreate',
            Amount: liquidity.drops.toString(),
            Amount2: {
              currency: currencyCode,
              issuer: issuerWallet.address,
              value: poolTokens.toString(),
            },
            TradingFee: tradingFee,
          },
          reserveInc.toString(),
        ),
      );
      saveCheckpoint();
    } else {
      onStep?.({ id: 'ammCreate', status: 'done', hash: txs.ammCreate });
    }

    // First buy: sent right after the pool is validated, before the lock steps.
    if (sniperEnabled) {
      if (!completed.has('snipe')) {
        sniper = await runSniper('snipe', () => {
          if (!sniperTrust?.ok) throw new Error(sniperTrust?.error ?? 'The sniper wallet is not ready.');
          return sniperFirstBuy(client, sniperArgs);
        });
        recordSniperTrade({
          network: input.network,
          issuer: issuerWallet.address,
          ticker,
          address: sniper.address ?? null,
          txHash: sniper.txHash ?? null,
          xrpDrops: sniper.xrpDrops ?? '0',
          tokens: sniper.tokens ?? '',
          status: sniper.ok ? 'success' : 'failed',
          error: sniper.error ?? null,
        });
        saveCheckpoint();
      } else {
        onStep?.({ id: 'snipe', status: 'done', ...(txs.snipe ? { hash: txs.snipe } : {}) });
      }
    }

    await run('lockIssuerKey', () =>
      submitLocalTx(client, issuerWallet, {
        TransactionType: 'SetRegularKey',
        RegularKey: BLACKHOLE_ADDRESS,
      }),
    );

    await run('lockIssuerMaster', () =>
      submitLocalTx(client, issuerWallet, {
        TransactionType: 'AccountSet',
        SetFlag: 4, // asfDisableMaster
      }),
    );

    await run('lockPoolKey', () =>
      submitLocalTx(client, poolWallet, {
        TransactionType: 'SetRegularKey',
        RegularKey: BLACKHOLE_ADDRESS,
      }),
    );

    await run('lockPoolMaster', () =>
      submitLocalTx(client, poolWallet, {
        TransactionType: 'AccountSet',
        SetFlag: 4, // asfDisableMaster
      }),
    );

    return {
      issuer: issuerWallet.address,
      pool: poolWallet.address,
      currencyCode,
      supply: supply.toString(),
      poolTokens: poolTokens.toString(),
      devTokens: devTokens.toString(),
      txs: { ...txs },
      ammCreateHash,
      sniper,
      escrow: escrowMeta,
      claim: claimLater && claimMeta
        ? {
            owner: claimMeta.owner,
            issuer: claimMeta.issuer,
            currencyCode: claimMeta.currencyCode,
            amount: claimMeta.amount,
            sequence: claimMeta.sequence,
            condition: claimMeta.condition,
            fulfillment: claimFulfillment,
            cancelAfter: claimMeta.cancelAfter,
            txHash: claimMeta.txHash,
          }
        : null,
      feeDrops: feeDrops.toString(),
      feeXrp: dropsToXrpString(feeDrops),
      feeAddress: input.feeAddress,
    };
  } catch (error) {
    if (error instanceof ServerLaunchError) {
      error.resumeCheckpoint = checkpoint;
      throw error;
    }
    const e = new ServerLaunchError(errorMessage(error), currentStep, { ...txs }, { cause: error });
    e.resumeCheckpoint = checkpoint;
    throw e;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

export { waitForValidated };
