import { useEffect, useState } from 'preact/hooks';
import { isAxiosError } from 'axios';
import lodash from 'lodash';
import prettyBytes from 'pretty-bytes';
import {
  COLLECTION_STATUS,
  CONNECTION_ACTION,
  DESTINATION_SUMMARY_STATUS,
  SYNC_STATUS,
  type SubscriptionTestJob,
} from '@v2ray-manager/gateway/shared';
import { api, errorMessage, formatDateTime, useResource } from '..';
import { SubscriptionDownloads, SubscriptionTrafficHistory, TrafficRate } from '../components';

function Timestamp({ value, empty = '' }) {
  return value ? <time dateTime={value}>{formatDateTime(value)}</time> : empty;
}

function connectionStatus(connection, refreshError) {
  if (refreshError) {
    return {
      badgeClass: 'text-bg-secondary',
      title: 'Live connection status is unavailable; displayed data may be stale.',
      label: 'Status unknown',
    };
  }
  if (connection.gateway.openTunnels > 0) {
    return {
      badgeClass: 'text-bg-success',
      title: 'In use: at least one gateway tunnel is open.',
      label: 'Online',
    };
  }
  return {
    badgeClass: 'text-bg-danger',
    title: 'No gateway tunnels are currently open.',
    label: 'Offline',
  };
}

function ConnectionStatusBadge({ connection, refreshError }) {
  const status = connectionStatus(connection, refreshError);
  return (
    <span class={`badge ${status.badgeClass}`} title={status.title}>
      {status.label}
    </span>
  );
}

function destinationStatusMessage(data) {
  if (data.destinationStats?.status === COLLECTION_STATUS.ERROR)
    return 'Domain collection is unavailable or incomplete.';
  if (data.destinationStats?.status === COLLECTION_STATUS.LOADING) return 'Waiting for the V2Ray destination stream...';
  return `No domains observed in the last ${data.destinationRetentionHours} hours.`;
}

function CoreBytes({ value, status }) {
  if (value === null) return status === COLLECTION_STATUS.ERROR ? 'Unavailable' : 'Collecting...';
  return (
    <span class="font-monospace" title={`${value} bytes`}>
      {prettyBytes(Number(value), { binary: true })}
    </span>
  );
}

function IpLimitForm({ connection, busy, onSave }) {
  const [limit, setLimit] = useState(String(connection.maxConcurrentIps));
  useEffect(() => setLimit(String(connection.maxConcurrentIps)), [connection.maxConcurrentIps]);
  return (
    <form
      class="mt-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(`/api/connections/${connection.id}/${CONNECTION_ACTION.LIMITS}`, {
          maxConcurrentIps: Number(limit),
        });
      }}
    >
      <label class="form-label" htmlFor={`ip-limit-${connection.id}`}>
        Concurrent IP limit
      </label>
      <div class="d-flex flex-column flex-sm-row gap-2">
        <input
          id={`ip-limit-${connection.id}`}
          class="form-control"
          type="number"
          min="0"
          max="2147483647"
          step="1"
          required
          value={limit}
          disabled={busy}
          onInput={(event) => setLimit(event.currentTarget.value)}
        />
        <button
          class="btn btn-outline-primary flex-shrink-0"
          type="submit"
          disabled={busy || Number(limit) === connection.maxConcurrentIps}
        >
          Save limit
        </button>
      </div>
    </form>
  );
}

function TrafficHistoryPanel({ connection }) {
  const [open, setOpen] = useState(false);
  return (
    <div class="mt-3">
      <button
        type="button"
        class="btn btn-outline-secondary"
        aria-expanded={open}
        aria-controls={`traffic-history-${connection.id}`}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? 'Hide traffic history graph' : 'Show traffic history graph'}
      </button>
      <div id={`traffic-history-${connection.id}`} hidden={!open}>
        {open && <SubscriptionTrafficHistory connectionId={connection.id} name={connection.name} />}
      </div>
    </div>
  );
}

function SubscriptionTest({
  connection,
}: {
  connection: { id: string; enabled: boolean; syncStatus: string };
}) {
  const [job, setJob] = useState<SubscriptionTestJob | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .get<SubscriptionTestJob>(`/api/connections/${connection.id}/test`)
      .then(
        ({ data }) => {
          if (active) setJob(data);
        },
        (failure: unknown) => {
          if (active && (!isAxiosError(failure) || failure.response?.status !== 404)) setError(errorMessage(failure));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [connection.id]);

  useEffect(() => {
    if (job?.status !== 'running') return undefined;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const { data } = await api.get<SubscriptionTestJob>(`/api/connections/${connection.id}/test`);
        if (active) {
          setError('');
          setJob(data);
        }
      } catch (failure: unknown) {
        if (active) {
          if (isAxiosError(failure) && failure.response?.status === 404) {
            setJob(null);
            setError('The test result is no longer available. Start a new test.');
          } else {
            setError(errorMessage(failure));
            setJob((current) => (current ? { ...current } : null));
          }
        }
      }
    }, 2000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [connection.id, job]);

  async function start() {
    setStarting(true);
    setError('');
    setJob(null);
    try {
      const { data } = await api.post<SubscriptionTestJob>(`/api/connections/${connection.id}/test`);
      setJob(data);
    } catch (failure: unknown) {
      setError(errorMessage(failure));
    } finally {
      setStarting(false);
    }
  }

  return (
    <div class="mt-3">
      <button
        type="button"
        class="btn btn-outline-primary"
        onClick={start}
        disabled={
          loading ||
          starting ||
          job?.status === 'running' ||
          !connection.enabled ||
          connection.syncStatus !== SYNC_STATUS.APPLIED
        }
      >
        {starting || job?.status === 'running' ? 'Testing subscription...' : 'Test subscription'}
      </button>
      <p class="small text-body-secondary mt-2 mb-0">
        Tests each profile from the gateway server; results may differ on your device or network.
        {(!connection.enabled || connection.syncStatus !== SYNC_STATUS.APPLIED) &&
          ' Enable and synchronize this subscription before testing.'}
      </p>
      {job?.status === 'running' && <p role="status">Testing connection profiles. This may take several minutes.</p>}
      {(error || job?.status === 'error') && (
        <div class="alert alert-danger mt-2" role="alert">
          Subscription test: {error || job?.error}
        </div>
      )}
      {job?.status === 'complete' && job.report && (
        <div class="mt-2" role="status">
          <p>
            {job.report.passed}/{job.report.total} profiles passed. Tested <Timestamp value={job.report.testedAt} />.
          </p>
          <p class="small text-body-secondary text-break">Target: {job.report.target}</p>
          <ul class="list-unstyled mb-0">
            {job.report.results.map((result) => (
              <li key={result.key} class="text-break">
                <strong class={result.ok ? 'text-success' : 'text-danger'}>{result.ok ? 'PASS' : 'FAIL'}</strong>
                {' '}
                {result.label}
                {result.status !== null && ` — HTTP ${result.status}`}
                {result.ms !== null && `, ${result.ms} ms`}
                {result.error && ` — ${result.error}`}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function SubscriptionList() {
  const { data, error: refreshError, loading, refresh } = useResource('/api/connections');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(null);
  const [name, setName] = useState('');
  const [maxConcurrentIps, setMaxConcurrentIps] = useState('0');

  async function perform(path, body = undefined) {
    setBusy(true);
    setError('');
    try {
      await api.post(path, body);
      if (path === '/api/connections') {
        setName('');
        setMaxConcurrentIps('0');
      }
      refresh();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  function change(connection, action) {
    if (
      action === CONNECTION_ACTION.RESET &&
      // eslint-disable-next-line no-alert
      !window.confirm(
        `Reset credentials for ${connection.name}? Existing profiles and the subscription URL will stop working.`,
      )
    )
      return;
    if (
      action === CONNECTION_ACTION.RESET_STATS &&
      // eslint-disable-next-line no-alert
      !window.confirm(
        `Reset accumulated upload and download totals for ${connection.name} to zero? This cannot be undone. Traffic history, active connections and credentials will not change.`,
      )
    )
      return;
    if (
      action === CONNECTION_ACTION.SUBSCRIPTION &&
      // eslint-disable-next-line no-alert
      !window.confirm(
        `Replace the subscription URL for ${connection.name}? The old URL will stop updating, but existing tunnel profiles will continue working.`,
      )
    )
      return;
    if (
      action === CONNECTION_ACTION.DELETE &&
      // eslint-disable-next-line no-alert
      !window.confirm(
        `Permanently delete ${connection.name}? Its subscription URL and existing profiles will stop working, and active tunnels will be closed. This cannot be undone.`,
      )
    )
      return;
    perform(`/api/connections/${connection.id}/${action}`);
  }

  function rename(connection) {
    // eslint-disable-next-line no-alert
    const newName = window.prompt('New subscription name', connection.name);
    if (newName !== null) perform(`/api/connections/${connection.id}/${CONNECTION_ACTION.RENAME}`, { name: newName });
  }

  async function copySubscription(url) {
    setError('');
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
    } catch {
      setError('Could not copy the subscription URL. Select and copy it from its field.');
    }
  }

  return (
    <>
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
      <form
        class="card card-body shadow-sm mb-4"
        onSubmit={(event) => {
          event.preventDefault();
          perform('/api/connections', { name, maxConcurrentIps: Number(maxConcurrentIps) });
        }}
      >
        <h2 class="h5 mb-3">Create a subscription</h2>
        <div class="d-flex flex-column flex-sm-row align-items-sm-end gap-2">
          <div class="flex-grow-1">
            <label class="form-label" htmlFor="subscription-name">
              Subscription name
            </label>
            <input
              id="subscription-name"
              class="form-control"
              value={name}
              required
              maxLength={128}
              disabled={busy}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </div>
          <div>
            <label class="form-label" htmlFor="subscription-ip-limit">
              Concurrent IP limit
            </label>
            <input
              id="subscription-ip-limit"
              class="form-control"
              type="number"
              min="0"
              max="2147483647"
              step="1"
              required
              value={maxConcurrentIps}
              disabled={busy}
              onInput={(event) => setMaxConcurrentIps(event.currentTarget.value)}
            />
          </div>
          <button class="btn btn-primary flex-shrink-0" type="submit" disabled={busy || !name.trim()}>
            Create subscription
          </button>
        </div>
      </form>
      {loading && (
        <p class="d-flex align-items-center gap-2 text-body-secondary" role="status">
          <span class="spinner-border spinner-border-sm" aria-hidden="true" />
          Loading subscriptions...
        </p>
      )}
      {data?.tunnelError && (
        <div class="alert alert-danger" role="alert">
          {data.tunnelError}
        </div>
      )}
      {data?.coreStats?.error && (
        <div class="alert alert-warning" role="alert">
          {data.coreStats.error}
        </div>
      )}
      {data?.destinationStats?.error && (
        <div class="alert alert-warning" role="alert">
          {data.destinationStats.error}
        </div>
      )}
      {data?.coreStats?.sampledAt && (
        <p class="small text-body-secondary">
          Core snapshot: <Timestamp value={data.coreStats.sampledAt} />
          {data.coreStats.status === COLLECTION_STATUS.ERROR && ' (stale)'}
        </p>
      )}
      {data?.connections.length === 0 && (
        <div class="card card-body shadow-sm text-center text-body-secondary py-5">
          <p class="fw-semibold mb-1">No subscriptions yet</p>
          <p class="mb-0">Create your first subscription above to get a private subscription URL.</p>
        </div>
      )}
      {data && (
        <div class="d-grid gap-4">
          {lodash.map(data.connections, (connection) => (
            <article class="card shadow-sm" key={connection.id} aria-labelledby={`connection-${connection.id}`}>
              <div class="card-body">
                <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
                  <div class="mw-100">
                    <h2 class="h5 mb-1 text-break" id={`connection-${connection.id}`}>
                      {connection.name}
                    </h2>
                    <div class="small text-body-secondary">
                      Created <Timestamp value={connection.createdAt} />
                    </div>
                  </div>
                  <div class="d-flex flex-wrap gap-2">
                    <ConnectionStatusBadge connection={connection} refreshError={refreshError} />
                    <span class="badge text-bg-secondary">
                      {`${connection.enabled ? 'Enabled' : 'Paused'} / ${connection.syncStatus}`}
                    </span>
                  </div>
                </div>
                {connection.syncError && (
                  <div class="alert alert-danger text-break" role="alert">
                    {connection.syncError}
                  </div>
                )}
                <div class="mb-3">
                  <div class="form-label fw-semibold">Private subscription URL</div>
                  {connection.subscriptionUrl ? (
                    <div class="d-flex flex-column flex-sm-row gap-2">
                      <input
                        id={`subscription-${connection.id}`}
                        class="form-control font-monospace flex-grow-1"
                        style={{ minWidth: 0 }}
                        aria-label={`Private subscription URL for ${connection.name}`}
                        value={connection.subscriptionUrl}
                        readOnly
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        class="btn btn-outline-primary flex-shrink-0"
                        onClick={() => copySubscription(connection.subscriptionUrl)}
                      >
                        {copied === connection.subscriptionUrl ? 'Copied' : 'Copy URL'}
                      </button>
                    </div>
                  ) : (
                    <p class="small text-body-secondary mb-0">
                      This older URL cannot be recovered. Replace it once to display a new URL here; the old URL will
                      stop working.
                    </p>
                  )}
                  {connection.subscriptionUrl && (
                    <SubscriptionDownloads
                      key={`${connection.subscriptionUrl}:${connection.enabled}:${connection.syncStatus}`}
                      connection={connection}
                    />
                  )}
                </div>
                <dl class="row row-cols-1 row-cols-sm-2 row-cols-lg-4 g-3 mb-0">
                  <div class="col">
                    <dt class="small text-body-secondary">Open tunnels</dt>
                    <dd class="mb-0 font-monospace">{connection.gateway.openTunnels}</dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Active IPs</dt>
                    <dd class="mb-0">
                      <span class="font-monospace">{connection.activeIps} / </span>
                      {connection.maxConcurrentIps === 0 ? (
                        'unlimited'
                      ) : (
                        <span class="font-monospace">{connection.maxConcurrentIps}</span>
                      )}
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Gateway upload</dt>
                    <dd class="mb-0">
                      <TrafficRate value={connection.gateway.traffic.uploadBytesPerSecond} />
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Gateway download</dt>
                    <dd class="mb-0">
                      <TrafficRate value={connection.gateway.traffic.downloadBytesPerSecond} />
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Last observed traffic</dt>
                    <dd class="mb-0">
                      <Timestamp value={connection.gateway.lastTrafficAt} empty="Not observed" />
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">
                      {connection.gateway.connectedSince ? 'Connected since' : 'Previous connection since'}
                    </dt>
                    <dd class="mb-0">
                      <Timestamp
                        value={connection.gateway.connectedSince ?? connection.gateway.lastConnectedSince}
                        empty="No previous connection"
                      />
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Core upload total</dt>
                    <dd class="mb-0">
                      <CoreBytes value={connection.coreTraffic?.uploadBytes ?? null} status={data.coreStats?.status} />
                    </dd>
                  </div>
                  <div class="col">
                    <dt class="small text-body-secondary">Core download total</dt>
                    <dd class="mb-0">
                      <CoreBytes
                        value={connection.coreTraffic?.downloadBytes ?? null}
                        status={data.coreStats?.status}
                      />
                    </dd>
                  </div>
                </dl>
                <TrafficHistoryPanel connection={connection} />
                <SubscriptionTest connection={connection} />
                <div class="mt-3">
                  <h3 class="h6">Connected IPs</h3>
                  {connection.connectedIps.length ? (
                    <ul
                      class="list-unstyled d-flex flex-wrap gap-2 mb-0"
                      aria-label={`Connected IPs for ${connection.name}`}
                    >
                      {lodash.map(connection.connectedIps, (ip) => (
                        <li key={ip}>
                          <code class="text-break">{ip}</code>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p class="text-body-secondary mb-0">No IPs currently connected.</p>
                  )}
                </div>
                <details class="mt-3">
                  <summary class="h6">Recent destinations ({data.destinationRetentionHours} hours)</summary>
                  <p class="small text-body-secondary mt-2">
                    Latest 50 observed domains, including background apps; not page URLs or proof of a visit.
                  </p>
                  {connection.destinationSummary?.status === DESTINATION_SUMMARY_STATUS.READY && (
                    <p class="mb-2">
                      <span class="fw-semibold">Activity summary: </span>
                      {connection.destinationSummary.sentence}
                    </p>
                  )}
                  {connection.recentDestinations?.length ? (
                    <ul class="list-unstyled mb-0" aria-label={`Recent destinations for ${connection.name}`}>
                      {lodash.map(connection.recentDestinations, (destination) => (
                        <li
                          key={destination.domain}
                          class="d-flex flex-column flex-sm-row justify-content-between gap-sm-3 mb-2"
                        >
                          <code class="text-break">{destination.domain}</code>
                          <span class="small text-body-secondary flex-shrink-0">
                            <Timestamp value={destination.lastSeen} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p class="text-body-secondary mb-0">{destinationStatusMessage(data)}</p>
                  )}
                </details>
                <IpLimitForm connection={connection} busy={busy} onSave={perform} />
              </div>
              <div class="card-footer bg-transparent d-flex flex-wrap gap-2">
                <button
                  type="button"
                  class="btn btn-sm btn-outline-secondary"
                  disabled={busy}
                  onClick={() => rename(connection)}
                >
                  Rename
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-warning"
                  disabled={busy}
                  onClick={() =>
                    change(connection, connection.enabled ? CONNECTION_ACTION.PAUSE : CONNECTION_ACTION.RESUME)
                  }
                >
                  {connection.enabled ? 'Pause' : 'Resume'}
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-outline-danger"
                  disabled={busy}
                  onClick={() => change(connection, CONNECTION_ACTION.RESET)}
                >
                  Reset credentials
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-outline-danger"
                  disabled={busy}
                  onClick={() => change(connection, CONNECTION_ACTION.RESET_STATS)}
                >
                  Reset traffic totals
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-outline-primary"
                  disabled={busy}
                  onClick={() => change(connection, CONNECTION_ACTION.SUBSCRIPTION)}
                >
                  Replace subscription URL
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() => change(connection, CONNECTION_ACTION.DELETE)}
                >
                  Delete subscription
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}

export default function Subscriptions({ user }) {
  return (
    <section aria-label="Subscription management">
      <div class="mb-4">
        <h1 class="h2 mb-1">Subscriptions</h1>
        <p class="text-body-secondary mb-0">
          Create subscription URLs, monitor live tunnels and manage the profiles clients download.
        </p>
      </div>
      {user.admin ? (
        <SubscriptionList />
      ) : (
        <div class="alert alert-warning" role="alert">
          Administrator access is required.
        </div>
      )}
    </section>
  );
}
