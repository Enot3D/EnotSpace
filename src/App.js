import React, { useState, useEffect } from 'react';
import './index.css';
import { useStore } from './data/store';
import { onAuthChange, watchUserProfile, isActiveProfile, hasSectionAccessSync, signOut } from './firebase/auth';
import { clearLegacyCache } from './data/sessionCache';
import StatusBar from './components/StatusBar';
import BottomNav from './components/BottomNav';
import Dashboard from './pages/Dashboard';
import Orders from './pages/Orders';
import Warehouse from './pages/Warehouse';
import Finance from './pages/Finance';
import Printers from './pages/Printers';
import Clients from './pages/Clients';
import Goals from './pages/Goals';
import StoneMode from './pages/StoneMode';
import More from './pages/More';
import Reminders from './pages/Reminders';
import DailyPlanner from './pages/DailyPlanner';
import LoginPage from './pages/LoginPage';

export const StoreContext = React.createContext(null);
export const NavContext = React.createContext(null);
export const AuthContext = React.createContext(null);

export default function App() {
  const [session, setSession] = useState({ loading: true });

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then(registrations =>
        Promise.all(registrations.filter(registration =>
          [registration.active, registration.waiting, registration.installing]
            .some(worker => worker?.scriptURL === new URL(process.env.PUBLIC_URL + '/sw.js', window.location.origin).href)
        ).map(registration => registration.unregister()))).catch(() => {});
    }
    if ('caches' in window) window.caches.delete('printboss-v1').catch(() => {});
    let stopProfile = () => {};
    let generation = 0;
    const stopAuth = onAuthChange(user => {
      const current = ++generation;
      stopProfile();
      clearLegacyCache();
      setSession({ user, loading: Boolean(user) });
      if (user) {
        stopProfile = watchUserProfile(user.uid, profile => {
          if (current !== generation) return;
          setSession({ user, profile: isActiveProfile(profile) ? profile : null });
        });
      }
    });
    return () => {
      generation++;
      stopProfile();
      stopAuth();
    };
  }, []);

  if (session.loading) return <div role="status">Загрузка…</div>;
  if (!session.user) return <LoginPage />;
  if (!session.profile) return (
    <main>
      <p role="alert">Доступ к рабочему пространству закрыт. Проверьте подключение или обратитесь к администратору.</p>
      <button onClick={() => signOut().catch(() => setSession({}))}>Выйти</button>
    </main>
  );
  const { user, profile } = session;
  return <Workspace key={JSON.stringify([user.uid, profile.orgId, profile.role])} user={user} userData={profile} />;
}

function Workspace({ user, userData }) {
  const [requestedPage, setPage] = useState('dashboard');
  const [subPage, setSubPage] = useState(null);
  const canOpen = page => hasSectionAccessSync(userData.role, page);
  const page = canOpen(requestedPage) ? requestedPage : canOpen('dashboard') ? 'dashboard' : 'orders';
  const store = useStore(user, userData.orgId, userData.role);
  const nav = { page, setPage, subPage, setSubPage, go: (p, sub) => { setPage(p); setSubPage(sub || null); } };

  const renderPage = () => {
    switch(page) {
      case 'dashboard': return <Dashboard />;
      case 'orders': return <Orders />;
      case 'warehouse': return <Warehouse sub={subPage} />;
      case 'finance': return <Finance />;
      case 'printers': return <Printers />;
      case 'clients': return <Clients />;
      case 'goals': return <Goals />;
      case 'stone': return <StoneMode />;
      case 'daily': return <DailyPlanner />;
      case 'more': return <More />;
      case 'reminders': return <Reminders />;
      default: return <Dashboard />;
    }
  };

  const authContextValue = { user, userData };

  if (!store.ready) return (
    <main>
      <p role="status">{store.syncError || 'Загрузка данных…'}</p>
      <button onClick={() => signOut().catch(() => window.location.reload())}>Выйти</button>
    </main>
  );

  return (
    <AuthContext.Provider value={authContextValue}>
      <StoreContext.Provider value={store}>
        <NavContext.Provider value={nav}>
          <div style={{ display:'flex', flexDirection:'column', minHeight:'100dvh', background:'var(--bg0)' }}>
            {/* Top status bar */}
            <StatusBar />

            {/* Main content */}
            <main style={{ flex: 1, overflowY:'auto', overflowX:'hidden', paddingBottom: 'calc(var(--nav-h) + var(--safe-bottom) + 8px)' }}>
              <div className="animate-fade" key={page}>
                {renderPage()}
              </div>
            </main>

            {/* Bottom navigation */}
            <BottomNav />
          </div>
        </NavContext.Provider>
      </StoreContext.Provider>
    </AuthContext.Provider>
  );
}
