import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { Check, ChevronDown, Menu, Wallet, X } from 'lucide-react';
import { Logo } from './Logo';
import { WalletModal } from './WalletModal';
import { useWallet } from '../lib/wallet';
import { NETWORKS, getNetwork } from '../lib/networks';
import { formatXrp, shortAddress } from '../lib/tokens';
import type { NetworkKey } from '../lib/types';

const NETWORK_HINTS: Record<NetworkKey, string> = {
  mainnet: 'Real XRP and real tokens.',
  testnet: 'Free test XRP from the faucet.',
  devnet: 'For testing protocol changes.',
};

export function Header() {
  const { network, setNetwork, connection, balanceXrp, balanceLoading } = useWallet();
  const location = useLocation();
  const [walletOpen, setWalletOpen] = useState(false);
  const [walletView, setWalletView] = useState<'choose' | 'import'>('choose');
  const [networkOpen, setNetworkOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMobileOpen(false);
    setNetworkOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!networkOpen) return undefined;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setNetworkOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNetworkOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [networkOpen]);

  const openWallet = () => {
    setWalletView('choose');
    setWalletOpen(true);
  };

  return (
    <>
      <header className="site-header">
        <div className="container header-inner">
          <div className="header-left">
            <Logo />
            <nav className="main-nav" aria-label="Main">
              <NavLink to="/" end className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Explore
              </NavLink>
              <NavLink to="/launch" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Launch
              </NavLink>
              <NavLink to="/trade" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Trade
              </NavLink>
              <NavLink to="/farm" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Farm
              </NavLink>
              <NavLink to="/presales" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Presales
              </NavLink>
              <NavLink to="/earnings" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Earnings
              </NavLink>
              <NavLink to="/escrow" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                Escrow
              </NavLink>
              <Link to="/#how-it-works" className="nav-link">
                How it works
              </Link>
            </nav>
          </div>

          <div className="header-actions">
            <div className="menu-wrap" ref={menuRef}>
              <button
                type="button"
                className={`network-btn network-btn-${network}`}
                aria-haspopup="menu"
                aria-expanded={networkOpen}
                onClick={() => setNetworkOpen((open) => !open)}
              >
                <span className={`net-dot net-dot-${network}`} aria-hidden="true" />
                <span className="network-btn-label">{getNetwork(network).label}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              {networkOpen && (
                <div className="popover network-popover" role="menu" aria-label="Select network">
                  {NETWORKS.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={network === item.key}
                      className={`network-option ${network === item.key ? 'active' : ''}`}
                      onClick={() => {
                        setNetwork(item.key);
                        setNetworkOpen(false);
                      }}
                    >
                      <span className={`net-dot net-dot-${item.key}`} aria-hidden="true" />
                      <span className="network-option-text">
                        <strong>{item.label}</strong>
                        <small>{NETWORK_HINTS[item.key]}</small>
                      </span>
                      {network === item.key && <Check size={15} aria-hidden="true" />}
                    </button>
                  ))}
                  <p className="popover-note">
                    Switching networks disconnects your wallet. Reconnect on the new network.
                  </p>
                </div>
              )}
            </div>

            {connection ? (
              <button type="button" className="wallet-chip" onClick={openWallet} aria-label="Open connected wallet">
                <span className="wallet-chip-dot" aria-hidden="true" />
                <span className="wallet-chip-address">{shortAddress(connection.address, 5, 4)}</span>
                <span className="wallet-chip-balance">
                  {balanceLoading ? '···' : balanceXrp !== null ? `${formatXrp(balanceXrp)} XRP` : ''}
                </span>
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-sm header-connect" onClick={openWallet}>
                <Wallet size={15} aria-hidden="true" />
                <span className="header-connect-text">Connect wallet</span>
              </button>
            )}

            <button
              type="button"
              className="icon-btn mobile-menu-btn"
              aria-label={mobileOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={mobileOpen}
              onClick={() => setMobileOpen((open) => !open)}
            >
              {mobileOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <nav className="mobile-nav" aria-label="Mobile">
            <div className="container">
              <NavLink to="/" end className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Explore launches
              </NavLink>
              <NavLink to="/launch" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Launch a token
              </NavLink>
              <NavLink to="/trade" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Trade tokens
              </NavLink>
              <NavLink to="/farm" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Farm liquidity
              </NavLink>
              <NavLink to="/presale" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Create a presale
              </NavLink>
              <NavLink to="/presales" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Presales
              </NavLink>
              <NavLink to="/earnings" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Token owner earnings
              </NavLink>
              <NavLink to="/escrow" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                Escrow tokens
              </NavLink>
              <Link to="/#how-it-works" className="mobile-nav-link" onClick={() => setMobileOpen(false)}>
                How it works
              </Link>
            </div>
          </nav>
        )}
      </header>

      <WalletModal
        open={walletOpen}
        initialView={walletView}
        onClose={() => setWalletOpen(false)}
      />
    </>
  );
}
