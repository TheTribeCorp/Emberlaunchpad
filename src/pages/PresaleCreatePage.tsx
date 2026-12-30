import {
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronRight,
  Flame,
  ImagePlus,
  KeyRound,
  Loader2,
  LockKeyhole,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import { TokenMark } from '../components/TokenMark';
import { useToast } from '../components/Toast';
import { useWallet } from '../lib/wallet';
import { getNetwork } from '../lib/networks';
import { apiPost } from '../lib/api';
import { signInWithWallet, uploadLogo } from '../lib/auth';
import { buildMeta } from '../lib/meta';
import { prepareLogo } from '../lib/image';
import {
  MAX_SUPPLY,
  PRESALE_FEE_XRP,
  PRESALE_GO_LIVE_DELAY_SECONDS,
  PRESALE_LOCK_DAYS,
  PRESALE_MAX_DEV_PERCENT,
  PRESALE_MAX_DURATION_HOURS,
  PRESALE_MIN_DURATION_HOURS,
  PRESALE_MIN_GOAL_XRP,
  formatPercent,
  formatTokenAmount,
  formatXrp,
  isValidLiquidity,
  normalizeSupply,
  parseXrpToDrops,
  splitPresaleSupply,
  validateSupply,
  validateTicker,
} from '../lib/tokens';
import { executePresaleSetup, PRESALE_SETUP_STEPS } from '../lib/presale-engine';
import type { Presale, PresaleSetup, PresaleSetupStepId } from '../lib/types';

const SUPPLY_PRESETS = [
  { label: '100M', value: '100000000' },
  { label: '1B', value: '1000000000' },
  { label: '10B', value: '10000000000' },
  { label: '100B', value: '100000000000' },
];

const DURATION_PRESETS = [
  { label: '6 hours', value: '6' },
  { label: '24 hours', value: '24' },
  { label: '3 days', value: '72' },
  { label: '7 days', value: '168' },
];

const DEV_PRESETS = [0, 10, 20, 30, 40, 50];

type FieldKey =
  | 'name'
  | 'ticker'
  | 'description'
  | 'website'
  | 'twitter'
  | 'telegram'
  | 'logoUrl'
  | 'supply'
  | 'dev'
  | 'goal'
  | 'softCap'
  | 'duration';

type FormErrors = Partial<Record<FieldKey, string>>;

interface StepState {
  status: 'pending' | 'active' | 'done' | 'error';
  error?: string;
}

function formatTs(unix: number | null): string {
  if (!unix) return '—';
  return new Date(unix * 1000).toLocaleString();
}

export function PresaleCreatePage() {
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

  const [name, setName] = useState('');
  const [ticker, setTicker] = useState('');
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [twitter, setTwitter] = useState('');
  const [telegram, setTelegram] = useState('');
  const [supply, setSupply] = useState('1000000000');
  const [devPercent, setDevPercent] = useState(20);
  const [goal, setGoal] = useState('100');
  const [softCap, setSoftCap] = useState('');
  const [durationHours, setDurationHours] = useState('24');
  const [lockDays, setLockDays] = useState<number>(PRESALE_LOCK_DAYS[0] ?? 14);
  const [logoDataUrl, setLogoDataUrl] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletModalView, setWalletModalView] = useState<'choose' | 'import'>('choose');

  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [stepStates, setStepStates] = useState<Partial<Record<PresaleSetupStepId, StepState>>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [created, setCreated] = useState<Presale | null>(null);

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
  const effectiveDev = Math.max(0, Math.min(devPercent, PRESALE_MAX_DEV_PERCENT));
  const split = useMemo(
    () => (supplyValid ? splitPresaleSupply(normalizedSupply, effectiveDev) : null),
    [supplyValid, normalizedSupply, effectiveDev],
  );

  const goalDrops = useMemo(() => {
    if (!goal.trim()) return null;
    const drops = parseXrpToDrops(goal);
    if (drops === null) return null;
    if (!isValidLiquidity(goal)) return null;
    return drops;
  }, [goal]);

  const softCapDrops = useMemo(() => {
    if (!softCap.trim()) return goalDrops;
    if (!goalDrops) return null;
    const drops = parseXrpToDrops(softCap);
    if (drops === null || !isValidLiquidity(softCap)) return null;
    if (drops > goalDrops) return null;
    return drops;
  }, [softCap, goalDrops]);

  const durationNumber = Number(durationHours);
  const durationValid =
    Number.isInteger(durationNumber) &&
    durationNumber >= PRESALE_MIN_DURATION_HOURS &&
    durationNumber <= PRESALE_MAX_DURATION_HOURS;
  const tickerProblem = ticker.trim() ? validateTicker(ticker) : null;

  const baseDrops = BigInt(reserves.baseDrops);
  const incDrops = BigInt(reserves.incDrops);
  const feeDrops = parseXrpToDrops(PRESALE_FEE_XRP) ?? 2_000_000n;
  const issuerFundingDrops = baseDrops + 200_000n;
  const escrowFundingDrops = baseDrops + 3n * incDrops + 150_000n;
  const devTrustDrops = effectiveDev > 0 ? incDrops : 0n;
  const feeBufferDrops = 100_000n;
  const totalDrops =
    feeDrops + issuerFundingDrops + escrowFundingDrops + devTrustDrops + feeBufferDrops;

  const balanceDrops = balanceXrp !== null ? parseXrpToDrops(balanceXrp) : null;
  const ownReserveDrops = baseDrops + BigInt(Math.max(0, ownerCount)) * incDrops;
  const availableDrops =
    connection && balanceDrops !== null && accountExists
      ? balanceDrops > ownReserveDrops
        ? balanceDrops - ownReserveDrops
        : 0n
      : null;
  const shortfallDrops = availableDrops !== null ? totalDrops - availableDrops : null;

  const logoPreview = logoDataUrl;
  const sliderStyle = {
    '--fill': `${(effectiveDev / PRESALE_MAX_DEV_PERCENT) * 100}%`,
  } as CSSProperties;

  /* ---------- Handlers ---------- */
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

  const validateForm = (): boolean => {
    const next: FormErrors = {};
    const metaResult = buildMeta({
      name,
      description,
      logoUrl: logoDataUrl ? 'data:image/webp;base64,ready' : null,
      website,
      twitter,
      telegram,
    });
    Object.assign(next, metaResult.errors);
    const nextTicker = validateTicker(ticker);
    if (nextTicker) next.ticker = nextTicker;
    const nextSupply = validateSupply(supply);
    if (nextSupply) next.supply = nextSupply;
    if (effectiveDev < 0 || effectiveDev > PRESALE_MAX_DEV_PERCENT) {
      next.dev = `Dev allocation must be 0% to ${PRESALE_MAX_DEV_PERCENT}%.`;
    }
    if (goalDrops === null) next.goal = `Enter ${PRESALE_MIN_GOAL_XRP} XRP or more, with up to 6 decimals.`;
    if (softCapDrops === null) next.softCap = 'The soft cap must be at least 10 XRP and not more than the goal.';
    if (!durationValid) {
      next.duration = `Enter a whole number of hours from ${PRESALE_MIN_DURATION_HOURS} to ${PRESALE_MAX_DURATION_HOURS}.`;
    }
    setErrors(next);
    const first = Object.values(next)[0];
    if (first) {
      toast.error(first);
      return false;
    }
    return true;
  };

  const handleCreate = async () => {
    if (!connection) {
      setWalletModalView('choose');
      setWalletModalOpen(true);
      return;
    }
    if (!validateForm() || !softCapDrops || !goalDrops) return;
    setBusy(true);
    setSubmitError(null);
    setCreated(null);
    setStepStates({});
    try {
      setStatusText('Sign in with your wallet…');
      const session = await signInWithWallet({
        connection,
        network,
        purpose: 'launch',
        origin: window.location.origin,
      });
      let logoUrl: string | null = null;
      if (logoDataUrl) {
        setStatusText('Uploading the logo…');
        logoUrl = await uploadLogo(logoDataUrl, session.token);
      }
      setStatusText('Reserving the presale accounts…');
      const draft = await apiPost<{ presale: Presale; setup: PresaleSetup }>(
        '/api/presales',
        {
          network,
          owner: connection.address,
          name: name.trim(),
          ticker: ticker.trim().toUpperCase(),
          description,
          logoUrl,
          website,
          twitter,
          telegram,
          supply: normalizedSupply,
          devPercent: effectiveDev,
          goalXrp: goal.trim(),
          softCapXrp: softCap.trim(),
          durationHours: durationNumber,
          devLockDays: lockDays,
        },
        session.token,
      );
      setStatusText(`Paying the ${PRESALE_FEE_XRP} XRP service fee and funding the escrow…`);
      const txs = await executePresaleSetup({
        network,
        wallet: connection.wallet,
        setup: draft.setup,
        onStep: (id, status, err) => {
          setStepStates((prev) => ({ ...prev, [id]: { status, error: err } }));
        },
      });
      setStatusText('Making the presale live…');
      const activated = await apiPost<{ presale: Presale }>(
        `/api/presales/${draft.presale.id}/activate`,
        { txs },
        session.token,
      );
      setCreated(activated.presale);
      refreshAccount();
      toast.success(`$${activated.presale.ticker} presale is live.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The presale could not be created.';
      setSubmitError(message);
      toast.error(message);
    } finally {
      setBusy(false);
      setStatusText('');
    }
  };

  const resetForm = () => {
    setCreated(null);
    setSubmitError(null);
    setStepStates({});
    setName('');
    setTicker('');
    setDescription('');
    setWebsite('');
    setTwitter('');
    setTelegram('');
    setLogoDataUrl(null);
    setErrors({});
  };

  const buttonLabel = busy
    ? 'Creating presale…'
    : !connection
      ? 'Connect wallet to continue'
      : `Create $${ticker.trim().toUpperCase() || 'TOKEN'} presale`;

  return (
    <div className="launch-page presale-page">
      <section className="page-hero">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <span className="kicker">Create a presale</span>
          <h1>
            Raise XRP into escrows <em>you never touch.</em>
          </h1>
          <p>
            Set the goal, the soft cap and the vesting. Activation is a single {PRESALE_FEE_XRP} XRP
            service fee; the sale clock starts then. If the soft cap is not met, every contribution
            goes back to its wallet. If it is met, the token goes live 1 hour after the presale ends.
          </p>
        </div>
      </section>

      <div className="container launch-layout">
        <div className="launch-form">
          {created ? (
            <section className="form-card presale-success">
              <div className="form-card-head">
                <span className="step-index">
                  <CheckCircle2 size={18} aria-hidden="true" />
                </span>
                <div>
                  <h2>${created.ticker} presale is live</h2>
                  <p>Share it. Contributors join from the Ember Telegram bot with /presales.</p>
                </div>
              </div>
              <dl className="summary-rows">
                <div>
                  <dt>Funding goal</dt>
                  <dd>{formatXrp(created.goalXrp)} XRP</dd>
                </div>
                <div>
                  <dt>Soft cap</dt>
                  <dd>{formatXrp(created.softCapXrp)} XRP</dd>
                </div>
                <div>
                  <dt>Presale ends</dt>
                  <dd>{formatTs(created.endsAt)}</dd>
                </div>
                <div>
                  <dt>Token goes live</dt>
                  <dd>
                    {formatTs((created.endsAt ?? 0) + PRESALE_GO_LIVE_DELAY_SECONDS)} (1 hour after
                    the presale ends, if the soft cap is met)
                  </dd>
                </div>
                <div>
                  <dt>Investors · pool · dev</dt>
                  <dd>
                    {created.investorPercent}% · {created.lpPercent}% · {created.devPercent}%
                  </dd>
                </div>
                <div>
                  <dt>Dev lock</dt>
                  <dd>{created.devLockDays === 14 ? '2 weeks' : '1 month'} after launch</dd>
                </div>
                <div>
                  <dt>Issuer</dt>
                  <dd>
                    <code>{created.issuer}</code>
                  </dd>
                </div>
                <div>
                  <dt>Escrow</dt>
                  <dd>
                    <code>{created.escrow}</code>
                  </dd>
                </div>
              </dl>
              <div className="presale-success-actions">
                <Link to="/presales" className="btn btn-primary">
                  <Flame size={16} aria-hidden="true" />
                  View presales
                </Link>
                <a
                  href="https://t.me/Emberlaunchbot"
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary"
                >
                  Open the bot — /presales
                </a>
                <button type="button" className="btn btn-ghost" onClick={resetForm}>
                  Create another presale
                </button>
              </div>
            </section>
          ) : (
            <>
              {/* 01 — Identity */}
              <section className="form-card">
                <div className="form-card-head">
                  <span className="step-index">01</span>
                  <div>
                    <h2>Token identity</h2>
                    <p>What people see on the presale page and in the bot.</p>
                  </div>
                </div>

                <div className="field-grid field-grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor="presale-name">
                      Token name <span className="req">*</span>
                    </label>
                    <input
                      id="presale-name"
                      className={`input ${errors.name ? 'input-error' : ''}`}
                      value={name}
                      onChange={(event) => {
                        setName(event.target.value.slice(0, 40));
                        clearError('name');
                      }}
                      placeholder="My Token"
                      maxLength={40}
                      autoComplete="off"
                    />
                    {errors.name && <p className="field-error">{errors.name}</p>}
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="presale-ticker">
                      Ticker <span className="req">*</span>
                    </label>
                    <div className={`input-prefix-wrap ${errors.ticker || tickerProblem ? 'input-error' : ''}`}>
                      <span className="input-prefix">$</span>
                      <input
                        id="presale-ticker"
                        className="input input-prefixed"
                        value={ticker}
                        onChange={(event) => {
                          setTicker(event.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20));
                          clearError('ticker');
                        }}
                        placeholder="TKN"
                        maxLength={20}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </div>
                    {errors.ticker || tickerProblem ? (
                      <p className="field-error">{errors.ticker || tickerProblem}</p>
                    ) : (
                      <p className="field-hint">3–20 letters or numbers. Fixed on-chain at launch.</p>
                    )}
                  </div>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="presale-description">
                    Description (optional)
                  </label>
                  <textarea
                    id="presale-description"
                    className={`input textarea ${errors.description ? 'input-error' : ''}`}
                    value={description}
                    onChange={(event) => {
                      setDescription(event.target.value.slice(0, 280));
                      clearError('description');
                    }}
                    placeholder="What is this project?"
                    rows={2}
                    maxLength={280}
                  />
                  <div className="field-foot">
                    {errors.description ? (
                      <p className="field-error">{errors.description}</p>
                    ) : (
                      <p className="field-hint">{description.length}/280</p>
                    )}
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
                              onClick={() => setLogoDataUrl(null)}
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
                          <p>PNG, JPG or GIF. Ember crops it square and resizes it for you.</p>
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
                    </div>
                  </div>
                  <input
                    ref={fileInputRef}
                    id="presale-logo"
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
                    <label className="field-label" htmlFor="presale-website">Website</label>
                    <input
                      id="presale-website"
                      className={`input ${errors.website ? 'input-error' : ''}`}
                      value={website}
                      onChange={(event) => {
                        setWebsite(event.target.value.slice(0, 200));
                        clearError('website');
                      }}
                      placeholder="mytoken.com"
                      autoComplete="off"
                    />
                    {errors.website && <p className="field-error">{errors.website}</p>}
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="presale-twitter">Twitter / X</label>
                    <input
                      id="presale-twitter"
                      className={`input ${errors.twitter ? 'input-error' : ''}`}
                      value={twitter}
                      onChange={(event) => {
                        setTwitter(event.target.value.slice(0, 200));
                        clearError('twitter');
                      }}
                      placeholder="@handle"
                      autoComplete="off"
                    />
                    {errors.twitter && <p className="field-error">{errors.twitter}</p>}
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="presale-telegram">Telegram</label>
                    <input
                      id="presale-telegram"
                      className={`input ${errors.telegram ? 'input-error' : ''}`}
                      value={telegram}
                      onChange={(event) => {
                        setTelegram(event.target.value.slice(0, 200));
                        clearError('telegram');
                      }}
                      placeholder="t.me/group"
                      autoComplete="off"
                    />
                    {errors.telegram && <p className="field-error">{errors.telegram}</p>}
                  </div>
                </div>
              </section>

              {/* 02 — Raise and supply */}
              <section className="form-card">
                <div className="form-card-head">
                  <span className="step-index">02</span>
                  <div>
                    <h2>Raise &amp; supply</h2>
                    <p>
                      The dev can hold up to {PRESALE_MAX_DEV_PERCENT}%. The rest is split evenly
                      between presale investors and the AMM pool.
                    </p>
                  </div>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="presale-supply">
                    Total supply <span className="req">*</span>
                  </label>
                  <div className="input-suffix-wrap">
                    <input
                      id="presale-supply"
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
                    <p className="field-hint">Whole tokens, max {formatTokenAmount(MAX_SUPPLY.toString())}.</p>
                  )}
                </div>

                <div className="field dev-field">
                  <div className="dev-head">
                    <label className="field-label" htmlFor="presale-dev">
                      Dev allocation
                    </label>
                    <div className="dev-value">
                      <strong>{effectiveDev}%</strong>
                      <span>
                        {split ? formatTokenAmount(split.dev.toString()) : '0'} {ticker.trim().toUpperCase() || 'TOKEN'}
                      </span>
                    </div>
                  </div>
                  <input
                    id="presale-dev"
                    className="range"
                    style={sliderStyle}
                    type="range"
                    min={0}
                    max={PRESALE_MAX_DEV_PERCENT}
                    step={1}
                    value={effectiveDev}
                    onChange={(event) => setDevPercent(Number(event.target.value))}
                    aria-valuetext={`${effectiveDev}% dev allocation`}
                  />
                  <div className="range-labels">
                    <span>0%</span>
                    <span>Max {PRESALE_MAX_DEV_PERCENT}%</span>
                  </div>
                  <div className="chip-row" aria-label="Dev allocation presets">
                    {DEV_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`chip ${effectiveDev === preset ? 'active' : ''}`}
                        onClick={() => setDevPercent(preset)}
                      >
                        {preset}%
                      </button>
                    ))}
                  </div>
                  <div className="split-preview">
                    <div className="split-bar" aria-hidden="true">
                      <span className="split-bar-dev" style={{ width: `${supplyValid ? effectiveDev : 0}%` }} />
                      <span
                        className="split-bar-investors"
                        style={{ width: `${supplyValid && split ? split.investorPercent : 0}%` }}
                      />
                      <span
                        className="split-bar-pool"
                        style={{ width: `${supplyValid && split ? split.lpPercent : 100}%` }}
                      />
                    </div>
                    <div className="split-legend">
                      <span>
                        <i className="legend-dot legend-dev" aria-hidden="true" />
                        Dev {formatPercent(effectiveDev)}
                        {split ? ` · ${formatTokenAmount(split.dev.toString())}` : ''}
                      </span>
                      <span>
                        <i className="legend-dot legend-investors" aria-hidden="true" />
                        Investors {formatPercent(split?.investorPercent ?? 0)}
                        {split ? ` · ${formatTokenAmount(split.investors.toString())}` : ''}
                      </span>
                      <span>
                        <i className="legend-dot legend-pool" aria-hidden="true" />
                        Pool {formatPercent(split?.lpPercent ?? 0)}
                        {split ? ` · ${formatTokenAmount(split.lp.toString())}` : ''}
                      </span>
                    </div>
                  </div>
                  <p className="field-hint">
                    Dev tokens stay locked in a timed escrow for 2 weeks or 1 month after the token
                    goes live. Then they move to your wallet.
                  </p>
                </div>

                <div className="field-grid field-grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor="presale-goal">
                      Funding goal (XRP) <span className="req">*</span>
                    </label>
                    <input
                      id="presale-goal"
                      className={`input input-mono ${errors.goal ? 'input-error' : ''}`}
                      value={goal}
                      onChange={(event) => {
                        setGoal(event.target.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 14));
                        clearError('goal');
                      }}
                      placeholder="100"
                      inputMode="decimal"
                      autoComplete="off"
                    />
                    {errors.goal ? (
                      <p className="field-error">{errors.goal}</p>
                    ) : (
                      <p className="field-hint">
                        Target raise. The raised XRP opens the AMM pool at launch.
                      </p>
                    )}
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="presale-softcap">
                      Soft cap (optional)
                    </label>
                    <input
                      id="presale-softcap"
                      className={`input input-mono ${errors.softCap ? 'input-error' : ''}`}
                      value={softCap}
                      onChange={(event) => {
                        setSoftCap(event.target.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 14));
                        clearError('softCap');
                      }}
                      placeholder={goal.trim() ? `= ${goal.trim()} (goal)` : '= goal'}
                      inputMode="decimal"
                      autoComplete="off"
                    />
                    {errors.softCap ? (
                      <p className="field-error">{errors.softCap}</p>
                    ) : (
                      <p className="field-hint">
                        Minimum to succeed. Below this, all XRP goes back to contributors. Empty
                        means the same as the goal.
                      </p>
                    )}
                  </div>
                </div>

                <div className="field-grid field-grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor="presale-duration">
                      Presale duration (hours) <span className="req">*</span>
                    </label>
                    <input
                      id="presale-duration"
                      className={`input input-mono ${errors.duration ? 'input-error' : ''}`}
                      value={durationHours}
                      onChange={(event) => {
                        setDurationHours(event.target.value.replace(/[^0-9]/g, '').slice(0, 4));
                        clearError('duration');
                      }}
                      placeholder="24"
                      inputMode="numeric"
                      autoComplete="off"
                    />
                    <div className="chip-row" aria-label="Duration presets">
                      {DURATION_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          className={`chip ${durationHours === preset.value ? 'active' : ''}`}
                          onClick={() => {
                            setDurationHours(preset.value);
                            clearError('duration');
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    {errors.duration ? (
                      <p className="field-error">{errors.duration}</p>
                    ) : (
                      <p className="field-hint">
                        Starts when the presale goes live. The token goes live 1 hour after the
                        presale ends.
                      </p>
                    )}
                  </div>
                  <div className="field">
                    <span className="field-label">Dev token lock</span>
                    <div className="presale-lock-options" role="radiogroup" aria-label="Dev token lock">
                      {PRESALE_LOCK_DAYS.map((days) => (
                        <button
                          key={days}
                          type="button"
                          role="radio"
                          aria-checked={lockDays === days}
                          className={`mode-chip ${lockDays === days ? 'active' : ''}`}
                          onClick={() => setLockDays(days)}
                        >
                          <LockKeyhole size={15} aria-hidden="true" />
                          {days === 14 ? '2 weeks' : '1 month'}
                        </button>
                      ))}
                    </div>
                    <p className="field-hint">
                      Counted from the moment the token goes live. The dev tokens stay in escrow
                      until then.
                    </p>
                  </div>
                </div>
              </section>

              {/* 03 — Wallet */}
              <section className="form-card" id="wallet-section">
                <div className="form-card-head">
                  <span className="step-index">03</span>
                  <div>
                    <h2>Launch wallet</h2>
                    <p>This wallet pays the service fee, funds the presale accounts and receives the dev tokens.</p>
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
                        <strong>{`Imported ${connection.source}`}</strong>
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
                        <span>Needed now</span>
                        <strong>{formatXrp(Number(totalDrops) / 1_000_000)} XRP</strong>
                      </div>
                    </div>
                    {shortfallDrops !== null && shortfallDrops > 0n && accountExists && (
                      <div className="inline-error">
                        <TriangleAlert size={17} aria-hidden="true" />
                        <div>
                          <strong>
                            Add about {formatXrp(Number(shortfallDrops) / 1_000_000)} XRP to your wallet.
                          </strong>
                          <p>
                            You need about {formatXrp(Number(totalDrops) / 1_000_000)} XRP available
                            for this presale, plus your wallet&apos;s own reserve of{' '}
                            {formatXrp(Number(ownReserveDrops) / 1_000_000)} XRP.
                          </p>
                        </div>
                      </div>
                    )}
                    {shortfallDrops !== null && shortfallDrops <= 0n && accountExists && (
                      <div className="inline-success">
                        <CheckCircle2 size={17} aria-hidden="true" />
                        <span>Enough XRP for this presale. The exact check happens again before the first payment.</span>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        {!created && (
          <aside className="launch-summary" aria-label="Presale summary">
            <div className="summary-card">
              <div className="summary-head">
                <span className="summary-kicker">Presale summary</span>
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

              <dl className="summary-rows">
                <div>
                  <dt>Your dev share</dt>
                  <dd className="text-ember">
                    {formatPercent(effectiveDev)}
                    {split ? ` · ${formatTokenAmount(split.dev.toString())}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Presale investors</dt>
                  <dd>
                    {formatPercent(split?.investorPercent ?? 0)}
                    {split ? ` · ${formatTokenAmount(split.investors.toString())}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>AMM pool</dt>
                  <dd>
                    {formatPercent(split?.lpPercent ?? 0)}
                    {split ? ` · ${formatTokenAmount(split.lp.toString())}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Funding goal</dt>
                  <dd>{goalDrops !== null ? `${formatXrp(goal)} XRP` : '—'}</dd>
                </div>
                <div>
                  <dt>Soft cap</dt>
                  <dd>
                    {softCapDrops !== null
                      ? `${formatXrp(Number(softCapDrops) / 1_000_000)} XRP`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt>Presale ends</dt>
                  <dd>{durationValid ? `After ${durationNumber} hour${durationNumber === 1 ? '' : 's'}` : '—'}</dd>
                </div>
                <div>
                  <dt>Token goes live</dt>
                  <dd>1 hour after the presale ends</dd>
                </div>
                <div>
                  <dt>Dev token lock</dt>
                  <dd>{lockDays === 14 ? '2 weeks' : '1 month'} after launch</dd>
                </div>
              </dl>

              <div className="summary-costs">
                <span className="summary-kicker">What you pay now</span>
                <dl>
                  <div>
                    <dt>Service fee</dt>
                    <dd>{formatXrp(PRESALE_FEE_XRP)} XRP</dd>
                  </div>
                  <div>
                    <dt>Issuer + escrow reserves</dt>
                    <dd>{formatXrp(Number(issuerFundingDrops + escrowFundingDrops) / 1_000_000)} XRP</dd>
                  </div>
                  {effectiveDev > 0 && (
                    <div>
                      <dt>Dev trust line reserve</dt>
                      <dd>{formatXrp(Number(devTrustDrops) / 1_000_000)} XRP</dd>
                    </div>
                  )}
                  <div>
                    <dt>Network fee buffer</dt>
                    <dd>{formatXrp(Number(feeBufferDrops) / 1_000_000)} XRP</dd>
                  </div>
                  <div className="summary-total">
                    <dt>Available XRP needed</dt>
                    <dd>{formatXrp(Number(totalDrops) / 1_000_000)} XRP</dd>
                  </div>
                </dl>
                <p className="summary-fineprint">
                  The reserves stay locked on the ledger. The dev trust line reserve stays in your
                  wallet. {reserves.live ? 'Live values from XRPL.' : 'Using standard XRPL reserve values.'}
                </p>
              </div>

              <ul className="summary-locks">
                <li>
                  <Flame size={15} aria-hidden="true" />
                  <span>Contributions sit in a presale escrow. The dev cannot touch them.</span>
                </li>
                <li>
                  <LockKeyhole size={15} aria-hidden="true" />
                  <span>Soft cap not met? Every contribution goes back to its wallet.</span>
                </li>
                <li>
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span>At launch the issuer and pool keys are burned. LP is locked forever.</span>
                </li>
              </ul>

              {busy && (
                <div className="presale-steps" aria-live="polite">
                  <p className="presale-status">
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                    {statusText || 'Working…'}
                  </p>
                  {PRESALE_SETUP_STEPS.map((step) => {
                    const state = stepStates[step.id];
                    if (!state) return null;
                    return (
                      <p
                        key={step.id}
                        className={`presale-step presale-step-${state.status}`}
                      >
                        {state.status === 'done' ? '✓' : state.status === 'error' ? '✕' : '…'} {step.label}
                        {state.error ? ` — ${state.error}` : ''}
                      </p>
                    );
                  })}
                </div>
              )}

              {submitError && (
                <div className="inline-error" role="alert">
                  <TriangleAlert size={17} aria-hidden="true" />
                  <span>{submitError}</span>
                </div>
              )}

              <button
                type="button"
                className="btn btn-primary btn-block btn-launch"
                onClick={() => void handleCreate()}
                disabled={busy || logoBusy}
              >
                {busy ? <Loader2 size={17} className="spin" aria-hidden="true" /> : <Flame size={17} aria-hidden="true" />}
                {buttonLabel}
              </button>

              <p className="summary-footnote">
                <ShieldCheck size={14} aria-hidden="true" />
                You pay the {PRESALE_FEE_XRP} XRP service fee and the network reserves now. The sale
                clock starts when the presale goes live.
              </p>
            </div>
          </aside>
        )}
      </div>

      <WalletModal
        open={walletModalOpen}
        initialView={walletModalView}
        onClose={() => setWalletModalOpen(false)}
      />
    </div>
  );
}

export default PresaleCreatePage;
