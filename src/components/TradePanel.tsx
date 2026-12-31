import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Loader2, TriangleAlert, Wallet } from 'lucide-react';
import { WalletModal } from './WalletModal';
import { useToast } from './Toast';
import { getNetwork, explorerTxUrl } from '../lib/networks';
import { apiGet, apiPost } from '../lib/api';
import { formatXrp } from '../lib/tokens';
import { useWallet } from '../lib/wallet';
import {
  DEFAULT_SLIPPAGE_PERCENT,
  DEV_TRADE_FEE_PERCENT,
  buyToken,
  devFeeApplies,
  devFeeDropsFor,
  xrpToDrops as xrpTextToDrops,
  quoteBuy,
  quoteSell,
  sellToken,
  xrpToDrops,
  type BuyResult,
  type PoolState,
  type SellResult,
} from '../lib/trade-engine';
import type { MarketToken, PortfolioResponse, Token } from '../lib/types';

const SLIPPAGE_OPTIONS = [1, 3, 5, 10];
const BUY_QUICK = ['1', '5', '10', '50'];
const SELL_QUICK = [25, 50, 100];

function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const digits = value >= 1000 ? 2 : value >= 1 ? 4 : 6;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function reportWebsiteTrade({
  token,
  traderAddress,
  side,
  txHash,
  feeTxHash,
  feeDrops,
}: {
  token: Token;
  traderAddress: string;
  side: 'buy' | 'sell';
  txHash: string;
  feeTxHash: string;
  feeDrops: string;
}) {
  // Best effort: the trade is already on the ledger. This only adds it to the owner's Earnings.
  void apiPost('/api/earnings', {
    network: token.network,
    issuer: token.issuer,
    side,
    traderAddress,
    txHash,
    feeTxHash,
    feeDrops,
  }).catch(() => undefined);
}

function poolFromMarket(market: MarketToken | null): PoolState | null {
  if (!market || market.poolXrpDrops === null || market.poolTokens === null || market.feeRate === null) {
    return null;
  }
  const xrpDrops = Number(market.poolXrpDrops);
  const tokenReserve = Number(market.poolTokens);
  if (!Number.isFinite(xrpDrops) || !Number.isFinite(tokenReserve) || xrpDrops <= 0 || tokenReserve <= 0) {
    return null;
  }
  return { xrpDrops, tokenReserve, feeRate: market.feeRate };
}

type TradeResult = { side: 'buy'; buy: BuyResult } | { side: 'sell'; sell: SellResult };

type Quote =
  | {
      kind: 'buy';
      feeXrp: number;
      tradeXrp: number;
      expectedTokens: number;
      minTokens: number;
      priceImpact: number;
    }
  | {
      kind: 'sell';
      sellTokens: number;
      expectedXrp: number;
      minXrp: number;
      priceImpact: number;
    };

export function TradePanel({
  token,
  market,
  onTraded,
}: {
  token: Token;
  market: MarketToken | null;
  onTraded?: () => void;
}) {
  const { connection, setNetwork, balanceXrp, balanceLoading, refreshAccount } = useWallet();
  const toast = useToast();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [amount, setAmount] = useState('');
  const [slippage, setSlippage] = useState(DEFAULT_SLIPPAGE_PERCENT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TradeResult | null>(null);
  const [walletOpen, setWalletOpen] = useState(false);
  const [holdings, setHoldings] = useState<number | null>(null);
  const [portfolioTick, setPortfolioTick] = useState(0);

  const pool = poolFromMarket(market);
  const connectedHere = connection && connection.network === token.network ? connection : null;

  useEffect(() => {
    let cancelled = false;
    if (!connection || connection.network !== token.network) {
      setHoldings(null);
      return undefined;
    }
    void (async () => {
      try {
        const portfolio = await apiGet<PortfolioResponse>(
          `/api/portfolio?network=${token.network}&address=${encodeURIComponent(connection.address)}`,
        );
        const holding = portfolio.holdings.find(
          (item) => item.issuer === token.issuer && item.currencyCode === token.currencyCode,
        );
        if (!cancelled) setHoldings(holding ? Number(holding.balance) : 0);
      } catch {
        if (!cancelled) setHoldings(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, token.network, token.issuer, token.currencyCode, portfolioTick]);

  const quote = useMemo<Quote | null>(() => {
    if (!pool) return null;
    if (side === 'buy') {
      const drops = xrpToDrops(amount);
      if (!drops || drops <= 0n) return null;
      const feeApplies = connection
        ? devFeeApplies(connection.address, token)
        : !(token.source === 'external' || token.owner === token.issuer);
      const feeDrops = feeApplies ? devFeeDropsFor(drops) : 0n;
      const tradeDrops = drops - feeDrops;
      if (tradeDrops <= 0n) return null;
      const q = quoteBuy(pool, Number(tradeDrops), slippage);
      return {
        kind: 'buy',
        feeXrp: Number(feeDrops) / 1_000_000,
        tradeXrp: Number(tradeDrops) / 1_000_000,
        expectedTokens: q.expectedTokens,
        minTokens: q.minTokens,
        priceImpact: q.priceImpact,
      };
    }
    const raw = amount.trim().toLowerCase();
    const sellAmount = raw === 'all' ? (holdings ?? 0) : Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(sellAmount) || sellAmount <= 0) return null;
    const q = quoteSell(pool, sellAmount, slippage);
    return {
      kind: 'sell',
      sellTokens: sellAmount,
      expectedXrp: q.expectedDrops / 1_000_000,
      minXrp: q.minDrops / 1_000_000,
      priceImpact: q.priceImpact,
    };
  }, [pool, side, amount, slippage, connection, token, holdings]);

  const switchSide = (next: 'buy' | 'sell') => {
    setSide(next);
    setAmount('');
    setError(null);
    setResult(null);
  };

  const setSellPercent = (percent: number) => {
    if (!holdings || holdings <= 0) return;
    setError(null);
    if (percent >= 100) {
      setAmount('all');
      return;
    }
    const part = holdings * (percent / 100);
    setAmount(part.toFixed(6).replace(/\.?0+$/, ''));
  };

  const handleSubmit = async () => {
    if (busy) return;
    setError(null);
    setResult(null);
    if (!connection) {
      setWalletOpen(true);
      return;
    }
    if (connection.network !== token.network) {
      setError(
        `Your wallet is on ${getNetwork(connection.network).label}. Switch to ${getNetwork(token.network).label} to trade this token.`,
      );
      return;
    }
    if (!pool) {
      setError('Trading is not available for this token yet. The XRP pool could not be read.');
      return;
    }
    const raw = amount.trim();
    if (!raw) {
      setError(side === 'buy' ? 'Enter an XRP amount.' : `Enter a $${token.ticker} amount.`);
      return;
    }
    setBusy(true);
    try {
      if (side === 'buy') {
        const res = await buyToken({
          network: token.network,
          wallet: connection.wallet,
          token,
          xrpAmount: raw,
          slippagePercent: slippage,
        });
        setResult({ side: 'buy', buy: res });
        if (res.devFeeTxHash) {
          reportWebsiteTrade({
            token,
            traderAddress: connection.address,
            side: 'buy',
            txHash: res.txHash,
            feeTxHash: res.devFeeTxHash,
            feeDrops: (xrpTextToDrops(res.devFeeXrp) ?? 0n).toString(),
          });
        }
        toast.success(`Bought ${formatTokens(res.tokensReceived)} $${token.ticker}.`);
      } else {
        const res = await sellToken({
          network: token.network,
          wallet: connection.wallet,
          token,
          amount: raw.toLowerCase() === 'all' ? 'all' : raw,
          slippagePercent: slippage,
        });
        setResult({ side: 'sell', sell: res });
        if (res.devFeeTxHash) {
          reportWebsiteTrade({
            token,
            traderAddress: connection.address,
            side: 'sell',
            txHash: res.txHash,
            feeTxHash: res.devFeeTxHash,
            feeDrops: (xrpTextToDrops(res.devFeeXrp) ?? 0n).toString(),
          });
        }
        toast.success(`Sold for ${formatXrp(res.xrpReceived)} XRP.`);
      }
      setAmount('');
      refreshAccount();
      setPortfolioTick((n) => n + 1);
      onTraded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The trade failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  let buttonLabel: string;
  if (busy) buttonLabel = 'Trading…';
  else if (!connection) buttonLabel = 'Connect wallet to trade';
  else if (connection.network !== token.network) buttonLabel = `Switch to ${getNetwork(token.network).label}`;
  else buttonLabel = side === 'buy' ? `Buy $${token.ticker}` : `Sell $${token.ticker}`;

  const buttonDisabled = busy || !amount.trim() || (connection !== null && connection.network !== token.network);

  const handleButton = () => {
    if (connection && connection.network !== token.network) {
      // Switching networks disconnects the wallet, so ask the user to reconnect there.
      setNetwork(token.network);
      return;
    }
    void handleSubmit();
  };

  return (
    <div className="trade-box">
      <div className="trade-tabs" role="tablist" aria-label="Buy or sell">
        <button
          type="button"
          role="tab"
          aria-selected={side === 'buy'}
          className={`trade-tab trade-tab-buy ${side === 'buy' ? 'active' : ''}`}
          onClick={() => switchSide('buy')}
          disabled={busy}
        >
          Buy
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={side === 'sell'}
          className={`trade-tab trade-tab-sell ${side === 'sell' ? 'active' : ''}`}
          onClick={() => switchSide('sell')}
          disabled={busy}
        >
          Sell
        </button>
      </div>

      {!pool && (
        <p className="trade-note">
          Pool data is not ready yet. Trading opens when the XRP pool for ${token.ticker} can be read.
        </p>
      )}

      <label className="field-label" htmlFor="trade-amount">
        {side === 'buy' ? 'You pay (XRP)' : `You sell ($${token.ticker})`}
      </label>
      <div className="trade-input-wrap">
        <input
          id="trade-amount"
          className="input input-mono"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(event) => {
            setAmount(event.target.value.replace(/[^\d.,a-zA-Z]/g, ''));
            setError(null);
            setResult(null);
          }}
          placeholder={side === 'buy' ? '0.00' : '0.00 or all'}
          disabled={busy}
        />
        <span className="trade-input-suffix">{side === 'buy' ? 'XRP' : `$${token.ticker}`}</span>
      </div>

      <div className="chip-row trade-quick">
        {side === 'buy'
          ? BUY_QUICK.map((value) => (
              <button
                key={value}
                type="button"
                className={`chip ${amount === value ? 'active' : ''}`}
                onClick={() => {
                  setAmount(value);
                  setError(null);
                  setResult(null);
                }}
                disabled={busy}
              >
                {value} XRP
              </button>
            ))
          : SELL_QUICK.map((percent) => (
              <button
                key={percent}
                type="button"
                className="chip"
                onClick={() => setSellPercent(percent)}
                disabled={busy || !holdings}
              >
                {percent === 100 ? 'All' : `${percent}%`}
              </button>
            ))}
      </div>

      {side === 'sell' && connectedHere && (
        <p className="trade-note">
          You hold {holdings === null ? '…' : `${formatTokens(holdings)} $${token.ticker}`}.
        </p>
      )}

      {pool && quote && quote.kind === 'buy' && (
        <dl className="trade-quote">
          <div>
            <dt>Dev fee ({DEV_TRADE_FEE_PERCENT}%)</dt>
            <dd>{formatXrp(quote.feeXrp)} XRP</dd>
          </div>
          <div>
            <dt>Trade amount</dt>
            <dd>{formatXrp(quote.tradeXrp)} XRP</dd>
          </div>
          <div>
            <dt>Price impact</dt>
            <dd>{(quote.priceImpact * 100).toFixed(2)}%</dd>
          </div>
          <div className="trade-quote-total">
            <dt>You receive at least</dt>
            <dd>
              {formatTokens(quote.minTokens)} ${token.ticker}
            </dd>
          </div>
          <div className="trade-quote-muted">
            <dt>Expected</dt>
            <dd>{formatTokens(quote.expectedTokens)} ${token.ticker}</dd>
          </div>
        </dl>
      )}

      {pool && quote && quote.kind === 'sell' && (
        <dl className="trade-quote">
          <div>
            <dt>Price impact</dt>
            <dd>{(quote.priceImpact * 100).toFixed(2)}%</dd>
          </div>
          <div>
            <dt>Expected</dt>
            <dd>{formatXrp(quote.expectedXrp)} XRP</dd>
          </div>
          <div className="trade-quote-total">
            <dt>You receive at least</dt>
            <dd>{formatXrp(quote.minXrp)} XRP</dd>
          </div>
          <div className="trade-quote-muted">
            <dt>Dev fee ({DEV_TRADE_FEE_PERCENT}%)</dt>
            <dd>Paid from the XRP you get</dd>
          </div>
        </dl>
      )}

      <div className="trade-slippage">
        <span>Slippage</span>
        <div className="chip-row">
          {SLIPPAGE_OPTIONS.map((value) => (
            <button
              key={value}
              type="button"
              className={`chip ${slippage === value ? 'active' : ''}`}
              onClick={() => setSlippage(value)}
              disabled={busy}
            >
              {value}%
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="inline-error" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div className="trade-success" role="status">
          {result.side === 'buy' ? (
            <p>
              Bought {formatTokens(result.buy.tokensReceived)} ${token.ticker} for{' '}
              {formatXrp(result.buy.xrpSpent)} XRP.
            </p>
          ) : (
            <p>
              Sold {formatTokens(result.sell.soldTokens)} ${token.ticker} for{' '}
              {formatXrp(result.sell.xrpReceived)} XRP.
            </p>
          )}
          <a href={explorerTxUrl(token.network, result.side === 'buy' ? result.buy.txHash : result.sell.txHash)} target="_blank" rel="noreferrer">
            View transaction
            <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        </div>
      )}

      <button
        type="button"
        className={`btn btn-block ${side === 'buy' ? 'btn-primary' : 'trade-sell-btn'}`}
        onClick={handleButton}
        disabled={buttonDisabled}
      >
        {busy ? (
          <Loader2 size={16} className="spin" aria-hidden="true" />
        ) : !connection ? (
          <Wallet size={16} aria-hidden="true" />
        ) : null}
        {buttonLabel}
      </button>

      {connection && connection.network === token.network && (
        <p className="trade-note trade-wallet-line">
          Wallet balance: {balanceLoading ? '…' : balanceXrp !== null ? `${formatXrp(balanceXrp)} XRP` : 'unavailable'}
        </p>
      )}
      {!connection && (
        <p className="trade-note">
          Import a seed phrase, family seed or private key, or make a new wallet. Keys stay in this tab.
        </p>
      )}
      <p className="trade-note">
        Trades go straight to the XRP Ledger from your wallet. Ember never holds your keys.
      </p>

      <WalletModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </div>
  );
}
