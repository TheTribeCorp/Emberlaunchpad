import { Link } from 'react-router-dom';
import { EmberMark } from './Logo';

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div className="footer-brand">
          <Link to="/" className="brand" aria-label="Ember home">
            <span className="brand-mark">
              <EmberMark size={34} />
            </span>
            <span className="brand-word">
              ember<span className="brand-dot">.</span>
            </span>
          </Link>
          <p>Simple token launches on the XRP Ledger. LP locked and issuer keys burned at launch.</p>
        </div>
        <div className="footer-links">
          <Link to="/">Explore</Link>
          <Link to="/launch">Launch</Link>
          <Link to="/farm">Farm</Link>
          <a href="https://xrpl.org/docs/concepts/tokens/decentralized-exchange/automated-market-makers" target="_blank" rel="noreferrer">
            XRPL AMM docs
          </a>
        </div>
      </div>
      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} Ember Launchpad</span>
        <span>10% launch fee on pool liquidity. Tokens are issued directly on XRPL. Always do your own research.</span>
      </div>
    </footer>
  );
}
