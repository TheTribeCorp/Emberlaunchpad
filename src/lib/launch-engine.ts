import { Client, Wallet, isValidClassicAddress, type SubmittableTransaction } from 'xrpl';

import { getNetwork } from './networks';
import type { NetworkKey, TokenTxs, TxStepId } from './types';
import {
  LAUNCH_FEE_PERCENT,
  dropsToXrp,
  formatTokenAmount,
  formatXrp,
  launchFeeDrops,
  parseXrpToDrops,
  splitSupply,
  tierFor,
  tickerToCurrency,
} from './tokens';

export const BLACKHOLE_ADDRESS = 'rrrrrrrrrrrrrrrrrrrrBZbvji';
export const LSF_DISABLE_MASTER = 0x00100000;
export const DEFAULT_TRADING_FEE = 300; // 0.30%

export type LaunchOwner =
  | { kind: 'local'; address: string; network: NetworkKey; wallet: Wallet };

export interface LaunchInput {
  network: NetworkKey;
  owner: LaunchOwner;
  ticker: string;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  tradingFee?: number;
  feeAddress: string;
  /** Launchpad domain written to the issuer Domain field. Optional. */
  domain?: string;
}

export interface LaunchStepDef {
  id: TxStepId;
  label: string;
  detail: string;
}

export interface LaunchProgressEvent {
  id: TxStepId;
  status: 'active' | 'done' | 'skipped' | 'error';
  hash?: string;
  error?: string;
}

export interface LaunchResult {
  issuer: string;
  pool: string;
  currencyCode: string;
  supply: string;
  poolTokens: string;
  devTokens: string;
  txs: TokenTxs;
  ammCreateHash: string;
  feeDrops: string;
  feeXrp: string;
  feeAddress: string;
}

export class LaunchError extends Error {
  stepId: TxStepId | null;
  txs: TokenTxs;
  cause?: unknown;

  constructor(message: string, stepId: TxStepId | null, txs: TokenTxs, cause?: unknown) {
    super(message);
    this.name = 'LaunchError';
    this.stepId = stepId;
    this.txs = txs;
    this.cause = cause;
  }
}

export function buildLaunchSteps({
  ticker,
  supply,
  liquidityXrp,
  devPercent,
  tradingFee = DEFAULT_TRADING_FEE,
  domain = '',
}: {
  ticker: string;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  tradingFee?: number;
  domain?: string;
}): LaunchStepDef[] {
  const { dev, pool } = splitSupply(supply, devPercent);
  const hasDev = dev > 0n;
  const feeText = `${(tradingFee / 1000).toFixed(2)}%`;
  const feeDrops = launchFeeDrops(parseXrpToDrops(liquidityXrp) ?? 0n);
  const feeXrpText = formatXrp(Number(feeDrops) / 1_000_000);

  const steps: LaunchStepDef[] = [
    {
      id: 'fundIssuer',
      label: 'Create issuer account',
      detail: 'Fund a fresh account that will issue the token.',
    },
    {
      id: 'fundPool',
      label: 'Create liquidity account',
      detail: `Fund a fresh account with ${formatXrp(liquidityXrp)} XRP plus reserves.`,
    },
    {
      id: 'feePayment',
      label: `Pay ${LAUNCH_FEE_PERCENT}% launch fee`,
      detail: `Send ${feeXrpText} XRP to the Ember fee wallet. This is ${LAUNCH_FEE_PERCENT}% of your pool liquidity, paid on top.`,
    },
    {
      id: 'issuerRipple',
      label: 'Enable DefaultRipple',
      detail: 'Let the token move freely between holders.',
    },
    {
      id: 'issuerLock',
      label: 'Allow token locks',
      detail: 'Let holders lock this token in escrow.',
    },
    ...(domain
      ? [
          {
            id: 'issuerDomain' as const,
            label: 'Set issuer domain',
            detail: `Link the issuer account to ${domain}.`,
          },
        ]
      : []),
    {
      id: 'poolTrust',
      label: 'Open pool trust line',
      detail: `Allow the pool account to hold ${formatTokenAmount(pool)} ${ticker}.`,
    },
  ];

  if (hasDev) {
    steps.push({
      id: 'devTrust',
      label: 'Open your dev trust line',
      detail: `Allow your wallet to hold ${formatTokenAmount(dev)} ${ticker}.`,
    });
  }

  steps.push({
    id: 'issuePool',
    label: 'Issue pool supply',
    detail: `Mint ${formatTokenAmount(pool)} ${ticker} to the liquidity account.`,
  });

  if (hasDev) {
    steps.push({
      id: 'issueDev',
      label: 'Send dev allocation',
      detail: `Send ${formatTokenAmount(dev)} ${ticker} to your wallet.`,
    });
  }

  steps.push(
    {
      id: 'ammCreate',
      label: 'Create XRP / token AMM pool',
      detail: `Deposit ${formatXrp(liquidityXrp)} XRP and ${formatTokenAmount(pool)} ${ticker}. Trading fee ${feeText}.`,
    },
    {
      id: 'lockIssuerKey',
      label: 'Blackhole issuer regular key',
      detail: 'Point the issuer regular key at the blackhole address.',
    },
    {
      id: 'lockIssuerMaster',
      label: 'Disable issuer master key',
      detail: 'No one can ever mint more tokens.',
    },
    {
      id: 'lockPoolKey',
      label: 'Blackhole LP regular key',
      detail: 'Point the LP account regular key at the blackhole address.',
    },
    {
      id: 'lockPoolMaster',
      label: 'Disable LP master key',
      detail: 'The LP tokens can never be redeemed. Liquidity is locked forever.',
    },
  );

  return steps;
}

function xrpString(drops: bigint): string {
  const whole = drops / 1_000_000n;
  const frac = (drops % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof LaunchError) return error.message;
  if (error && typeof error === 'object') {
    const maybe = error as { message?: unknown; data?: { engine_result_message?: string; message?: string } };
    if (maybe.data?.engine_result_message) return String(maybe.data.engine_result_message);
    if (maybe.data?.message) return String(maybe.data.message);
    if (maybe.message) return String(maybe.message);
  }
  return 'The wallet or ledger rejected this step.';
}

/* eslint-disable @typescript-eslint/no-explicit-any */

async function submitLocalTx(
  client: Client,
  wallet: Wallet,
  tx: Record<string, unknown>,
  feeOverride?: string,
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
      if (feeOverride) {
        prepared.Fee = feeOverride;
      } else if (prepared.Fee != null) {
        prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
      }
      if (prepared.LastLedgerSequence != null) {
        prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
      }
      const signed = wallet.sign(prepared as unknown as SubmittableTransaction);
      const response = (await client.submitAndWait(signed.tx_blob, { failHard: true })) as unknown as {
        result?: { hash?: string; meta?: { TransactionResult?: string }; engine_result?: string; engine_result_message?: string };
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
      const retryable = /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
        message,
      );
      if (!retryable || attempt === maxAttempts - 1) throw error;
    }
  }
  throw lastError;
}

/**
 * Runs a complete launch from the launcher's wallet.
 *
 * The issuer and LP accounts are generated in memory, used, blackholed, and
 * then dropped. Their secrets are never sent to the API or saved anywhere.
 */
export async function executeLaunch(
  input: LaunchInput,
  onStep?: (event: LaunchProgressEvent) => void,
): Promise<LaunchResult> {
  const net = getNetwork(input.network);
  const tradingFee = input.tradingFee ?? DEFAULT_TRADING_FEE;
  const ticker = input.ticker.trim().toUpperCase();
  const currencyCode = tickerToCurrency(ticker);
  const liquidityDrops = parseXrpToDrops(input.liquidityXrp);

  if (input.owner.network !== input.network) {
    throw new LaunchError('Your wallet is connected to a different network.', null, {});
  }
  if (liquidityDrops === null || liquidityDrops < 10_000_000n) {
    throw new LaunchError('Liquidity must be at least 10 XRP.', null, {});
  }
  if (!input.feeAddress || !isValidClassicAddress(input.feeAddress)) {
    throw new LaunchError('The fee wallet address is not ready. Reload the page and try again.', null, {});
  }
  const launchDomain = String(input.domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  if (
    launchDomain &&
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(launchDomain)
  ) {
    throw new LaunchError('The launchpad domain is not valid.', null, {});
  }
  const feeDrops = launchFeeDrops(liquidityDrops);
  const tier = tierFor(dropsToXrp(liquidityDrops));
  if (!tier) throw new LaunchError('Liquidity must be at least 10 XRP.', null, {});
  if (!Number.isInteger(input.devPercent) || input.devPercent < 0 || input.devPercent > tier.maxDev) {
    throw new LaunchError(
      `${formatXrp(input.liquidityXrp)} XRP liquidity allows a dev claim of up to ${tier.maxDev}%.`,
      null,
      {},
    );
  }
  if (!Number.isInteger(tradingFee) || tradingFee < 0 || tradingFee > 1000) {
    throw new LaunchError('Trading fee must be between 0% and 1%.', null, {});
  }

  const { dev: devTokens, pool: poolTokens } = splitSupply(input.supply, input.devPercent);
  if (poolTokens <= 0n) throw new LaunchError('The pool must receive some token supply.', null, {});

  const client = new Client(net.wss);
  await client.connect();

  const txs: TokenTxs = {};
  let currentStep: TxStepId | null = null;

  try {
    const rpc = client as unknown as {
      request: (req: Record<string, unknown>) => Promise<{ result?: any }>;
    };

    let reserveBase = 1_000_000n;
    let reserveInc = 200_000n;
    try {
      const state = await rpc.request({ command: 'server_state' });
      const ledger = state.result?.state?.validated_ledger;
      if (ledger?.reserve_base) reserveBase = BigInt(ledger.reserve_base);
      if (ledger?.reserve_inc) reserveInc = BigInt(ledger.reserve_inc);
    } catch {
      /* use default reserves if server_state is unavailable */
    }

    let ownerBalance = 0n;
    let ownerCount = 0n;
    try {
      const info = await rpc.request({
        command: 'account_info',
        account: input.owner.address,
        ledger_index: 'validated',
      });
      ownerBalance = BigInt(info.result?.account_data?.Balance ?? '0');
      ownerCount = BigInt(info.result?.account_data?.OwnerCount ?? 0);
    } catch {
      throw new LaunchError(
        'This wallet has no XRP on the selected network. Fund it first, then launch again.',
        null,
        {},
      );
    }

    const ownerReserve = reserveBase + ownerCount * reserveInc;
    const spendable = ownerBalance - ownerReserve;
    const issuerFunding = reserveBase + 25_000n;
    const poolFunding = liquidityDrops + reserveBase + 3n * reserveInc + 25_000n;
    const devTrustReserve = devTokens > 0n ? reserveInc : 0n;
    const ownerFeeBuffer = 75_000n;
    const requiredSpendable = issuerFunding + poolFunding + feeDrops + devTrustReserve + ownerFeeBuffer;

    if (spendable < requiredSpendable) {
      const shortfall = requiredSpendable - spendable;
      throw new LaunchError(
        `Not enough spendable XRP. Keep your wallet reserve and add ${xrpString(shortfall)} XRP. You need ${xrpString(requiredSpendable)} XRP available for this launch.`,
        null,
        {},
      );
    }

    const issuerWallet = Wallet.generate();
    const poolWallet = Wallet.generate();

    const submitOwnerTx = async (tx: Record<string, unknown>): Promise<string> => {
      if (input.owner.kind !== 'local') {
        throw new Error('Only imported wallets can launch from this page.');
      }
      return submitLocalTx(client, input.owner.wallet, tx);
    };

    const run = async (id: TxStepId, action: () => Promise<string>): Promise<string> => {
      currentStep = id;
      onStep?.({ id, status: 'active' });
      try {
        const hash = await action();
        txs[id] = hash;
        onStep?.({ id, status: 'done', hash });
        currentStep = null;
        return hash;
      } catch (error) {
        const message = errorMessage(error);
        onStep?.({ id, status: 'error', error: message });
        throw new LaunchError(message, id, { ...txs }, error);
      }
    };

    await run('fundIssuer', () =>
      submitOwnerTx({
        TransactionType: 'Payment',
        Destination: issuerWallet.address,
        Amount: issuerFunding.toString(),
      }),
    );

    await run('fundPool', () =>
      submitOwnerTx({
        TransactionType: 'Payment',
        Destination: poolWallet.address,
        Amount: poolFunding.toString(),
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

    await run('issuerLock', () =>
      submitLocalTx(client, issuerWallet, {
        TransactionType: 'AccountSet',
        SetFlag: 17, // asfAllowTrustLineLocking
      }),
    );

    // Link the issuer account to the launchpad domain. This must happen
    // before the issuer master key is disabled.
    if (launchDomain) {
      const domainHex = Array.from(new TextEncoder().encode(launchDomain), (b) =>
        b.toString(16).padStart(2, '0'),
      )
        .join('')
        .toUpperCase();
      await run('issuerDomain', () =>
        submitLocalTx(client, issuerWallet, {
          TransactionType: 'AccountSet',
          Domain: domainHex,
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
          Destination: input.owner.address,
          Amount: {
            currency: currencyCode,
            issuer: issuerWallet.address,
            value: devTokens.toString(),
          },
        }),
      );
    }

    const ammCreateHash = await run('ammCreate', () =>
      submitLocalTx(
        client,
        poolWallet,
        {
          TransactionType: 'AMMCreate',
          Amount: liquidityDrops.toString(),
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
      supply: input.supply,
      poolTokens: poolTokens.toString(),
      devTokens: devTokens.toString(),
      txs: { ...txs },
      ammCreateHash,
      feeDrops: feeDrops.toString(),
      feeXrp: xrpString(feeDrops),
      feeAddress: input.feeAddress,
    };
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    throw new LaunchError(errorMessage(error), currentStep, { ...txs }, error);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore disconnect errors */
    }
  }
}

export function isBlackholedAccountData(data: { Flags?: number | string; RegularKey?: string }): boolean {
  const flags = Number(data?.Flags ?? 0) >>> 0;
  return (flags & LSF_DISABLE_MASTER) !== 0 && data?.RegularKey === BLACKHOLE_ADDRESS;
}
