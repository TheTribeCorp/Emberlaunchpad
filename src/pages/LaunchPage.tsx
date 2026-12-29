import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Flame,
  ImagePlus,
  KeyRound,
  Loader2,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import {
  LaunchFlowModal,
  type FlowPhase,
  type FlowStep,
  type LaunchSummary,
} from '../components/LaunchFlowModal';
import { TokenMark } from '../components/TokenMark';
import { useToast } from '../components/Toast';
import { useWallet } from '../lib/wallet';
import { getNetwork } from '../lib/networks';
import { apiGet, apiPost } from '../lib/api';
import { signInWithWallet, uploadLogo } from '../lib/auth';
import { buildMeta, type MetaField } from '../lib/meta';
import { prepareLogo } from '../lib/image';
import {
  LAUNCH_FEE_PERCENT,
  MAX_SUPPLY,
  TIERS,
  dropsToXrp,
  formatPrice,
  formatTokenAmount,
  formatXrp,
  isValidLiquidity,
  normalizeSupply,
  parseXrpToDrops,
  splitSupply,
  tierFor,
  validateSupply,
  validateTicker,
  estimateXrpNeeded,
  formatPercent,
} from '../lib/tokens';
import {
  DEFAULT_TRADING_FEE,
  LaunchError,
  buildLaunchSteps,
  executeLaunch,
  type LaunchResult,
} from '../lib/launch-engine';
import type {
  NetworkKey,
  RegisterLaunchInput,
  Token,
  TokenMetaInput,
  WalletConnection,
} from '../lib/types';

type FieldKey = MetaField | 'ticker' | 'supply' | 'liquidity' | 'wallet';
type FormErrors = Partial<Record<FieldKey, string>>;

const FIELD_IDS: Record<FieldKey, string> = {
  name: 'token-name',
  ticker: 'token-ticker',
  description: 'token-description',
  website: 'token-website',
  twitter: 'token-twitter',
  telegram: 'token-telegram',
  logoUrl: 'logo-input',
  supply: 'token-supply',
  liquidity: 'token-liquidity',
  wallet: 'wallet-section',
};

const SUPPLY_PRESETS = [
  { label: '100M', value: '100000000' },
  { label: '1B', value: '1000000000' },
  { label: '10B', value: '10000000000' },
  { label: '100B', value: '100000000000' },
];

const LIQUIDITY_PRESETS = ['10', '50', '100', '500'];

interface LaunchSnapshot {
  connection: WalletConnection;
  network: NetworkKey;
  ticker: string;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  metaBase: Omit<TokenMetaInput, 'logoUrl'>;
  logoDataUrl: string | null;
  feeAddress: string;
  summary: LaunchSummary;
}

export function LaunchPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const wallet = useWallet();
  const {
    network,
    connection,
    balanceXrp,
    balanceLoading,
    accountExists,
    ownerCount,
    reserves,
    disconnect,
    refreshAccount,
  } = wallet;
  const netInfo = getNetwork(network);

  /* ---------- Form state ---------- */
  const [name, setName] = useState('');
  const [ticker, setTicker] = useState('');
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [twitter, setTwitter] = useState('');
  const [telegram, setTelegram] = useState('');
  const [supply, setSupply] = useState('1000000000');
  const [liquidity, setLiquidity] = useState('10');
  const [devPercent, setDevPercent] = useState(0);
  const [logoDataUrl, setLogoDataUrl] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletModalView, setWalletModalView] = useState<'choose' | 'import'>('choose');

  /* ---------- Launch flow state ---------- */
  const [flowOpen, setFlowOpen] = useState(false);
  const [flowPhase, setFlowPhase] = useState<FlowPhase>('confirm');
  const [flowSteps, setFlowSteps] = useState<FlowStep[]>([]);
  const [flowSummary, setFlowSummary] = useState<LaunchSummary | null>(null);
  const [flowError, setFlowError] = useState<string | null>(null);
  const [failedStepId, setFailedStepId] = useState<string | null>(null);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [launchResult, setLaunchResult] = useState<LaunchResult | null>(null);
  const [launchedToken, setLaunchedToken] = useState<Token | null>(null);
  const [launching, setLaunching] = useState(false);
  const [feeInfo, setFeeInfo] = useState<{
    percent: number;
    feeAddress: string;
    custody: boolean;
    launchDomain?: string | null;
  } | null>(null);
  const [feeError, setFeeError] = useState<string | null>(null);
  const snapshotRef = useRef<LaunchSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;
    setFeeInfo(null);
    setFeeError(null);
    void (async () => {
      try {
        const info = await apiGet<{
          percent: number;
          feeAddress: string;
          custody: boolean;
          launchDomain?: string | null;
        }>(`/api/fees?network=${network}`);
        if (!cancelled) setFeeInfo(info);
      } catch (err) {
        if (!cancelled) {
          setFeeError(err instanceof Error ? err.message : 'Could not load the launch fee.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network]);

  const clearError = (key: FieldKey) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  /* ---------- Derived values ---------- */
  const supplyProblem = validateSupply(supply);
  const normalizedSupply = normalizeSupply(supply);
  const supplyValid = !supplyProblem && normalizedSupply !== '0';

  const liquidityValid = isValidLiquidity(liquidity);
  const liquidityNumber = Number(liquidity);
  const tier = liquidityValid ? tierFor(liquidityNumber) : null;
  const maxDev = tier?.maxDev ?? 0;
  const effectiveDev = Math.max(0, Math.min(devPercent, maxDev));

  const split = useMemo(
    () => (supplyValid ? splitSupply(normalizedSupply, effectiveDev) : { dev: 0n, pool: 0n }),
    [supplyValid, normalizedSupply, effectiveDev],
  );

  const liquidityDrops = parseXrpToDrops(liquidity) ?? 0n;
  const initialPrice =
    liquidityValid && split.pool > 0n ? Number(liquidityDrops) / 1e6 / Number(split.pool) : 0;
  const startingFdv = initialPrice * (supplyValid ? Number(normalizedSupply) : 0);

  const baseDrops = BigInt(reserves.baseDrops);
  const incDrops = BigInt(reserves.incDrops);
  const estimate = useMemo(
    () =>
      estimateXrpNeeded({
        liquidityXrp: liquidityValid ? liquidity.trim() : '0',
        devPercent: effectiveDev,
        baseDrops,
        incDrops,
      }),
    [liquidityValid, liquidity, effectiveDev, baseDrops, incDrops],
  );

  const balanceDrops = balanceXrp !== null ? parseXrpToDrops(balanceXrp) : null;
  const ownReserveDrops = baseDrops + BigInt(Math.max(0, ownerCount)) * incDrops;
  const availableDrops =
    connection && balanceDrops !== null && accountExists ? balanceDrops - ownReserveDrops : null;
  const shortfallDrops = availableDrops !== null ? estimate.totalDrops - availableDrops : null;
  const enoughXrp = shortfallDrops !== null && shortfallDrops <= 0n;
  const feeCount = 3 + (effectiveDev > 0 ? 1 : 0);

  const tickerProblem = ticker.trim() ? validateTicker(ticker) : null;

  const currentSummary: LaunchSummary = {
    network,
    name: name.trim() || 'Your token',
    ticker: ticker.trim().toUpperCase() || 'TOKEN',
    supply: supplyValid ? normalizedSupply : '0',
    liquidityXrp: liquidityValid ? liquidity.trim() : '0',
    devPercent: effectiveDev,
    devTokens: split.dev.toString(),
    poolTokens: split.pool.toString(),
    initialPrice,
    startingFdv,
    totalNeededDrops: estimate.totalDrops.toString(),
    launchFeeDrops: estimate.launchFeeDrops.toString(),
    feePercent: LAUNCH_FEE_PERCENT,
    lockedReserveDrops: estimate.lockedReserveDrops.toString(),
    devTrustDrops: estimate.devTrustDrops.toString(),
    feeBufferDrops: estimate.feeBufferDrops.toString(),
    reservesLive: reserves.live,
  };

  const blocker: string | null = !name.trim()
    ? 'Add a token name.'
    : tickerProblem
      ? tickerProblem
      : supplyProblem
        ? supplyProblem
        : !liquidityValid
          ? 'Set at least 10 XRP of pool liquidity.'
          : logoBusy
            ? 'Wait for the logo to finish processing.'
            : !feeInfo
              ? (feeError ?? 'Loading the launch fee…')
            : !connection
              ? null
              : balanceLoading
                ? 'Checking your wallet balance…'
                : accountExists === false && balanceXrp !== null
                  ? `Fund this wallet on ${netInfo.label} first.`
                  : shortfallDrops !== null && shortfallDrops > 0n
                    ? `Add ${formatXrp(Number(shortfallDrops) / 1_000_000)} XRP to cover this launch.`
                    : null;

  const devPresets = Array.from(
    new Set(maxDev > 0 ? [0, Math.round(maxDev / 2), maxDev] : [0]),
  );

  /* ---------- Handlers ---------- */

  const onLiquidityChange = (value: string) => {
    const clean = value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
    setLiquidity(clean);
    clearError('liquidity');
    const nextDrops = parseXrpToDrops(clean);
    const nextMax =
      nextDrops !== null && nextDrops >= 10_000_000n ? tierFor(dropsToXrp(nextDrops))?.maxDev ?? 0 : 0;
    if (devPercent > nextMax) setDevPercent(nextMax);
  };

  const onSupplyChange = (value: string) => {
    setSupply(value.replace(/[^0-9, _]/g, '').slice(0, 24));
    clearError('supply');
  };

  const onPickLogo = async (file: File | null | undefined) => {
    if (!file) return;
    clearError('logoUrl');
    setLogoBusy(true);
    try {
      const dataUrl = await prepareLogo(file);
      setLogoDataUrl(dataUrl);
      toast.success('Logo ready.');
    } catch (error) {
      setErrors((prev) => ({
        ...prev,
        logoUrl: error instanceof Error ? error.message : 'Could not process that image.',
      }));
    } finally {
      setLogoBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const onDropLogo = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void onPickLogo(file);
  };

  const validateForm = ():
    | { ok: true; meta: TokenMetaInput }
    | { ok: false; message: string } => {
    const nextErrors: FormErrors = {};
    const metaResult = buildMeta({
      name,
      description,
      logoUrl: logoDataUrl ? 'data:image/webp;base64,ready' : null,
      website,
      twitter,
      telegram,
    });
    Object.assign(nextErrors, metaResult.errors);

    const nextTickerProblem = validateTicker(ticker);
    if (nextTickerProblem) nextErrors.ticker = nextTickerProblem;
    const nextSupplyProblem = validateSupply(supply);
    if (nextSupplyProblem) nextErrors.supply = nextSupplyProblem;
    if (!isValidLiquidity(liquidity)) {
      nextErrors.liquidity = 'Enter at least 10 XRP of liquidity, with up to 6 decimals.';
    } else if (parseXrpToDrops(liquidity)! > BigInt(1_000_000_000) * 1_000_000n) {
      nextErrors.liquidity = 'Liquidity can be up to 1,000,000,000 XRP.';
    }

    setErrors(nextErrors);
    const keys = Object.keys(nextErrors) as FieldKey[];
    if (keys.length || !metaResult.meta) {
      const first = keys[0];
      if (first) {
        const element = document.getElementById(FIELD_IDS[first]);
        element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        (element as HTMLElement | null)?.focus({ preventScroll: true });
      }
      return { ok: false, message: (first && nextErrors[first]) || 'Check the form and try again.' };
    }
    return { ok: true, meta: metaResult.meta };
  };

  const persistLaunch = async (snapshot: LaunchSnapshot, result: LaunchResult) => {
    setRegistryError(null);
    try {
      const session = await signInWithWallet({
        connection: snapshot.connection,
        network: snapshot.network,
        purpose: 'launch',
        origin: window.location.origin,
      });

      let logoUrl: string | null = null;
      if (snapshot.logoDataUrl) {
        logoUrl = await uploadLogo(snapshot.logoDataUrl, session.token);
      }

      const payload: RegisterLaunchInput = {
        network: snapshot.network,
        owner: snapshot.connection.address,
        issuer: result.issuer,
        pool: result.pool,
        ticker: snapshot.ticker,
        supply: snapshot.supply,
        liquidityXrp: snapshot.liquidityXrp,
        devPercent: snapshot.devPercent,
        tradingFee: DEFAULT_TRADING_FEE,
        txs: result.txs,
        ammCreateHash: result.ammCreateHash,
        ...snapshot.metaBase,
        logoUrl,
      };

      const response = await apiPost<{ token: Token }>('/api/tokens', payload, session.token);
      setLaunchedToken(response.token);
      setFlowPhase('success');
      setLaunching(false);
      toast.success(`$${snapshot.ticker} is live and listed.`);
    } catch (error) {
      setRegistryError(
        error instanceof Error ? error.message : 'Could not save the registry entry.',
      );
      setFlowPhase('onchain');
      setLaunching(false);
    }
  };

  const runLaunch = async (snapshot: LaunchSnapshot) => {
    setLaunching(true);
    try {
      const owner = {
        kind: 'local' as const,
        address: snapshot.connection.address,
        network: snapshot.network,
        wallet: snapshot.connection.wallet,
      };

      const result = await executeLaunch(
        {
          network: snapshot.network,
          owner,
          ticker: snapshot.ticker,
          supply: snapshot.supply,
          liquidityXrp: snapshot.liquidityXrp,
          devPercent: snapshot.devPercent,
          tradingFee: DEFAULT_TRADING_FEE,
          feeAddress: snapshot.feeAddress,
          domain: feeInfo?.launchDomain ?? undefined,
        },
        (event) => {
          setFlowSteps((prev) =>
            prev.map((step) =>
              step.id === event.id
                ? {
                    ...step,
                    status:
                      event.status === 'active'
                        ? 'active'
                        : event.status === 'done'
                          ? 'done'
                          : event.status === 'error'
                            ? 'error'
                            : step.status,
                    hash: event.hash ?? step.hash,
                    error: event.error,
                  }
                : step,
            ),
          );
        },
      );

      setLaunchResult(result);
      refreshAccount();
      setFlowPhase('registering');
      await persistLaunch(snapshot, result);
    } catch (error) {
      if (error instanceof LaunchError) {
        setFlowError(error.message);
        setFailedStepId(error.stepId);
      } else {
        setFlowError(error instanceof Error ? error.message : 'The launch could not finish.');
        setFailedStepId(null);
      }
      setFlowPhase('error');
      setLaunching(false);
    }
  };

  const handleLaunchClick = () => {
    if (!connection) {
      setWalletModalView('choose');
      setWalletModalOpen(true);
      return;
    }
    const validation = validateForm();
    if (!validation.ok) {
      toast.error(validation.message);
      return;
    }

    if (!feeInfo) {
      toast.error(feeError ?? 'The launch fee is not ready yet. Try again in a moment.');
      return;
    }

    const cleanTicker = ticker.trim().toUpperCase();
    const cleanSupply = normalizeSupply(supply);
    const cleanLiquidity = liquidity.trim();
    const steps: FlowStep[] = buildLaunchSteps({
      ticker: cleanTicker,
      supply: cleanSupply,
      liquidityXrp: cleanLiquidity,
      devPercent: effectiveDev,
      tradingFee: DEFAULT_TRADING_FEE,
      domain: feeInfo?.launchDomain ?? undefined,
    }).map((step) => ({ ...step, status: 'pending' as const }));

    const summary: LaunchSummary = {
      ...currentSummary,
      name: validation.meta.name,
      ticker: cleanTicker,
      supply: cleanSupply,
      liquidityXrp: cleanLiquidity,
      devPercent: effectiveDev,
    };

    snapshotRef.current = {
      connection,
      network,
      ticker: cleanTicker,
      supply: cleanSupply,
      liquidityXrp: cleanLiquidity,
      devPercent: effectiveDev,
      metaBase: {
        name: validation.meta.name,
        description: validation.meta.description,
        website: validation.meta.website,
        twitter: validation.meta.twitter,
        telegram: validation.meta.telegram,
      },
      logoDataUrl,
      feeAddress: feeInfo.feeAddress,
      summary,
    };

    setFlowSteps(steps);
    setFlowSummary(summary);
    setFlowError(null);
    setFailedStepId(null);
    setRegistryError(null);
    setLaunchResult(null);
    setLaunchedToken(null);
    setFlowPhase('confirm');
    setFlowOpen(true);
  };

  const closeFlow = () => {
    if (flowPhase === 'running' || flowPhase === 'registering') return;
    setFlowOpen(false);
    setLaunching(false);
  };

  const resetForm = () => {
    setName('');
    setTicker('');
    setDescription('');
    setWebsite('');
    setTwitter('');
    setTelegram('');
    setSupply('1000000000');
    setLiquidity('10');
    setDevPercent(0);
    setLogoDataUrl(null);
    setErrors({});
    snapshotRef.current = null;
  };

  const viewLaunchedToken = () => {
    setFlowOpen(false);
    setLaunching(false);
    const token = launchedToken;
    snapshotRef.current = null;
    if (token) navigate(`/token/${token.network}/${token.issuer}`);
  };

  const launchAnother = () => {
    setFlowOpen(false);
    setLaunching(false);
    resetForm();
  };

  const logoPreview = logoDataUrl;
  const sliderStyle = {
    '--fill': `${maxDev > 0 ? (effectiveDev / maxDev) * 100 : 0}%`,
  } as CSSProperties;

  const launchButtonLabel = !connection
    ? 'Connect wallet to launch'
    : `Launch $${ticker.trim().toUpperCase() || 'TOKEN'}`;
  const launchDisabled = Boolean(blocker) || launching;

  return (
    <div className="launch-page">
      <section className="page-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Launchpad</span>
          <h1>
            Launch your token on <em>XRPL.</em>
          </h1>
          <p>
            Set the name, supply and starting liquidity. Ember issues the token, opens the XRP
            pool, charges a {LAUNCH_FEE_PERCENT}% launch fee on the pool liquidity, and blackholes
            the issuer and LP keys in one guided flow.
          </p>
        </div>
      </section>

      <div className="container launch-layout">
        <div className="launch-form">
          <div className="launch-mode-picker" aria-label="Launch type">
            <div className="mode-card active" aria-current="true">
              <span className="mode-card-kicker">Option 1</span>
              <strong>Instant launch</strong>
              <span>You add the XRP liquidity. The token and AMM pool go live at once.</span>
            </div>
            <Link to="/presale" className="mode-card">
              <span className="mode-card-kicker">Option 2</span>
              <strong>Presale (resale)</strong>
              <span>
                Raise XRP from contributors into escrow. Goes live 1 hour after the presale ends.
              </span>
            </Link>
          </div>

          {/* 01 — Identity */}
          <section className="form-card">
            <div className="form-card-head">
              <span className="step-index">01</span>
              <div>
                <h2>Token identity</h2>
                <p>What people see on the explore page and your token page.</p>
              </div>
            </div>

            <div className="field-grid field-grid-2">
              <div className="field">
                <label className="field-label" htmlFor="token-name">
                  Token name <span className="req">*</span>
                </label>
                <input
                  id="token-name"
                  className={`input ${errors.name ? 'input-error' : ''}`}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value.slice(0, 40));
                    clearError('name');
                  }}
                  placeholder="e.g. Ember Spark"
                  maxLength={40}
                  autoComplete="off"
                />
                {errors.name ? (
                  <p className="field-error">{errors.name}</p>
                ) : (
                  <p className="field-hint">{name.length}/40</p>
                )}
              </div>

              <div className="field">
                <label className="field-label" htmlFor="token-ticker">
                  Ticker <span className="req">*</span>
                </label>
                <div className={`input-prefix-wrap ${errors.ticker || tickerProblem ? 'input-error' : ''}`}>
                  <span className="input-prefix">$</span>
                  <input
                    id="token-ticker"
                    className="input input-prefixed"
                    value={ticker}
                    onChange={(event) => {
                      setTicker(event.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20));
                      clearError('ticker');
                    }}
                    placeholder="SPARK"
                    maxLength={20}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                  />
                </div>
                {errors.ticker || tickerProblem ? (
                  <p className="field-error">{errors.ticker || tickerProblem}</p>
                ) : (
                  <p className="field-hint">3–20 letters or numbers. Fixed on-chain after launch.</p>
                )}
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="token-description">
                Description
              </label>
              <textarea
                id="token-description"
                className={`input textarea ${errors.description ? 'input-error' : ''}`}
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value.slice(0, 280));
                  clearError('description');
                }}
                placeholder="Tell buyers what your token is for."
                rows={3}
                maxLength={280}
              />
              <div className="field-foot">
                {errors.description ? (
                  <p className="field-error">{errors.description}</p>
                ) : (
                  <p className="field-hint">Plain text. You can edit this later.</p>
                )}
                <span className="char-count">{description.length}/280</span>
              </div>
            </div>

            <div className="field">
              <span className="field-label">Logo</span>
              <div className="logo-row">
                <div
                  className={`logo-drop ${dragOver ? 'drag-over' : ''} ${errors.logoUrl ? 'has-error' : ''}`}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={onDropLogo}
                  onClick={() => !logoBusy && fileInputRef.current?.click()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      if (!logoBusy) fileInputRef.current?.click();
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label="Upload token logo"
                >
                  {logoPreview ? (
                    <img src={logoPreview} alt="Logo preview" className="logo-preview" />
                  ) : (
                    <span className="logo-placeholder">
                      <ImagePlus size={20} aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div className="logo-copy">
                  {logoPreview ? (
                    <>
                      <strong>Logo ready</strong>
                      <p>Square crop, resized to 512 × 512. You can change it later.</p>
                      <div className="logo-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={logoBusy}
                        >
                          {logoBusy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <ImagePlus size={14} aria-hidden="true" />}
                          Replace
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-ghost btn-sm"
                          onClick={() => {
                            setLogoDataUrl(null);
                            clearError('logoUrl');
                          }}
                          disabled={logoBusy}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          Remove
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <strong>Add a logo</strong>
                      <p>
                        Drop a PNG, JPG, WEBP or GIF here, or click to choose. Up to 8 MB. Ember
                        crops it square and resizes it for you.
                      </p>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={logoBusy}
                      >
                        {logoBusy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <ImagePlus size={14} aria-hidden="true" />}
                        {logoBusy ? 'Processing…' : 'Choose image'}
                      </button>
                    </>
                  )}
                  <p className="field-hint">No logo? Ember makes a simple colored mark from your ticker.</p>
                </div>
              </div>
              <input
                ref={fileInputRef}
                id="logo-input"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="sr-only"
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  void onPickLogo(event.target.files?.[0]);
                }}
              />
              {errors.logoUrl && <p className="field-error">{errors.logoUrl}</p>}
            </div>

            <div className="field-grid field-grid-3">
              <div className="field">
                <label className="field-label" htmlFor="token-website">
                  Website
                </label>
                <input
                  id="token-website"
                  className={`input ${errors.website ? 'input-error' : ''}`}
                  value={website}
                  onChange={(event) => {
                    setWebsite(event.target.value.slice(0, 200));
                    clearError('website');
                  }}
                  placeholder="yourproject.com"
                  inputMode="url"
                  autoComplete="off"
                />
                {errors.website && <p className="field-error">{errors.website}</p>}
              </div>
              <div className="field">
                <label className="field-label" htmlFor="token-twitter">
                  X / Twitter
                </label>
                <input
                  id="token-twitter"
                  className={`input ${errors.twitter ? 'input-error' : ''}`}
                  value={twitter}
                  onChange={(event) => {
                    setTwitter(event.target.value.slice(0, 200));
                    clearError('twitter');
                  }}
                  placeholder="@yourproject"
                  autoComplete="off"
                />
                {errors.twitter && <p className="field-error">{errors.twitter}</p>}
              </div>
              <div className="field">
                <label className="field-label" htmlFor="token-telegram">
                  Telegram
                </label>
                <input
                  id="token-telegram"
                  className={`input ${errors.telegram ? 'input-error' : ''}`}
                  value={telegram}
                  onChange={(event) => {
                    setTelegram(event.target.value.slice(0, 200));
                    clearError('telegram');
                  }}
                  placeholder="@yourgroup"
                  autoComplete="off"
                />
                {errors.telegram && <p className="field-error">{errors.telegram}</p>}
              </div>
            </div>
            <p className="field-hint field-hint-row">Links are optional. You can add or change them after launch.</p>
          </section>

          {/* 02 — Supply & liquidity */}
          <section className="form-card">
            <div className="form-card-head">
              <span className="step-index">02</span>
              <div>
                <h2>Supply &amp; liquidity</h2>
                <p>Liquidity sets your tier. The pool always gets at least 10% of supply.</p>
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="token-supply">
                Total supply <span className="req">*</span>
              </label>
              <div className="input-suffix-wrap">
                <input
                  id="token-supply"
                  className={`input input-mono input-suffixed ${errors.supply || (supplyProblem && supply.length > 0) ? 'input-error' : ''}`}
                  value={supply}
                  onChange={(event) => onSupplyChange(event.target.value)}
                  placeholder="1000000000"
                  inputMode="numeric"
                  autoComplete="off"
                />
                <span className="input-suffix">tokens</span>
              </div>
              <div className="chip-row" aria-label="Supply presets">
                {SUPPLY_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    className={`chip ${normalizedSupply === preset.value ? 'active' : ''}`}
                    onClick={() => {
                      setSupply(preset.value);
                      clearError('supply');
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {errors.supply || (supplyProblem && supply.length > 0) ? (
                <p className="field-error">{errors.supply || supplyProblem}</p>
              ) : (
                <p className="field-hint">
                  Whole tokens, max {formatTokenAmount(MAX_SUPPLY.toString())}. Fixed at launch.
                </p>
              )}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="token-liquidity">
                Pool liquidity <span className="req">*</span>
              </label>
              <div className="input-suffix-wrap">
                <input
                  id="token-liquidity"
                  className={`input input-mono input-suffixed ${errors.liquidity || (liquidity.length > 0 && !liquidityValid) ? 'input-error' : ''}`}
                  value={liquidity}
                  onChange={(event) => onLiquidityChange(event.target.value)}
                  placeholder="10"
                  inputMode="decimal"
                  autoComplete="off"
                />
                <span className="input-suffix">XRP</span>
              </div>
              <div className="chip-row" aria-label="Liquidity presets">
                {LIQUIDITY_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`chip ${liquidity.trim() === preset ? 'active' : ''}`}
                    onClick={() => onLiquidityChange(preset)}
                  >
                    {preset} XRP
                  </button>
                ))}
              </div>
              {errors.liquidity || (liquidity.length > 0 && !liquidityValid) ? (
                <p className="field-error">
                  {errors.liquidity || 'Enter 10 XRP or more, with up to 6 decimals.'}
                </p>
              ) : (
                <p className="field-hint">
                  Goes into the XRP / token AMM pool. Minimum 10 XRP. A {LAUNCH_FEE_PERCENT}% launch
                  fee is paid on top.
                </p>
              )}
              {liquidityValid && feeInfo && (
                <div className="launch-fee-note">
                  <span>
                    Launch fee ({LAUNCH_FEE_PERCENT}% of LP)
                    <strong>{formatXrp(Number(estimate.launchFeeDrops) / 1_000_000)} XRP</strong>
                  </span>
                  <span>
                    Pool + fee
                    <strong>
                      {formatXrp(Number(estimate.liquidityDrops + estimate.launchFeeDrops) / 1_000_000)} XRP
                    </strong>
                  </span>
                </div>
              )}
            </div>

            <div className="tier-strip" aria-live="polite">
              <div className="tier-strip-main">
                <span className="tier-strip-dot" aria-hidden="true" />
                {tier ? (
                  <>
                    <strong>{tier.name} tier</strong>
                    <span>
                      {formatXrp(liquidity)} XRP liquidity · claim up to <b>{tier.maxDev}%</b>
                    </span>
                  </>
                ) : (
                  <span>Add at least 10 XRP of liquidity to unlock a tier.</span>
                )}
              </div>
              <div className="tier-strip-steps" aria-hidden="true">
                {TIERS.map((item) => (
                  <span key={item.id} className={tier?.id === item.id ? 'active' : ''}>
                    {item.name} {item.maxDev}%
                  </span>
                ))}
              </div>
            </div>

            <div className="field dev-field">
              <div className="dev-head">
                <label className="field-label" htmlFor="dev-slider">
                  Your dev claim
                </label>
                <div className="dev-value">
                  <strong>{effectiveDev}%</strong>
                  <span>{formatTokenAmount(split.dev.toString())} {ticker.trim().toUpperCase() || 'TOKEN'}</span>
                </div>
              </div>
              <input
                id="dev-slider"
                className="range"
                style={sliderStyle}
                type="range"
                min={0}
                max={maxDev || 1}
                step={1}
                value={effectiveDev}
                disabled={!tier}
                onChange={(event) => setDevPercent(Number(event.target.value))}
                aria-valuetext={`${effectiveDev}% dev claim`}
              />
              <div className="range-labels">
                <span>0%</span>
                <span>{maxDev ? `Max ${maxDev}% at this tier` : 'Locked below 10 XRP'}</span>
              </div>
              <div className="chip-row" aria-label="Dev claim presets">
                {devPresets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`chip ${effectiveDev === preset ? 'active' : ''}`}
                    disabled={!tier}
                    onClick={() => setDevPercent(preset)}
                  >
                    {preset === 0 ? 'No dev claim' : preset === maxDev ? `Max · ${preset}%` : `${preset}%`}
                  </button>
                ))}
              </div>
              <div className="split-preview">
                <div className="split-bar" aria-hidden="true">
                  <span
                    className="split-bar-dev"
                    style={{ width: `${supplyValid ? effectiveDev : 0}%` }}
                  />
                  <span
                    className="split-bar-pool"
                    style={{ width: `${supplyValid ? 100 - effectiveDev : 100}%` }}
                  />
                </div>
                <div className="split-legend">
                  <span>
                    <i className="legend-dot legend-dev" aria-hidden="true" />
                    You get <strong>{formatTokenAmount(split.dev.toString())}</strong> ({effectiveDev}%)
                  </span>
                  <span>
                    <i className="legend-dot legend-pool" aria-hidden="true" />
                    Pool gets <strong>{formatTokenAmount(split.pool.toString())}</strong> ({100 - effectiveDev}%)
                  </span>
                </div>
              </div>
              <p className="field-hint">
                {tier
                  ? effectiveDev > 0
                    ? 'Dev tokens are sent to your wallet before the issuer keys are burned. The pool keeps the rest.'
                    : 'You are launching with no dev claim. All supply goes into the AMM pool.'
                  : 'Your claim cap follows the tier table above. You can always claim less, including 0%.'}
              </p>
            </div>
          </section>

          {/* 03 — Wallet */}
          <section className="form-card" id="wallet-section">
            <div className="form-card-head">
              <span className="step-index">03</span>
              <div>
                <h2>Launch wallet</h2>
                <p>This wallet funds the launch, receives any dev tokens, and owns the token page.</p>
              </div>
            </div>

            {!connection ? (
              <>
                <div className="connect-grid">
                  <button
                    type="button"
                    className="connect-tile"
                    onClick={() => {
                      setWalletModalView('choose');
                      setWalletModalOpen(true);
                    }}
                  >
                    <span className="connect-tile-icon">
                      <Wallet size={20} aria-hidden="true" />
                    </span>
                    <span className="connect-tile-copy">
                      <strong>Connect a wallet</strong>
                      <span>Import a seed phrase or private key</span>
                    </span>
                    <ChevronRight size={17} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="connect-tile"
                    onClick={() => {
                      setWalletModalView('import');
                      setWalletModalOpen(true);
                    }}
                  >
                    <span className="connect-tile-icon">
                      <KeyRound size={20} aria-hidden="true" />
                    </span>
                    <span className="connect-tile-copy">
                      <strong>Import wallet</strong>
                      <span>Seed phrase, family seed or private key</span>
                    </span>
                    <ChevronRight size={17} aria-hidden="true" />
                  </button>
                </div>
                <p className="field-hint">
                  Imported keys stay in this tab only. Ember never sends them to the server. For
                  best safety, use a dedicated launch wallet.
                </p>
              </>
            ) : (
              <div className="wallet-card">
                <div className="wallet-card-top">
                  <span className="wallet-card-icon">
                    <KeyRound size={20} aria-hidden="true" />
                  </span>
                  <div className="wallet-card-id">
                    <strong>
                      {`Imported ${connection.source}`}
                    </strong>
                    <code>{connection.address}</code>
                  </div>
                  <button type="button" className="btn btn-danger-ghost btn-sm" onClick={() => void disconnect()}>
                    Disconnect
                  </button>
                </div>

                <div className="wallet-card-stats">
                  <div>
                    <span>Network</span>
                    <strong>{netInfo.label}</strong>
                  </div>
                  <div>
                    <span>Balance</span>
                    <strong>
                      {balanceLoading ? 'Loading…' : balanceXrp !== null ? `${formatXrp(balanceXrp)} XRP` : 'Unavailable'}
                    </strong>
                  </div>
                  <div>
                    <span>Available after reserve</span>
                    <strong>
                      {balanceLoading
                        ? 'Loading…'
                        : availableDrops !== null
                          ? `${formatXrp(Math.max(0, Number(availableDrops) / 1_000_000))} XRP`
                          : '—'}
                    </strong>
                  </div>
                </div>

                {balanceXrp === null && !balanceLoading && (
                  <div className="inline-warn">
                    <TriangleAlert size={17} aria-hidden="true" />
                    <span>Could not read the balance right now. Make sure this wallet has enough XRP for the launch.</span>
                  </div>
                )}

                {accountExists === false && balanceXrp !== null && (
                  <div className="inline-error">
                    <TriangleAlert size={17} aria-hidden="true" />
                    <div>
                      <strong>This account is not funded on {netInfo.label}.</strong>
                      <p>
                        Send XRP to <code>{connection.address}</code> first.
                        {netInfo.faucet && (
                          <>
                            {' '}
                            <a href={netInfo.faucet} target="_blank" rel="noreferrer">
                              Get test XRP from the faucet
                              <ExternalLink size={12} aria-hidden="true" />
                            </a>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                )}

                {shortfallDrops !== null && shortfallDrops > 0n && accountExists && (
                  <div className="inline-error">
                    <TriangleAlert size={17} aria-hidden="true" />
                    <div>
                      <strong>
                        Add about {formatXrp(Number(shortfallDrops) / 1_000_000)} XRP to your wallet.
                      </strong>
                      <p>
                        You need about {formatXrp(Number(estimate.totalDrops) / 1_000_000)} XRP
                        available for this launch, plus your wallet&apos;s own reserve of{' '}
                        {formatXrp(Number(ownReserveDrops) / 1_000_000)} XRP.
                        {netInfo.faucet && (
                          <>
                            {' '}
                            <a href={netInfo.faucet} target="_blank" rel="noreferrer">
                              Open the faucet
                              <ExternalLink size={12} aria-hidden="true" />
                            </a>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                )}

                {enoughXrp && (
                  <div className="inline-success">
                    <CheckCircle2 size={17} aria-hidden="true" />
                    <span>Enough XRP for this launch. The exact check happens again before the first transaction.</span>
                  </div>
                )}

                <div className="wallet-card-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={refreshAccount}>
                    <RefreshCw size={14} aria-hidden="true" />
                    Refresh balance
                  </button>
                  {netInfo.faucet && (
                    <a href={netInfo.faucet} target="_blank" rel="noreferrer" className="text-link">
                      {netInfo.label} faucet
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Sticky summary */}
        <aside className="launch-summary" aria-label="Launch summary">
          <div className="summary-card">
            <div className="summary-head">
              <span className="summary-kicker">Launch summary</span>
              <span className={`tag tag-network network-tag-${network}`}>
                <span className={`net-dot net-dot-${network}`} aria-hidden="true" />
                {netInfo.label}
              </span>
            </div>

            <div className="summary-token">
              <TokenMark
                name={name || 'Your token'}
                ticker={ticker || 'TOKEN'}
                logoUrl={logoPreview}
                seed={logoPreview ? undefined : `${name}:${ticker}`}
                size="md"
              />
              <div>
                <strong>{name.trim() || 'Your token'}</strong>
                <span>${ticker.trim().toUpperCase() || 'TOKEN'}</span>
              </div>
            </div>

            <div className="summary-split">
              <div className="split-bar" aria-hidden="true">
                <span className="split-bar-dev" style={{ width: `${supplyValid ? effectiveDev : 0}%` }} />
                <span className="split-bar-pool" style={{ width: `${supplyValid ? 100 - effectiveDev : 100}%` }} />
              </div>
              <div className="summary-split-labels">
                <span>
                  <i className="legend-dot legend-dev" aria-hidden="true" />
                  You {formatPercent(effectiveDev)}
                </span>
                <span>
                  <i className="legend-dot legend-pool" aria-hidden="true" />
                  Pool {formatPercent(100 - effectiveDev)}
                </span>
              </div>
            </div>

            <dl className="summary-rows">
              <div>
                <dt>Total supply</dt>
                <dd>{supplyValid ? formatTokenAmount(normalizedSupply, false) : '—'}</dd>
              </div>
              <div>
                <dt>Your dev tokens</dt>
                <dd className="text-ember">{formatTokenAmount(split.dev.toString())}</dd>
              </div>
              <div>
                <dt>Pool tokens</dt>
                <dd>{formatTokenAmount(split.pool.toString())}</dd>
              </div>
              <div>
                <dt>Pool liquidity</dt>
                <dd>{liquidityValid ? `${formatXrp(liquidity)} XRP` : '—'}</dd>
              </div>
              <div>
                <dt>Launch fee ({LAUNCH_FEE_PERCENT}% of LP)</dt>
                <dd className="text-ember">
                  {liquidityValid && feeInfo ? `${formatXrp(Number(estimate.launchFeeDrops) / 1_000_000)} XRP` : '—'}
                </dd>
              </div>
              <div>
                <dt>Initial price</dt>
                <dd>{initialPrice > 0 ? `${formatPrice(initialPrice)} XRP` : '—'}</dd>
              </div>
              <div>
                <dt>Starting FDV</dt>
                <dd>{startingFdv > 0 ? `${formatXrp(startingFdv)} XRP` : '—'}</dd>
              </div>
              <div>
                <dt>AMM trading fee</dt>
                <dd>{(DEFAULT_TRADING_FEE / 1000).toFixed(2)}%</dd>
              </div>
            </dl>

            <div className="summary-costs">
              <span className="summary-kicker">What you need</span>
              <dl>
                <div>
                  <dt>Pool liquidity</dt>
                  <dd>{formatXrp(Number(estimate.liquidityDrops) / 1_000_000)} XRP</dd>
                </div>
                <div>
                  <dt>Launch fee ({LAUNCH_FEE_PERCENT}% of LP)</dt>
                  <dd>{formatXrp(Number(estimate.launchFeeDrops) / 1_000_000)} XRP</dd>
                </div>
                <div>
                  <dt>Issuer + pool reserves</dt>
                  <dd>{formatXrp(Number(estimate.lockedReserveDrops) / 1_000_000)} XRP</dd>
                </div>
                {effectiveDev > 0 && (
                  <div>
                    <dt>Dev trust line reserve</dt>
                    <dd>{formatXrp(Number(estimate.devTrustDrops) / 1_000_000)} XRP</dd>
                  </div>
                )}
                <div>
                  <dt>Network fee buffer</dt>
                  <dd>{formatXrp(Number(estimate.feeBufferDrops) / 1_000_000)} XRP</dd>
                </div>
                <div className="summary-total">
                  <dt>Available XRP needed</dt>
                  <dd>{formatXrp(Number(estimate.totalDrops) / 1_000_000)} XRP</dd>
                </div>
              </dl>
              <p className="summary-fineprint">
                Plus your wallet&apos;s own reserve. Reserves are locked forever, except the dev
                trust line reserve, which stays in your wallet.{' '}
                {reserves.live ? 'Live values from XRPL.' : 'Using standard XRPL reserve values.'}
              </p>
            </div>

            <ul className="summary-locks">
              <li>
                <Flame size={15} aria-hidden="true" />
                <span>Issuer keys blackholed after supply is issued.</span>
              </li>
              <li>
                <LockKeyhole size={15} aria-hidden="true" />
                <span>LP account blackholed after the AMM is created.</span>
              </li>
            </ul>

            <button
              type="button"
              className="btn btn-primary btn-block btn-launch"
              onClick={handleLaunchClick}
              disabled={launchDisabled}
            >
              {launching ? (
                <Loader2 size={17} className="spin" aria-hidden="true" />
              ) : (
                <Flame size={17} aria-hidden="true" />
              )}
              {launchButtonLabel}
            </button>

            {blocker ? (
              <p className="summary-blocker">{blocker}</p>
            ) : !connection ? (
              <p className="summary-blocker">Import a wallet to continue.</p>
            ) : (
              <p className="summary-ready">
                <ShieldCheck size={14} aria-hidden="true" />
                The {LAUNCH_FEE_PERCENT}% launch fee is included above. You will review everything
                once more before launch.
              </p>
            )}
          </div>

          <p className="summary-footnote">
            <ShieldCheck size={14} aria-hidden="true" />
            Your wallet asks for up to {feeCount} approvals plus one sign-in for the listing. Imported
            wallets sign locally. AMM steps use fresh accounts that are then blackholed.
          </p>
        </aside>
      </div>

      <WalletModal
        open={walletModalOpen}
        initialView={walletModalView}
        onClose={() => setWalletModalOpen(false)}
      />

      <LaunchFlowModal
        open={flowOpen}
        phase={flowPhase}
        steps={flowSteps}
        summary={flowSummary ?? currentSummary}
        txError={flowError}
        failedStepId={failedStepId}
        registryError={registryError}
        result={launchResult}
        token={launchedToken}
        onClose={closeFlow}
        onConfirm={() => {
          const snapshot = snapshotRef.current;
          if (!snapshot) return;
          setFlowPhase('running');
          void runLaunch(snapshot);
        }}
        onRetryRegistry={() => {
          const snapshot = snapshotRef.current;
          if (!snapshot || !launchResult) return;
          setRegistryError(null);
          setFlowPhase('registering');
          void persistLaunch(snapshot, launchResult);
        }}
        onViewToken={viewLaunchedToken}
        onLaunchAnother={launchAnother}
      />
    </div>
  );
}

export default LaunchPage;
