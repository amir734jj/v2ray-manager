import { useState } from 'preact/hooks';
import lodash from 'lodash';
import { api, errorMessage, useResource } from '..';
import { Table } from '../components';

export default function BlockedIps({ user }) {
  const { data: status, error: refreshError, loading, refresh } = useResource('/api/status.json');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function change(path, ip) {
    setBusy(true);
    setError('');
    try {
      await api.post(path, { ip });
      refresh();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div class="mb-4">
        <h1 class="h2 mb-1">Blocked IPs</h1>
        <p class="text-body-secondary mb-0">
          Blocks persist and immediately disconnect proxy sockets, not management sessions. An IP may be shared. Behind
          Cloudflare, enable trusted client headers or you may block the proxy IP.
        </p>
      </div>
      {error && (
        <div class="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      {refreshError && (
        <div class="alert alert-danger" role="alert">
          {refreshError}
        </div>
      )}
      {loading && (
        <p class="d-flex align-items-center gap-2 text-body-secondary" role="status">
          <span class="spinner-border spinner-border-sm" aria-hidden="true" />
          Loading blocked IPs...
        </p>
      )}
      {status && !status.blocklistAvailable && (
        <div class="alert alert-secondary" role="status">
          Blocklist controls are unavailable.
        </div>
      )}
      {status?.blocklistAvailable && (
        <>
          {user.admin && (
            <form
              class="card card-body shadow-sm mb-4"
              onSubmit={(event) => {
                event.preventDefault();
                change('/api/blocklist/block', new FormData(event.currentTarget).get('ip'));
              }}
            >
              <label class="form-label fw-semibold" htmlFor="block-ip">
                Block an IP address
              </label>
              <div class="d-flex flex-column flex-sm-row gap-2">
                <input
                  class="form-control font-monospace flex-grow-1"
                  id="block-ip"
                  name="ip"
                  placeholder="IPv4 or IPv6 address"
                  required
                  maxLength={45}
                />
                <button class="btn btn-danger flex-shrink-0" type="submit" disabled={busy}>
                  Block IP
                </button>
              </div>
            </form>
          )}
          <div class="card shadow-sm">
            <div class="card-body p-0">
              <Table headings={['IP address', ...(user.admin ? ['Action'] : [])]}>
                {lodash.map(status.blockedIPs, (ip) => (
                  <tr key={ip}>
                    <th scope="row" class="font-monospace">
                      {ip}
                    </th>
                    {user.admin && (
                      <td>
                        <button
                          type="button"
                          class="btn btn-sm btn-outline-success"
                          disabled={busy}
                          onClick={() => change('/api/blocklist/unblock', ip)}
                        >
                          Unblock IP
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
                {!status.blockedIPs.length && (
                  <tr>
                    <td colSpan={user.admin ? 2 : 1} class="text-center text-body-secondary py-4">
                      No blocked IPs.
                    </td>
                  </tr>
                )}
              </Table>
            </div>
          </div>
        </>
      )}
    </>
  );
}
