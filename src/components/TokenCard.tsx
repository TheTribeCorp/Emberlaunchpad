import { Link } from 'react-router-dom';
import { ArrowUpRight, LockKeyhole } from 'lucide-react';
import { TokenMark } from './TokenMark';
import type { Token } from '../lib/types';
import {
  formatCompact,
  formatPercent,
  formatXrp,
  splitTokenSupply,
  timeAgo,
} from '../lib/tokens';

export function TokenCard({ token }: { token: Token }) {
  const { pool } = splitTokenSupply(token.supply, token.devPercent, token.poolPercent);
  const description = token.description || 'No description added yet.';

  return (
    <Link
      to={`/token/${token.network}/${token.issuer}`}
      className="token-card reveal"
      aria-label={`View ${token.name} (${token.ticker})`}
    >
      <div className="token-card-top">
        <TokenMark
          name={token.name}
          ticker={token.ticker}
          logoUrl={token.logoUrl}
          seed={token.issuer}
          size="md"
        />
        <span className="badge badge-locked">
          <LockKeyhole size={12} aria-hidden="true" />
          LP locked
        </span>
      </div>

      <div className="token-card-title">
        <h3>{token.name}</h3>
        <span className="ticker">${token.ticker}</span>
      </div>
      <p className="token-card-desc">{description}</p>

      <div className="token-card-stats">
        <div>
          <span>Liquidity</span>
          <strong>{formatXrp(token.liquidityXrp)} XRP</strong>
        </div>
        <div>
          <span>Dev claim</span>
          <strong className={token.devPercent > 0 ? 'text-ember' : undefined}>
            {formatPercent(token.devPercent)}
          </strong>
        </div>
        <div>
          <span>Pool supply</span>
          <strong>{formatCompact(pool.toString())}</strong>
        </div>
        <div>
          <span>Launched</span>
          <strong>{timeAgo(token.createdAt)}</strong>
        </div>
      </div>

      <div className="token-card-foot">
        <span className="token-card-link">
          View token
          <ArrowUpRight size={15} aria-hidden="true" />
        </span>
        <span className="token-card-pool">{formatPercent(token.poolPercent)} in pool</span>
      </div>
    </Link>
  );
}
