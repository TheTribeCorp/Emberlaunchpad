import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  Flame,
  KeyRound,
  LockKeyhole,
  PencilLine,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Waves,
  X,
} from 'lucide-react';
import { apiGet } from '../lib/api';
import { getNetwork } from '../lib/networks';
import { useWallet } from '../lib/wallet';
import { LAUNCH_FEE_PERCENT, TIERS, formatCompact, formatXrp } from '../lib/tokens';
import type { Token, XrplCategory, XrplToken } from '../lib/types';
import { TokenCard } from '../components/TokenCard';
import { MarketCard, tokenPath } from '../components/MarketCard';

const MARKET_CATEGORIES: Array<{ id: XrplCategory; label: string }> = [
  { id: 'hot', label: 'Hot' },
  { id: 'trending', label: 'Trending' },
  { id: 'new', label: 'New launches' },
  { id: 'all', label: 'All' },
];
import { TokenMark } from '../components/TokenMark';
import { EmberMark } from '../components/Logo';

export function HomePage() {
  const { network } = useWallet();
  const netInfo = getNetwork(network);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [query, setQuery] = useState('');
  const isMarket = network === 'mainnet';
  const [category, setCategory] = useState<XrplCategory>('hot');
  const [marketTokens, setMarketTokens] = useState<XrplToken[]>([]);
  const [marketTotal, setMarketTotal] = useState(0);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState<string | null>(null);

  /* Mainnet market list from xrpl.to: hot, trending, new launches and all. */
  useEffect(() => {
    if (!isMarket) return undefined;
    let cancelled = false;
    setMarketLoading(true);
    setMarketError(null);
    void (async () => {
      try {
        const result = await apiGet<{ tokens: XrplToken[]; total: number }>(
          `/api/xrplto/tokens?category=${category}&limit=48`,
        );
        if (!cancelled) {
          setMarketTokens(result.tokens);
          setMarketTotal(result.total ?? result.tokens.length);
        }
      } catch (err) {
        if (!cancelled) {
          setMarketTokens([]);
          setMarketError(err instanceof Error ? err.message : 'Could not load market data.');
        }
      } finally {
        if (!cancelled) setMarketLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isMarket, category, reloadTick]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return marketTokens;
    return marketTokens.filter((token) =>
      [token.name, token.ticker, token.issuer, ...(token.tags ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [marketTokens, query]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setQuery('');
    void (async () => {
      try {
        const result = await apiGet<{ tokens: Token[] }>(`/api/tokens?network=${network}`);
        if (!cancelled) setTokens(result.tokens);
      } catch (err) {
        if (!cancelled) {
          setTokens([]);
          setError(err instanceof Error ? err.message : 'Could not load launches.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network, reloadTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tokens;
    return tokens.filter((token) =>
      [token.name, token.ticker, token.issuer, token.description]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [tokens, query]);

  const totalLiquidity = useMemo(
    () => tokens.reduce((sum, token) => sum + Number(token.liquidityXrp || 0), 0),
    [tokens],
  );

  const totalFees = useMemo(
    () => tokens.reduce((sum, token) => sum + Number(token.feeXrp || 0), 0),
    [tokens],
  );

  const [presaleStats, setPresaleStats] = useState<{
    xrpRaised: string;
    presalesLaunched: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPresaleStats(null);
    void (async () => {
      try {
        const result = await apiGet<{ xrpRaised: string; presalesLaunched: number }>(
          `/api/presales/stats?network=${network}`,
        );
        if (!cancelled) setPresaleStats(result);
      } catch {
        if (!cancelled) setPresaleStats(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network, reloadTick]);

  return (
    <div className="home">
      <section className="hero">
        <div className="hero-backdrop" aria-hidden="true" />
        <div className="container hero-grid">
          <div className="hero-copy">
            <span className="eyebrow">
              <span className="pulse-dot" aria-hidden="true" />
              XRPL launchpad · LP locked at launch
            </span>
            <h1>
              Launch a token.
              <br />
              <em>Burn the keys.</em>
            </h1>
            <p className="hero-lede">
              Start with 10 XRP of liquidity plus a {LAUNCH_FEE_PERCENT}% launch fee. Claim up to 90%
              of supply when you go bigger. Ember burns the issuer and LP keys at launch, so anyone
              can check the lock on-chain.
            </p>
            <div className="hero-actions">
              <Link to="/launch" className="btn btn-primary btn-lg">
                Launch a token
                <ArrowUpRight size={18} aria-hidden="true" />
              </Link>
              <Link to="/trade" className="btn btn-secondary btn-lg">
                Trade tokens
              </Link>
              <Link to="/presale" className="btn btn-ghost btn-lg">
                Create a presale
              </Link>
              <a href="#launches" className="btn btn-ghost btn-lg">
                Explore launches
                <ArrowDown size={17} aria-hidden="true" />
              </a>
            </div>
            <ul className="hero-checks" aria-label="Launch facts">
              <li>
                <Check size={15} aria-hidden="true" />
                10 XRP minimum
              </li>
              <li>
                <Check size={15} aria-hidden="true" />
                LP blackholed
              </li>
              <li>
                <Check size={15} aria-hidden="true" />
                {LAUNCH_FEE_PERCENT}% launch fee on LP
              </li>
            </ul>
          </div>

          <div className="hero-visual" aria-label="Example launch receipt">
            <div className="hero-glow" aria-hidden="true" />
            <div className="receipt-wrap">
              <div className="receipt">
                <div className="receipt-head">
                  <div>
                    <span className="receipt-kicker">Launch receipt</span>
                    <strong>Ember · XRPL</strong>
                  </div>
                  <span className="receipt-status">
                    <span aria-hidden="true" />
                    AMM live
                  </span>
                </div>

                <div className="receipt-token">
                  <TokenMark name="Spark" ticker="SPARK" seed="ember-receipt-spark" size="lg" />
                  <div>
                    <span className="receipt-ticker">$SPARK</span>
                    <span className="receipt-name">Example launch · no. 001</span>
                  </div>
                </div>

                <div className="receipt-rule" />

                <dl className="receipt-rows">
                  <div>
                    <dt>Pool liquidity</dt>
                    <dd>10 XRP</dd>
                  </div>
                  <div>
                    <dt>Launch fee ({LAUNCH_FEE_PERCENT}%)</dt>
                    <dd>2 XRP</dd>
                  </div>
                  <div>
                    <dt>Pool supply</dt>
                    <dd>90,000,000</dd>
                  </div>
                  <div>
                    <dt>Dev claim</dt>
                    <dd>
                      <span className="receipt-highlight">10,000,000 · 10%</span>
                    </dd>
                  </div>
                  <div>
                    <dt>Trading fee</dt>
                    <dd>0.30%</dd>
                  </div>
                </dl>

                <div className="receipt-rule receipt-rule-dashed" />

                <div className="receipt-total">
                  <span>Total supply</span>
                  <strong>100,000,000</strong>
                </div>

                <div className="receipt-foot">
                  <span className="receipt-barcode" aria-hidden="true" />
                  <div className="stamp" aria-hidden="true">
                    <span>LP</span>
                    <strong>LOCKED</strong>
                    <span>FOREVER</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="float-chip float-chip-one">
              <span className="float-chip-icon">
                <Flame size={15} aria-hidden="true" />
              </span>
              <div>
                <strong>Issuer keys burned</strong>
                <span>Supply can never increase</span>
              </div>
            </div>

            <div className="float-chip float-chip-two">
              <span className="float-chip-icon">
                <Waves size={15} aria-hidden="true" />
              </span>
              <div>
                <strong>LP blackholed</strong>
                <span>Liquidity can never leave</span>
              </div>
            </div>
          </div>
        </div>

        <div className="container">
          <div className="stats-bar" aria-label={`Network stats for ${netInfo.label}`}>
            <div className="stat">
              <span className="stat-label">Tokens launched</span>
              <strong className="stat-value">{loading ? '—' : formatCompact(tokens.length)}</strong>
              <span className="stat-note">on {netInfo.label}</span>
            </div>
            <div className="stat">
              <span className="stat-label">XRP in pools</span>
              <strong className="stat-value">{loading ? '—' : formatXrp(totalLiquidity)}</strong>
              <span className="stat-note">from Ember launches</span>
            </div>
            <div className="stat">
              <span className="stat-label">Fees earned</span>
              <strong className="stat-value">{loading ? '—' : formatXrp(totalFees)}</strong>
              <span className="stat-note">XRP · {LAUNCH_FEE_PERCENT}% of LP</span>
            </div>
            <div className="stat">
              <span className="stat-label">XRP raised in presales</span>
              <strong className="stat-value">{loading || !presaleStats ? '—' : formatXrp(presaleStats.xrpRaised)}</strong>
              <span className="stat-note">from presale contributors</span>
            </div>
            <div className="stat">
              <span className="stat-label">Presale launches</span>
              <strong className="stat-value">{loading || !presaleStats ? '—' : formatCompact(presaleStats.presalesLaunched)}</strong>
              <span className="stat-note">projects live via presale</span>
            </div>
            <div className="stat">
              <span className="stat-label">LP blackholed</span>
              <strong className="stat-value">100%</strong>
              <span className="stat-note">every launch, every time</span>
            </div>
            <div className="stat">
              <span className="stat-label">Minimum launch</span>
              <strong className="stat-value">10 XRP</strong>
              <span className="stat-note">goes into the pool</span>
            </div>
          </div>
        </div>
      </section>

      <section className="section section-tiers" id="how-it-works">
        <div className="container">
          <div className="section-head section-head-split">
            <div>
              <span className="kicker">Liquidity tiers</span>
              <h2>
                Pick your liquidity.
                <br />
                <em>Set your claim.</em>
              </h2>
            </div>
            <p className="section-lede">
              The pool liquidity goes into the AMM pool. Ember charges a {LAUNCH_FEE_PERCENT}% launch
              fee on that amount. Your maximum dev claim steps up with liquidity. At 100 XRP or more,
              you choose any split up to 90% dev.
            </p>
          </div>

          <div className="tier-grid">
            {TIERS.map((tier, index) => (
              <article
                key={tier.id}
                className={`tier-card ${tier.id === 'inferno' ? 'tier-featured' : ''}`}
              >
                <div className="tier-top">
                  <span className="tier-index">0{index + 1}</span>
                  <span className="tier-range">{tier.range}</span>
                </div>
                <h3 className="tier-name">{tier.name}</h3>
                <div className="tier-claim">
                  <span>Claim up to</span>
                  <strong>{tier.maxDev}%</strong>
                  <span>of supply</span>
                </div>
                <p className="tier-blurb">{tier.blurb}</p>
                <div className="tier-bar" aria-hidden="true">
                  <span style={{ width: `${tier.maxDev}%` }} />
                </div>
                <div className="tier-foot">
                  <span>Pool keeps at least</span>
                  <strong>{100 - tier.maxDev}%</strong>
                </div>
                {tier.id === 'inferno' && (
                  <span className="tier-flag">
                    <Sparkles size={13} aria-hidden="true" />
                    Full control
                  </span>
                )}
              </article>
            ))}
          </div>

          <p className="tier-note">
            <ShieldCheck size={16} aria-hidden="true" />
            The pool always receives at least 10% of supply, so the AMM opens with real liquidity.
            You can claim less than the cap, including 0%.
          </p>
        </div>
      </section>

      <section className="section section-why" id="why">
        <div className="container why-grid">
          <div className="why-intro">
            <span className="kicker">Locked by design</span>
            <h2>
              A launch should not
              <br />
              <em>need trust.</em>
            </h2>
            <p>
              Ember uses native XRPL transactions. No bridge, no wrapper, no hidden admin key. The
              lock is visible on the ledger before your token is listed here.
            </p>
            <div className="why-flow" aria-label="Launch process">
              <div>
                <span>01</span>
                <strong>Connect</strong>
                <p>Use a seed phrase, private key, or make a new wallet.</p>
              </div>
              <div>
                <span>02</span>
                <strong>Launch</strong>
                <p>One guided flow creates the token and XRP pool.</p>
              </div>
              <div>
                <span>03</span>
                <strong>Locked</strong>
                <p>Issuer and LP accounts are blackholed.</p>
              </div>
            </div>
          </div>

          <div className="feature-list">
            <article className="feature">
              <span className="feature-icon">
                <LockKeyhole size={20} aria-hidden="true" />
              </span>
              <div>
                <h3>LP tokens are blackholed</h3>
                <p>
                  The fresh account that creates the AMM is the only LP holder. Its regular key is
                  set to the blackhole address and its master key is disabled. The liquidity stays
                  in the pool forever.
                </p>
              </div>
            </article>
            <article className="feature">
              <span className="feature-icon">
                <Flame size={20} aria-hidden="true" />
              </span>
              <div>
                <h3>Issuer keys are burned</h3>
                <p>
                  After the supply is issued, the issuer account is blackholed. No new tokens can
                  be minted. No settings can be changed. The supply is final.
                </p>
              </div>
            </article>
            <article className="feature">
              <span className="feature-icon">
                <KeyRound size={20} aria-hidden="true" />
              </span>
              <div>
                <h3>Your keys stay yours</h3>
                <p>
                  Import a 12 or 24 word seed phrase, a family seed or a private key, or make a
                  new wallet. Keys stay in the browser tab, are never sent to Ember, and are
                  cleared on refresh or disconnect.
                </p>
              </div>
            </article>
            <article className="feature">
              <span className="feature-icon">
                <PencilLine size={20} aria-hidden="true" />
              </span>
              <div>
                <h3>Edit your token info</h3>
                <p>
                  Change the name, description, logo, website and social links after launch. Sign
                  one message with the launcher wallet. The ticker and supply stay fixed on-chain.
                </p>
              </div>
            </article>
          </div>
        </div>
      </section>

      <section className="section section-launches" id="launches">
        <div className="container">
          <div className="section-head section-head-launches">
            <div>
              <span className="kicker">{isMarket ? 'Market · XRPL DEX' : 'Explore'}</span>
              <h2>
                {isMarket ? (
                  <>
                    Live on <em>{netInfo.label}.</em>
                  </>
                ) : (
                  <>
                    Fresh on <em>{netInfo.label}.</em>
                  </>
                )}
              </h2>
            </div>
            <div className="launches-tools">
              {(isMarket ? marketTokens.length > 0 && !marketLoading : tokens.length > 0 && !loading) && (
                <label className="search-field">
                  <Search size={16} aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search name or ticker"
                    aria-label="Search launches"
                  />
                  {query && (
                    <button type="button" aria-label="Clear search" onClick={() => setQuery('')}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </label>
              )}
              <Link to="/launch" className="btn btn-secondary btn-sm">
                Launch on {netInfo.label}
                <ArrowUpRight size={15} aria-hidden="true" />
              </Link>
            </div>
          </div>

          {isMarket ? (
            <>
              <div className="chip-row" role="tablist" aria-label="Market category">
                {MARKET_CATEGORIES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={category === item.id}
                    className={`chip ${category === item.id ? 'active' : ''}`}
                    onClick={() => {
                      setCategory(item.id);
                      setQuery('');
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {marketLoading ? (
                <div className="market-grid" aria-label="Loading market">
                  {[0, 1, 2, 3].map((item) => (
                    <div className="token-card token-skeleton" key={item} aria-hidden="true">
                      <span className="skeleton skeleton-mark" />
                      <span className="skeleton skeleton-title" />
                      <span className="skeleton skeleton-line" />
                      <span className="skeleton skeleton-line short" />
                      <span className="skeleton skeleton-block" />
                    </div>
                  ))}
                </div>
              ) : marketError ? (
                <div className="empty-state">
                  <span className="empty-icon">
                    <RefreshCw size={26} aria-hidden="true" />
                  </span>
                  <h3>Could not load the market.</h3>
                  <p>{marketError}</p>
                  <button type="button" className="btn btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
                    <RefreshCw size={15} aria-hidden="true" />
                    Try again
                  </button>
                </div>
              ) : filteredMarket.length === 0 ? (
                <div className="empty-state">
                  <span className="empty-icon">
                    <Search size={24} aria-hidden="true" />
                  </span>
                  <h3>{query ? <>No tokens match “{query}”.</> : 'No tokens in this list yet.'}</h3>
                  {query && (
                    <button type="button" className="btn btn-secondary" onClick={() => setQuery('')}>
                      Clear search
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="market-grid">
                    {filteredMarket.map((token) => (
                      <MarketCard key={token.md5} token={token} linkTo={`${tokenPath(token)}#trade`} />
                    ))}
                  </div>
                  <p className="launches-count">
                    Showing {filteredMarket.length} of {marketTokens.length} tokens on {netInfo.label}
                    {marketTotal > marketTokens.length ? ` · ${formatCompact(marketTotal)} tokens listed` : ''}.
                  </p>
                  <p className="xrpl-attribution">
                    Market data by{' '}
                    <a href="https://xrpl.to" target="_blank" rel="noreferrer">
                      xrpl.to
                    </a>
                  </p>
                </>
              )}
            </>
          ) : loading ? (
            <div className="token-grid" aria-label="Loading launches">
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
          ) : error ? (
            <div className="empty-state">
              <span className="empty-icon">
                <RefreshCw size={26} aria-hidden="true" />
              </span>
              <h3>Could not load launches.</h3>
              <p>{error}</p>
              <button type="button" className="btn btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
                <RefreshCw size={15} aria-hidden="true" />
                Try again
              </button>
            </div>
          ) : tokens.length === 0 ? (
            <div className="empty-state empty-state-first">
              <span className="empty-glow" aria-hidden="true" />
              <span className="empty-icon empty-icon-brand">
                <EmberMark size={58} />
              </span>
              <span className="kicker">No launches yet</span>
              <h3>
                Be the first on <em>{netInfo.label}.</em>
              </h3>
              <p>
                Your token can be live in about a minute: 10 XRP in the pool, keys burned, LP
                locked. It will appear here as soon as the launch is verified.
              </p>
              <Link to="/launch" className="btn btn-primary">
                Launch the first token
                <ArrowUpRight size={16} aria-hidden="true" />
              </Link>
            </div>
          ) : filtered.length === 0 ? (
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
              <div className="token-grid">
                {filtered.map((token) => (
                  <TokenCard key={token.id} token={token} />
                ))}
              </div>
              <p className="launches-count">
                Showing {filtered.length} of {tokens.length} launch{tokens.length === 1 ? '' : 'es'} on{' '}
                {netInfo.label}.
              </p>
            </>
          )}
        </div>
      </section>

      <section className="section section-cta">
        <div className="container">
          <div className="cta-band">
            <div className="cta-glow" aria-hidden="true" />
            <div>
              <span className="kicker">Ready when you are</span>
              <h2>
                Light the fuse.
                <br />
                <em>Then throw away the match.</em>
              </h2>
            </div>
            <div className="cta-actions">
              <Link to="/launch" className="btn btn-primary btn-lg">
                Launch a token
                <ArrowUpRight size={18} aria-hidden="true" />
              </Link>
              <p>
                Minimum tier: 10 XRP liquidity, up to 10% dev claim.
                <br />
                Higher tiers unlock a larger claim. Max 90%.
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

