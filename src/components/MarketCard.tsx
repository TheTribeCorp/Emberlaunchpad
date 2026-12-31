import { Link } from 'react-router-dom';
import { ArrowUpRight, TrendingDown, TrendingUp } from 'lucide-react';
import { TokenMark } from './TokenMark';
import type { XrplToken } from '../lib/types';
import { formatCompact, formatPrice, formatXrp } from '../lib/tokens';

export function tokenPath(token: Pick<XrplToken, 'issuer' | 'currency'>): string {
  return `/token/mainnet/${token.issuer}?currency=${encodeURIComponent(token.currency)}`;
}

export function MarketChange({ change }: { change: number | null }) {
  const up = (change ?? 0) >= 0;
  return (
    <span className={`market-change ${change === null ? 'flat' : up ? 'up' : 'down'}`}>
      {change === null ? (
        'New'
      ) : (
        <>
          {up ? <TrendingUp size={12} aria-hidden="true" /> : <TrendingDown size={12} aria-hidden="true" />}
          {up ? '+' : ''}
          {change.toFixed(2)}%
        </>
      )}
    </span>
  );
}

/** One token card from the xrpl.to market list. */
export function MarketCard({ token, linkTo }: { token: XrplToken; linkTo?: string }) {
  const to = linkTo ?? tokenPath(token);
  return (
    <Link to={to}       className="market-card reveal" aria-label={`View ${token.name} ($${token.ticker})`}>
      <div className="market-card-top">
        <TokenMark
          name={token.name}
          ticker={token.ticker}
          logoUrl={token.logoUrl}
          seed={token.md5 || token.issuer}
          size="md"
        />
        <div className="market-card-title">
          <h3>{token.name}</h3>
          <span>${token.ticker}</span>
        </div>
        <MarketChange change={token.change24h} />
      </div>

      <div className="market-card-price">
        <strong>{token.priceXrp !== null ? formatPrice(token.priceXrp) : '—'}</strong>
        <span>XRP per ${token.ticker}</span>
      </div>

      <div className="market-card-stats">
        <div>
          <span>Market cap</span>
          <strong>{token.marketcap !== null ? `${formatXrp(token.marketcap)} XRP` : '—'}</strong>
        </div>
        <div>
          <span>Volume 24h</span>
          <strong>{token.volume24hXrp !== null ? `${formatXrp(token.volume24hXrp)} XRP` : '—'}</strong>
        </div>
        <div>
          <span>Liquidity</span>
          <strong>{token.tvl !== null ? `${formatXrp(token.tvl)} XRP` : '—'}</strong>
        </div>
        <div>
          <span>Holders</span>
          <strong>{token.holders !== null ? formatCompact(token.holders) : '—'}</strong>
        </div>
      </div>

      <div className="market-card-foot">
        <span>{token.tags[0] ?? (token.holders !== null ? `${formatCompact(token.holders)} holders` : 'XRPL token')}</span>
        <span className="market-card-link">
          Trade
          <ArrowUpRight size={14} aria-hidden="true" />
        </span>
      </div>
    </Link>
  );
}
