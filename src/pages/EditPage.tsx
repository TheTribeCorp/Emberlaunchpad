import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  ImagePlus,
  KeyRound,
  Loader2,
  LockKeyhole,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { WalletModal } from '../components/WalletModal';
import { TokenMark } from '../components/TokenMark';
import { useToast } from '../components/Toast';
import { ApiError, apiGet, apiPut } from '../lib/api';
import { signInWithWallet, uploadLogo } from '../lib/auth';
import { getNetwork, isNetworkKey } from '../lib/networks';
import { buildMeta, type MetaErrors } from '../lib/meta';
import { prepareLogo } from '../lib/image';
import { useWallet } from '../lib/wallet';
import {
  formatPercent,
  formatTokenAmount,
  formatXrp,
  shortAddress,
  splitTokenSupply,
} from '../lib/tokens';
import type { AuthSession, Token } from '../lib/types';

const FIELD_IDS: Record<string, string> = {
  name: 'edit-name',
  description: 'edit-description',
  website: 'edit-website',
  twitter: 'edit-twitter',
  telegram: 'edit-telegram',
  logoUrl: 'edit-logo-input',
};

export function EditPage() {
  const params = useParams();
  const networkParam = params.network;
  const issuer = params.issuer;
  const toast = useToast();
  const {
    network: activeNetwork,
    setNetwork,
    connection,
    connecting,
  } = useWallet();

  const [token, setToken] = useState<Token | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [twitter, setTwitter] = useState('');
  const [telegram, setTelegram] = useState('');
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoDataUrl, setLogoDataUrl] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [errors, setErrors] = useState<MetaErrors>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [session, setSession] = useState<AuthSession | null>(null);
  const [signing, setSigning] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletModalView, setWalletModalView] = useState<'choose' | 'import'>('choose');

  const validParams =
    isNetworkKey(networkParam) && typeof issuer === 'string' && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(issuer);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [networkParam, issuer]);

  useEffect(() => {
    if (!validParams) {
      setToken(null);
      setLoading(false);
      setLoadError('That token address is not valid.');
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSession(null);
    void (async () => {
      try {
        const result = await apiGet<{ token: Token }>(`/api/tokens/${networkParam}/${issuer}`);
        if (cancelled) return;
        const loaded = result.token;
        setToken(loaded);
        setName(loaded.name);
        setDescription(loaded.description);
        setWebsite(loaded.website ?? '');
        setTwitter(loaded.twitter ?? '');
        setTelegram(loaded.telegram ?? '');
        setLogoUrl(loaded.logoUrl);
        setLogoDataUrl(null);
        setErrors({});
        setSaveError(null);
        setAuthError(null);
      } catch (err) {
        if (!cancelled) {
          setToken(null);
          setLoadError(err instanceof Error ? err.message : 'Could not load this token.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [validParams, networkParam, issuer, reloadTick]);

  const clearError = (key: keyof MetaErrors) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSaveError(null);
  };

  const onPickLogo = async (file: File | null | undefined) => {
    if (!file || !unlocked) return;
    clearError('logoUrl');
    setLogoBusy(true);
    try {
      const dataUrl = await prepareLogo(file);
      setLogoDataUrl(dataUrl);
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
    if (!unlocked) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void onPickLogo(file);
  };

  if (loading) {
    return (
      <div className="edit-page">
        <div className="container token-loading">
          <div className="skeleton skeleton-hero" aria-hidden="true" />
          <div className="token-loading-grid" aria-hidden="true">
            <div className="skeleton skeleton-panel" />
            <div className="skeleton skeleton-panel" />
          </div>
          <span className="sr-only">Loading token editor…</span>
        </div>
      </div>
    );
  }

  if (loadError || !token) {
    return (
      <div className="edit-page">
        <div className="container token-missing">
          <span className="empty-icon">
            <TriangleAlert size={26} aria-hidden="true" />
          </span>
          <span className="kicker">Not found</span>
          <h1>
            We could not find <em>that token.</em>
          </h1>
          <p>{loadError ?? 'It may not be listed in the Ember registry.'}</p>
          <div className="token-missing-actions">
            <Link to="/" className="btn btn-primary">
              <ArrowLeft size={16} aria-hidden="true" />
              Back to explore
            </Link>
            <button type="button" className="btn btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
              <RefreshCw size={15} aria-hidden="true" />
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  const tokenNet = getNetwork(token.network);
  const rightNetwork = activeNetwork === token.network;
  const isOwnerWallet =
    Boolean(connection) && connection?.address === token.owner && connection?.network === token.network;
  const unlocked = Boolean(
    session &&
      session.address === token.owner &&
      session.network === token.network &&
      session.expiresAt > Date.now(),
  );
  const previewLogo = logoDataUrl ?? logoUrl;
  const { dev, pool, investors } = splitTokenSupply(token.supply, token.devPercent, token.poolPercent);
  const dirty =
    name.trim() !== token.name ||
    description.trim() !== token.description ||
    website.trim() !== (token.website ?? '') ||
    twitter.trim() !== (token.twitter ?? '') ||
    telegram.trim() !== (token.telegram ?? '') ||
    logoDataUrl !== null ||
    (logoUrl ?? null) !== (token.logoUrl ?? null);

  const unlock = async () => {
    setAuthError(null);
    if (!connection) {
      setWalletModalView('choose');
      setWalletModalOpen(true);
      return;
    }
    if (connection.network !== token.network) {
      setAuthError(`Your wallet is on ${getNetwork(connection.network).label}. Reconnect on ${tokenNet.label} first.`);
      return;
    }
    if (connection.address !== token.owner) {
      setAuthError('This wallet did not launch this token. Connect the launcher wallet to edit.');
      return;
    }
    setSigning(true);
    try {
      const nextSession = await signInWithWallet({
        connection,
        network: token.network,
        purpose: 'edit',
        origin: window.location.origin,
      });
      setSession(nextSession);
      toast.success('Editing unlocked.');
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Could not verify wallet ownership.');
    } finally {
      setSigning(false);
    }
  };

  const handleSwitchNetwork = () => {
    setNetwork(token.network);
    setAuthError(null);
  };

  const handleAuthButton = () => {
    if (!rightNetwork) {
      handleSwitchNetwork();
      return;
    }
    if (connection && !isOwnerWallet) {
      setWalletModalOpen(true);
      return;
    }
    void unlock();
  };

  const authButtonLabel = !rightNetwork
    ? `Switch to ${tokenNet.label}`
    : !connection
      ? 'Connect launcher wallet'
      : !isOwnerWallet
        ? 'Change wallet'
        : signing
          ? 'Waiting for signature…'
          : 'Sign to edit';

  const handleSave = async () => {
    if (!unlocked || !session || saving) return;
    const metaResult = buildMeta({
      name,
      description,
      logoUrl: previewLogo ? 'ready' : null,
      website,
      twitter,
      telegram,
    });
    if (!metaResult.meta) {
      setErrors(metaResult.errors);
      const first = Object.keys(metaResult.errors)[0];
      if (first) {
        const element = document.getElementById(FIELD_IDS[first]);
        element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        (element as HTMLElement | null)?.focus({ preventScroll: true });
      }
      toast.error('Check the highlighted fields.');
      return;
    }

    setSaving(true);
    setSaveError(null);
    try {
      let nextLogo = logoUrl;
      if (logoDataUrl) {
        nextLogo = await uploadLogo(logoDataUrl, session.token);
      }
      const response = await apiPut<{ token: Token }>(
        `/api/tokens/${token.network}/${token.issuer}`,
        { ...metaResult.meta, logoUrl: nextLogo },
        session.token,
      );
      const updated = response.token;
      setToken(updated);
      setName(updated.name);
      setDescription(updated.description);
      setWebsite(updated.website ?? '');
      setTwitter(updated.twitter ?? '');
      setTelegram(updated.telegram ?? '');
      setLogoUrl(updated.logoUrl);
      setLogoDataUrl(null);
      setErrors({});
      toast.success('Metadata updated.');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save your changes.';
      setSaveError(message);
      if (error instanceof ApiError && error.status === 401) {
        setSession(null);
        setAuthError('Your edit session expired. Sign in again.');
      }
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="edit-page">
      <section className="page-hero page-hero-compact">
        <div className="page-hero-glow" aria-hidden="true" />
        <div className="container">
          <Link to={`/token/${token.network}/${token.issuer}`} className="back-link">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to ${token.ticker}
          </Link>
          <span className="kicker">Metadata editor</span>
          <h1>
            Edit <em>${token.ticker}</em> metadata.
          </h1>
          <p>
            Change how your token appears on Ember. The ticker, supply, liquidity and lock status
            are fixed on-chain and cannot be edited.
          </p>
        </div>
      </section>

      <div className="container edit-layout">
        <div className="edit-main">
          <div className={`unlock-card ${unlocked ? 'unlocked' : ''}`}>
            <span className="unlock-icon">
              {unlocked ? <CheckCircle2 size={22} aria-hidden="true" /> : <KeyRound size={22} aria-hidden="true" />}
            </span>
            <div className="unlock-copy">
              {unlocked && session ? (
                <>
                  <strong>Editing unlocked</strong>
                  <p>
                    Signed in as {shortAddress(session.address)}. You can save changes until{' '}
                    {new Date(session.expiresAt).toLocaleTimeString('en-US', {
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                    .
                  </p>
                </>
              ) : (
                <>
                  <strong>Sign in with the launcher wallet to edit.</strong>
                  <p>
                    Only the wallet that launched this token ({shortAddress(token.owner)}) can save
                    changes. Signing is free and sends no XRP transaction.
                  </p>
                </>
              )}
              {authError && <p className="unlock-error">{authError}</p>}
            </div>
            {!unlocked && (
              <button
                type="button"
                className="btn btn-primary btn-sm unlock-btn"
                onClick={handleAuthButton}
                disabled={signing || connecting}
              >
                {signing || connecting ? (
                  <Loader2 size={15} className="spin" aria-hidden="true" />
                ) : (
                  <KeyRound size={15} aria-hidden="true" />
                )}
                {authButtonLabel}
              </button>
            )}
          </div>

          {!unlocked && !rightNetwork && (
            <p className="unlock-note">
              This token is on {tokenNet.label}, but the site is set to {getNetwork(activeNetwork).label}.
              Switching networks disconnects your wallet. Reconnect the launcher wallet after switching.
            </p>
          )}
          {!unlocked && rightNetwork && connection && !isOwnerWallet && (
            <p className="unlock-note">
              Connected wallet {shortAddress(connection.address)} did not launch ${token.ticker}. Open
              the wallet menu to disconnect, then connect or import the launcher wallet.
            </p>
          )}

          <form
            className="form-card edit-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <fieldset className="plain-fieldset" disabled={!unlocked || saving}>
              <div className="field-grid field-grid-2">
                <div className="field">
                  <label className="field-label" htmlFor="edit-name">
                    Token name <span className="req">*</span>
                  </label>
                  <input
                    id="edit-name"
                    className={`input ${errors.name ? 'input-error' : ''}`}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value.slice(0, 40));
                      clearError('name');
                    }}
                    maxLength={40}
                    autoComplete="off"
                  />
                  {errors.name ? <p className="field-error">{errors.name}</p> : <p className="field-hint">{name.length}/40</p>}
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="edit-ticker">
                    Ticker
                  </label>
                  <div className="input-prefix-wrap is-locked">
                    <span className="input-prefix">$</span>
                    <input id="edit-ticker" className="input input-prefixed" value={token.ticker} readOnly disabled />
                    <span className="input-lock">
                      <LockKeyhole size={14} aria-hidden="true" />
                    </span>
                  </div>
                  <p className="field-hint">Fixed on-chain. Cannot be edited.</p>
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="edit-description">
                  Description
                </label>
                <textarea
                  id="edit-description"
                  className={`input textarea ${errors.description ? 'input-error' : ''}`}
                  value={description}
                  onChange={(event) => {
                    setDescription(event.target.value.slice(0, 280));
                    clearError('description');
                  }}
                  rows={4}
                  maxLength={280}
                  placeholder="Tell buyers what your token is for."
                />
                <div className="field-foot">
                  {errors.description ? (
                    <p className="field-error">{errors.description}</p>
                  ) : (
                    <p className="field-hint">Plain text, up to 280 characters.</p>
                  )}
                  <span className="char-count">{description.length}/280</span>
                </div>
              </div>

              <div className="field">
                <span className="field-label">Logo</span>
                <div className="logo-row">
                  <div
                    className={`logo-drop ${dragOver ? 'drag-over' : ''} ${errors.logoUrl ? 'has-error' : ''} ${!unlocked ? 'is-disabled' : ''}`}
                    onDragOver={(event) => {
                      event.preventDefault();
                      if (unlocked) setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={onDropLogo}
                    onClick={() => unlocked && !logoBusy && fileInputRef.current?.click()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        if (unlocked && !logoBusy) fileInputRef.current?.click();
                      }
                    }}
                    role="button"
                    tabIndex={unlocked ? 0 : -1}
                    aria-disabled={!unlocked}
                    aria-label="Upload token logo"
                  >
                    {previewLogo ? (
                      <img src={previewLogo} alt="Logo preview" className="logo-preview" />
                    ) : (
                      <span className="logo-placeholder">
                        <ImagePlus size={20} aria-hidden="true" />
                      </span>
                    )}
                  </div>
                  <div className="logo-copy">
                    <strong>{logoDataUrl ? 'New logo ready' : logoUrl ? 'Current logo' : 'No logo yet'}</strong>
                    <p>PNG, JPG, WEBP or GIF. Ember center-crops it square and resizes to 512 × 512.</p>
                    <div className="logo-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={!unlocked || logoBusy || saving}
                      >
                        {logoBusy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <ImagePlus size={14} aria-hidden="true" />}
                        {previewLogo ? 'Replace logo' : 'Choose image'}
                      </button>
                      {previewLogo && (
                        <button
                          type="button"
                          className="btn btn-danger-ghost btn-sm"
                          onClick={() => {
                            setLogoDataUrl(null);
                            setLogoUrl(null);
                            clearError('logoUrl');
                          }}
                          disabled={!unlocked || logoBusy || saving}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  id="edit-logo-input"
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="sr-only"
                  disabled={!unlocked || logoBusy || saving}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    void onPickLogo(event.target.files?.[0]);
                  }}
                />
                {errors.logoUrl && <p className="field-error">{errors.logoUrl}</p>}
              </div>

              <div className="field-grid field-grid-3">
                <div className="field">
                  <label className="field-label" htmlFor="edit-website">
                    Website
                  </label>
                  <input
                    id="edit-website"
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
                  <label className="field-label" htmlFor="edit-twitter">
                    X / Twitter
                  </label>
                  <input
                    id="edit-twitter"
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
                  <label className="field-label" htmlFor="edit-telegram">
                    Telegram
                  </label>
                  <input
                    id="edit-telegram"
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

              <div className="edit-locked-rows">
                <div>
                  <span>Total supply</span>
                  <strong>
                    {formatTokenAmount(token.supply, false)} ${token.ticker}
                  </strong>
                </div>
                <div>
                  <span>Pool liquidity</span>
                  <strong>{formatXrp(token.liquidityXrp)} XRP</strong>
                </div>
                <div>
                  <span>Launch split</span>
                  <strong>
                    {formatPercent(token.devPercent)} dev · {formatPercent(token.poolPercent)} pool
                    {investors > 0n
                      ? ` · ${formatPercent(Math.max(0, 100 - token.devPercent - token.poolPercent))} investors`
                      : ''}
                  </strong>
                </div>
                <span className="locked-note">
                  <LockKeyhole size={13} aria-hidden="true" />
                  Fixed on-chain at launch
                </span>
              </div>

              {saveError && (
                <div className="inline-error" role="alert">
                  <TriangleAlert size={17} aria-hidden="true" />
                  <div>
                    <strong>Changes were not saved</strong>
                    <p>{saveError}</p>
                  </div>
                </div>
              )}

              <div className="edit-actions">
                <Link to={`/token/${token.network}/${token.issuer}`} className="btn btn-secondary">
                  Cancel
                </Link>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!unlocked || saving || !dirty || logoBusy}
                >
                  {saving ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Save size={16} aria-hidden="true" />}
                  {saving ? 'Saving…' : dirty ? 'Save changes' : 'No changes to save'}
                </button>
              </div>
              {!unlocked && (
                <p className="edit-disabled-note">
                  <LockKeyhole size={13} aria-hidden="true" />
                  Sign in above to unlock the form. Nothing can be changed until then.
                </p>
              )}
            </fieldset>
          </form>
        </div>

        <aside className="edit-side">
          <div className="panel edit-preview">
            <div className="panel-head">
              <div>
                <span className="kicker">Live preview</span>
                <h2>Explore card.</h2>
              </div>
              <span className="tag">Draft</span>
            </div>
            <div className="preview-card">
              <div className="token-card-top">
                <TokenMark
                  name={name || token.name}
                  ticker={token.ticker}
                  logoUrl={previewLogo}
                  seed={token.issuer}
                  size="md"
                />
                <span className="badge badge-locked">
                  <ShieldCheck size={12} aria-hidden="true" />
                  LP locked
                </span>
              </div>
              <div className="token-card-title">
                <h3>{name.trim() || 'Token name'}</h3>
                <span className="ticker">${token.ticker}</span>
              </div>
              <p className="token-card-desc">
                {description.trim() || 'No description added yet.'}
              </p>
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
                  <strong>{formatTokenAmount(pool.toString())}</strong>
                </div>
                <div>
                  <span>Dev tokens</span>
                  <strong>{formatTokenAmount(dev.toString())}</strong>
                </div>
              </div>
            </div>
            <div className="preview-links">
              <span>
                <ExternalLink size={13} aria-hidden="true" />
                {website.trim() || twitter.trim() || telegram.trim() ? 'Links shown on token page' : 'No links added yet'}
              </span>
            </div>
            {unlocked && dirty && (
              <p className="preview-note">Preview shows unsaved changes. Save to publish them.</p>
            )}
            {unlocked && !dirty && (
              <p className="preview-note preview-note-ok">
                <CheckCircle2 size={14} aria-hidden="true" />
                Public page is up to date.
              </p>
            )}
            <Link to={`/token/${token.network}/${token.issuer}`} className="btn btn-secondary btn-block">
              View public page
              <ArrowUpRight size={15} aria-hidden="true" />
            </Link>
          </div>

          <div className="panel edit-owner-panel">
            <span className="kicker">Owner wallet</span>
            <code>{token.owner}</code>
            <p>Only this address can sign metadata edits. Ember checks the signature on the server.</p>
          </div>
        </aside>
      </div>

      <WalletModal
        open={walletModalOpen}
        initialView={walletModalView}
        onClose={() => setWalletModalOpen(false)}
      />

    </div>
  );
}

export default EditPage;
