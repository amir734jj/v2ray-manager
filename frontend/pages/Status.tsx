import { Fragment, type ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { Link } from 'preact-router/match';
import lodash from 'lodash';
import prettyBytes from 'pretty-bytes';
import { IP_DETAILS_STATUS, UNKNOWN } from '@v2ray-manager/gateway/shared';
import { api, errorMessage, formatDateTime, useResource } from '..';
import {
  GlobeMap,
  ProtocolTransportMatrix,
  ResourceCharts,
  SubscriptionTrafficHistory,
  Table,
  TrafficRate as Rate,
  TunnelDiagnostics,
} from '../components';

type StatCardProps = {
  label: string;
  children: ComponentChildren;
  className?: string;
};

function StatCard({ label, children, className = 'col-12 col-sm-4' }: StatCardProps) {
  return (
    <div class={className}>
      <div class="card h-100 shadow-sm">
        <div class="card-body">
          <p class="small text-uppercase text-body-secondary fw-semibold mb-2">{label}</p>
          <div class="fs-2 fw-semibold lh-sm">{children}</div>
        </div>
      </div>
    </div>
  );
}

StatCard.defaultProps = { className: 'col-12 col-sm-4' };

function Counters({ rows, countries = false }) {
  const visibleRows = lodash.orderBy(
    lodash.filter(rows, (row) => row.active !== 0 || row.total !== 0 || row.errors !== 0),
    countries ? ['total', 'code'] : ['active', 'protocol', 'transport'],
    countries ? ['desc', 'asc'] : ['desc', 'asc', 'asc'],
  );
  return (
    <Table
      headings={[
        countries ? 'Country' : 'Protocol',
        countries ? 'Code' : 'Transport',
        'Open client sockets',
        'Connection attempts',
        'Proxy failures',
      ]}
    >
      {lodash.map(visibleRows, (row) => (
        <tr key={countries ? row.code : `${row.protocol}-${row.transport}`}>
          <th scope="row" class={countries ? undefined : 'font-monospace'}>
            {countries ? row.name : row.protocol}
          </th>
          <td class="font-monospace">{countries ? row.code : row.transport.toUpperCase()}</td>
          <td class="font-monospace">{row.active}</td>
          <td class="font-monospace">{row.total}</td>
          <td class="font-monospace">{row.errors}</td>
        </tr>
      ))}
      {!visibleRows.length && (
        <tr>
          <td colSpan={5} class="text-center text-body-secondary py-4">
            No connections yet.
          </td>
        </tr>
      )}
    </Table>
  );
}

function ipProvider(details) {
  if (details?.status === IP_DETAILS_STATUS.READY) return details.isp || details.organization || 'Unknown';
  if (details?.status === IP_DETAILS_STATUS.LOADING) return 'Looking up...';
  return 'Unavailable';
}

function IpLocation({ details, countries }) {
  if (details?.status === IP_DETAILS_STATUS.READY) {
    return lodash.join(lodash.compact([details.city, details.region, details.country]), ', ') || 'Unknown';
  }
  const messages = {
    [IP_DETAILS_STATUS.LOADING]: 'Looking up...',
    [IP_DETAILS_STATUS.NOT_PUBLIC]: 'Not a public IP',
    [IP_DETAILS_STATUS.RATE_LIMITED]: 'Lookup rate limited; retrying later',
  };
  return (
    <>
      {lodash.join(
        lodash.map(
          lodash.filter(countries, (country) => country.code !== UNKNOWN),
          (country) => `${country.name} (${country.code})`,
        ),
        ', ',
      )}
      <div class="small text-body-secondary">{messages[details?.status] || 'Lookup unavailable; retrying later'}</div>
    </>
  );
}

function OnlineSubscriptions({ resource }) {
  const { data, error, loading } = resource;
  const online = lodash.sortBy(
    data ? lodash.filter(data.connections, (connection) => connection.gateway.openTunnels > 0) : [],
    (connection) => connection.name.toLowerCase(),
    'id',
  );
  const activeProtocolTransports = lodash.flatMap(online, (connection) =>
    lodash.map(connection.gateway.activeProtocolTransports ?? [], (item) => ({
      ...item,
      subscriptionName: connection.name,
    })),
  );

  return (
    <section class="mb-5" aria-labelledby="online-subscriptions">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <h2 class="h4 mt-4" id="online-subscriptions">
          Online subscriptions
        </h2>
        <Link href="/subscriptions" class="btn btn-sm btn-outline-secondary">
          Manage subscriptions
        </Link>
      </div>
      <p class="text-body-secondary">
        Online means at least one gateway tunnel is open, not proof that browsing works. Connections update live;
        throughput is sampled every 5 seconds.
      </p>
      {error && (
        <div class="alert alert-danger" role="alert">
          Subscription status:
          {error}
        </div>
      )}
      {data?.tunnelError && (
        <div class="alert alert-warning" role="alert">
          {data.tunnelError}
        </div>
      )}
      {loading && <p role="status">Loading online subscriptions...</p>}
      {data && (
        <>
          <div class="d-grid d-sm-none gap-2">
            {lodash.map(online, (connection) => (
              <article class="border rounded p-3" key={connection.id}>
                <div class="d-flex justify-content-between align-items-start gap-2">
                  <h3 class="h6 mb-0 text-break">{connection.name}</h3>
                  <span class={`badge text-nowrap ${error ? 'text-bg-secondary' : 'text-bg-success'}`}>
                    {error ? 'Unknown (stale)' : 'Online'}
                  </span>
                </div>
                <dl class="row mb-0 mt-3 small">
                  <dt class="col-4">Connected IPs</dt>
                  <dd class="col-8 mb-2">
                    {connection.connectedIps.length ? (
                      lodash.map(connection.connectedIps, (ip) => (
                        <code class="d-block text-break font-monospace" key={ip}>
                          {ip}
                        </code>
                      ))
                    ) : (
                      <span class="text-body-secondary">None</span>
                    )}
                  </dd>
                  <dt class="col-4">Open tunnels</dt>
                  <dd class="col-8 mb-0 font-monospace">{connection.gateway.openTunnels}</dd>
                </dl>
              </article>
            ))}
            {!online.length && (
              <p class="border rounded p-4 mb-0 text-center text-body-secondary">
                {error
                  ? 'No online subscriptions in the last received snapshot.'
                  : 'No subscriptions currently online.'}
              </p>
            )}
          </div>
          <div class="d-none d-sm-block">
            <Table
              headings={[
                'Subscription',
                'Status',
                'Connected IPs',
                'Open tunnels',
                'Upload',
                'Download',
                'Connected since',
              ]}
            >
              {lodash.map(online, (connection) => (
                <tr key={connection.id}>
                  <th scope="row">
                    <div class="text-break">{connection.name}</div>
                  </th>
                  <td>
                    <span class={`badge ${error ? 'text-bg-secondary' : 'text-bg-success'}`}>
                      {error ? 'Unknown (stale)' : 'Online'}
                    </span>
                  </td>
                  <td>
                    {lodash.map(connection.connectedIps, (ip) => (
                      <div key={ip}>
                        <code class="text-break">{ip}</code>
                      </div>
                    ))}
                  </td>
                  <td class="font-monospace">{connection.gateway.openTunnels}</td>
                  <td class="text-nowrap">
                    <Rate value={connection.gateway.traffic.uploadBytesPerSecond} />
                  </td>
                  <td class="text-nowrap">
                    <Rate value={connection.gateway.traffic.downloadBytesPerSecond} />
                  </td>
                  <td>
                    {connection.gateway.connectedSince ? (
                      <time dateTime={connection.gateway.connectedSince}>
                        {formatDateTime(connection.gateway.connectedSince)}
                      </time>
                    ) : (
                      'Unknown'
                    )}
                  </td>
                </tr>
              ))}
              {!online.length && (
                <tr>
                  <td colSpan={7} class="text-center text-body-secondary py-4">
                    {error
                      ? 'No online subscriptions in the last received snapshot.'
                      : 'No subscriptions currently online.'}
                  </td>
                </tr>
              )}
            </Table>
          </div>
          <ProtocolTransportMatrix
            activeProtocolTransports={activeProtocolTransports}
            title="Active protocol / transport combinations"
          />
        </>
      )}
    </section>
  );
}

function SubscriptionUsage({ resource }) {
  const [selected, setSelected] = useState('');
  const [timeZone, setTimeZone] = useState('UTC');
  const connections = resource.data?.connections ?? [];
  const connection = lodash.find(connections, (item) => item.id === selected);
  return (
    <section class="mb-5" aria-labelledby="subscription-usage">
      <h2 class="h4 mt-4" id="subscription-usage">
        Subscription usage
      </h2>
      {resource.error && (
        <div class="alert alert-danger" role="alert">
          Subscription list:
          {resource.error}
        </div>
      )}
      {resource.loading && <p role="status">Loading subscriptions...</p>}
      {resource.data &&
        (connections.length ? (
          <>
            <div class="d-flex flex-wrap gap-2">
              <div>
                <label class="form-label" htmlFor="traffic-subscription">
                  Subscription
                </label>
                <select
                  id="traffic-subscription"
                  class="form-select w-auto"
                  value={connection?.id ?? ''}
                  onChange={(event) => setSelected(event.currentTarget.value)}
                >
                  <option value="">All subscriptions</option>
                  {lodash.map(connections, (item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label class="form-label" htmlFor="traffic-time-zone">
                  Time zone
                </label>
                <select
                  id="traffic-time-zone"
                  class="form-select w-auto"
                  value={timeZone}
                  onChange={(event) => setTimeZone(event.currentTarget.value)}
                >
                  <option value="UTC">UTC</option>
                  <option value="Asia/Tehran">Iran (Tehran)</option>
                </select>
              </div>
            </div>
            <SubscriptionTrafficHistory
              key={connection?.id ?? ''}
              connectionId={connection?.id}
              name={connection?.name ?? 'all subscriptions'}
              timeZone={timeZone}
            />
          </>
        ) : (
          <p class="text-body-secondary">No subscriptions available.</p>
        ))}
    </section>
  );
}

function SubscriptionNames({ connections, resource }) {
  if (!resource.data) return <span class="text-body-secondary">{resource.loading ? 'Loading...' : 'Unavailable'}</span>;
  const stale = resource.error || resource.data.tunnelError;
  return (
    <>
      {connections.length ? (
        lodash.map(connections, (connection) => (
          <div key={connection.id} class="text-break">
            {connection.name}
          </div>
        ))
      ) : (
        <span class="text-body-secondary">{stale ? 'Unavailable' : 'Unknown'}</span>
      )}
      {stale && connections.length > 0 && <div class="small text-body-secondary">Stale subscription details</div>}
    </>
  );
}

const transportLabels = { grpc: 'gRPC', httpupgrade: 'HTTPUpgrade', xhttp: 'XHTTP' };

function ConnectionType({ protocol, transport }) {
  return (
    <span class="font-monospace text-nowrap">
      {protocol.toUpperCase()} / {transportLabels[transport] ?? transport.toUpperCase()}
    </span>
  );
}

function StatusContent({ user, subscriptionResource = null }) {
  const { data: status, error: refreshError, loading, refresh, lastUpdatedAt } = useResource('/api/status.json');
  const [expandedIp, setExpandedIp] = useState(new URLSearchParams(window.location.search).get('client'));
  const [showHistory, setShowHistory] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const subscriptionsByIp = new Map();
  const subscriptionsById = new Map();
  for (const connection of subscriptionResource?.data?.connections ?? []) {
    subscriptionsById.set(connection.id, connection);
    for (const ip of connection.connectedIps) {
      if (!subscriptionsByIp.has(ip)) subscriptionsByIp.set(ip, []);
      subscriptionsByIp.get(ip).push(connection);
    }
  }
  for (const [ip, connections] of subscriptionsByIp) {
    subscriptionsByIp.set(
      ip,
      lodash.sortBy(connections, (connection) => connection.name.toLowerCase(), 'id'),
    );
  }
  const clientGroups = user.admin
    ? lodash.sortBy(
        status?.clientGroups ?? [],
        (group) => !subscriptionsByIp.has(group.ip),
        (group) => subscriptionsByIp.get(group.ip)?.[0]?.name.toLowerCase() ?? '',
        'ip',
      )
    : (status?.clientGroups ?? []);
  const clientColumns = 8 + (user.admin ? 1 : 0) + (user.admin && status?.blocklistAvailable ? 1 : 0);

  async function block(ip) {
    setBusy(true);
    setError('');
    try {
      await api.post('/api/blocklist/block', { ip });
      refresh();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-4">
        <div>
          <h1 class="h2 mb-1">Gateway status</h1>
          <p class="text-body-secondary mb-0">
            Live connection counters. Throughput and CPU usage are sampled every 5 seconds.
          </p>
        </div>
        {status && (
          <div class="text-end">
            <span class="badge text-bg-success rounded-pill">Live</span>
            {lastUpdatedAt && (
              <div class="small text-body-secondary mt-1">
                Updated <time dateTime={lastUpdatedAt}>{formatDateTime(lastUpdatedAt)}</time>
              </div>
            )}
          </div>
        )}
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
          Loading status...
        </p>
      )}
      {status && (
        <>
          <section class="row g-3 mb-4" aria-label="Connection totals">
            {lodash.map(
              [
                ['Open client sockets', status.totals.active],
                ['Connection attempts', status.totals.total],
                ['Proxy failures', status.totals.errors],
              ],
              ([label, value]) => (
                <StatCard key={label} label={label}>
                  <span class="font-monospace">{value}</span>
                </StatCard>
              ),
            )}
          </section>
          <div class="d-none d-lg-block mb-5">
            <GlobeMap clientGroups={status.clientGroups} />
          </div>
          {user.admin && (
            <>
              <button
                type="button"
                class="btn btn-outline-secondary mb-4"
                aria-expanded={showDiagnostics}
                aria-controls="tunnel-diagnostics-panel"
                onClick={() => setShowDiagnostics((visible) => !visible)}
              >
                {showDiagnostics ? 'Hide tunnel diagnostics' : 'Show tunnel diagnostics'}
              </button>
              <div id="tunnel-diagnostics-panel" hidden={!showDiagnostics}>
                {showDiagnostics && (
                  <TunnelDiagnostics
                    status={status}
                    connections={subscriptionResource?.data?.connections ?? []}
                    lastUpdatedAt={lastUpdatedAt}
                    stale={Boolean(refreshError || loading)}
                  />
                )}
              </div>
              <OnlineSubscriptions resource={subscriptionResource} />
              <SubscriptionUsage resource={subscriptionResource} />
            </>
          )}
          <h2 class="h4 mt-5">Gateway process resources</h2>
          <p class="text-body-secondary">
            CPU averages the latest sampling interval; 100% is one CPU core and usage can exceed 100%. Memory is for the
            gateway process only, not the host or container total.
          </p>
          <section class="row g-3 mb-4" aria-label="Gateway process resources">
            {lodash.map(
              [
                [
                  'CPU usage',
                  status.resources.cpuPercent === null ? null : `${status.resources.cpuPercent.toFixed(1)}%`,
                ],
                ['Resident memory (RSS)', prettyBytes(status.resources.memory.rssBytes, { binary: true })],
                ['JavaScript heap used', prettyBytes(status.resources.memory.heapUsedBytes, { binary: true })],
                ['JavaScript heap allocated', prettyBytes(status.resources.memory.heapTotalBytes, { binary: true })],
                ['Native/external memory', prettyBytes(status.resources.memory.externalBytes, { binary: true })],
                ['Array buffers', prettyBytes(status.resources.memory.arrayBuffersBytes, { binary: true })],
              ],
              ([label, value]) => (
                <StatCard key={label} label={label} className="col-12 col-sm-6 col-lg-3">
                  {value === null ? 'Collecting...' : <span class="font-monospace">{value}</span>}
                </StatCard>
              ),
            )}
          </section>
          {showDiagnostics && status.diagnostics?.transportMemory && (
            <>
              <h3 class="h5 mt-4">Transport memory diagnostics</h3>
              <section class="row g-3 mb-4" aria-label="Transport memory diagnostics">
                {lodash.map(
                  [
                    ['Tracked sockets', status.diagnostics.transportMemory.trackedSockets?.toLocaleString()],
                    ['Subscription tunnel groups', status.diagnostics.transportMemory.tunnelGroups?.toLocaleString()],
                    ['gRPC sessions', status.diagnostics.transportMemory.grpc?.sessions?.toLocaleString()],
                    ['HTTPUpgrade sockets', status.diagnostics.transportMemory.httpUpgrade?.sockets?.toLocaleString()],
                    ['XHTTP HTTP/2 sessions', status.diagnostics.transportMemory.xhttp?.http2Sessions?.toLocaleString()],
                    ['XHTTP sessions', status.diagnostics.transportMemory.xhttp?.sessions?.toLocaleString()],
                    ['XHTTP packets', status.diagnostics.transportMemory.xhttp?.packets?.toLocaleString()],
                    [
                      'XHTTP buffered',
                      prettyBytes(status.diagnostics.transportMemory.xhttp?.bufferedBytes ?? 0, { binary: true }),
                    ],
                  ],
                  ([label, value]) => (
                    <StatCard key={label} label={label} className="col-12 col-sm-6 col-lg-3">
                      <span class="font-monospace">{value ?? '0'}</span>
                    </StatCard>
                  ),
                )}
              </section>
            </>
          )}
          <h2 class="h4 mt-4">V2Ray process memory</h2>
          <p class="text-body-secondary">
            Reported by V2Ray&apos;s StatsService every 5 seconds. Heap used is Go heap in use; runtime memory is memory
            obtained from the OS by the V2Ray process, not the Docker container total.
          </p>
          <section class="row g-3 mb-4" aria-label="V2Ray process memory">
            {lodash.map(
              [
                [
                  'V2Ray heap used',
                  status.v2rayMemory?.allocBytes == null
                    ? null
                    : prettyBytes(status.v2rayMemory.allocBytes, { binary: true }),
                ],
                [
                  'V2Ray runtime memory',
                  status.v2rayMemory?.sysBytes == null
                    ? null
                    : prettyBytes(status.v2rayMemory.sysBytes, { binary: true }),
                ],
              ],
              ([label, value]) => (
                <StatCard key={label} label={label} className="col-12 col-sm-6">
                  {value === null ? 'Collecting...' : <span class="font-monospace">{value}</span>}
                </StatCard>
              ),
            )}
          </section>
          <h2 class="h4 mt-4">Proxy throughput</h2>
          <p class="text-body-secondary">Average over the latest five-second sample, measured at the gateway socket.</p>
          <section class="row g-3 mb-4" aria-label="Proxy throughput">
            {lodash.map(
              [
                ['Upload (client to proxy)', status.traffic.uploadBytesPerSecond],
                ['Download (proxy to client)', status.traffic.downloadBytesPerSecond],
              ],
              ([label, value]) => (
                <StatCard key={label} label={label} className="col-12 col-sm-6">
                  <Rate value={value} />
                </StatCard>
              ),
            )}
          </section>
          <button
            type="button"
            class="btn btn-outline-secondary mb-4"
            aria-expanded={showHistory}
            aria-controls="resource-history"
            onClick={() => setShowHistory((visible) => !visible)}
          >
            {showHistory ? 'Hide history graphs' : 'Show history graphs'}
          </button>
          <div id="resource-history" hidden={!showHistory}>
            {showHistory && <ResourceCharts />}
          </div>
          <Counters rows={status.connections} />
          <h2 class="h4 mt-5" id="active-clients">
            Active clients by IP
          </h2>
          {status.clientDetails.omitted > 0 && (
            <div class="alert alert-warning" role="status">
              Showing details for {status.clientDetails.shown} of {status.totals.active} open sockets (limit{' '}
              {status.clientDetails.limit}). {status.clientDetails.omitted} sockets are omitted from IP groups; protocol
              and country totals still include every socket.
            </div>
          )}
          <p class="text-body-secondary">
            One group per IP, not per person or device. Expand to see sockets. User-Agent may be missing or spoofed and
            does not reliably identify a device model.
          </p>
          {user.admin && (
            <p class="text-body-secondary">
              Subscriptions lists every subscription currently using each IP. Rows are sorted by subscription name;
              shared IPs use their first name, and IP address breaks ties. Expand a row to see the subscription
              associated with each connection.
            </p>
          )}
          <div class="card shadow-sm">
            <div class="card-body p-0">
              <Table
                className="active-clients-table"
                headings={[
                  'IP address',
                  ...(user.admin ? ['Subscriptions'] : []),
                  'Location',
                  'ISP / Network',
                  'Protocol / Transport',
                  status.clientDetails.omitted ? 'Displayed sockets' : 'Open client sockets',
                  'Upload',
                  'Download',
                  'Details',
                  ...(user.admin && status.blocklistAvailable ? ['Actions'] : []),
                ]}
              >
                {lodash.map(clientGroups, (group) => (
                  <Fragment key={group.ip}>
                    <tr>
                      <th scope="row" class="font-monospace">
                        {group.ip}
                      </th>
                      {user.admin && (
                        <td>
                          <SubscriptionNames
                            connections={subscriptionsByIp.get(group.ip) ?? []}
                            resource={subscriptionResource}
                          />
                        </td>
                      )}
                      <td>
                        <IpLocation details={group.ipDetails} countries={group.countries} />
                      </td>
                      <td>{ipProvider(group.ipDetails)}</td>
                      <td>
                        {lodash.map(group.protocolTransports, (type) => (
                          <div key={`${type.protocol}-${type.transport}`}>
                            <ConnectionType protocol={type.protocol} transport={type.transport} />
                          </div>
                        ))}
                      </td>
                      <td>
                        <span class="font-monospace">{group.active}</span>
                        {group.traffic.sampledSockets < group.active && (
                          <div class="small text-body-secondary">
                            <span class="font-monospace">
                              {group.traffic.sampledSockets}/{group.active}
                            </span>{' '}
                            sampled
                          </div>
                        )}
                      </td>
                      <td class="text-nowrap">
                        <Rate value={group.traffic.uploadBytesPerSecond} />
                      </td>
                      <td class="text-nowrap">
                        <Rate value={group.traffic.downloadBytesPerSecond} />
                      </td>
                      <td>
                        <button
                          type="button"
                          class="btn btn-sm btn-outline-secondary text-nowrap"
                          aria-expanded={expandedIp === group.ip}
                          aria-label={`${expandedIp === group.ip ? 'Hide' : 'View'} connections for ${group.ip}`}
                          onClick={() => {
                            const ip = expandedIp === group.ip ? null : group.ip;
                            setExpandedIp(ip);
                            window.history.replaceState(
                              null,
                              '',
                              `${window.location.pathname}${ip ? `?client=${encodeURIComponent(ip)}` : ''}#active-clients`,
                            );
                          }}
                        >
                          {expandedIp === group.ip ? 'Hide' : 'View'}
                        </button>
                      </td>
                      {user.admin && status.blocklistAvailable && (
                        <td>
                          <button
                            type="button"
                            class="btn btn-sm btn-outline-danger text-nowrap"
                            disabled={busy}
                            onClick={() => block(group.ip)}
                          >
                            Block IP
                          </button>
                        </td>
                      )}
                    </tr>
                    {expandedIp === group.ip && (
                      <tr>
                        <td colSpan={clientColumns}>
                          {group.ipDetails?.status === IP_DETAILS_STATUS.READY && (
                            <dl class="row mb-3">
                              {lodash.map(
                                [
                                  ['Organization', group.ipDetails.organization],
                                  ['Timezone', group.ipDetails.timezone, true],
                                  ['Postal code', group.ipDetails.postal, true],
                                  [
                                    'Approximate coordinates',
                                    group.ipDetails.latitude !== null && group.ipDetails.longitude !== null
                                      ? `${group.ipDetails.latitude}, ${group.ipDetails.longitude}`
                                      : null,
                                    true,
                                  ],
                                ],
                                ([label, value, technical]) => (
                                  <Fragment key={label}>
                                    <dt class="col-sm-3">{label}</dt>
                                    <dd class={value && technical ? 'col-sm-9 font-monospace' : 'col-sm-9'}>
                                      {value || 'Unknown'}
                                    </dd>
                                  </Fragment>
                                ),
                              )}
                            </dl>
                          )}
                          <Table
                            headings={[
                              'Connection ID',
                              ...(user.admin ? ['Subscription'] : []),
                              'Protocol / Transport',
                              'Country',
                              'Upload',
                              'Download',
                              'Reported client (User-Agent)',
                              'Connected since (UTC)',
                              'Open for (seconds)',
                            ]}
                          >
                            {lodash.map(
                              lodash.orderBy(
                                lodash.filter(status.clients, (client) => client.ip === group.ip),
                                ['connectedAt', 'connectionId'],
                                ['desc', 'asc'],
                              ),
                              (client) => (
                                <tr key={client.connectionId}>
                                  <th scope="row" class="font-monospace text-break">
                                    {client.connectionId}
                                  </th>
                                  {user.admin && (
                                    <td>
                                      <SubscriptionNames
                                        connections={
                                          subscriptionsById.has(client.subscriptionId)
                                            ? [subscriptionsById.get(client.subscriptionId)]
                                            : []
                                        }
                                        resource={subscriptionResource}
                                      />
                                    </td>
                                  )}
                                  <td>
                                    <ConnectionType protocol={client.protocol} transport={client.transport} />
                                  </td>
                                  <td>
                                    {client.countryName} (<span class="font-monospace">{client.countryCode}</span>)
                                  </td>
                                  <td class="text-nowrap">
                                    <Rate value={client.traffic.uploadBytesPerSecond} />
                                  </td>
                                  <td class="text-nowrap">
                                    <Rate value={client.traffic.downloadBytesPerSecond} />
                                  </td>
                                  <td class="font-monospace text-break">{client.userAgent}</td>
                                  <td>
                                    <time dateTime={client.connectedAt}>{client.connectedAt}</time>
                                  </td>
                                  <td class="font-monospace">{client.elapsedSeconds}</td>
                                </tr>
                              ),
                            )}
                          </Table>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {!status.clientGroups.length && (
                  <tr>
                    <td colSpan={clientColumns} class="text-center text-body-secondary py-4">
                      No active client connections.
                    </td>
                  </tr>
                )}
              </Table>
            </div>
          </div>
          {status.blocklistAvailable && (
            <p class="mt-3">
              <Link href="/blocked-ips">View blocked IPs</Link>
            </p>
          )}
          <h2 class="h4 mt-5">Connections by country</h2>
          <p class="text-body-secondary">
            Uses trusted Cloudflare country data, falling back to IP geolocation. Pending or unavailable lookups appear
            as Unknown.
          </p>
          <Counters rows={status.countries} countries />
          <footer class="mt-5 pt-3 border-top small text-body-secondary">
            <p>
              Started <time dateTime={status.startedAt}>{status.startedAt}</time> - Uptime{' '}
              <span class="font-monospace">{status.uptimeSeconds}s</span> -{' '}
              <a href="/api/status.json" data-native>
                JSON snapshot
              </a>
            </p>
            <p>Counts reset on restart. Healthy listeners do not prove authenticated browsing works.</p>
          </footer>
        </>
      )}
    </>
  );
}

function AdministratorStatus({ user }) {
  const subscriptionResource = useResource('/api/connections');
  return <StatusContent user={user} subscriptionResource={subscriptionResource} />;
}

export default function Status({ user }) {
  return user.admin ? <AdministratorStatus user={user} /> : <StatusContent user={user} />;
}
