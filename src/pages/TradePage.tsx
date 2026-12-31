import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  Flame,
  RefreshCw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { apiGet } from '../lib/api';
import { getNetwork } from '../lib/networks';
import { useWallet } from '../lib/wallet';
import { formatCompact, formatPrice, formatXrp, shortAddress } from '../lib/tokens';
import type {
  MarketResponse,
  MarketToken,
  PortfolioResponse,
  XrplCategory,
  XrplToken,
} from '../lib/types';
import { Sparkline } from '../components/Chart';
import { MarketCard, tokenPath } from '../components/MarketCard';
import { TokenMark } from '../components/TokenMark';
import { WalletModal } from '../components/WalletModal';

type SortKey = 'hot' | 'gainers' | 'new' | 'az';

const SORTS: Array<{ id: SortKey; label: string }> = [
  { id: 'hot', label: 'Hot' },
  { id: 'gainers', label: 'Gainers' },
  { id: 'new', label: 'New' },
  { id: 'az', label: 'A–Z' },
];

const MARKET_SORTS: Array<{ id: XrplCategory; label: string }> = [
  { id: 'hot', label: 'Hot' },
  { id: 'trending', label: 'Trending' },
  { id: 'new', label: 'New launches' },
  { id: 'all', label: 'All' },
];

const POLL_MS = 15_000;
const MARKET_POLL_MS = 60_000;

function changeText(change: number | null): string {
  if (change === null || !Number.isFinite(change)) return 'New pool';
  const sign = change > 0 ? '+' : '';
  return `${sign}${change.toFixed(2)}%`;
}

function tokenAmount(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const digits = n >= 1000 ? 2 : n >= 1 ? 4 : 6;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function TradePage() {
  const { network, connection } = useWallet();
  const netInfo = getNetwork(network);
  const isMarket = network === 'mainnet';

  const [market, setMarket] = useState<MarketResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('hot');
  const [category, setCategory] = useState<XrplCategory>('hot');
  const [xrplTokens, setXrplTokens] = useState<XrplToken[]>([]);
  const [xrplTotal, setXrplTotal] = useState(0);
  const [manualTick, setManualTick] = useState(0);
  const [portfolio, setPortfolio] = useState<PortfolioResponse | null>(null);
  const [walletOpen, setWalletOpen] = useState(false);

  /* Mainnet: market list from xrpl.to. Testnet/devnet: live Ember pools. */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setQuery('');

    if (isMarket) {
      const loadMarketList = async () => {
        try {
          const result = await apiGet<{ tokens: XrplToken[]; total: number }>(
            `/api/xrplto/tokens?category=${category}&limit=48`,
          );
          if (!cancelled) {
            setXrplTokens(result.tokens);
            setXrplTotal(result.total ?? result.tokens.length);
            setError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setXrplTokens([]);
            setError(err instanceof Error ? err.message : 'Could not load the market.');
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
      };
      void loadMarketList();
      const timer = window.setInterval(() => void loadMarketList(), MARKET_POLL_MS);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    }

    setMarket(null);
    const fetchMarket = async () => {
      try {
        const result = await apiGet<MarketResponse>(`/api/market?network=${network}`);
        if (!cancelled) {
          setMarket(result);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load the market.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetchMarket();
    const timer = window.setInterval(() => void fetchMarket(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [network, isMarket, category, manualTick]);

  const connectedHere = connection && connection.network === network ? connection : null;

  /* Wallet holdings for the "Your bag" panel. */
  useEffect(() => {
    if (!connectedHere) {
      setPortfolio(null);
      return undefined;
    }
    let cancelled = false;
    const address = connectedHere.address;
    const fetchBag = async () => {
      try {
        const result = await apiGet<PortfolioResponse>(
          `/api/portfolio?network=${network}&address=${encodeURIComponent(address)}`,
        );
        if (!cancelled) setPortfolio(result);
      } catch {
        /* keep the old bag on a short network error */
      }
    };
    void fetchBag();
    const timer = window.setInterval(() => void fetchBag(), POLL_MS + 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectedHere, network, manualTick]);

  const tradable = useMemo(
    () => (market?.tokens ?? []).filter((item): item is MarketToken & { price: number } => item.price !== null),
    [market],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? tradable.filter((item) =>
          [item.name, item.ticker, item.issuer].join(' ').toLowerCase().includes(q),
        )
      : tradable;
    const list = [...filtered];
    if (sort === 'gainers') list.sort((a, b) => (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity));
    else if (sort === 'new') list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    else if (sort === 'az') list.sort((a, b) => a.ticker.localeCompare(b.ticker));
    else list.sort((a, b) => (b.liquidityXrp ?? 0) - (a.liquidityXrp ?? 0));
    return list;
  }, [tradable, query, sort]);

  const visibleMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return xrplTokens;
    return xrplTokens.filter((item) =>
      [item.name, item.ticker, item.issuer, ...(item.tags ?? [])].join(' ').toLowerCase().includes(q),
    );
  }, [xrplTokens, query]);

  const totalLiquidity = useMemo(
    () => tradable.reduce((sum, item) => sum + (item.liquidityXrp ?? 0), 0),
    [tradable],
  );

  const totalVolume = useMemo(
    () => xrplTokens.reduce((sum, item) => sum + (item.volume24hXrp ?? 0), 0),
    [xrplTokens],
  );

  const topGainer = useMemo(() => {
    const source = isMarket ? xrplTokens : tradable;
    const withChange = source.filter((item) => item.change24h !== null);
    if (!withChange.length) return null;
    return withChange.reduce((best, item) =>
      (item.change24h ?? 0) > (best.change24h ?? 0) ? item : best,
    );
  }, [isMarket, xrplTokens, tradable]);

  const tickerItems = useMemo(() => {
    if (isMarket) {
      return [...xrplTokens]
        .sort((a, b) => (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity))
        .slice(0, 12)
        .map((item) => ({
          key: item.md5,
          ticker: item.ticker,
          price: item.priceXrp ?? 0,
          change: item.change24h,
          to: `${tokenPath(item)}#trade`,
        }));
    }
    return [...tradable]
      .sort((a, b) => (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity))
      .slice(0, 12)
      .map((item) => ({
        key: item.issuer,
        ticker: item.ticker,
        price: item.price ?? 0,
        change: item.change24h,
        to: `/token/${network}/${item.issuer}#trade`,
      }));
  }, [isMarket, xrplTokens, tradable, network]);

  return (
    <div className="trade-page">
      <section className="page-hero page-hero-compact trade-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Trade · XRPL DEX</span>
          <h1>
            The market is <em>alive.</em>
          </h1>
          <p>
            Buy and sell tokens against their XRP pools on the XRP Ledger. On Mainnet the list, prices
            and 24h stats come from xrpl.to; every trade still goes straight to the ledger. Connect
            with a 12 or 24 word seed phrase, a family seed, a private key, or make a new wallet.
          </p>
          <div className="trade-hero-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setManualTick((tick) => tick + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Refresh market
            </button>
            <span className="tag tag-live">
              <span className="pulse-dot" aria-hidden="true" />
              {netInfo.label} · auto-refresh every {isMarket ? '60s' : '15s'}
            </span>
          </div>
        </div>
      </section>

      {tickerItems.length > 0 && (
        <div className="trade-ticker" aria-label="Token prices">
          <div className="trade-ticker-track">
            {[0, 1].map((copy) => (
              <div className="trade-ticker-group" key={copy} aria-hidden={copy === 1}>
                {tickerItems.map((item) => {
                  const up = (item.change ?? 0) >= 0;
                  return (
                    <Link
                      key={`${copy}-${item.key}`}
                      to={item.to}
                      className="trade-ticker-item"
                      tabIndex={copy === 1 ? -1 : undefined}
                    >
                      <strong>${item.ticker}</strong>
                      <span>{formatPrice(item.price)} XRP</span>
                      <span className={item.change === null ? 'ticker-flat' : up ? 'ticker-up' : 'ticker-down'}>
                        {changeText(item.change)}
                      </span>
                    </Link>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      <section className="section trade-section">
        <div className="container">
          <div className="trade-facts" aria-label={`Market facts for ${netInfo.label}`}>
            <div className="presale-stat">
              <span>Tokens listed</span>
              <strong>{loading ? '—' : isMarket ? formatCompact(xrplTotal || xrplTokens.length) : tradable.length}</strong>
              <small>on {netInfo.label}</small>
            </div>
            <div className="presale-stat">
              <span>24h volume</span>
              <strong>{loading ? '—' : `${formatXrp(isMarket ? totalVolume : totalLiquidity)} XRP`}</strong>
              <small>{isMarket ? 'in the listed tokens' : 'in Ember pools'}</small>
            </div>
            <div className="presale-stat">
              <span>Top 24h mover</span>
              <strong className={topGainer && (topGainer.change24h ?? 0) < 0 ? 'text-down' : 'text-lime'}>
                {loading ? '—' : topGainer ? `$${topGainer.ticker} ${changeText(topGainer.change24h)}` : 'Waiting for data'}
              </strong>
              <small>{topGainer && (topGainer.change24h ?? 0) < 0 ? 'down in 24h' : 'up in 24h'}</small>
            </div>
          </div>

          <section className="panel bag-panel" aria-label="Your wallet">
            <div className="panel-head">
              <div>
                <span className="kicker">Your bag</span>
                <h2>{connectedHere ? 'What you hold.' : 'Connect to see your bag.'}</h2>
              </div>
              {connectedHere && (
                <span className="tag">
                  <Wallet size={12} aria-hidden="true" />
                  {shortAddress(connectedHere.address)}
                </span>
              )}
            </div>

            {!connection && (
              <div className="bag-empty">
                <p>
                  Connect a wallet to see your XRP and tokens in one place. Import a seed phrase,
                  family seed or private key, or make a fresh wallet in the tab.
                </p>
                <button type="button" className="btn btn-primary" onClick={() => setWalletOpen(true)}>
                  <Wallet size={15} aria-hidden="true" />
                  Connect wallet
                </button>
              </div>
            )}

            {connection && !connectedHere && (
              <p className="trade-note">
                Your wallet is on {getNetwork(connection.network).label}. Switch the network to{' '}
                {netInfo.label} and connect again to see your bag here.
              </p>
            )}

            {connectedHere && !portfolio && (
              <p className="trade-note">Reading your wallet from the ledger…</p>
            )}

            {connectedHere && portfolio && (
              <>
                <div className="bag-summary">
                  <div>
                    <span>Total value</span>
                    <strong>{formatXrp(portfolio.totalValueXrp)} XRP</strong>
                  </div>
                  <div>
                    <span>XRP balance</span>
                    <strong>{formatXrp(portfolio.xrpBalance)} XRP</strong>
                  </div>
                  <div>
                    <span>Tokens held</span>
                    <strong>{portfolio.holdings.length}</strong>
                  </div>
                </div>

                {portfolio.holdings.length > 0 ? (
                  <div className="bag-holdings">
                    {portfolio.holdings.map((holding) => (
                      <Link
                        key={holding.issuer}
                        to={`/token/${network}/${holding.issuer}?currency=${encodeURIComponent(holding.currencyCode)}#trade`}
                        className="bag-row"
                      >
                        <TokenMark
                          name={holding.name}
                          ticker={holding.ticker}
                          logoUrl={holding.logoUrl}
                          seed={holding.issuer}
                          size="sm"
                        />
                        <div className="bag-row-main">
                          <strong>${holding.ticker}</strong>
                          <span>{tokenAmount(holding.balance)} tokens</span>
                        </div>
                        <div className="bag-row-value">
                          <strong>{holding.valueXrp !== null ? `${formatXrp(holding.valueXrp)} XRP` : 'No pool'}</strong>
                          <span>Trade</span>
                        </div>
                      </Link>
                    ))}
                  </div>
                ) : (
                  <p className="trade-note">
                    No tokens in this wallet yet. Pick a token below and buy your first bag.
                  </p>
                )}
              </>
            )}
          </section>

          <div className="section-head section-head-split market-head">
            <div>
              <span className="kicker">Live market</span>
              <h2>
                Pick a token. <em>Make a move.</em>
              </h2>
            </div>
            <p className="section-lede">
              {isMarket
                ? 'Hot, trending, new and all tokens on the XRP Ledger. Prices, volume and 24h change come from xrpl.to. Your trade uses the live pool at the moment you sign it.'
                : `Every price is the live XRP pool ratio on ${netInfo.label}. The chart grows from pool reads, so longer history means a bigger picture.`}
            </p>
          </div>

          <div className="market-toolbar">
            {(isMarket ? xrplTokens.length > 0 : tradable.length > 0) && (
              <label className="search-field">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search name, ticker or issuer"
                  aria-label="Search tokens"
                />
                {query && (
                  <button type="button" aria-label="Clear search" onClick={() => setQuery('')}>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </label>
            )}
            {isMarket ? (
              <div className="chip-row" role="tablist" aria-label="Market category">
                {MARKET_SORTS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={category === item.id}
                    className={`chip ${category === item.id ? 'active' : ''}`}
                    onClick={() => setCategory(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="chip-row" role="group" aria-label="Sort tokens">
                {SORTS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`chip ${sort === item.id ? 'active' : ''}`}
                    onClick={() => setSort(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}

          {loading ? (
            <div className="market-grid" aria-label="Loading market">
              {[0, 1, 2].map((item) => (
                <div className="token-card token-skeleton" key={item} aria-hidden="true">
                  <span className="skeleton skeleton-mark" />
                  <span className="skeleton skeleton-title" />
                  <span className="skeleton skeleton-line" />
                  <span className="skeleton skeleton-line short" />
                  <span className="skeleton skeleton-block" />
                </div>
              ))}
            </div>
          ) : isMarket ? (
            visibleMarket.length === 0 ? (
              <div className="empty-state">
                <span className="empty-icon">
                  <Search size={24} aria-hidden="true" />
                </span>
                <h3>No tokens match “{query}”.</h3>
                <p>Try a different name or ticker.</p>
                <button type="button" className="btn btn-secondary" onClick={() => setQuery('')}>
                  Clear search
                </button>
              </div>
            ) : (
              <>
                <div className="market-grid">
                  {visibleMarket.map((item) => (
                    <MarketCard key={item.md5} token={item} linkTo={`${tokenPath(item)}#trade`} />
                  ))}
                </div>
                <p className="launches-count">
                  Showing {visibleMarket.length} of {xrplTokens.length} tokens on {netInfo.label}
                  {xrplTotal > xrplTokens.length ? ` · ${formatCompact(xrplTotal)} tokens listed` : ''}.
                </p>
                <p className="xrpl-attribution">
                  Market data by{' '}
                  <a href="https://xrpl.to" target="_blank" rel="noreferrer">
                    xrpl.to
                  </a>
                </p>
              </>
            )
          ) : tradable.length === 0 ? (
            <div className="empty-state">
              <span className="empty-icon">
                <Sparkles size={26} aria-hidden="true" />
              </span>
              <h3>
                No pools to trade on <em>{netInfo.label}</em> yet.
              </h3>
              <p>Launch a token and its XRP pool opens here for trading right away.</p>
              <Link to="/launch" className="btn btn-primary">
                <Flame size={15} aria-hidden="true" />
                Launch a token
              </Link>
            </div>
          ) : visible.length === 0 ? (
            <div className="empty-state">
              <span className="empty-icon">
                <Search size={24} aria-hidden="true" />
              </span>
              <h3>No tokens match “{query}”.</h3>
              <p>Try a different name or ticker.</p>
              <button type="button" className="btn btn-secondary" onClick={() => setQuery('')}>
                Clear search
              </button>
            </div>
          ) : (
            <>
              <div className="market-grid">
                {visible.map((item) => {
                  const change = item.change24h;
                  const up = (change ?? 0) >= 0;
                  return (
                    <Link
                      key={item.issuer}
                      to={`/token/${network}/${item.issuer}?currency=${encodeURIComponent(item.currencyCode)}#trade`}
                      className="market-card"
                      aria-label={`Trade ${item.name} (${item.ticker})`}
                    >
                      <div className="market-card-top">
                        <TokenMark
                          name={item.name}
                          ticker={item.ticker}
                          logoUrl={item.logoUrl}
                          seed={item.issuer}
                          size="md"
                        />
                        <div className="market-card-title">
                          <h3>{item.name}</h3>
                          <span>${item.ticker}</span>
                        </div>
                        <span
                          className={`market-change ${
                            change === null ? 'flat' : up ? 'up' : 'down'
                          }`}
                        >
                          {change === null ? (
                            changeText(change)
                          ) : (
                            <>
                              {up ? <TrendingUp size={12} aria-hidden="true" /> : <TrendingDown size={12} aria-hidden="true" />}
                              {changeText(change)}
                            </>
                          )}
                        </span>
                      </div>

                      <div className="market-card-price">
                        <strong>{formatPrice(item.price ?? 0)}</strong>
                        <span>XRP per ${item.ticker}</span>
                      </div>

                      <Sparkline
                        points={item.spark.length >= 2 ? item.spark : [item.price ?? 0, item.price ?? 0]}
                        positive={change === null ? null : up}
                      />

                      <div className="market-card-foot">
                        <span>Pool {item.liquidityXrp !== null ? `${formatXrp(item.liquidityXrp)} XRP` : '—'}</span>
                        <span className="market-card-link">
                          Trade
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </span>
                      </div>
                    </Link>
                  );
                })}
              </div>
              <p className="launches-count">
                Showing {visible.length} of {tradable.length} tradable token{tradable.length === 1 ? '' : 's'} on{' '}
                {netInfo.label}.
              </p>
            </>
          )}
        </div>
      </section>

      <WalletModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </div>
  );
}

export default TradePage;
