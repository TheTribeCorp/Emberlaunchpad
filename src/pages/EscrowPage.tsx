import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CalendarDays,
  Clock3,
  ExternalLink,
  Loader2,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
  Unlock,
  Wallet,
} from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import { useToast } from '../components/Toast';
import { apiGet, apiPost } from '../lib/api';
import { signInWithWallet } from '../lib/auth';
import {
  ESCROW_CANCEL_WINDOW_SECONDS,
  ESCROW_MIN_DELAY_SECONDS,
  TOKEN_ESCROW_FLAG_MESSAGE,
  createEscrowOnChain,
  finishEscrowOnChain,
  type EscrowHolding,
  type EscrowRow,
} from '../lib/escrow-engine';
import { explorerTxUrl, getNetwork } from '../lib/networks';
import { formatTokenAmount, shortAddress } from '../lib/tokens';
import { useWallet } from '../lib/wallet';

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function dateInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dateTimeInputValue(date: Date): string {
  return `${dateInputValue(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatUnix(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function holdingKey(item: EscrowHolding): string {
  return `${item.issuer}:${item.currencyCode}`;
}

export function EscrowPage() {
  const toast = useToast();
  const { network, connection, refreshAccount } = useWallet();
  const netInfo = getNetwork(network);

  const [walletOpen, setWalletOpen] = useState(false);
  const [holdings, setHoldings] = useState<EscrowHolding[]>([]);
  const [escrows, setEscrows] = useState<EscrowRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [selectedKey, setSelectedKey] = useState('');
  const [amount, setAmount] = useState('');
  const [beginDate] = useState(() => dateInputValue(new Date()));
  const [endDate, setEndDate] = useState(() =>
    dateTimeInputValue(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [nowUnix, setNowUnix] = useState(() => Math.floor(Date.now() / 1000));

  const selected = useMemo(
    () => holdings.find((item) => holdingKey(item) === selectedKey) ?? null,
    [holdings, selectedKey],
  );
  const lockableHoldings = useMemo(
    () => holdings.filter((item) => item.lockable !== false),
    [holdings],
  );
  const oldHoldings = useMemo(
    () => holdings.filter((item) => item.lockable === false),
    [holdings],
  );
  const selectedLockable = selected ? selected.lockable !== false : false;

  useEffect(() => {
    const timer = window.setInterval(() => setNowUnix(Math.floor(Date.now() / 1000)), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!connection) {
      setHoldings([]);
      setEscrows([]);
      setSelectedKey('');
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        const [holdingsResult, escrowsResult] = await Promise.all([
          apiGet<{ holdings: EscrowHolding[] }>(
            `/api/escrow/holdings?network=${network}&address=${encodeURIComponent(connection.address)}`,
          ),
          apiGet<{ escrows: EscrowRow[] }>(
            `/api/escrow/mine?network=${network}&address=${encodeURIComponent(connection.address)}`,
          ),
        ]);
        if (cancelled) return;
        setHoldings(holdingsResult.holdings);
        setEscrows(escrowsResult.escrows);
        setSelectedKey((current) => {
          if (holdingsResult.holdings.some((item) => holdingKey(item) === current && item.lockable !== false)) {
            return current;
          }
          const firstLockable = holdingsResult.holdings.find((item) => item.lockable !== false);
          return firstLockable ? holdingKey(firstLockable) : '';
        });
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : 'Could not load your escrows.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, network, reloadTick]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
    setFormError(null);
    if (!connection) {
      setWalletOpen(true);
      return;
    }
    if (!selected) {
      setFormError('Choose a token to escrow.');
      return;
    }
    if (!selectedLockable) {
      setFormError(selected.lockMessage ?? TOKEN_ESCROW_FLAG_MESSAGE);
      return;
    }
    const cleanAmount = amount.trim().replace(/,/g, '');
    if (!/^\d{1,16}(\.\d{1,12})?$/.test(cleanAmount) || !(Number(cleanAmount) > 0)) {
      setFormError('Enter a token amount above zero.');
      return;
    }
    if (Number(cleanAmount) > Number(selected.balance)) {
      setFormError(`You only hold ${formatTokenAmount(selected.balance, false)} ${selected.ticker}.`);
      return;
    }
    const endMs = new Date(endDate).getTime();
    if (!Number.isFinite(endMs)) {
      setFormError('Choose an end date and time.');
      return;
    }
    if (endMs < Date.now() + ESCROW_MIN_DELAY_SECONDS * 1000) {
      setFormError('The end date must be at least one minute from now.');
      return;
    }
    if (beginDate > dateInputValue(new Date())) {
      setFormError('The escrow starts now. The begin date cannot be in the future.');
      return;
    }
    const finishAfterUnix = Math.floor(endMs / 1000);
    const cancelAfterUnix = finishAfterUnix + ESCROW_CANCEL_WINDOW_SECONDS;
    setCreating(true);
    try {
      const session = await signInWithWallet({
        connection,
        network,
        purpose: 'escrow',
        origin: window.location.origin,
      });
      const sent = await createEscrowOnChain({
        network,
        wallet: connection.wallet,
        issuer: selected.issuer,
        currencyCode: selected.currencyCode,
        amount: cleanAmount,
        finishAfterUnix,
        cancelAfterUnix,
      });
      await apiPost(
        '/api/escrow',
        {
          network,
          txHash: sent.txHash,
          issuer: selected.issuer,
          currencyCode: selected.currencyCode,
          ticker: selected.ticker,
          amount: cleanAmount,
          finishAfter: finishAfterUnix,
          cancelAfter: cancelAfterUnix,
        },
        session.token,
      );
      setAmount('');
      setEndDate(dateTimeInputValue(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)));
      setReloadTick((n) => n + 1);
      refreshAccount();
      toast.success(`${selected.ticker} is locked in escrow until ${formatUnix(finishAfterUnix)}.`);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not create the escrow.');
    } finally {
      setCreating(false);
    }
  };

  const handleClaim = async (row: EscrowRow) => {
    if (!connection || claimingId) return;
    setFormError(null);
    if (nowUnix < row.finishAfter + 4) {
      toast.error(`This escrow can be claimed after ${formatUnix(row.finishAfter)}.`);
      return;
    }
    setClaimingId(row.id);
    try {
      const session = await signInWithWallet({
        connection,
        network,
        purpose: 'escrow',
        origin: window.location.origin,
      });
      const sent = await finishEscrowOnChain({
        network,
        wallet: connection.wallet,
        owner: row.owner,
        sequence: row.sequence,
      });
      await apiPost(`/api/escrow/${row.id}/claim`, { txHash: sent.txHash }, session.token);
      setReloadTick((n) => n + 1);
      refreshAccount();
      toast.success(`$${row.ticker ?? 'Tokens'} returned to your wallet.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not claim the escrow.');
    } finally {
      setClaimingId(null);
    }
  };

  const beginLabel = useMemo(() => {
    const date = new Date(`${beginDate}T00:00:00`);
    if (Number.isNaN(date.getTime())) return beginDate;
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }, [beginDate]);

  return (
    <div className="escrow-page">
      <section className="page-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Token escrow</span>
          <h1>
            Lock tokens. <em>Claim them later.</em>
          </h1>
          <p>
            Anyone can escrow any token in their wallet. Choose the token and the end date. The
            tokens lock on-chain when you sign, and only you can claim them back after the end date.
          </p>
        </div>
      </section>

      <div className="container escrow-layout">
        <div className="escrow-main">
          <section className="form-card">
            <div className="form-card-head">
              <span className="step-index">01</span>
              <div>
                <h2>New token escrow</h2>
                <p>Works for dev tokens, trader tokens and any other token in your wallet.</p>
              </div>
            </div>

            {!connection ? (
              <div className="escrow-empty">
                <span className="empty-icon">
                  <Wallet size={26} aria-hidden="true" />
                </span>
                <h3>Connect a wallet to start</h3>
                <p>
                  Import the wallet that holds the token. Your key stays in this tab and is never
                  sent to Ember.
                </p>
                <button type="button" className="btn btn-primary" onClick={() => setWalletOpen(true)}>
                  <Wallet size={16} aria-hidden="true" />
                  Connect wallet
                </button>
              </div>
            ) : (
              <form className="escrow-form" onSubmit={handleCreate}>
                <div className="field">
                  <label className="field-label" htmlFor="escrow-token">
                    Token
                  </label>
                  {holdings.length ? (
                    <select
                      id="escrow-token"
                      className="input"
                      value={selectedKey}
                      onChange={(event) => {
                        setSelectedKey(event.target.value);
                        setAmount('');
                        setFormError(null);
                      }}
                      disabled={creating || !lockableHoldings.length}
                    >
                      {!lockableHoldings.length && <option value="">No token can use escrow</option>}
                      {holdings.map((item) => (
                        <option
                          key={holdingKey(item)}
                          value={holdingKey(item)}
                          disabled={item.lockable === false}
                        >
                          ${item.ticker} — {formatTokenAmount(item.balance, false)} available
                          {item.lockable === false ? ' (old token, cannot escrow)' : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <p className="field-hint">
                      {loading
                        ? 'Reading your token balances…'
                        : `No tokens found in ${shortAddress(connection.address)} on ${netInfo.label}.`}
                    </p>
                  )}
                  {oldHoldings.length > 0 && (
                    <div className="warning-box warning-box-soft" role="note">
                      <ShieldCheck size={18} aria-hidden="true" />
                      <div>
                        <strong>Old tokens cannot use escrow.</strong>
                        <p>
                          {oldHoldings.map((item) => `$${item.ticker}`).join(', ')} cannot be escrowed.{' '}
                          {TOKEN_ESCROW_FLAG_MESSAGE} Only new Ember tokens can use escrow.
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="escrow-amount">
                    Amount
                  </label>
                  <div className="escrow-amount-row">
                    <input
                      id="escrow-amount"
                      className="input"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={amount}
                      onChange={(event) => {
                        setAmount(event.target.value.replace(/[^0-9.]/g, ''));
                        setFormError(null);
                      }}
                      disabled={creating || !selected}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={!selected || creating}
                      onClick={() => setAmount(selected?.balance ?? '')}
                    >
                      Max
                    </button>
                  </div>
                  {selected && (
                    <p className="field-hint">
                      Available: {formatTokenAmount(selected.balance, false)} {selected.ticker}
                    </p>
                  )}
                </div>

                <div className="field-grid field-grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor="escrow-begin">
                      Begin date
                    </label>
                    <input
                      id="escrow-begin"
                      className="input"
                      type="date"
                      value={beginDate}
                      readOnly
                      disabled={creating}
                    />
                    <p className="field-hint">Begins now, when you sign the escrow.</p>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="escrow-end">
                      End date
                    </label>
                    <input
                      id="escrow-end"
                      className="input"
                      type="datetime-local"
                      value={endDate}
                      onChange={(event) => {
                        setEndDate(event.target.value);
                        setFormError(null);
                      }}
                      disabled={creating}
                    />
                    <p className="field-hint">You can claim the tokens back after this date.</p>
                  </div>
                </div>

                <div className="warning-box warning-box-soft">
                  <ShieldCheck size={18} aria-hidden="true" />
                  <div>
                    <strong>The escrow is on-chain.</strong>
                    <p>
                      The tokens leave your wallet now and return only to this wallet. No one else
                      can claim them. You pay the small network fee in XRP.
                    </p>
                  </div>
                </div>

                {formError && (
                  <div className="inline-error" role="alert">
                    {formError}
                  </div>
                )}

                <button
                  type="submit"
                  className="btn btn-primary btn-block"
                  disabled={creating || loading || !selected || !selectedLockable}
                >
                  {creating ? (
                    <Loader2 size={16} className="spin" aria-hidden="true" />
                  ) : (
                    <LockKeyhole size={16} aria-hidden="true" />
                  )}
                  {creating ? 'Locking tokens…' : 'Lock tokens in escrow'}
                </button>
              </form>
            )}
          </section>

          <section className="panel escrow-list-panel">
            <div className="panel-head">
              <div>
                <span className="kicker">Your escrows</span>
                <h2>Escrows for this wallet.</h2>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setReloadTick((n) => n + 1)}
                disabled={!connection || loading}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
            </div>

            {!connection ? (
              <p className="escrow-muted">Connect a wallet to see its escrows.</p>
            ) : loading ? (
              <p className="escrow-muted">
                <Loader2 size={15} className="spin" aria-hidden="true" /> Loading escrows…
              </p>
            ) : loadError ? (
              <div className="inline-error" role="alert">
                {loadError}
              </div>
            ) : escrows.length === 0 ? (
              <p className="escrow-muted">
                No escrows for this wallet on {netInfo.label} yet. Create one above.
              </p>
            ) : (
              <div className="escrow-list">
                {escrows.map((row) => {
                  const ready = nowUnix >= row.finishAfter;
                  const pending = row.status === 'pending';
                  const statusText = pending ? (ready ? 'Ready to claim' : 'Locked') : row.status;
                  return (
                    <article className="escrow-item" key={row.id}>
                      <div className="escrow-item-top">
                        <div>
                          <h3>
                            ${row.ticker ?? 'TOKEN'}{' '}
                            <span>{formatTokenAmount(row.amount, false)} tokens</span>
                          </h3>
                          <p>{shortAddress(row.issuer)}</p>
                        </div>
                        <span className={`tag ${pending && ready ? 'tag-lime' : ''}`}>
                          {pending && ready ? (
                            <Unlock size={12} aria-hidden="true" />
                          ) : (
                            <LockKeyhole size={12} aria-hidden="true" />
                          )}
                          {statusText}
                        </span>
                      </div>
                      <div className="escrow-dates">
                        <span>
                          <CalendarDays size={14} aria-hidden="true" />
                          Begin: {formatUnix(row.beginAt)}
                        </span>
                        <span>
                          <Clock3 size={14} aria-hidden="true" />
                          End: {formatUnix(row.finishAfter)}
                        </span>
                      </div>
                      <div className="escrow-item-actions">
                        {pending && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleClaim(row)}
                            disabled={!ready || claimingId !== null}
                          >
                            {claimingId === row.id ? (
                              <Loader2 size={14} className="spin" aria-hidden="true" />
                            ) : (
                              <Unlock size={14} aria-hidden="true" />
                            )}
                            {claimingId === row.id ? 'Claiming…' : 'Claim tokens'}
                          </button>
                        )}
                        {row.createTxHash && (
                          <a
                            className="text-link"
                            href={explorerTxUrl(row.network, row.createTxHash)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Escrow tx
                            <ExternalLink size={12} aria-hidden="true" />
                          </a>
                        )}
                        {row.finishTxHash && (
                          <a
                            className="text-link"
                            href={explorerTxUrl(row.network, row.finishTxHash)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Claim tx
                            <ExternalLink size={12} aria-hidden="true" />
                          </a>
                        )}
                      </div>
                      {pending && !ready && (
                        <p className="escrow-hint">
                          Claim opens {formatUnix(row.finishAfter)}.
                        </p>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <aside className="escrow-side">
          <section className="panel">
            <span className="kicker">How it works</span>
            <h2>Three simple steps.</h2>
            <ol className="escrow-steps">
              <li>
                <strong>Connect and choose.</strong>
                <span>Use a wallet with tokens. Pick any token in that wallet.</span>
              </li>
              <li>
                <strong>Set the dates.</strong>
                <span>
                  The escrow begins now ({beginLabel}) and ends on your chosen end date.
                </span>
              </li>
              <li>
                <strong>Claim after the end date.</strong>
                <span>The tokens come back to the same wallet. No one else can claim them.</span>
              </li>
            </ol>
          </section>
          <section className="panel">
            <span className="kicker">On Telegram too</span>
            <h2>Escrow from the bot.</h2>
            <p className="escrow-muted">
              Open the bot, tap Escrows, then New escrow. Set a wallet password once and use it
              instead of your 12-word phrase for launch, trade and escrow.
            </p>
            <a
              className="btn btn-secondary btn-block"
              href="https://t.me/Emberlaunchbot"
              target="_blank"
              rel="noreferrer"
            >
              Open Ember bot
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </section>
        </aside>
      </div>

      <WalletModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </div>
  );
}

export default EscrowPage;
