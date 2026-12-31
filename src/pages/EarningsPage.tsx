import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Coins, RefreshCw, Wallet } from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import { apiGet } from '../lib/api';
import { explorerTxUrl, getNetwork } from '../lib/networks';
import { formatXrp, shortAddress } from '../lib/tokens';
import { useWallet } from '../lib/wallet';
import type { EarningsResponse, EarningsTrade, NetworkKey } from '../lib/types';

const POLL_MS = 30_000;
const DEV_FEE_LABEL = '0.5%';

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function countText(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function EarningsPage() {
  const { network, connection } = useWallet();
  const netInfo = getNetwork(network);
  const [walletOpen, setWalletOpen] = useState(false);
  const [earnings, setEarnings] = useState<EarningsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualTick, setManualTick] = useState(0);

  const connectedHere = connection && connection.network === network ? connection : null;

  useEffect(() => {
    if (!connectedHere) {
      setEarnings(null);
      setError(null);
      return undefined;
    }
    let cancelled = false;
    const address = connectedHere.address;
    const fetchEarnings = async () => {
      try {
        const result = await apiGet<EarningsResponse>(
          `/api/earnings?network=${network}&address=${encodeURIComponent(address)}`,
        );
        if (!cancelled) {
          setEarnings(result);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load your earnings.');
        }
      }
    };
    void fetchEarnings();
    const timer = window.setInterval(() => void fetchEarnings(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectedHere, network, manualTick]);

  const renderTrade = (trade: EarningsTrade) => (
    <li key={trade.id} className="earn-row">
      <span className={`earn-side earn-side-${trade.side === 'sell' ? 'sell' : 'buy'}`}>
        {trade.side === 'sell' ? 'Sell' : 'Buy'}
      </span>
      <div className="earn-row-main">
        <strong>${trade.ticker || '—'}</strong>
        <span>
          {trade.source === 'bot' ? 'Bot trade' : 'Website trade'}
          {trade.traderAddress ? ` · ${shortAddress(trade.traderAddress, 5, 4)}` : ''}
          {` · ${formatTime(trade.createdAt)}`}
        </span>
      </div>
      <div className="earn-row-fee">
        <strong>+{formatXrp(Number(trade.feeDrops) / 1_000_000)} XRP</strong>
        <span>Trade {formatXrp(trade.tradeXrp)} XRP</span>
      </div>
      {trade.txHash ? (
        <a
          className="earn-row-link"
          href={explorerTxUrl(network as NetworkKey, trade.txHash)}
          target="_blank"
          rel="noreferrer"
          aria-label={`View ${trade.side} fee transaction`}
        >
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      ) : (
        <span className="earn-row-link" aria-hidden="true" />
      )}
    </li>
  );

  return (
    <div className="earn-page">
      <section className="page-hero page-hero-compact earn-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Earnings · Token owners</span>
          <h1>
            Every trade fee, <em>in one place.</em>
          </h1>
          <p>
            When someone trades a token you launched, the {DEV_FEE_LABEL} fee goes to your wallet.
            This page shows those fees from the Telegram bot and the website. No bot needed.
          </p>
          <div className="trade-hero-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setManualTick((tick) => tick + 1)}
              disabled={!connectedHere}
            >
              <RefreshCw size={15} aria-hidden="true" />
              Refresh earnings
            </button>
            <span className="tag tag-live">
              <span className="pulse-dot" aria-hidden="true" />
              {netInfo.label}
            </span>
          </div>
        </div>
      </section>

      <section className="section earn-section">
        <div className="container">
          <section className="panel bag-panel earn-panel" aria-label="Token owner earnings">
            <div className="panel-head">
              <div>
                <span className="kicker">Your wallet</span>
                <h2>{connectedHere ? 'Your trade fees.' : 'Connect to see your earnings.'}</h2>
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
                  Connect the wallet that launched your token. Import a seed phrase, family seed or
                  private key, or make a new wallet. Keys stay in this tab.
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
                {netInfo.label} and connect again to see its earnings.
              </p>
            )}

            {connectedHere && error && (
              <div className="inline-error" role="alert">
                {error}
              </div>
            )}

            {connectedHere && !earnings && !error && (
              <p className="trade-note">Reading your earnings…</p>
            )}

            {connectedHere && earnings && (
              <>
                <div className="bag-summary earn-summary">
                  <div>
                    <span>Total fees</span>
                    <strong>{formatXrp(earnings.totalFeeXrp)} XRP</strong>
                  </div>
                  <div>
                    <span>Trades</span>
                    <strong>{earnings.tradeCount}</strong>
                  </div>
                  <div>
                    <span>From the bot</span>
                    <strong>{earnings.botCount}</strong>
                  </div>
                  <div>
                    <span>From the website</span>
                    <strong>{earnings.websiteCount}</strong>
                  </div>
                </div>

                {earnings.tradeCount === 0 ? (
                  <div className="bag-empty earn-empty">
                    <span className="empty-icon">
                      <Coins size={24} aria-hidden="true" />
                    </span>
                    <p>
                      No trade fees on {netInfo.label} yet. You earn {DEV_FEE_LABEL} of each trade on
                      your tokens in the bot and on the website. The fee goes to your wallet with
                      every trade.
                    </p>
                    <Link to="/launch" className="btn btn-secondary">
                      Launch a token
                    </Link>
                  </div>
                ) : (
                  <>
                    <h3 className="earn-subhead">By token</h3>
                    <div className="earn-tokens">
                      {earnings.tokens.map((token) => (
                        <Link
                          key={token.issuer ?? token.ticker}
                          to={`/token/${network}/${token.issuer}`}
                          className="earn-token-row"
                        >
                          <div className="earn-row-main">
                            <strong>${token.ticker || '—'}</strong>
                            <span>
                              {countText(token.count, 'trade')} · {token.botCount} bot ·{' '}
                              {token.websiteCount} website
                            </span>
                          </div>
                          <div className="earn-row-fee">
                            <strong>{formatXrp(token.feeXrp)} XRP</strong>
                            <span>Last {formatTime(token.lastAt)}</span>
                          </div>
                        </Link>
                      ))}
                    </div>

                    <h3 className="earn-subhead">Recent trades</h3>
                    <ul className="earn-list">{earnings.trades.map((trade) => renderTrade(trade))}</ul>
                    {earnings.tradeCount >= 200 && (
                      <p className="trade-note">Showing the newest 200 trades.</p>
                    )}
                  </>
                )}
              </>
            )}

            <p className="trade-note">
              Fees are paid to your wallet on chain with each trade. This page only reads the
              earnings list.
            </p>
          </section>
        </div>
      </section>

      <WalletModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </div>
  );
}

export default EarningsPage;
