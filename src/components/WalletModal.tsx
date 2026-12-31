import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { useWallet } from '../lib/wallet';
import { getNetwork } from '../lib/networks';
import { formatXrp, gradientFor } from '../lib/tokens';
import { useToast } from './Toast';

type View = 'choose' | 'import' | 'create' | 'created' | 'connected';
type ImportMethod = 'phrase' | 'seed' | 'key';

const METHODS: Array<{ id: ImportMethod; label: string; placeholder: string; hint: string }> = [
  {
    id: 'phrase',
    label: '12/24 words',
    placeholder: 'twelve or twenty-four words…',
    hint: 'A BIP39 seed phrase of 12 or 24 words, separated by spaces.',
  },
  {
    id: 'seed',
    label: 'Family seed',
    placeholder: 's…',
    hint: 'An XRPL family seed that starts with s. It is about 30 characters.',
  },
  {
    id: 'key',
    label: 'Private key',
    placeholder: '64 or 66 hex characters',
    hint: 'A hex private key: 64 characters, or 66 with the ED prefix for ed25519.',
  },
];

function validateSecret(method: ImportMethod, value: string): string | null {
  const clean = value.trim();
  if (!clean) return 'Enter your secret first.';
  if (method === 'phrase') {
    const words = clean.split(/\s+/);
    if (words.length < 12 || words.length > 24) return 'A seed phrase has 12 or 24 words.';
    return null;
  }
  if (method === 'seed') {
    if (!/^s[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(clean)) {
      return 'A family seed starts with "s" and is about 30 characters. Check it and try again.';
    }
    return null;
  }
  if (!/^(ED)?[0-9a-fA-F]{64}$/.test(clean)) {
    return 'A private key is 64 hex characters, or 66 with the ED prefix.';
  }
  return null;
}

interface WalletModalProps {
  open: boolean;
  onClose: () => void;
  initialView?: 'choose' | 'import';
}

export function WalletModal({ open, onClose, initialView = 'choose' }: WalletModalProps) {
  const {
    connection,
    network,
    balanceXrp,
    balanceLoading,
    importWallet,
    createWallet,
    disconnect,
    refreshAccount,
  } = useWallet();
  const toast = useToast();
  const [view, setView] = useState<View>('choose');
  const [method, setMethod] = useState<ImportMethod>('phrase');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [wordCount, setWordCount] = useState<12 | 24>(12);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createdPhrase, setCreatedPhrase] = useState('');
  const [createdAddress, setCreatedAddress] = useState('');
  const [phraseVisible, setPhraseVisible] = useState(true);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const connectionAtOpen = useRef(connection);
  connectionAtOpen.current = connection;

  useEffect(() => {
    if (!open) return;
    setImportError(null);
    setCreateError(null);
    setSecret('');
    setShowSecret(false);
    setMethod('phrase');
    setWordCount(12);
    setCreating(false);
    setCreatedPhrase('');
    setCreatedAddress('');
    setPhraseVisible(true);
    setSavedConfirmed(false);
    setView(connectionAtOpen.current ? 'connected' : initialView);
  }, [open, initialView]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importing && !creating) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, importing, creating]);

  useEffect(() => {
    if (open && view === 'import') {
      window.setTimeout(() => inputRef.current?.focus(), 60);
    }
  }, [open, view]);

  if (!open) return null;

  const busy = importing || creating;
  const activeMethod = METHODS.find((item) => item.id === method) ?? METHODS[0];

  const backdropClose = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !busy) onClose();
  };

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied.`);
    } catch {
      toast.error('Could not copy. Select the text and copy it by hand.');
    }
  };

  const handleCopy = async () => {
    if (!connection) return;
    await copyText(connection.address, 'Address');
  };

  const handleImport = async (event: FormEvent) => {
    event.preventDefault();
    if (importing) return;
    setImportError(null);
    const problem = validateSecret(method, secret);
    if (problem) {
      setImportError(problem);
      return;
    }
    setImporting(true);
    try {
      await importWallet(secret);
      setSecret('');
      setShowSecret(false);
      onClose();
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not import that wallet.');
    } finally {
      setImporting(false);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    setCreateError(null);
    setCreating(true);
    try {
      const result = await createWallet(wordCount);
      setCreatedPhrase(result.mnemonic);
      setCreatedAddress(result.address);
      setPhraseVisible(true);
      setSavedConfirmed(false);
      setView('created');
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'Could not create a wallet.');
    } finally {
      setCreating(false);
    }
  };

  const networkLabel = getNetwork(network).label;

  const sourceLabel = () => {
    if (!connection) return '';
    return connection.source.startsWith('new ')
      ? `New wallet · ${connection.source.slice(4)}`
      : `Imported ${connection.source}`;
  };

  return (
    <div className="modal-backdrop" onMouseDown={backdropClose}>
      <div
        className="modal wallet-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-modal-title"
      >
        <button
          type="button"
          className="modal-close"
          aria-label="Close wallet dialog"
          onClick={onClose}
          disabled={busy}
        >
          <X size={18} aria-hidden="true" />
        </button>

        {view === 'choose' && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">Connect wallet</span>
              <h2 id="wallet-modal-title" className="modal-title">
                Pick your spark.
              </h2>
              <p className="modal-sub">
                Import an existing wallet or make a new one. Keys stay in this tab only.
              </p>
            </div>

            <div className="wallet-options">
              <div className="wallet-option">
                <span className="wallet-option-icon">
                  <KeyRound size={22} aria-hidden="true" />
                </span>
                <div className="wallet-option-body">
                  <div className="wallet-option-top">
                    <h3>Import a wallet</h3>
                    <span className="tag">Phrase, seed or key</span>
                  </div>
                  <p>
                    Paste a 12 or 24 word seed phrase, a family seed starting with <code>s</code>, or
                    a hex private key.
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setView('import')}
                  >
                    Import wallet
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="wallet-option">
                <span className="wallet-option-icon wallet-option-joey">
                  <Sparkles size={22} aria-hidden="true" />
                </span>
                <div className="wallet-option-body">
                  <div className="wallet-option-top">
                    <h3>Create a new wallet</h3>
                    <span className="tag tag-lime">12 or 24 words</span>
                  </div>
                  <p>
                    Make a fresh XRPL wallet in this tab. Ember shows the seed phrase once, so you
                    can write it down and keep it safe.
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setView('create')}
                  >
                    Create wallet
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {view === 'import' && (
          <form onSubmit={handleImport}>
            <button type="button" className="text-back" onClick={() => setView('choose')}>
              <ArrowLeft size={15} aria-hidden="true" />
              Back
            </button>
            <div className="modal-head">
              <span className="modal-kicker">Import wallet</span>
              <h2 id="wallet-modal-title" className="modal-title">
                Use a phrase, seed or key.
              </h2>
              <p className="modal-sub">
                This works for the current network: <strong>{networkLabel}</strong>.
              </p>
            </div>

            <div className="warning-box">
              <ShieldAlert size={18} aria-hidden="true" />
              <div>
                <strong>Keep this secret private.</strong>
                <p>
                  It stays in this tab, is never sent to Ember, and is cleared on refresh or
                  disconnect. For best safety, use a dedicated launch wallet.
                </p>
              </div>
            </div>

            <span className="field-label">Secret type</span>
            <div className="chip-row wallet-method-row" role="tablist" aria-label="Secret type">
              {METHODS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={method === item.id}
                  className={`chip ${method === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setMethod(item.id);
                    setImportError(null);
                  }}
                  disabled={importing}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <label className="field-label" htmlFor="wallet-secret">
              {activeMethod.label}
            </label>
            <div className="secret-input-wrap">
              <input
                ref={inputRef}
                id="wallet-secret"
                className="input secret-input"
                type={showSecret ? 'text' : 'password'}
                value={secret}
                onChange={(event) => {
                  setSecret(event.target.value);
                  setImportError(null);
                }}
                placeholder={activeMethod.placeholder}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                disabled={importing}
              />
              <button
                type="button"
                className="secret-toggle"
                onClick={() => setShowSecret((value) => !value)}
                aria-label={showSecret ? 'Hide secret' : 'Show secret'}
              >
                {showSecret ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
              </button>
            </div>
            <p className="field-hint">{activeMethod.hint}</p>

            {importError && (
              <div className="inline-error" role="alert">
                {importError}
              </div>
            )}

            <button type="submit" className="btn btn-primary btn-block" disabled={importing || !secret.trim()}>
              {importing ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <KeyRound size={16} aria-hidden="true" />}
              {importing ? 'Importing…' : 'Import wallet'}
            </button>
          </form>
        )}

        {view === 'create' && (
          <>
            <button type="button" className="text-back" onClick={() => setView('choose')}>
              <ArrowLeft size={15} aria-hidden="true" />
              Back
            </button>
            <div className="modal-head">
              <span className="modal-kicker">Create wallet</span>
              <h2 id="wallet-modal-title" className="modal-title">
                A brand new wallet.
              </h2>
              <p className="modal-sub">
                Ember makes the keys in this tab for the current network:{' '}
                <strong>{networkLabel}</strong>.
              </p>
            </div>

            <div className="warning-box">
              <ShieldAlert size={18} aria-hidden="true" />
              <div>
                <strong>You are the only key holder.</strong>
                <p>
                  Ember does not save your seed phrase and cannot recover it. Write it down before
                  you add XRP or tokens.
                </p>
              </div>
            </div>

            <span className="field-label">Seed phrase length</span>
            <div className="chip-row wallet-method-row">
              {([12, 24] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  className={`chip ${wordCount === count ? 'active' : ''}`}
                  onClick={() => setWordCount(count)}
                  disabled={creating}
                >
                  {count} words
                </button>
              ))}
            </div>
            <p className="field-hint">
              12 words are fast to write down. 24 words give more randomness. Both work everywhere.
            </p>

            {createError && (
              <div className="inline-error" role="alert">
                {createError}
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={() => void handleCreate()}
              disabled={creating}
            >
              {creating ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Sparkles size={16} aria-hidden="true" />}
              {creating ? 'Creating…' : `Create ${wordCount}-word wallet`}
            </button>
          </>
        )}

        {view === 'created' && connection && createdPhrase && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">Wallet created</span>
              <h2 id="wallet-modal-title" className="modal-title">
                Save these words now.
              </h2>
              <p className="modal-sub">
                This seed phrase restores your wallet. It is shown once and stays only in this tab.
              </p>
            </div>

            <div className="account-card">
              <span
                className="account-avatar"
                style={{
                  background: `linear-gradient(135deg, ${gradientFor(createdAddress || connection.address)[0]}, ${gradientFor(createdAddress || connection.address)[1]})`,
                }}
              >
                <Wallet size={18} aria-hidden="true" />
              </span>
              <div className="account-main">
                <span className="account-label">Address</span>
                <code className="account-address">{createdAddress || connection.address}</code>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Copy address"
                onClick={() => void copyText(createdAddress || connection.address, 'Address')}
              >
                <Copy size={16} aria-hidden="true" />
              </button>
            </div>

            <div className="seed-box">
              <div className="seed-box-head">
                <span className="field-label">Seed phrase</span>
                <div className="seed-box-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setPhraseVisible((value) => !value)}
                  >
                    {phraseVisible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                    {phraseVisible ? 'Hide' : 'Show'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void copyText(createdPhrase, 'Seed phrase')}
                  >
                    <Copy size={14} aria-hidden="true" />
                    Copy
                  </button>
                </div>
              </div>
              <ol className={`seed-grid ${phraseVisible ? '' : 'seed-hidden'}`}>
                {createdPhrase.split(' ').map((word, index) => (
                  <li key={`${index}-${word}`}>
                    <span>{index + 1}</span>
                    <strong>{word}</strong>
                  </li>
                ))}
              </ol>
            </div>

            <div className="warning-box">
              <ShieldAlert size={18} aria-hidden="true" />
              <div>
                <strong>Write the words on paper, in order.</strong>
                <p>
                  Anyone with this phrase can take the XRP and tokens in this wallet. Refresh,
                  close the tab, or disconnect to clear the wallet from this tab.
                </p>
              </div>
            </div>

            <label className="confirm-check">
              <input
                type="checkbox"
                checked={savedConfirmed}
                onChange={(event) => setSavedConfirmed(event.target.checked)}
              />
              <span>I wrote down my seed phrase and stored it in a safe place.</span>
            </label>

            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={onClose}
              disabled={!savedConfirmed}
            >
              <Check size={16} aria-hidden="true" />
              Continue to my wallet
            </button>
          </>
        )}

        {view === 'connected' && connection && (
          <>
            <div className="modal-head">
              <span className="modal-kicker">Wallet connected</span>
              <h2 id="wallet-modal-title" className="modal-title">
                {sourceLabel()}
              </h2>
            </div>

            <div className="account-card">
              <span
                className="account-avatar"
                style={{
                  background: `linear-gradient(135deg, ${gradientFor(connection.address)[0]}, ${gradientFor(connection.address)[1]})`,
                }}
              >
                <Check size={18} aria-hidden="true" />
              </span>
              <div className="account-main">
                <span className="account-label">Address</span>
                <code className="account-address">{connection.address}</code>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Copy address"
                onClick={handleCopy}
              >
                <Copy size={16} aria-hidden="true" />
              </button>
            </div>

            <div className="account-stats">
              <div>
                <span>Network</span>
                <strong>{getNetwork(connection.network).label}</strong>
              </div>
              <div>
                <span>Balance</span>
                <strong>
                  {balanceLoading ? 'Loading…' : balanceXrp !== null ? `${formatXrp(balanceXrp)} XRP` : 'Unavailable'}
                </strong>
              </div>
            </div>

            {connection.kind === 'local' && (
              <div className="warning-box warning-box-soft">
                <ShieldAlert size={18} aria-hidden="true" />
                <div>
                  <strong>This wallet lives in this tab.</strong>
                  <p>Refresh, close the tab, or disconnect to clear it. Make sure you have your seed phrase or key backed up.</p>
                </div>
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  refreshAccount();
                }}
              >
                <RefreshCw size={15} aria-hidden="true" />
                Refresh balance
              </button>
              <button
                type="button"
                className="btn btn-danger-ghost"
                onClick={async () => {
                  await disconnect();
                  onClose();
                }}
              >
                <LogOut size={15} aria-hidden="true" />
                Disconnect
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
