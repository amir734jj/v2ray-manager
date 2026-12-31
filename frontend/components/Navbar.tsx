import lodash from 'lodash';
import { Link } from 'preact-router/match';

type NavbarUser = { username: string; admin: boolean };

type NavbarLink = { href: string; label: string; active: boolean };

type NavbarProps = {
  user: NavbarUser | null;
  pathname: string;
  onLogout: () => void;
};

function BrandMark() {
  return (
    <svg
      class="me-2"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.7 2.5 4 5.5 4 9s-1.3 6.5-4 9c-2.7-2.5-4-5.5-4-9s1.3-6.5 4-9z" />
    </svg>
  );
}

export default function Navbar({ user, pathname, onLogout }: NavbarProps) {
  const links: NavbarLink[] = user
    ? [
        { href: '/', label: 'Status', active: pathname === '/' || pathname === '/status' },
        { href: '/blocked-ips', label: 'Blocked IPs', active: pathname === '/blocked-ips' },
        ...(user.admin
          ? [
              { href: '/subscriptions', label: 'Subscriptions', active: pathname === '/subscriptions' },
              { href: '/destinations', label: 'Destinations', active: pathname === '/destinations' },
              { href: '/users', label: 'Users', active: pathname === '/users' },
            ]
          : []),
      ]
    : [
        { href: '/login', label: 'Log in', active: pathname === '/login' },
        { href: '/register', label: 'Register', active: pathname === '/register' },
      ];

  return (
    <nav class="navbar sticky-top bg-body-tertiary border-bottom" aria-label="Main navigation">
      <div class="container flex-wrap gap-2 py-2">
        <Link class="navbar-brand d-flex align-items-center fw-semibold m-0" href={user ? '/' : '/login'}>
          <BrandMark />
          Gateway Manager
        </Link>
        <ul class="nav nav-pills flex-nowrap overflow-auto gap-1 order-3 order-md-2 me-md-auto mb-0">
          {lodash.map(links, (link) => (
            <li class="nav-item" key={link.href}>
              <Link
                href={link.href}
                class={`nav-link text-nowrap${link.active ? ' active' : ''}`}
                aria-current={link.active ? 'page' : undefined}
              >
                {link.label}
              </Link>
            </li>
          ))}
        </ul>
        {user && (
          <div class="d-flex align-items-center gap-2 ms-md-auto order-2 order-md-3">
            <span class="navbar-text d-flex align-items-center gap-2 m-0">
              <span class="fw-semibold">{user.username}</span>
              <span
                class={`badge rounded-pill d-none d-xl-inline${user.admin ? ' text-bg-primary' : ' text-bg-secondary'}`}
              >
                {user.admin ? 'Administrator' : 'Viewer'}
              </span>
            </span>
            <button class="btn btn-sm btn-outline-secondary" type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
        )}
      </div>
    </nav>
  );
}
