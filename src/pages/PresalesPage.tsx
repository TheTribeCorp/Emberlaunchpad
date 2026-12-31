import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Clock, Flame, LockKeyhole, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { apiGet } from '../lib/api';
import { getNetwork } from '../lib/networks';
import { useWallet } from '../lib/wallet';
import { TokenMark } from '../components/TokenMark';
import {
  PRESALE_FEE_XRP,
  PRESALE_GO_LIVE_DELAY_SECONDS,
  formatCompact,
  formatPercent,
  formatTokenAmount,
  formatXrp,
  shortAddress,
} from '../lib/tokens';
import type { Presale, PresaleStats } from '../lib/types';

const BOT_URL = 'https://t.me/Emberlaunchbot';

function formatTs(unix: number | null): string {
  if (!unix) return '—';
  return new Date(unix * 1000).toLocaleString();
}

function statusLabel(presale: Presale): { text: string; tone: string } {
  switch (presale.status) {
    case 'live':
      return { text: 'Live · contributions open', tone: 'live' };
    case 'filled':
    case 'launching':
      return { text: 'Goal reached · launching', tone: 'filled' };
    case 'launched':
      return { text: 'Live on the AMM', tone: 'launched' };
    case 'failed':
      return { text: 'Failed · refunding', tone: 'failed' };
    case 'refunded':
      return { text: 'Failed · refunded', tone: 'refunded' };
    default:
      return { text: presale.status, tone: 'pending' };
  }
}

export function PresalesPage() {
  const { network } = useWallet();
  const netInfo = getNetwork(network);
  const [presales, setPresales] = useState<Presale[]>([]);
  const [stats, setStats] = useState<PresaleStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const result = await apiGet<{ presales: Presale[]; stats: PresaleStats }>(
          `/api/presales?network=${network}`,
        );
        if (!cancelled) {
          setPresales(result.presales);
          setStats(result.stats);
        }
      } catch (err) {
        if (!cancelled) {
          setPresales([]);
          setStats(null);
          setError(err instanceof Error ? err.message : 'Could not load presales.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network, reloadTick]);

  return (
    <div className="presales-page">
      <section className="page-hero page-hero-compact">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Presales · raise XRP before launch</span>
          <h1>
            Raise XRP from your <em>community.</em>
          </h1>
          <p>
            Contributions sit in a presale escrow. If the soft cap is not met, every contribution
            goes back to its wallet. If it is met, the token goes live 1 hour after the presale ends
            with the XRP raised as the AMM pool. Activation costs a flat {PRESALE_FEE_XRP} XRP
            service fee. Contribute from the Ember Telegram bot with /presales.
          </p>
          <div className="presale-hero-actions">
            <Link to="/presale" className="btn btn-primary">
              <Flame size={16} aria-hidden="true" />
              Create a presale
            </Link>
            <a href={BOT_URL} target="_blank" rel="noreferrer" className="btn btn-secondary">
              Open the bot — /presales
              <ArrowUpRight size={15} aria-hidden="true" />
            </a>
            <button type="button" className="btn btn-ghost" onClick={() => setReloadTick((tick) => tick + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>
      </section>

      <section className="section presales-section">
        <div className="container">
          <div className="presale-stats" aria-label={`Presale stats for ${netInfo.label}`}>
            <div className="presale-stat">
              <span>Total XRP raised in presales</span>
              <strong>{loading ? '—' : `${formatXrp(stats?.xrpRaised ?? '0')} XRP`}</strong>
              <small>all contributions on {netInfo.label}</small>
            </div>
            <div className="presale-stat">
              <span>Projects launched with presales</span>
              <strong>{loading ? '—' : formatCompact(stats?.presalesLaunched ?? 0)}</strong>
              <small>token and AMM pool live</small>
            </div>
            <div className="presale-stat">
              <span>Presales live now</span>
              <strong>{loading ? '—' : formatCompact(stats?.presalesActive ?? 0)}</strong>
              <small>open for contributions</small>
            </div>
          </div>

          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}

          {loading ? (
            <p className="presales-empty">Loading presales…</p>
          ) : presales.length === 0 ? (
            <div className="presales-empty">
              <h2>
                No presales on <em>{netInfo.label}</em> yet.
              </h2>
              <p>
                Create the first one. Set the goal, the soft cap and the vesting. The bot announces
                it to the Ember group when it goes live.
              </p>
              <Link to="/presale" className="btn btn-primary">
                <Flame size={16} aria-hidden="true" />
                Create a presale
              </Link>
            </div>
          ) : (
            <div className="presale-grid">
              {presales.map((presale) => {
                const status = statusLabel(presale);
                return (
                  <article key={presale.id} className="presale-card">
                    <div className="presale-card-head">
                      <TokenMark
                        name={presale.name}
                        ticker={presale.ticker}
                        logoUrl={presale.logoUrl}
                        seed={`${presale.name}:${presale.ticker}`}
                        size="md"
                      />
                      <div className="presale-card-title">
                        <strong>{presale.name}</strong>
                        <span>${presale.ticker}</span>
                      </div>
                      <span className={`presale-badge presale-badge-${status.tone}`}>{status.text}</span>
                    </div>

                    {presale.description && <p className="presale-card-desc">{presale.description}</p>}

                    <div className="presale-progress" aria-label={`${presale.progress}% filled`}>
                      <div className="presale-progress-bar">
                        <span style={{ width: `${Math.max(0, Math.min(100, presale.progress))}%` }} />
                      </div>
                      <div className="presale-progress-labels">
                        <strong>{formatXrp(presale.raisedXrp)} XRP raised</strong>
                        <span>
                          {presale.progress}% of {formatXrp(presale.goalXrp)} XRP goal
                        </span>
                      </div>
                    </div>

                    <dl className="presale-rows">
                      <div>
                        <dt>Soft cap</dt>
                        <dd>{formatXrp(presale.softCapXrp)} XRP</dd>
                      </div>
                      <div>
                        <dt>Supply</dt>
                        <dd>{formatTokenAmount(presale.supply, false)}</dd>
                      </div>
                      <div>
                        <dt>Split</dt>
                        <dd>
                          <Users size={13} aria-hidden="true" /> {formatPercent(presale.investorPercent)} ·{' '}
                          {formatPercent(presale.lpPercent)} pool · {formatPercent(presale.devPercent)} dev
                        </dd>
                      </div>
                      <div>
                        <dt>Dev lock</dt>
                        <dd>
                          <LockKeyhole size={13} aria-hidden="true" />{' '}
                          {presale.devLockDays === 14 ? '2 weeks' : '1 month'} after launch
                        </dd>
                      </div>
                      <div>
                        <dt>{presale.status === 'live' ? 'Presale ends' : 'Goes live'}</dt>
                        <dd>
                          <Clock size={13} aria-hidden="true" />{' '}
                          {presale.status === 'live'
                            ? formatTs(presale.endsAt)
                            : presale.launchAt
                              ? formatTs(presale.launchAt)
                              : presale.launchedAt
                                ? formatTs(presale.launchedAt)
                                : presale.endsAt
                                  ? `${formatTs(presale.endsAt + PRESALE_GO_LIVE_DELAY_SECONDS)} (1 hour after the end)`
                                  : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>Issuer</dt>
                        <dd>
                          <code>{shortAddress(presale.issuer, 8, 6)}</code>
                        </dd>
                      </div>
                      <div>
                        <dt>Escrow</dt>
                        <dd>
                          <code>{shortAddress(presale.escrow, 8, 6)}</code>
                        </dd>
                      </div>
                    </dl>

                    <div className="presale-card-foot">
                      {presale.status === 'live' && (
                        <a href={BOT_URL} target="_blank" rel="noreferrer" className="btn btn-primary btn-sm">
                          Contribute in the bot
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                      {presale.status === 'launched' && presale.tokenId && (
                        <Link
                          to={`/token/${presale.network}/${presale.issuer}`}
                          className="btn btn-primary btn-sm"
                        >
                          View token
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </Link>
                      )}
                      {(presale.website || presale.twitter || presale.telegram) && (
                        <span className="presale-links">
                          {presale.website && (
                            <a href={presale.website} target="_blank" rel="noreferrer">
                              Website
                            </a>
                          )}
                          {presale.twitter && (
                            <a href={presale.twitter} target="_blank" rel="noreferrer">
                              X
                            </a>
                          )}
                          {presale.telegram && (
                            <a href={presale.telegram} target="_blank" rel="noreferrer">
                              Telegram
                            </a>
                          )}
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <p className="presale-note">
            <ShieldCheck size={15} aria-hidden="true" />
            Presale escrow keys are held by Ember code, not by the developer. Contributors join from
            the Telegram bot. Ember burns the issuer and pool keys at launch.
          </p>
        </div>
      </section>
    </div>
  );
}

export default PresalesPage;
