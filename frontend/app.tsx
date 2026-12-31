import { render, type ComponentChildren, type VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import Router, { route, type RoutableProps } from 'preact-router';
import { Link } from 'preact-router/match';
import { io } from 'socket.io-client';
import 'bootstrap/dist/css/bootstrap.min.css';
import 'uplot/dist/uPlot.min.css';
import './fonts.css';
import './styles.css';
import { REALTIME_ERROR_CODE } from '@v2ray-manager/gateway/shared';
import { api, errorMessage, RealtimeContext } from '.';
import { Navbar } from './components';
import { BlockedIps, Destinations, Login, Register, Status, Subscriptions, Users } from './pages';

type GuardProps = { user: unknown; children: VNode } & RoutableProps;

function RedirectStatus({ children }: { children: ComponentChildren }) {
  return (
    <div class="d-flex align-items-center justify-content-center gap-2 py-5 text-body-secondary" role="status">
      <span class="spinner-border spinner-border-sm" aria-hidden="true" />
      {children}
    </div>
  );
}

function Protected({ user, children }: GuardProps) {
  useEffect(() => {
    if (!user) route('/login', true);
  }, [user]);
  return user ? children : <RedirectStatus>Redirecting to login...</RedirectStatus>;
}

function PublicOnly({ user, children }: GuardProps) {
  useEffect(() => {
    if (user) route('/', true);
  }, [user]);
  return user ? <RedirectStatus>Opening dashboard...</RedirectStatus> : children;
}

function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pathname, setPathname] = useState(window.location.pathname);
  const [socket, setSocket] = useState(null);
  const currentUser = useRef(null);
  const userId = user?.id;

  useEffect(() => {
    let active = true;
    const interceptor = api.interceptors.response.use(undefined, (failure) => {
      if (failure.response?.status === 401 && currentUser.current) {
        currentUser.current = null;
        setUser(null);
        setNotice('');
        setError('Your session expired or your account is no longer active. Please log in.');
        route('/login', true);
      }
      return Promise.reject(failure);
    });
    api
      .get('/api/auth/me')
      .then(({ data }) => {
        if (active) {
          currentUser.current = data.user;
          setUser(data.user);
        }
      })
      .catch((failure) => {
        if (active && failure.response?.status !== 401) setError(errorMessage(failure));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      api.interceptors.response.eject(interceptor);
    };
  }, []);

  useEffect(() => {
    if (!userId) {
      setSocket(null);
      return undefined;
    }
    const connection = io({ transports: ['websocket'], autoConnect: false });
    let retry;
    function expire() {
      if (!currentUser.current) return;
      currentUser.current = null;
      setUser(null);
      setNotice('');
      setError('Your session expired or your account is no longer active. Please log in.');
      route('/login', true);
    }
    function connectionError(failure) {
      if (failure.data?.code === REALTIME_ERROR_CODE.UNAUTHORIZED) expire();
      else if (failure.data?.code === REALTIME_ERROR_CODE.UNAVAILABLE) {
        clearTimeout(retry);
        retry = setTimeout(() => connection.connect(), 5000);
      }
    }
    function connected() {
      clearTimeout(retry);
    }
    connection.on('session-expired', expire);
    connection.on('connect_error', connectionError);
    connection.on('connect', connected);
    setSocket(connection);
    connection.connect();
    return () => {
      connection.off('session-expired', expire);
      connection.off('connect_error', connectionError);
      connection.off('connect', connected);
      clearTimeout(retry);
      connection.disconnect();
    };
  }, [userId]);

  function login(account) {
    currentUser.current = account;
    setUser(account);
    setError('');
    setNotice('');
    route('/', true);
  }

  function registered(account) {
    setNotice(
      account.active
        ? 'Administrator account created. You can now log in.'
        : 'Account created. An administrator must activate it before you can log in.',
    );
    setError('');
    route('/login', true);
  }

  async function logout() {
    try {
      await api.post('/api/auth/logout');
      currentUser.current = null;
      setUser(null);
      setError('');
      setNotice('');
      route('/login', true);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  if (loading)
    return (
      <main class="container py-5 text-center">
        <div class="spinner-border text-primary my-5" role="status">
          <span class="visually-hidden">Loading...</span>
        </div>
      </main>
    );
  return (
    <>
      <Navbar user={user} pathname={pathname} onLogout={logout} />
      <main class="container py-4 pb-5">
        {error && (
          <div class="alert alert-danger" role="alert">
            {error}
          </div>
        )}
        <RealtimeContext.Provider value={socket}>
          <Router onChange={({ url }) => setPathname(url.split('?')[0])}>
            <Protected path="/" user={user}>
              <Status user={user} />
            </Protected>
            <Protected path="/status" user={user}>
              <Status user={user} />
            </Protected>
            <Protected path="/blocked-ips" user={user}>
              <BlockedIps user={user} />
            </Protected>
            <Protected path="/users" user={user}>
              <Users user={user} />
            </Protected>
            <Protected path="/subscriptions" user={user}>
              <Subscriptions user={user} />
            </Protected>
            <Protected path="/destinations" user={user}>
              <Destinations user={user} />
            </Protected>
            <PublicOnly path="/login" user={user}>
              <Login onLogin={login} notice={notice} />
            </PublicOnly>
            <PublicOnly path="/register" user={user}>
              <Register onRegistered={registered} />
            </PublicOnly>
            <section default class="text-center py-5">
              <h1 class="display-6">Page not found</h1>
              <p class="text-body-secondary">The page you were looking for does not exist.</p>
              <Link href="/" class="btn btn-primary">
                Go to status
              </Link>
            </section>
          </Router>
        </RealtimeContext.Provider>
      </main>
    </>
  );
}

render(<App />, document.getElementById('app'));
