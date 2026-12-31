import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Wallet } from 'xrpl';
import { apiGet } from './api';
import { getNetwork, isNetworkKey } from './networks';
import { dropsToXrp, shortAddress } from './tokens';
import type { NetworkKey, ReserveInfo, WalletConnection } from './types';
import { useToast } from '../components/Toast';

interface WalletContextValue {
  network: NetworkKey;
  setNetwork: (next: NetworkKey) => void;
  connection: WalletConnection | null;
  balanceXrp: string | null;
  balanceLoading: boolean;
  accountExists: boolean;
  ownerCount: number;
  reserves: ReserveInfo;
  connecting: boolean;
  importWallet: (secret: string) => Promise<void>;
  /** Make a new wallet in this tab from 12 or 24 fresh words. Returns the seed phrase once. */
  createWallet: (wordCount: 12 | 24) => Promise<{ mnemonic: string; address: string }>;
  disconnect: () => Promise<void>;
  refreshAccount: () => void;
}

const WalletContext = createContext<WalletContextValue | null>(null);

const NETWORK_STORAGE_KEY = 'ember.network';
const DEFAULT_RESERVES: ReserveInfo = { baseDrops: '1000000', incDrops: '200000', live: false };

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

interface AccountResponse {
  exists: boolean;
  balanceDrops: string;
  ownerCount: number;
}

/** Derive a wallet from a BIP39 phrase, family seed, or raw XRPL private key. */
export async function walletFromSecret(input: string): Promise<{ wallet: Wallet; source: string }> {
  const clean = input.trim();
  if (!clean) throw new Error('Enter a seed phrase or key.');
  const { Wallet } = await import('xrpl');
  const words = clean.split(/\s+/);

  if (words.length >= 12) {
    if (words.length > 24) throw new Error('Seed phrases have 12 to 24 words.');
    const mnemonic = words.join(' ').toLowerCase();
    return { wallet: Wallet.fromMnemonic(mnemonic), source: 'seed phrase' };
  }

  if (/^s[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(clean)) {
    return { wallet: Wallet.fromSecret(clean), source: 'family seed' };
  }

  if (/^(ED)?[0-9a-fA-F]{64}$/.test(clean)) {
    if (clean.length === 66) {
      const privateKey = `ED${clean.slice(2).toUpperCase()}`;
      const { ed25519 } = await import('@noble/curves/ed25519.js');
      const publicKey = `ED${bytesToHex(ed25519.getPublicKey(hexToBytes(clean.slice(2))))}`;
      return { wallet: new Wallet(publicKey, privateKey), source: 'private key' };
    }
    const { secp256k1 } = await import('@noble/curves/secp256k1.js');
    const publicKey = bytesToHex(secp256k1.getPublicKey(hexToBytes(clean), true));
    return { wallet: new Wallet(publicKey, `00${clean.toUpperCase()}`), source: 'private key' };
  }

  // Let xrpl.js validate other secret formats (for example a differently sized family seed).
  return { wallet: Wallet.fromSecret(clean), source: 'secret key' };
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const initialNetwork = (): NetworkKey => {
    try {
      const saved = window.localStorage.getItem(NETWORK_STORAGE_KEY);
      if (isNetworkKey(saved)) return saved;
    } catch {
      /* ignore storage access */
    }
    return 'mainnet';
  };

  const [network, setNetworkState] = useState<NetworkKey>(initialNetwork);
  const [connection, setConnection] = useState<WalletConnection | null>(null);
  const [balanceXrp, setBalanceXrp] = useState<string | null>(null);
  const [accountExists, setAccountExists] = useState(false);
  const [ownerCount, setOwnerCount] = useState(0);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [reserves, setReserves] = useState<ReserveInfo>(DEFAULT_RESERVES);
  const [connecting, setConnecting] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const connectionRef = useRef<WalletConnection | null>(null);
  connectionRef.current = connection;

  const changeNetwork = useCallback(
    (next: NetworkKey) => {
      if (next === network) return;
      const current = connectionRef.current;
      if (current) {
        setConnection(null);
        setBalanceXrp(null);
        setAccountExists(false);
        setOwnerCount(0);
        toast.info(`Network set to ${getNetwork(next).label}. Reconnect your wallet on this network.`);
      }
      setNetworkState(next);
      try {
        window.localStorage.setItem(NETWORK_STORAGE_KEY, next);
      } catch {
        /* ignore storage access */
      }
    },
    [network, toast],
  );

  /* Live network reserves for the launch breakdown. */
  useEffect(() => {
    let cancelled = false;
    setReserves(DEFAULT_RESERVES);
    void (async () => {
      try {
        const result = await apiGet<{ baseDrops: string; incDrops: string; live: boolean }>(
          `/api/network/reserves?network=${network}`,
        );
        if (!cancelled) {
          setReserves({ baseDrops: result.baseDrops, incDrops: result.incDrops, live: result.live });
        }
      } catch {
        /* defaults are already set */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [network]);

  /* Read balance from the selected network whenever the account or network changes. */
  useEffect(() => {
    let cancelled = false;
    if (!connection) {
      setBalanceXrp(null);
      setAccountExists(false);
      setOwnerCount(0);
      setBalanceLoading(false);
      return undefined;
    }
    const { address, network: accountNetwork } = connection;
    setBalanceLoading(true);
    void (async () => {
      try {
        const account = await apiGet<AccountResponse>(
          `/api/network/account?network=${accountNetwork}&address=${encodeURIComponent(address)}`,
        );
        if (cancelled) return;
        setBalanceXrp(account.exists ? String(dropsToXrp(BigInt(account.balanceDrops))) : '0');
        setAccountExists(account.exists);
        setOwnerCount(account.ownerCount);
      } catch {
        if (!cancelled) {
          setBalanceXrp(null);
          setAccountExists(false);
          setOwnerCount(0);
        }
      } finally {
        if (!cancelled) setBalanceLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, refreshTick]);

  const importWallet = useCallback(
    async (secret: string) => {
      setConnecting(true);
      try {
        const { wallet, source } = await walletFromSecret(secret);
        setConnection({ kind: 'local', address: wallet.address, network, wallet, source });
        toast.success(`Imported ${shortAddress(wallet.address)} from ${source}. Keep it private.`);
      } catch (error) {
        const message =
          error instanceof Error && error.message.startsWith('Seed phrases')
            ? error.message
            : 'That seed phrase or key is not valid. Check it and try again.';
        throw new Error(message);
      } finally {
        setConnecting(false);
      }
    },
    [network, toast],
  );

  const createWallet = useCallback(
    async (wordCount: 12 | 24) => {
      setConnecting(true);
      try {
        const [{ Wallet }, { generateMnemonic }, { wordlist }] = await Promise.all([
          import('xrpl'),
          import('@scure/bip39'),
          import('@scure/bip39/wordlists/english.js'),
        ]);
        const mnemonic = generateMnemonic(wordlist, wordCount === 24 ? 256 : 128);
        const wallet = Wallet.fromMnemonic(mnemonic);
        setConnection({
          kind: 'local',
          address: wallet.address,
          network,
          wallet,
          source: `new ${wordCount}-word wallet`,
        });
        return { mnemonic, address: wallet.address };
      } catch {
        throw new Error('Could not create a wallet. Reload the page and try again.');
      } finally {
        setConnecting(false);
      }
    },
    [network, toast],
  );

  const disconnect = useCallback(async () => {
    setConnection(null);
    setBalanceXrp(null);
    setAccountExists(false);
    setOwnerCount(0);
    toast.info('Wallet disconnected.');
  }, [toast]);

  const refreshAccount = useCallback(() => setRefreshTick((n) => n + 1), []);

  const value = useMemo<WalletContextValue>(
    () => ({
      network,
      setNetwork: changeNetwork,
      connection,
      balanceXrp,
      balanceLoading,
      accountExists,
      ownerCount,
      reserves,
      connecting,
      importWallet,
      createWallet,
      disconnect,
      refreshAccount,
    }),
    [
      network,
      changeNetwork,
      connection,
      balanceXrp,
      balanceLoading,
      accountExists,
      ownerCount,
      reserves,
      connecting,
      importWallet,
      createWallet,
      disconnect,
      refreshAccount,
    ],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const context = useContext(WalletContext);
  if (!context) throw new Error('useWallet must be used inside WalletProvider');
  return context;
}

