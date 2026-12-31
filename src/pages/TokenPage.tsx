import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  Flame,
  Globe,
  LockKeyhole,
  MessageCircle,
  PencilLine,
  RefreshCw,
  Send,
  ShieldCheck,
  TriangleAlert,
  Waves,
} from 'lucide-react';
import { TokenMark } from '../components/TokenMark';
import { PriceChart } from '../components/Chart';
import { TradePanel } from '../components/TradePanel';
import { useToast } from '../components/Toast';
import { apiGet } from '../lib/api';
import {
  explorerAccountUrl,
  explorerTxUrl,
  getNetwork,
  isNetworkKey,
} from '../lib/networks';
import {
  formatCompact,
  formatDate,
  formatPercent,
  formatPrice,
  formatTokenAmount,
  formatXrp,
  shortHash,
  splitTokenSupply,
  timeAgo,
} from '../lib/tokens';
import type { MarketResponse, MarketToken, Token, TokenTxs, TxStepId } from '../lib/types';

const TX_ROWS: Array<{ id: TxStepId; label: string }> = [
  { id: 'fundIssuer', label: 'Fund issuer account' },
  { id: 'fundPool', label: 'Fund liquidity account' },
  { id: 'feePayment', label: 'Pay launch fee' },
  { id: 'issuerRipple', label: 'Enable DefaultRipple' },
  { id: 'issuerLock', label: 'Allow token locks' },
  { id: 'issuerDomain', label: 'Set issuer domain' },
  { id: 'poolTrust', label: 'Pool trust line' },
  { id: 'devTrust', label: 'Dev trust line' },
  { id: 'issuePool', label: 'Issue pool supply' },
  { id: 'issueDev', label: 'Send dev allocation' },
  { id: 'ammCreate', label: 'Create XRP / token AMM pool' },
  { id: 'lockIssuerKey', label: 'Blackhole issuer regular key' },
  { id: 'lockIssuerMaster', label: 'Disable issuer master key' },
  { id: 'lockPoolKey', label: 'Blackhole LP regular key' },
  { id: 'lockPoolMaster', label: 'Disable LP master key' },
];

function presentTxs(txs: TokenTxs): Array<{ id: TxStepId; label: string; hash: string }> {
  return TX_ROWS.flatMap((row) => (txs[row.id] ? [{ ...row, hash: txs[row.id] as string }] : []));
}

export function TokenPage() {
  const params = useParams();
  const networkParam = params.network;
  const issuer = params.issuer;
  const toast = useToast();
  const [token, setToken] = useState<Token | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [market, setMarket] = useState<MarketToken | null>(null);
  const [marketTick, setMarketTick] = useState(0);

  const validParams =
    isNetworkKey(networkParam) && typeof issuer === 'string' && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(issuer);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [networkParam, issuer]);

  useEffect(() => {
    if (!validParams) {
      setToken(null);
      setLoading(false);
      setError('That token address is not valid.');
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const result = await apiGet<{ token: Token }>(`/api/tokens/${networkParam}/${issuer}`);
        if (!cancelled) setToken(result.token);
      } catch (err) {
        if (!cancelled) {
          setToken(null);
          setError(err instanceof Error ? err.message : 'Could not load this token.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [validParams, networkParam, issuer, reloadTick]);

  /* Live pool price, 24h change and chart points for this token. */
  useEffect(() => {
    const marketNetwork = token?.network;
    const marketIssuer = token?.issuer;
    if (!marketNetwork || !marketIssuer) return undefined;
    let cancelled = false;
    const loadMarket = async () => {
      try {
        const result = await apiGet<MarketResponse>(`/api/market?network=${marketNetwork}`);
        if (!cancelled) setMarket(result.tokens.find((item) => item.issuer === marketIssuer) ?? null);
      } catch {
        if (!cancelled) setMarket(null);
      }
    };
    void loadMarket();
    const timer = window.setInterval(() => void loadMarket(), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [token?.network, token?.issuer, marketTick]);

  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied.`);
    } catch {
      toast.error('Could not copy to the clipboard.');
    }
  };

  if (loading) {
    return (
      <div className="token-page">
        <div className="container token-loading">
          <div className="skeleton skeleton-hero" aria-hidden="true" />
          <div className="token-loading-grid" aria-hidden="true">
            <div className="skeleton skeleton-panel" />
            <div className="skeleton skeleton-panel" />
          </div>
          <span className="sr-only">Loading token…</span>
        </div>
      </div>
    );
  }

  if (error || !token) {
    return (
      <div className="token-page">
        <div className="container token-missing">
          <span className="empty-icon">
            <TriangleAlert size={26} aria-hidden="true" />
          </span>
          <span className="kicker">Not found</span>
          <h1>
            We could not find <em>that token.</em>
          </h1>
          <p>{error ?? 'It may not be listed in the Ember registry.'}</p>
          <div className="token-missing-actions">
            <Link to="/" className="btn btn-primary">
              <ArrowLeft size={16} aria-hidden="true" />
              Back to explore
            </Link>
            <button type="button" className="btn btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  const netInfo = getNetwork(token.network);
  const { dev, pool, investors } = splitTokenSupply(token.supply, token.devPercent, token.poolPercent);
  const investorPercent = Math.max(0, 100 - token.devPercent - token.poolPercent);
  const initialPrice = Number(token.liquidityXrp) / Number(pool);
  const startingFdv = initialPrice * Number(token.supply);
  const txs = presentTxs(token.txs);
  const updated = token.updatedAt && token.updatedAt !== token.createdAt;

  return (
    <div className="token-page">
      <div className="container">
        <div className="token-breadcrumb">
          <Link to="/" className="back-link">
            <ArrowLeft size={15} aria-hidden="true" />
            Explore
          </Link>
          <span>/</span>
          <span>
            {netInfo.label} · ${token.ticker}
          </span>
        </div>

        <section className="token-hero-card">
          <div className="token-hero-glow" aria-hidden="true" />
          <div className="token-hero-main">
            <TokenMark
              name={token.name}
              ticker={token.ticker}
              logoUrl={token.logoUrl}
              seed={token.issuer}
              size="xl"
            />
            <div className="token-hero-copy">
              <div className="token-hero-badges">
                <span className={`tag tag-network network-tag-${token.network}`}>
                  <span className={`net-dot net-dot-${token.network}`} aria-hidden="true" />
                  {netInfo.label}
                </span>
                <span className="tag tag-lime">
                  <ShieldCheck size={13} aria-hidden="true" />
                  Issuer blackholed
                </span>
                <span className="tag tag-lime">
                  <LockKeyhole size={13} aria-hidden="true" />
                  LP blackholed
                </span>
              </div>
              <h1>
                {token.name}
                <span className="token-hero-ticker">${token.ticker}</span>
              </h1>
              <p className="token-hero-desc">
                {token.description || 'The launcher has not added a description yet.'}
              </p>
              <div className="token-links">
                {token.website && (
                  <a href={token.website} target="_blank" rel="noreferrer" className="token-link">
                    <Globe size={15} aria-hidden="true" />
                    Website
                  </a>
                )}
                {token.twitter && (
                  <a href={token.twitter} target="_blank" rel="noreferrer" className="token-link">
                    <MessageCircle size={15} aria-hidden="true" />
                    X / Twitter
                  </a>
                )}
                {token.telegram && (
                  <a href={token.telegram} target="_blank" rel="noreferrer" className="token-link">
                    <Send size={15} aria-hidden="true" />
                    Telegram
                  </a>
                )}
                <span className="token-date">
                  Launched {formatDate(token.createdAt)} · {timeAgo(token.createdAt)}
                </span>
              </div>
            </div>
          </div>
          <div className="token-hero-actions">
            <a href="#trade" className="btn btn-primary btn-sm">
              <Waves size={15} aria-hidden="true" />
              Trade ${token.ticker}
            </a>
            <Link to={`/token/${token.network}/${token.issuer}/edit`} className="btn btn-secondary btn-sm">
              <PencilLine size={15} aria-hidden="true" />
              Edit metadata
            </Link>
            <a
              className="btn btn-secondary btn-sm"
              href={explorerAccountUrl(token.network, token.issuer)}
              target="_blank"
              rel="noreferrer"
            >
              Issuer on explorer
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </div>
        </section>

        <section className="token-stats" aria-label="Token metrics">
          <div className="token-stat">
            <span className="stat-label">Pool liquidity</span>
            <strong>{formatXrp(token.liquidityXrp)} XRP</strong>
            <span className="stat-note">locked forever</span>
          </div>
          <div className="token-stat">
            <span className="stat-label">Initial price</span>
            <strong>{formatPrice(initialPrice)} XRP</strong>
            <span className="stat-note">per ${token.ticker}</span>
          </div>
          <div className="token-stat">
            <span className="stat-label">Starting FDV</span>
            <strong>{formatXrp(startingFdv)} XRP</strong>
            <span className="stat-note">at pool open</span>
          </div>
          <div className="token-stat">
            <span className="stat-label">Total supply</span>
            <strong>{formatTokenAmount(token.supply, false)}</strong>
            <span className="stat-note">fixed, no minting</span>
          </div>
        </section>

        <div className="token-layout">
          <div className="token-main">
            <section className="panel market-panel" id="trade">
              <div className="panel-head">
                <div>
                  <span className="kicker">Live market</span>
                  <h2>Trade ${token.ticker}.</h2>
                </div>
                <span className="tag tag-live">
                  <span className="pulse-dot" aria-hidden="true" />
                  Live from the AMM pool
                </span>
              </div>

              <div className="market-panel-grid">
                <div className="market-chart-col">
                  <div className="market-quote-row">
                    <div>
                      <span>Price</span>
                      <strong>{market?.price !== null && market?.price !== undefined ? `${formatPrice(market.price)} XRP` : '—'}</strong>
                      <small>per ${token.ticker}</small>
                    </div>
                    <div>
                      <span>24h change</span>
                      <strong
                        className={
                          market?.change24h === null || market?.change24h === undefined
                            ? undefined
                            : market.change24h >= 0
                              ? 'text-lime'
                              : 'text-down'
                        }
                      >
                        {market?.change24h === null || market?.change24h === undefined
                          ? 'New pool'
                          : `${market.change24h > 0 ? '+' : ''}${market.change24h.toFixed(2)}%`}
                      </strong>
                      <small>from pool reads</small>
                    </div>
                    <div>
                      <span>Pool XRP</span>
                      <strong>{market?.liquidityXrp != null ? `${formatXrp(market.liquidityXrp)} XRP` : '—'}</strong>
                      <small>locked forever</small>
                    </div>
                    <div>
                      <span>Pool ${token.ticker}</span>
                      <strong>
                        {market?.poolTokens != null
                          ? formatCompact(Number(market.poolTokens))
                          : formatCompact(pool.toString())}
                      </strong>
                      <small>in the AMM</small>
                    </div>
                  </div>
                  <PriceChart
                    points={market?.spark ?? []}
                    positive={market?.change24h === null || market?.change24h === undefined ? null : market.change24h >= 0}
                  />
                  <p className="market-chart-note">
                    The line uses one pool read per minute while the site is open. Your trade uses the
                    live pool at the moment you sign it.
                  </p>
                </div>

                <TradePanel token={token} market={market} onTraded={() => setMarketTick((n) => n + 1)} />
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <span className="kicker">Supply split</span>
                  <h2>Who holds ${token.ticker}?</h2>
                </div>
                <span className="tag">{formatPercent(token.devPercent)} dev claim</span>
              </div>

              <div className="supply-bar" aria-hidden="true">
                <span className="split-bar-dev" style={{ width: `${token.devPercent}%` }} />
                {investors > 0n && (
                  <span className="split-bar-investors" style={{ width: `${investorPercent}%` }} />
                )}
                <span className="split-bar-pool" style={{ width: `${token.poolPercent}%` }} />
              </div>

              <div className="supply-rows">
                <div className="supply-row">
                  <span className="legend-dot legend-pool" aria-hidden="true" />
                  <div>
                    <strong>AMM pool</strong>
                    <span>{formatPercent(token.poolPercent)} of supply</span>
                  </div>
                  <div className="supply-row-value">
                    <strong>{formatTokenAmount(pool.toString(), false)}</strong>
                    <span>${token.ticker}</span>
                  </div>
                </div>
                <div className="supply-row">
                  <span className="legend-dot legend-dev" aria-hidden="true" />
                  <div>
                    <strong>Launcher wallet</strong>
                    <span>{formatPercent(token.devPercent)} of supply</span>
                  </div>
                  <div className="supply-row-value">
                    <strong>{formatTokenAmount(dev.toString(), false)}</strong>
                    <span>${token.ticker}</span>
                  </div>
                </div>
                {investors > 0n && (
                  <div className="supply-row">
                    <span className="legend-dot legend-investors" aria-hidden="true" />
                    <div>
                      <strong>Presale investors</strong>
                      <span>{formatPercent(investorPercent)} of supply</span>
                    </div>
                    <div className="supply-row-value">
                      <strong>{formatTokenAmount(investors.toString(), false)}</strong>
                      <span>${token.ticker}</span>
                    </div>
                  </div>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <span className="kicker">Locked at launch</span>
                  <h2>How this launch is protected.</h2>
                </div>
              </div>
              <ul className="lock-list">
                <li>
                  <span className="lock-icon">
                    <Flame size={19} aria-hidden="true" />
                  </span>
                  <div>
                    <h3>Issuer account is blackholed</h3>
                    <p>
                      The regular key points to the blackhole address and the master key is
                      disabled. No one can mint more tokens or change issuer settings.
                    </p>
                    <a
                      href={explorerAccountUrl(token.network, token.issuer)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link"
                    >
                      Check issuer on explorer
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  </div>
                  <Check size={18} className="lock-check" aria-hidden="true" />
                </li>
                <li>
                  <span className="lock-icon">
                    <LockKeyhole size={19} aria-hidden="true" />
                  </span>
                  <div>
                    <h3>LP tokens are blackholed</h3>
                    <p>
                      The fresh account that created the pool holds the LP tokens. Its regular and
                      master keys are burned, so no one can withdraw the liquidity.
                    </p>
                    <a
                      href={explorerAccountUrl(token.network, token.pool)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link"
                    >
                      Check LP account on explorer
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  </div>
                  <Check size={18} className="lock-check" aria-hidden="true" />
                </li>
                <li>
                  <span className="lock-icon">
                    <Waves size={19} aria-hidden="true" />
                  </span>
                  <div>
                    <h3>AMM pool is live</h3>
                    <p>
                      {formatXrp(token.liquidityXrp)} XRP and {formatTokenAmount(pool.toString())}{' '}
                      ${token.ticker} sit in the pool with a{' '}
                      {(token.tradingFee / 1000).toFixed(2)}% trading fee.
                    </p>
                    <a
                      href={explorerTxUrl(token.network, token.ammCreateHash)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link"
                    >
                      View pool creation transaction
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  </div>
                  <Check size={18} className="lock-check" aria-hidden="true" />
                </li>
              </ul>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <span className="kicker">Launch transactions</span>
                  <h2>The full paper trail.</h2>
                </div>
                <span className="tag">{txs.length} transactions</span>
              </div>
              <ol className="tx-list">
                {txs.map((tx, index) => (
                  <li key={tx.id}>
                    <span className="tx-index">{String(index + 1).padStart(2, '0')}</span>
                    <span className="tx-label">{tx.label}</span>
                    <a
                      className="tx-link"
                      href={explorerTxUrl(token.network, tx.hash)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHash(tx.hash)}
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ol>
            </section>
          </div>

          <aside className="token-side">
            <section className="panel token-details">
              <div className="panel-head">
                <div>
                  <span className="kicker">Token details</span>
                  <h2>On-chain facts.</h2>
                </div>
              </div>
              <dl className="detail-list">
                <div>
                  <dt>Network</dt>
                  <dd>{netInfo.label}</dd>
                </div>
                <div>
                  <dt>Ticker</dt>
                  <dd>${token.ticker}</dd>
                </div>
                <div>
                  <dt>Currency code</dt>
                  <dd className="detail-code">
                    <code>{token.currencyCode}</code>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="Copy currency code"
                      onClick={() => void copy(token.currencyCode, 'Currency code')}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </dd>
                </div>
                <div className="detail-block">
                  <dt>Issuer</dt>
                  <dd>
                    <code>{token.issuer}</code>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="Copy issuer address"
                      onClick={() => void copy(token.issuer, 'Issuer address')}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </dd>
                </div>
                <div className="detail-block">
                  <dt>LP lock account</dt>
                  <dd>
                    <code>{token.pool}</code>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="Copy LP account address"
                      onClick={() => void copy(token.pool, 'LP account')}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </dd>
                </div>
                <div className="detail-block">
                  <dt>LP token issuer</dt>
                  <dd>
                    <code>{token.lpTokenIssuer}</code>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="Copy LP token issuer"
                      onClick={() => void copy(token.lpTokenIssuer, 'LP token issuer')}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </dd>
                </div>
                <div className="detail-block">
                  <dt>LP token currency</dt>
                  <dd>
                    <code>{token.lpTokenCurrency}</code>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="Copy LP token currency"
                      onClick={() => void copy(token.lpTokenCurrency, 'LP token currency')}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </dd>
                </div>
                <div>
                  <dt>AMM trading fee</dt>
                  <dd>{(token.tradingFee / 1000).toFixed(2)}%</dd>
                </div>
                <div>
                  <dt>{token.source === 'presale' ? 'Presale service fee' : 'Launch fee'}</dt>
                  <dd>
                    {Number(token.feeXrp) > 0
                      ? token.source === 'presale'
                        ? `${formatXrp(token.feeXrp)} XRP (flat fee)`
                        : `${formatXrp(token.feeXrp)} XRP (${token.feePercent || 20}% of LP)`
                      : 'Not charged'}
                  </dd>
                </div>
                <div>
                  <dt>Launched</dt>
                  <dd>{formatDate(token.createdAt)}</dd>
                </div>
                {updated && (
                  <div>
                    <dt>Metadata updated</dt>
                    <dd>{formatDate(token.updatedAt)}</dd>
                  </div>
                )}
              </dl>
            </section>

            <section className="panel edit-cta-panel">
              <span className="edit-cta-icon">
                <PencilLine size={19} aria-hidden="true" />
              </span>
              <h2>Launched this token?</h2>
              <p>
                Edit the name, description, logo, website or social links. Sign one message with
                the wallet that launched it. The ticker and supply stay fixed on-chain.
              </p>
              <Link to={`/token/${token.network}/${token.issuer}/edit`} className="btn btn-secondary btn-block">
                Edit token metadata
                <ArrowUpRight size={15} aria-hidden="true" />
              </Link>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}

export default TokenPage;
