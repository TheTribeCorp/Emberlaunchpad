import { useEffect, useRef, type MouseEvent } from 'react';
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Coins,
  ExternalLink,
  Flame,
  Loader2,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  X,
} from 'lucide-react';
import { TokenMark } from './TokenMark';
import { explorerAccountUrl, explorerTxUrl, getNetwork } from '../lib/networks';
import {
  formatPercent,
  formatTokenAmount,
  formatXrp,
  shortAddress,
  shortHash,
} from '../lib/tokens';
import type { LaunchResult, LaunchStepDef } from '../lib/launch-engine';
import type { NetworkKey, Token } from '../lib/types';

export type FlowPhase = 'confirm' | 'running' | 'registering' | 'onchain' | 'success' | 'error';

export interface FlowStep extends LaunchStepDef {
  status: 'pending' | 'active' | 'done' | 'error';
  hash?: string;
  error?: string;
}

export interface LaunchSummary {
  network: NetworkKey;
  name: string;
  ticker: string;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  devTokens: string;
  poolTokens: string;
  initialPrice: number;
  startingFdv: number;
  totalNeededDrops: string;
  launchFeeDrops: string;
  feePercent: number;
  lockedReserveDrops: string;
  devTrustDrops: string;
  feeBufferDrops: string;
  reservesLive: boolean;
}

interface LaunchFlowModalProps {
  open: boolean;
  phase: FlowPhase;
  steps: FlowStep[];
  summary: LaunchSummary;
  txError: string | null;
  failedStepId: string | null;
  registryError: string | null;
  result: LaunchResult | null;
  token: Token | null;
  onClose: () => void;
  onConfirm: () => void;
  onRetryRegistry: () => void;
  onViewToken: () => void;
  onLaunchAnother: () => void;
}

export function LaunchFlowModal({
  open,
  phase,
  steps,
  summary,
  txError,
  failedStepId,
  registryError,
  result,
  token,
  onClose,
  onConfirm,
  onRetryRegistry,
  onViewToken,
  onLaunchAnother,
}: LaunchFlowModalProps) {
  const running = phase === 'running' || phase === 'registering';
  const closable = !running;
  const modalRef = useRef<HTMLDivElement>(null);

  // Each phase is a fresh view. Start it at the top, not at the last scroll position.
  useEffect(() => {
    if (open && modalRef.current) modalRef.current.scrollTop = 0;
  }, [open, phase]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || running) return;
      if (phase === 'success' && token) onViewToken();
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, running, phase, token, onClose, onViewToken]);

  useEffect(() => {
    if (!open) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  if (!open) return null;

  const network = summary.network;
  const netInfo = getNetwork(network);
  const failedStep = steps.find((step) => step.id === failedStepId);
  const doneCount = steps.filter((step) => step.status === 'done').length;
  const hasAnyTx = steps.some((step) => Boolean(step.hash));
  const errorStep = steps.find((step) => step.status === 'error');
  const errorMessage = errorStep?.error ?? txError;

  const handleClose = () => {
    if (!closable) return;
    if (phase === 'success' && token) onViewToken();
    else onClose();
  };

  const backdropClose = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) handleClose();
  };

  const titleId = 'launch-flow-title';

  return (
    <div className="modal-backdrop" onMouseDown={backdropClose}>
      <div
        ref={modalRef}
        className={`modal flow-modal flow-modal-${phase}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        {closable && (
          <button type="button" className="modal-close" aria-label="Close dialog" onClick={handleClose}>
            <X size={18} aria-hidden="true" />
          </button>
        )}

        {phase === 'confirm' && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">Final check</span>
              <h2 id={titleId} className="modal-title">
                Launch ${summary.ticker}?
              </h2>
              <p className="modal-sub">Read this once. The lock steps cannot be undone.</p>
            </div>

            <div className="confirm-token-row">
              <TokenMark
                name={summary.name}
                ticker={summary.ticker}
                seed={`${summary.name}:${summary.ticker}`}
                size="md"
              />
              <div>
                <strong>{summary.name || 'Untitled token'}</strong>
                <span>
                  ${summary.ticker} · {netInfo.label}
                </span>
              </div>
            </div>

            <div className="confirm-grid">
              <div>
                <span>Pool liquidity</span>
                <strong>{formatXrp(summary.liquidityXrp)} XRP</strong>
              </div>
              <div>
                <span>Launch fee ({summary.feePercent}% of LP)</span>
                <strong className="text-ember">
                  {formatXrp(Number(summary.launchFeeDrops) / 1_000_000)} XRP
                </strong>
              </div>
              <div>
                <span>Your dev claim</span>
                <strong className="text-ember">
                  {formatPercent(summary.devPercent)} · {formatTokenAmount(summary.devTokens)} {summary.ticker}
                </strong>
              </div>
              <div>
                <span>Pool supply</span>
                <strong>
                  {formatTokenAmount(summary.poolTokens)} {summary.ticker}
                </strong>
              </div>
              <div>
                <span>XRP needed</span>
                <strong>{formatXrp(Number(summary.totalNeededDrops) / 1_000_000)} XRP</strong>
              </div>
            </div>

            <ul className="confirm-warnings">
              <li>
                <LockKeyhole size={18} aria-hidden="true" />
                <div>
                  <strong>LP is locked forever.</strong>
                  <p>
                    The account that receives the AMM LP tokens is blackholed right after the pool
                    is created. No one can withdraw the liquidity.
                  </p>
                </div>
              </li>
              <li>
                <Flame size={18} aria-hidden="true" />
                <div>
                  <strong>Supply is fixed.</strong>
                  <p>
                    The issuer regular key is set to the blackhole address and the master key is
                    disabled. No one can mint more tokens or change issuer settings.
                  </p>
                </div>
              </li>
              <li>
                <Coins size={18} aria-hidden="true" />
                <div>
                  <strong>Keep extra XRP for your wallet reserve.</strong>
                  <p>
                    You need about {formatXrp(Number(summary.totalNeededDrops) / 1_000_000)} XRP
                    available after your wallet&apos;s own reserve. This includes the{' '}
                    {summary.feePercent}% launch fee on pool liquidity. Your wallet asks you to approve
                    three payments (issuer, pool and fee)
                    {summary.devPercent > 0 ? ' and your dev trust line' : ''}. Imported wallets
                    sign every step locally.
                  </p>
                </div>
              </li>
            </ul>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={onConfirm}>
                Launch ${summary.ticker}
              </button>
            </div>
          </>
        )}

        {(phase === 'running' || phase === 'registering') && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">
                {phase === 'registering' ? 'Almost live' : 'Launch in progress'}
              </span>
              <h2 id={titleId} className="modal-title">
                {phase === 'registering' ? 'Saving your launch.' : `Launching $${summary.ticker}.`}
              </h2>
              <p className="modal-sub">
                {phase === 'registering'
                  ? 'The token is live on-chain. Approve the sign-in request in your wallet to list it on Ember.'
                  : `Approve each request in your wallet. Keep this tab open. ${doneCount} of ${steps.length} steps done.`}
              </p>
            </div>

            <ol className="flow-steps" aria-label="Launch steps">
              {steps.map((step, index) => (
                <li key={step.id} className={`flow-step flow-step-${step.status}`}>
                  <span className="flow-step-marker" aria-hidden="true">
                    {step.status === 'done' ? (
                      <Check size={14} />
                    ) : step.status === 'active' ? (
                      <Loader2 size={15} className="spin" />
                    ) : step.status === 'error' ? (
                      <X size={14} />
                    ) : (
                      String(index + 1).padStart(2, '0')
                    )}
                  </span>
                  <div className="flow-step-body">
                    <div className="flow-step-head">
                      <strong>{step.label}</strong>
                      {step.status === 'done' && step.hash && (
                        <a
                          className="tx-link"
                          href={explorerTxUrl(network, step.hash)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {shortHash(step.hash)}
                          <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                    {(step.status === 'active' || step.status === 'error') && (
                      <p className={step.status === 'error' ? 'flow-step-error' : 'flow-step-detail'}>
                        {step.status === 'error' ? step.error : step.detail}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ol>

            {phase === 'registering' && (
              <div className="register-panel" role="status">
                <Loader2 size={18} className="spin" aria-hidden="true" />
                <div>
                  <strong>Saving to the Ember registry</strong>
                  <p>
                    Approve the sign-in request in your wallet.
                    The server verifies the blackholed accounts and pool on-chain before listing.
                  </p>
                </div>
              </div>
            )}

            <p className="flow-note">
              <LockKeyhole size={14} aria-hidden="true" />
              Issuer and LP keys are generated in this tab, used, then blackholed. Ember never sees
              them.
            </p>
          </>
        )}

        {phase === 'success' && token && result && (
          <>
            <div className="success-hero">
              <span className="success-burst" aria-hidden="true">
                <CheckCircle2 size={34} />
              </span>
              <span className="modal-kicker">Launch complete</span>
              <h2 id={titleId} className="modal-title">
                ${token.ticker} is live.
              </h2>
              <p className="modal-sub">
                The pool is open for trading and the keys are gone. Liquidity is locked forever.
              </p>
            </div>

            <div className="confirm-token-row success-token-row">
              <TokenMark
                name={token.name}
                ticker={token.ticker}
                logoUrl={token.logoUrl}
                seed={token.issuer}
                size="lg"
              />
              <div>
                <strong>{token.name}</strong>
                <span>
                  ${token.ticker} · {netInfo.label}
                </span>
                <span className="success-issuer">Issuer {shortAddress(token.issuer, 8, 6)}</span>
              </div>
            </div>

            <div className="confirm-grid">
              <div>
                <span>Pool liquidity</span>
                <strong>{formatXrp(token.liquidityXrp)} XRP</strong>
              </div>
              <div>
                <span>Launch fee paid ({token.feePercent || summary.feePercent}% of LP)</span>
                <strong className="text-ember">{formatXrp(token.feeXrp || '0')} XRP</strong>
              </div>
              <div>
                <span>Dev allocation</span>
                <strong className="text-ember">
                  {formatPercent(token.devPercent)} · {formatTokenAmount(result.devTokens)} {token.ticker}
                </strong>
              </div>
              <div>
                <span>Pool supply</span>
                <strong>
                  {formatTokenAmount(result.poolTokens)} {token.ticker}
                </strong>
              </div>
              <div>
                <span>Pool LP</span>
                <strong className="text-lime">Locked forever</strong>
              </div>
            </div>

            <div className="success-tags">
              <span className="tag tag-lime">
                <ShieldCheck size={13} aria-hidden="true" />
                Issuer blackholed
              </span>
              <span className="tag tag-lime">
                <LockKeyhole size={13} aria-hidden="true" />
                LP blackholed
              </span>
              <a
                className="tag tag-link"
                href={explorerTxUrl(token.network, token.ammCreateHash)}
                target="_blank"
                rel="noreferrer"
              >
                AMM pool tx
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>

            <p className="flow-note">
              You can edit the name, description, logo and links later from the token page. The
              ticker and supply are fixed on-chain.
            </p>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onLaunchAnother}>
                Launch another
              </button>
              <button type="button" className="btn btn-primary" onClick={onViewToken}>
                View token page
                <ArrowUpRight size={16} aria-hidden="true" />
              </button>
            </div>
          </>
        )}

        {phase === 'onchain' && result && (
          <>
            <div className="success-hero">
              <span className="success-burst" aria-hidden="true">
                <CheckCircle2 size={34} />
              </span>
              <span className="modal-kicker">On-chain launch complete</span>
              <h2 id={titleId} className="modal-title">
                ${summary.ticker} is live on XRPL.
              </h2>
              <p className="modal-sub">
                The AMM pool exists and the keys are burned. Only the Ember registry entry is
                missing, so the token is not listed on the explore page yet.
              </p>
            </div>

            <div className="inline-error inline-error-warn" role="alert">
              <TriangleAlert size={17} aria-hidden="true" />
              <div>
                <strong>Registry save failed</strong>
                <p>{registryError ?? 'The registry could not be reached. Try again in a moment.'}</p>
              </div>
            </div>

            <div className="onchain-actions">
              <button type="button" className="btn btn-primary" onClick={onRetryRegistry}>
                <RefreshCw size={16} aria-hidden="true" />
                Retry save
              </button>
              <a
                className="btn btn-secondary"
                href={explorerAccountUrl(network, result.issuer)}
                target="_blank"
                rel="noreferrer"
              >
                View issuer in explorer
                <ExternalLink size={15} aria-hidden="true" />
              </a>
            </div>

            <p className="flow-note">
              Retrying only saves the listing and uploads your logo. It does not send any XRPL
              transactions. You will sign one message with your wallet. If you dismiss now, the
              token stays live on-chain but does not appear on Ember.
            </p>

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary btn-block" onClick={onClose}>
                Dismiss without listing
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">Launch stopped</span>
              <h2 id={titleId} className="modal-title">
                {failedStep ? `Stopped at “${failedStep.label}”.` : 'The launch did not finish.'}
              </h2>
              <p className="modal-sub">
                {doneCount > 0
                  ? `${doneCount} of ${steps.length} steps completed before the stop.`
                  : 'No launch steps were completed.'}
              </p>
            </div>

            <div className="inline-error" role="alert">
              <TriangleAlert size={17} aria-hidden="true" />
              <div>
                <strong>What happened</strong>
                <p>{errorMessage ?? 'The wallet or ledger rejected this step.'}</p>
              </div>
            </div>

            {hasAnyTx ? (
              <div className="warning-box">
                <TriangleAlert size={18} aria-hidden="true" />
                <div>
                  <strong>Some steps are already on-chain.</strong>
                  <p>
                    Do not launch again from scratch with the same form without checking the
                    completed transactions first. Open the hashes below in the explorer.
                  </p>
                </div>
              </div>
            ) : (
              <p className="flow-note">
                Nothing was sent on-chain. You can fix the issue and try again from the form.
              </p>
            )}

            {hasAnyTx && (
              <ol className="flow-steps flow-steps-compact" aria-label="Completed transactions">
                {steps
                  .filter((step) => step.hash)
                  .map((step) => (
                    <li key={step.id} className="flow-step flow-step-done">
                      <span className="flow-step-marker" aria-hidden="true">
                        <Check size={14} />
                      </span>
                      <div className="flow-step-body">
                        <div className="flow-step-head">
                          <strong>{step.label}</strong>
                          <a
                            className="tx-link"
                            href={explorerTxUrl(network, step.hash ?? '')}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {shortHash(step.hash ?? '')}
                            <ExternalLink size={12} aria-hidden="true" />
                          </a>
                        </div>
                      </div>
                    </li>
                  ))}
              </ol>
            )}

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary btn-block" onClick={onClose}>
                Back to the form
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
