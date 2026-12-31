import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import { ArrowLeft, Flame } from 'lucide-react';
import { Header } from './components/Header';
import { Footer } from './components/Footer';
import { ToastProvider } from './components/Toast';
import { WalletProvider } from './lib/wallet';
import { HomePage } from './pages/HomePage';

const LaunchPage = lazy(() => import('./pages/LaunchPage'));
const TradePage = lazy(() => import('./pages/TradePage'));
const EarningsPage = lazy(() => import('./pages/EarningsPage'));
const TokenPage = lazy(() => import('./pages/TokenPage'));
const EditPage = lazy(() => import('./pages/EditPage'));
const FundPage = lazy(() => import('./pages/FundPage'));
const EscrowPage = lazy(() => import('./pages/EscrowPage'));
const PresaleCreatePage = lazy(() => import('./pages/PresaleCreatePage'));
const PresalesPage = lazy(() => import('./pages/PresalesPage'));
const FarmPage = lazy(() => import('./pages/FarmPage'));

function ScrollManager() {
  const location = useLocation();

  useEffect(() => {
    if (location.hash) {
      const id = decodeURIComponent(location.hash.slice(1));
      const timer = window.setTimeout(() => {
        const element = document.getElementById(id);
        if (element) element.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 80);
      return () => window.clearTimeout(timer);
    }
    window.scrollTo(0, 0);
    return undefined;
  }, [location.pathname, location.hash]);

  return null;
}

function PageLoader() {
  return (
    <div className="page-loader" role="status" aria-label="Loading page">
      <span className="page-loader-mark">
        <Flame size={24} aria-hidden="true" />
      </span>
      <span>Warming up…</span>
    </div>
  );
}

function NotFoundPage() {
  return (
    <div className="token-missing">
      <span className="kicker">404</span>
      <h1>
        This page is <em>cold.</em>
      </h1>
      <p>The page you were looking for does not exist.</p>
      <Link to="/" className="btn btn-primary">
        <ArrowLeft size={16} aria-hidden="true" />
        Back to explore
      </Link>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <WalletProvider>
          <ScrollManager />
          <div className="site-shell">
            <Header />
            <main className="site-main">
              <Suspense fallback={<PageLoader />}>
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route path="/launch" element={<LaunchPage />} />
                  <Route path="/trade" element={<TradePage />} />
                  <Route path="/earnings" element={<EarningsPage />} />
                  <Route path="/presale" element={<PresaleCreatePage />} />
                  <Route path="/presales" element={<PresalesPage />} />
                  <Route path="/token/:network/:issuer" element={<TokenPage />} />
                  <Route path="/token/:network/:issuer/edit" element={<EditPage />} />
                  <Route path="/fund/:id" element={<FundPage />} />
                  <Route path="/escrow" element={<EscrowPage />} />
                  <Route path="/farm" element={<FarmPage />} />
                  <Route path="*" element={<NotFoundPage />} />
                </Routes>
              </Suspense>
            </main>
            <Footer />
          </div>
        </WalletProvider>
      </BrowserRouter>
    </ToastProvider>
  );
}
