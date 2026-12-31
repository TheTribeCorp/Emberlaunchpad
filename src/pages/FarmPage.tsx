import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  Flame,
  Gift,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  TriangleAlert,
  Wallet,
  Waves,
} from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import { useToast } from '../components/Toast';
import {
  addEmberTrustLine,
  addLiquidity,
  claimFarmRewards,
  describeFarmError,
  estimateLiquidity,
  fetchFarmPools,
  fetchFarmStatus,
  formatAmountInput,
  normalizeAmount,
  registerForFarm,
  sanitizeAmountInput,
  type FarmMode,
  type FarmPoolSummary,
  type FarmView,
} from '../lib/farm';
import {
  explorerAccountUrl,
  explorerTxUrl,
  getNetwork,
} from '../lib/networks';
import {
  formatCompact,
  formatDate,
  formatPrice,
  formatXrp,
  parseXrpToDrops,
  shortAddress,
  shortHash,
} from '../lib/tokens';
import type { NetworkKey } from '../lib/types';
import { useWallet } from '../lib/wallet';

const MODES: Array<{ id: FarmMode; label: string; hint: string }> = [
  { id: 'xrp', label: 'XRP only', hint: 'Supply XRP. Receive LP tokens.' },
  { id: 'ember', label: 'EMBER only', hint: 'Supply EMBER. Receive LP tokens.' },
  { id: 'both', label: 'Both sides', hint: 'Supply XRP and EMBER together.' },
];

function formatAmount(value: number | string, max = 2): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: max });
}

function formatReward(value: number | string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  if (n > 0 && n < 0.000001) return '<0.000001';
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function formatShare(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  if (value < 0.01) return '<0.01%';
  if (value >= 100) return '100%';
  return `${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
}

function formatLpAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return formatCompact(value);
  return value.toLocaleString('en-US', { maximumFractionDigits: value < 1 ? 6 : 2 });
}

function formatApr(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  return value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 0 : 1 });
}

function campaignStatusText(status: string, startsAt: string, endsAt: string): string {
  if (status === 'ended') return `Ended ${formatDate(endsAt)}`;
  if (status === 'upcoming') return `Starts ${formatDate(startsAt)}`;
  const daysLeft = Math.ceil((Date.parse(endsAt) - Date.now()) / 86_400_000);
  return `${Math.max(0, daysLeft)} days left`;
}

export function FarmPage() {
  const { network, setNetwork, connection, refreshAccount } = useWallet();
  const toast = useToast();

  const [farms, setFarms] = useState<FarmPoolSummary[] | null>(null);
  const [poolsError, setPoolsError] = useState<string | null>(null);
  const [poolsTick, setPoolsTick] = useState(0);
  const [view, setView] = useState<FarmView | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [walletOpen, setWalletOpen] = useState(false);

  const [mode, setMode] = useState<FarmMode>('xrp');
  const [xrpAmount, setXrpAmount] = useState('');
  const [emberAmount, setEmberAmount] = useState('');
  const [pendingAction, setPendingAction] = useState<'add' | 'trust' | 'register' | 'claim' | null>(null);
  const [lastTx, setLastTx] = useState<{ label: string; hash: string; network: NetworkKey } | null>(null);

  const address = connection?.address ?? null;

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setFarms(null);
    setPoolsError(null);
    void (async () => {
      try {
        const list = await fetchFarmPools();
        if (!cancelled) setFarms(list);
      } catch (error) {
        if (!cancelled) {
          setFarms([]);
          setPoolsError(describeFarmError(error));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [poolsTick]);

  const farm = useMemo(
    () => farms?.find((item) => item.network === network) ?? null,
    [farms, network],
  );

  useEffect(() => {
    if (!farm) {
      setView(null);
      setViewError(null);
      setViewLoading(false);
      return undefined;
    }

    let cancelled = false;
    let timer = 0;
    setViewError(null);
    setViewLoading(true);
    setView((current) =>
      current && current.pool.id === farm.id && current.pool.network === farm.network ? current : null,
    );

    const load = async (initial: boolean) => {
      try {
        const data = await fetchFarmStatus(farm.id, farm.network, address);
        if (cancelled) return;
        setView(data);
        setViewError(null);
      } catch (error) {
        if (cancelled) return;
        if (initial) setViewError(describeFarmError(error));
      } finally {
        if (!cancelled && initial) setViewLoading(false);
      }
    };

    void load(true);
    timer = window.setInterval(() => void load(false), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [farm?.id, farm?.network, address, refreshTick]);

  const pool = view?.pool ?? null;
  const campaign = view?.campaign ?? null;
  const farmWallet = view?.wallet ?? null;

  const quote = useMemo(() => {
    if (!pool) return null;
    return estimateLiquidity({ mode, pool, xrpAmount, emberAmount });
  }, [mode, pool, xrpAmount, emberAmount]);

  const usesXrp = mode === 'xrp' || mode === 'both';
  const usesEmber = mode === 'ember' || mode === 'both';
  const xrpDrops = xrpAmount.trim() ? parseXrpToDrops(xrpAmount) : null;
  const normalizedEmber = normalizeAmount(emberAmount);
  const amountsValid =
    (!usesXrp || (xrpDrops !== null && xrpDrops > 0n)) && (!usesEmber || normalizedEmber !== null);
  const accountReady = Boolean(farmWallet && farmWallet.xrpBalance !== null);
  const needsTrustLine = Boolean(usesEmber && farmWallet && !farmWallet.emberTrustLine);
  const insufficientXrp = Boolean(
    usesXrp &&
      farmWallet &&
      farmWallet.xrpBalance !== null &&
      xrpDrops !== null &&
      Number(xrpDrops) / 1_000_000 > farmWallet.xrpBalance,
  );
  const insufficientEmber = Boolean(
    usesEmber &&
      normalizedEmber !== null &&
      farmWallet &&
      Number(normalizedEmber) > Number(farmWallet.tokenBalance),
  );

  let addHint: string | null = null;
  if (connection && farmWallet && pool) {
    if (!accountReady) addHint = 'Fund this wallet with XRP first.';
    else if (needsTrustLine) addHint = `Add an ${pool.ticker} trust line before you supply ${pool.ticker}.`;
    else if (insufficientXrp) addHint = 'Not enough XRP for this deposit and its fees.';
    else if (insufficientEmber) addHint = `Not enough ${pool.ticker} in this wallet.`;
    else if (!amountsValid) addHint = 'Enter an amount greater than zero.';
  }

  const canAdd = Boolean(
    connection &&
      farmWallet &&
      pool &&
      accountReady &&
      amountsValid &&
      !needsTrustLine &&
      !insufficientXrp &&
      !insufficientEmber &&
      pendingAction === null,
  );

  const lpBalanceNumber = Number(farmWallet?.lpBalance ?? '0');
  const pendingNumber = Number(farmWallet?.pendingRewards ?? '0');
  const minClaimNumber = Number(campaign?.minClaim ?? '1');

  let claimHint: string | null = null;
  if (farmWallet && pool && campaign && farmWallet.registered) {
    if (pendingAction === 'claim') {
      claimHint = 'Sign one message. The farm wallet sends your reward to this wallet.';
    } else if (pendingNumber < minClaimNumber) {
      claimHint = `Minimum claim is ${campaign.minClaim} ${pool.rewardTicker}. Rewards keep adding up.`;
    } else if (!farmWallet.emberTrustLine) {
      claimHint = `Add a ${pool.rewardTicker} trust line to receive your reward.`;
    } else if (!campaign.rewardWallet.configured) {
      claimHint = 'Claims open when the farm reward wallet is set up.';
    } else if (!campaign.rewardWallet.ready) {
      claimHint = 'The farm reward wallet needs EMBER before claims can be paid.';
    } else if (pendingAction === 'trust') {
      claimHint = 'Adding the trust line…';
    } else {
      claimHint = 'Rewards are sent on XRPL. The farm wallet pays the network fee.';
    }
  }

  const changeMode = (next: FarmMode) => {
    setMode(next);
    setXrpAmount('');
    setEmberAmount('');
  };

  const changeXrpAmount = (raw: string) => {
    const next = sanitizeAmountInput(raw);
    setXrpAmount(next);
    if (mode !== 'both' || !pool) return;
    const value = normalizeAmount(next);
    if (!value) {
      setEmberAmount('');
      return;
    }
    setEmberAmount(formatAmountInput((Number(value) * pool.tokenReserve) / pool.xrpReserve));
  };

  const changeEmberAmount = (raw: string) => {
    const next = sanitizeAmountInput(raw);
    setEmberAmount(next);
    if (mode !== 'both' || !pool) return;
    const value = normalizeAmount(next);
    if (!value) {
      setXrpAmount('');
      return;
    }
    setXrpAmount(formatAmountInput((Number(value) * pool.xrpReserve) / pool.tokenReserve));
  };

  const handleTrust = async () => {
    if (!connection || !view || pendingAction !== null) return;
    setPendingAction('trust');
    try {
      const hash = await addEmberTrustLine({
        connection,
        network: view.pool.network,
        pool: view.pool,
      });
      setLastTx({ label: 'Trust line added', hash, network: view.pool.network });
      toast.success(`${view.pool.ticker} trust line added.`);
      refreshAccount();
      setRefreshTick((n) => n + 1);
    } catch (error) {
      toast.error(describeFarmError(error));
    } finally {
      setPendingAction(null);
    }
  };

  const handleAdd = async () => {
    if (!connection || !view || !canAdd || pendingAction !== null) return;
    setPendingAction('add');
    try {
      const hash = await addLiquidity({
        connection,
        network: view.pool.network,
        pool: view.pool,
        mode,
        xrpAmount,
        emberAmount,
      });
      setLastTx({ label: 'Liquidity added', hash, network: view.pool.network });
      setXrpAmount('');
      setEmberAmount('');
      toast.success('Liquidity added. The LP tokens are in your wallet.');
      refreshAccount();
      setRefreshTick((n) => n + 1);
    } catch (error) {
      toast.error(describeFarmError(error));
    } finally {
      setPendingAction(null);
    }
  };

  const handleRegister = async () => {
    if (!connection || !view || pendingAction !== null) return;
    setPendingAction('register');
    try {
      const next = await registerForFarm({
        connection,
        network: view.pool.network,
        origin: window.location.origin,
        poolId: view.pool.id,
      });
      setView(next);
      toast.success(`This wallet is now earning ${view.pool.rewardTicker}.`);
    } catch (error) {
      toast.error(describeFarmError(error));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClaim = async () => {
    if (!connection || !view || pendingAction !== null) return;
    setPendingAction('claim');
    try {
      const result = await claimFarmRewards({
        connection,
        network: view.pool.network,
        origin: window.location.origin,
        poolId: view.pool.id,
      });
      const label = `Claimed ${formatReward(result.claim.amount)} ${result.ticker}`;
      if (result.claim.txHash) {
        setLastTx({ label, hash: result.claim.txHash, network: view.pool.network });
      }
      toast.success(`${label}.`);
      refreshAccount();
      setRefreshTick((n) => n + 1);
    } catch (error) {
      toast.error(describeFarmError(error));
      setRefreshTick((n) => n + 1);
    } finally {
      setPendingAction(null);
    }
  };

  const poolsLoading = farms === null;
  const networkLabel = getNetwork(network).label;

  return (
    <div className="farm-page">
      <section className="page-hero farm-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Ember Farm</span>
          <h1>
            Put your liquidity <em>to work.</em>
          </h1>
          <p>
            Add XRP, EMBER or both to the EMBER / XRP pool. Register your wallet and earn EMBER
            from the reward budget. Your LP tokens stay in your own wallet the whole time.
          </p>
          <div className="farm-hero-tags">
            <span className="tag">
              <ShieldCheck size={13} aria-hidden="true" />
              Non-custodial
            </span>
            <span className="tag">
              <Waves size={13} aria-hidden="true" />
              XRP one-sided
            </span>
            <span className="tag">
              <Flame size={13} aria-hidden="true" />
              EMBER one-sided
            </span>
            <span className="tag">
              <Layers size={13} aria-hidden="true" />
              Double-sided
            </span>
          </div>
        </div>
      </section>

      <div className="container farm-wrap">
        {poolsLoading && (
          <div className="page-loader" role="status">
            <span className="page-loader-mark">
              <Loader2 size={24} className="spin" aria-hidden="true" />
            </span>
            <span>Reading the farm…</span>
          </div>
        )}

        {!poolsLoading && poolsError && (
          <section className="panel farm-unavailable">
            <span className="farm-unavailable-icon">
              <TriangleAlert size={24} aria-hidden="true" />
            </span>
            <span className="kicker">Farm unavailable</span>
            <h2>
              Could not load <em>the farm.</em>
            </h2>
            <p>{poolsError}</p>
            <button type="button" className="btn btn-primary" onClick={() => setPoolsTick((n) => n + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Try again
            </button>
          </section>
        )}

        {!poolsLoading && !poolsError && !farm && (
          <section className="panel farm-unavailable">
            <span className="farm-unavailable-icon">
              <Flame size={24} aria-hidden="true" />
            </span>
            <span className="kicker">{networkLabel} network</span>
            <h2>
              The farm is live on <em>Mainnet.</em>
            </h2>
            <p>
              Switch to Mainnet to supply liquidity to the EMBER / XRP pool and earn EMBER.
              Test networks do not have this pool.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => setNetwork('mainnet')}>
              Switch to Mainnet
              <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </section>
        )}

        {farm && viewLoading && !view && (
          <div className="page-loader" role="status">
            <span className="page-loader-mark">
              <Loader2 size={24} className="spin" aria-hidden="true" />
            </span>
            <span>Reading the pool…</span>
          </div>
        )}

        {farm && !viewLoading && viewError && !view && (
          <section className="panel farm-unavailable">
            <span className="farm-unavailable-icon">
              <TriangleAlert size={24} aria-hidden="true" />
            </span>
            <span className="kicker">Pool unavailable</span>
            <h2>
              Could not read <em>the pool.</em>
            </h2>
            <p>{viewError}</p>
            <button type="button" className="btn btn-primary" onClick={() => setRefreshTick((n) => n + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Try again
            </button>
          </section>
        )}

        {view && pool && campaign && (
          <>
            <section className="farm-stats" aria-label="Pool and reward metrics">
              <div className="farm-stat">
                <span className="farm-stat-label">
                  <Waves size={14} aria-hidden="true" />
                  XRP in pool
                </span>
                <strong>{formatCompact(pool.xrpReserve)} XRP</strong>
                <span className="farm-stat-note">Pool value {formatCompact(pool.tvlXrp)} XRP</span>
              </div>
              <div className="farm-stat">
                <span className="farm-stat-label">
                  <Flame size={14} aria-hidden="true" />
                  {pool.ticker} in pool
                </span>
                <strong>{formatCompact(pool.tokenReserve)}</strong>
                <span className="farm-stat-note">1 {pool.ticker} = {formatPrice(pool.priceXrp)} XRP</span>
              </div>
              <div className="farm-stat">
                <span className="farm-stat-label">
                  <TrendingUp size={14} aria-hidden="true" />
                  Est. farm APR
                </span>
                <strong>{formatApr(campaign.aprPercent)}%</strong>
                <span className="farm-stat-note">Rewards only, if all LP farms</span>
              </div>
              <div className="farm-stat">
                <span className="farm-stat-label">
                  <Gift size={14} aria-hidden="true" />
                  Season {campaign.season} budget
                </span>
                <strong>
                  {formatCompact(campaign.rewardBudget)} {pool.rewardTicker}
                </strong>
                <span className="farm-stat-note">
                  {campaignStatusText(campaign.status, campaign.startsAt, campaign.endsAt)}
                </span>
              </div>
            </section>

            <div className="farm-layout">
              <div className="farm-main">
                <section className="panel farm-liquidity">
                  <div className="panel-head">
                    <div>
                      <span className="kicker">Step 1 · Add liquidity</span>
                      <h2>Choose your side.</h2>
                    </div>
                    <span className="tag">{pool.tradingFeePercent.toFixed(2)}% pool fee</span>
                  </div>

                  <div className="farm-tabs" role="tablist" aria-label="Liquidity mode">
                    {MODES.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={mode === item.id}
                        className={`farm-tab ${mode === item.id ? 'active' : ''}`}
                        onClick={() => changeMode(item.id)}
                        disabled={pendingAction !== null}
                      >
                        <strong>{item.id === 'ember' ? `${pool.ticker} only` : item.label}</strong>
                        <small>{item.id === 'ember' ? `Supply ${pool.ticker}. Receive LP tokens.` : item.hint}</small>
                      </button>
                    ))}
                  </div>

                  <div className="farm-amounts">
                    {usesXrp && (
                      <label className="farm-amount-field">
                        <span className="farm-amount-head">
                          <span className="field-label">XRP you supply</span>
                          <span className="farm-wallet-balance">
                            Wallet:{' '}
                            {farmWallet
                              ? farmWallet.xrpBalance !== null
                                ? `${formatXrp(farmWallet.xrpBalance)} XRP`
                                : 'not funded'
                              : '—'}
                          </span>
                        </span>
                        <div className="input-suffix-wrap">
                          <input
                            className="input input-suffixed input-mono farm-amount-input"
                            inputMode="decimal"
                            placeholder="0.00"
                            value={xrpAmount}
                            onChange={(event) => changeXrpAmount(event.target.value)}
                            disabled={pendingAction !== null}
                            autoComplete="off"
                            spellCheck={false}
                            aria-label="XRP amount"
                          />
                          <span className="input-suffix">XRP</span>
                        </div>
                      </label>
                    )}

                    {usesEmber && (
                      <label className="farm-amount-field">
                        <span className="farm-amount-head">
                          <span className="field-label">{pool.ticker} you supply</span>
                          <span className="farm-wallet-balance">
                            Wallet:{' '}
                            {farmWallet
                              ? `${formatAmount(farmWallet.tokenBalance)} ${pool.ticker}`
                              : '—'}
                          </span>
                        </span>
                        <div className="input-suffix-wrap">
                          <input
                            className="input input-suffixed input-mono farm-amount-input"
                            inputMode="decimal"
                            placeholder="0.00"
                            value={emberAmount}
                            onChange={(event) => changeEmberAmount(event.target.value)}
                            disabled={pendingAction !== null}
                            autoComplete="off"
                            spellCheck={false}
                            aria-label={`${pool.ticker} amount`}
                          />
                          <span className="input-suffix">{pool.ticker}</span>
                        </div>
                      </label>
                    )}
                  </div>

                  {mode === 'both' && (
                    <p className="farm-ratio-note">
                      Both amounts follow the live pool ratio. The AMM may use less of one side to
                      keep the ratio.
                    </p>
                  )}

                  {usesEmber && farmWallet && !farmWallet.emberTrustLine && (
                    <div className="farm-note farm-note-warn">
                      <Info size={16} aria-hidden="true" />
                      <div>
                        <strong>{pool.ticker} trust line needed.</strong>
                        <span>A trust line lets this wallet hold {pool.ticker} and receive rewards.</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleTrust()}
                        disabled={pendingAction !== null || !accountReady}
                      >
                        {pendingAction === 'trust' && <Loader2 size={14} className="spin" aria-hidden="true" />}
                        Add trust line
                      </button>
                    </div>
                  )}

                  <div className="farm-quote" aria-live="polite">
                    <div className="farm-quote-row">
                      <span>LP tokens (estimated)</span>
                      <strong>{quote ? formatLpAmount(quote.lpOut) : '—'}</strong>
                    </div>
                    <div className="farm-quote-row">
                      <span>Your pool share after deposit</span>
                      <strong>{quote ? formatShare(quote.poolSharePercent) : '—'}</strong>
                    </div>
                    {quote && mode === 'both' && (
                      <p className="farm-quote-note">
                        At the current ratio, the AMM uses about {formatXrp(quote.usedXrp)} XRP and{' '}
                        {formatAmount(quote.usedToken)} {pool.ticker}. The unused part stays in your
                        wallet.
                      </p>
                    )}
                  </div>
                  <p className="farm-fine">
                    Estimates only. The AMM sets the final LP amount. One-sided deposits pay the pool
                    trading fee and can move the pool price.
                  </p>

                  {connection && addHint && <p className="farm-action-hint">{addHint}</p>}

                  {!connection ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-lg btn-block"
                      onClick={() => setWalletOpen(true)}
                    >
                      <Wallet size={17} aria-hidden="true" />
                      Connect wallet to add liquidity
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-lg btn-block"
                      onClick={() => void handleAdd()}
                      disabled={!canAdd}
                    >
                      {pendingAction === 'add' && <Loader2 size={17} className="spin" aria-hidden="true" />}
                      {pendingAction === 'add' ? 'Adding liquidity…' : 'Add liquidity'}
                    </button>
                  )}

                  {lastTx && (lastTx.label === 'Liquidity added' || lastTx.label === 'Trust line added') && (
                    <a
                      className="farm-tx-link"
                      href={explorerTxUrl(lastTx.network, lastTx.hash)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <CheckCircle2 size={14} aria-hidden="true" />
                      {lastTx.label} · {shortHash(lastTx.hash)}
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  )}
                </section>
              </div>

              <aside className="farm-side">
                <section className="panel farm-position">
                  <div className="panel-head">
                    <div>
                      <span className="kicker">Step 2 · Your farm</span>
                      <h2>
                        {!connection
                          ? 'Connect to start.'
                          : farmWallet?.registered
                            ? 'You are earning.'
                            : 'Start earning.'}
                      </h2>
                    </div>
                    <span className={`tag ${campaign.status === 'active' ? 'tag-lime' : ''}`}>
                      {campaign.status === 'active'
                        ? 'Season live'
                        : campaign.status === 'ended'
                          ? 'Season ended'
                          : 'Starting soon'}
                    </span>
                  </div>

                  {!connection && (
                    <>
                      <p className="farm-position-copy">
                        Connect your wallet to see your LP tokens, your share and your pending EMBER.
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary btn-block"
                        onClick={() => setWalletOpen(true)}
                      >
                        <Wallet size={16} aria-hidden="true" />
                        Connect wallet
                      </button>
                    </>
                  )}

                  {connection && farmWallet && (
                    <>
                      <div className="farm-account-row">
                        <span className="wallet-chip-dot" aria-hidden="true" />
                        <code>{shortAddress(farmWallet.address, 6, 4)}</code>
                        <span>
                          {farmWallet.xrpBalance !== null
                            ? `${formatXrp(farmWallet.xrpBalance)} XRP`
                            : 'Wallet not funded'}
                        </span>
                      </div>

                      <div className="farm-pending">
                        <span>Pending {pool.rewardTicker}</span>
                        <strong>{formatReward(farmWallet.pendingRewards)}</strong>
                        <small>
                          {campaign.status === 'active'
                            ? `Est. ${formatReward(farmWallet.estimatedDailyRewards)} ${pool.rewardTicker} per day`
                            : campaign.status === 'ended'
                              ? 'Season ended. Unclaimed rewards stay claimable.'
                              : `Rewards start ${formatDate(campaign.startsAt)}.`}
                        </small>
                      </div>

                      <dl className="farm-rows">
                        <div>
                          <dt>LP tokens</dt>
                          <dd>
                            {formatLpAmount(lpBalanceNumber)}
                            {lpBalanceNumber > 0 && (
                              <span> · {formatShare(farmWallet.poolSharePercent)} of pool</span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>Farm status</dt>
                          <dd className={farmWallet.registered ? 'is-positive' : ''}>
                            {farmWallet.registered ? 'Earning' : 'Not registered'}
                          </dd>
                        </div>
                        {farmWallet.registered && (
                          <div>
                            <dt>Share of farm LP</dt>
                            <dd>{formatShare(farmWallet.farmLpSharePercent)}</dd>
                          </div>
                        )}
                        <div>
                          <dt>Lifetime claimed</dt>
                          <dd>
                            {formatReward(farmWallet.claimedRewards)} {pool.rewardTicker}
                          </dd>
                        </div>
                      </dl>

                      {farmWallet.registered && !campaign.rewardWallet.configured && (
                        <div className="farm-note farm-note-warn">
                          <TriangleAlert size={16} aria-hidden="true" />
                          <div>
                            <strong>Claims are paused.</strong>
                            <span>The farm reward wallet is not set up yet. Rewards keep adding up.</span>
                          </div>
                        </div>
                      )}

                      {farmWallet.registered &&
                        campaign.rewardWallet.configured &&
                        !campaign.rewardWallet.ready && (
                          <div className="farm-note farm-note-warn">
                            <TriangleAlert size={16} aria-hidden="true" />
                            <div>
                              <strong>The reward wallet is empty.</strong>
                              <span>Rewards keep adding up. Claims resume when the wallet has EMBER.</span>
                            </div>
                          </div>
                        )}

                      {farmWallet.registered && !farmWallet.emberTrustLine && (
                        <div className="farm-note farm-note-warn">
                          <Info size={16} aria-hidden="true" />
                          <div>
                            <strong>Add a {pool.rewardTicker} trust line to claim.</strong>
                            <span>It also lets your wallet hold {pool.rewardTicker} rewards.</span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void handleTrust()}
                            disabled={pendingAction !== null || !accountReady}
                          >
                            {pendingAction === 'trust' && (
                              <Loader2 size={14} className="spin" aria-hidden="true" />
                            )}
                            Add trust line
                          </button>
                        </div>
                      )}

                      {!farmWallet.registered ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-block"
                            onClick={() => void handleRegister()}
                            disabled={
                              pendingAction !== null ||
                              lpBalanceNumber <= 0 ||
                              campaign.status === 'ended'
                            }
                          >
                            {pendingAction === 'register' ? (
                              <Loader2 size={16} className="spin" aria-hidden="true" />
                            ) : (
                              <ShieldCheck size={16} aria-hidden="true" />
                            )}
                            {pendingAction === 'register'
                              ? 'Signing…'
                              : campaign.status === 'ended'
                                ? 'Season ended'
                                : 'Start earning'}
                          </button>
                          <p className="farm-action-hint">
                            {campaign.status === 'ended'
                              ? 'This reward season has ended. Claims for past rewards stay open.'
                              : lpBalanceNumber <= 0
                                ? 'Add liquidity first. LP tokens are your receipt for the pool position.'
                                : 'Sign one message to register this wallet. Your LP tokens stay in your wallet.'}
                          </p>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-block"
                            onClick={() => void handleClaim()}
                            disabled={pendingAction !== null || !farmWallet.canClaim}
                          >
                            {pendingAction === 'claim' ? (
                              <Loader2 size={16} className="spin" aria-hidden="true" />
                            ) : (
                              <Gift size={16} aria-hidden="true" />
                            )}
                            {pendingAction === 'claim'
                              ? 'Sending reward…'
                              : `Claim ${formatReward(farmWallet.pendingRewards)} ${pool.rewardTicker}`}
                          </button>
                          {claimHint && <p className="farm-action-hint">{claimHint}</p>}
                        </>
                      )}

                      {lastTx && lastTx.label.startsWith('Claimed') && (
                        <a
                          className="farm-tx-link"
                          href={explorerTxUrl(lastTx.network, lastTx.hash)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <CheckCircle2 size={14} aria-hidden="true" />
                          {lastTx.label} · {shortHash(lastTx.hash)}
                          <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      )}

                      {farmWallet.claims.length > 0 && (
                        <div className="farm-claims">
                          <h3>Recent claims</h3>
                          <ul>
                            {farmWallet.claims.map((claim) => (
                              <li key={claim.id}>
                                <span className={`farm-claim-status farm-claim-${claim.status}`}>
                                  {claim.status}
                                </span>
                                <span className="farm-claim-amount">
                                  {formatReward(claim.amount)} {pool.rewardTicker}
                                </span>
                                {claim.txHash ? (
                                  <a
                                    href={explorerTxUrl(pool.network, claim.txHash)}
                                    target="_blank"
                                    rel="noreferrer"
                                    aria-label="View claim transaction"
                                  >
                                    {shortHash(claim.txHash)}
                                    <ExternalLink size={11} aria-hidden="true" />
                                  </a>
                                ) : (
                                  <span className="farm-claim-date">{formatDate(claim.createdAt)}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  )}
                </section>

                <section className="panel farm-reward-panel">
                  <span className="kicker">Season {campaign.season}</span>
                  <h2>
                    {formatCompact(campaign.rewardBudget)} <em>{pool.rewardTicker}</em> to share.
                  </h2>
                  <p>
                    {campaign.status === 'ended'
                      ? `Season ${campaign.season} ended on ${formatDate(campaign.endsAt)}. Unclaimed rewards can still be claimed.`
                      : `Rewards are split by LP share across every registered wallet. About ${formatCompact(campaign.emissionPerDay)} ${pool.rewardTicker} is released each day.`}
                  </p>
                  <dl className="farm-reward-facts">
                    <div>
                      <dt>Runs until</dt>
                      <dd>{formatDate(campaign.endsAt)}</dd>
                    </div>
                    <div>
                      <dt>Minimum claim</dt>
                      <dd>
                        {campaign.minClaim} {pool.rewardTicker}
                      </dd>
                    </div>
                    <div>
                      <dt>Farmers</dt>
                      <dd>{campaign.registeredFarmers.toLocaleString('en-US')}</dd>
                    </div>
                    <div>
                      <dt>LP in farm</dt>
                      <dd>{formatLpAmount(Number(campaign.registeredLp))}</dd>
                    </div>
                  </dl>
                  <div className="farm-reward-links">
                    <a
                      href={explorerAccountUrl(pool.network, pool.ammAccount)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View pool on explorer
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                    <a
                      href="https://xrpl.org/docs/references/protocol/transactions/types/ammdeposit"
                      target="_blank"
                      rel="noreferrer"
                    >
                      How AMM deposits work
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  </div>
                </section>
              </aside>
            </div>

            <section className="panel farm-how farm-how-wide">
              <div className="panel-head">
                <div>
                  <span className="kicker">How it works</span>
                  <h2>Three steps. No lock-up.</h2>
                </div>
              </div>
              <div className="farm-steps">
                <div>
                  <span className="step-index">01</span>
                  <h3>Add liquidity</h3>
                  <p>Supply XRP only, EMBER only, or both. The pool sends LP tokens to your wallet.</p>
                </div>
                <div>
                  <span className="step-index">02</span>
                  <h3>Start earning</h3>
                  <p>Sign one message to register the wallet. The farm reads your LP balance from the ledger.</p>
                </div>
                <div>
                  <span className="step-index">03</span>
                  <h3>Claim EMBER</h3>
                  <p>Your share adds up every minute. Claim it to your wallet whenever you are above the minimum.</p>
                </div>
              </div>
              <ul className="farm-notes-list">
                <li>
                  <ShieldCheck size={17} aria-hidden="true" />
                  <p>
                    <strong>Your LP tokens stay yours.</strong> The farm never takes custody and
                    cannot move your LP tokens. Withdraw from the AMM whenever you want.
                  </p>
                </li>
                <li>
                  <Clock size={17} aria-hidden="true" />
                  <p>
                    <strong>Rewards need time.</strong> The engine checks LP balances about once a
                    minute. LP tokens must be held for the full check window to earn for it.
                  </p>
                </li>
                <li>
                  <TriangleAlert size={17} aria-hidden="true" />
                  <p>
                    <strong>Liquidity has risk.</strong> Token prices can move. One-sided deposits
                    can shift the pool price, and the position can be worth less than the assets
                    you put in. Only supply what you can leave in the pool.
                  </p>
                </li>
              </ul>
            </section>
          </>
        )}
      </div>

      <WalletModal open={walletOpen} initialView="choose" onClose={() => setWalletOpen(false)} />
    </div>
  );
}

export default FarmPage;
