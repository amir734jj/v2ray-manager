import { useEffect, useState } from 'preact/hooks';
import lodash from 'lodash';
import prettyBytes from 'pretty-bytes';
import { DIAGNOSTICS_EVENT_TYPE, DIAGNOSTICS_SEVERITY, DIAGNOSTICS_SIDE } from '@v2ray-manager/gateway/shared';
import { DateTime } from 'luxon';
import { errorMessage } from '..';
import { Table } from './index.ts';

function eventLabel(event) {
  if (event.type === DIAGNOSTICS_EVENT_TYPE.REJECTED) return `Upgrade rejected (HTTP ${event.statusCode})`;
  if (event.gatewayReason) return 'Gateway closed tunnel';
  if (event.socketError) {
    return `${event.socketError.side === DIAGNOSTICS_SIDE.UPSTREAM ? 'Upstream' : 'Client-facing'} socket error`;
  }
  if (event.statusCode !== null && event.statusCode !== 101)
    return `Upstream rejected upgrade (HTTP ${event.statusCode})`;
  if (event.hadError) return 'Socket closed with an error';
  return 'Socket closed (cause not established)';
}

function Timestamp({ value }) {
  return value ? <time dateTime={value}>{value}</time> : 'Not observed';
}

function Bytes({ value }) {
  return value === null ? 'Not observed' : <span class="font-monospace">{prettyBytes(value, { binary: true })}</span>;
}

function diagnosticsBadge(stale, diagnostics) {
  if (stale) return { className: 'text-bg-warning', label: 'Snapshot stale / awaiting update' };
  if (diagnostics?.enabled) return { className: 'text-bg-primary', label: 'Recording events' };
  if (diagnostics) return { className: 'text-bg-secondary', label: 'Recording disabled' };
  return { className: 'text-bg-secondary', label: 'Unavailable' };
}

function emptyEventsMessage(stale, diagnostics) {
  if (stale) return 'No matching events in the last received snapshot.';
  if (diagnostics.enabled) return 'No matching events captured. This does not establish that browsing is healthy.';
  return 'Incident recording is disabled.';
}

function SocketError({ event }) {
  if (event.socketError) {
    return (
      <>
        {event.socketError.side}:{' '}
        <span class="font-monospace">
          {event.socketError.code}
          {event.socketError.syscall ? ` (${event.socketError.syscall})` : ''}
        </span>
      </>
    );
  }
  if (event.hadError) return 'Socket reported an error without a captured code';
  return 'No socket error captured';
}

export default function TunnelDiagnostics({ status, connections, lastUpdatedAt, stale }) {
  const [subscription, setSubscription] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  useEffect(() => setCopied(false), [lastUpdatedAt, subscription, stale, status.diagnostics?.enabled]);
  const { diagnostics } = status;
  const badge = diagnosticsBadge(stale, diagnostics);
  const names = new Map(lodash.map(connections, (connection): [string, string] => [connection.id, connection.name]));
  lodash.forEach(diagnostics?.recentEvents ?? [], (event) => {
    if (event.tunnelId && !names.has(event.tunnelId))
      names.set(event.tunnelId, event.subscriptionName ?? event.tunnelId);
  });
  const events = lodash.filter(
    diagnostics?.recentEvents ?? [],
    (event) => !subscription || event.tunnelId === subscription,
  );

  async function copy() {
    setCopied(false);
    setCopyError('');
    const report = {
      capturedAt: DateTime.now().toUTC().toISO()!,
      lastDashboardUpdateAt: lastUpdatedAt,
      dashboardDataStale: stale,
      subscriptionId: subscription || null,
      gateway: {
        startedAt: status.startedAt,
        uptimeSeconds: status.uptimeSeconds,
        totals: status.totals,
        resources: status.resources,
        traffic: status.traffic,
      },
      diagnostics: {
        enabled: diagnostics.enabled,
        eventLimit: diagnostics.eventLimit,
        lastEventLoopDelay: diagnostics.lastEventLoopDelay,
        recentEvents: events,
      },
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopied(true);
    } catch (error) {
      setCopyError(`Could not copy diagnostics: ${errorMessage(error)}`);
    }
  }

  return (
    <section class="card mb-4" aria-labelledby="tunnel-diagnostics">
      <div class="card-body">
        <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
          <h2 class="h4 mb-0" id="tunnel-diagnostics">
            Tunnel diagnostics
          </h2>
          <span class={`badge ${badge.className}`}>{badge.label}</span>
        </div>
        <p class="small text-body-secondary">
          Last dashboard update (UTC): <Timestamp value={lastUpdatedAt} />. A dashboard reconnect is not proof of a
          tunnel disconnect.
        </p>
        {!diagnostics && (
          <div class="alert alert-warning" role="alert">
            The gateway did not provide diagnostics. Deploy the updated gateway to enable this panel.
          </div>
        )}
        {diagnostics && (
          <>
            {!diagnostics.enabled && (
              <div class="alert alert-info">
                Set <code>GATEWAY_TUNNEL_DIAGNOSTICS=true</code> on the gateway deployment to capture incidents.
              </div>
            )}
            <p class="small text-body-secondary">
              Latest {diagnostics.eventLimit} closures/rejections, kept only in gateway memory and cleared on restart.{' '}
              Ordinary closures are not necessarily failures. Client-facing means the gateway socket toward Coolify or a
              direct client; the first observed closing side is evidence, not a definitive root cause.
            </p>
            {diagnostics.lastEventLoopDelay && (
              <p class="small">
                Last observed gateway event-loop delay:{' '}
                <strong class="font-monospace">{diagnostics.lastEventLoopDelay.lagMs.toFixed(1)} ms</strong> at{' '}
                <Timestamp value={diagnostics.lastEventLoopDelay.observedAt} />. This is a historical observation, not a
                current health verdict.
              </p>
            )}
            <div class="d-flex flex-column flex-sm-row align-items-sm-end gap-2 mb-3">
              <div class="flex-grow-1">
                <label class="form-label" htmlFor="diagnostic-subscription">
                  Filter subscription
                </label>
                <select
                  id="diagnostic-subscription"
                  class="form-select"
                  value={subscription}
                  onChange={(event) => setSubscription(event.currentTarget.value)}
                >
                  <option value="">All subscriptions / unassigned attempts</option>
                  {lodash.map(
                    lodash.sortBy(
                      Array.from(names),
                      ([, name]) => name.toLowerCase(),
                      ([id]) => id,
                    ),
                    ([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ),
                  )}
                </select>
              </div>
              <button type="button" class="btn btn-outline-secondary flex-shrink-0" onClick={copy}>
                {copied ? 'Copied report' : 'Copy diagnostic report'}
              </button>
            </div>
            {copyError && (
              <div class="alert alert-danger" role="alert">
                {copyError}
              </div>
            )}
            <Table headings={['Observed (UTC)', 'Subscription / IP', 'Protocol', 'Event details']}>
              {lodash.map(events, (event, index) => (
                // Events can repeat within the same millisecond; the index keeps otherwise-identical rows distinct.
                // eslint-disable-next-line react/no-array-index-key
                <tr key={`${event.connectionId}:${event.type}:${event.observedAt}:${index}`}>
                  <td class="small text-nowrap">
                    <Timestamp value={event.observedAt} />
                  </td>
                  <td class="text-break">
                    {event.subscriptionName ?? 'Unassigned attempt'}
                    <div>{event.ip ? <code>{event.ip}</code> : 'IP unavailable'}</div>
                  </td>
                  <td>{event.protocol ? <span class="font-monospace">{event.protocol}</span> : 'Unknown'}</td>
                  <td>
                    <details>
                      <summary>
                        <span
                          class={`badge ${event.severity === DIAGNOSTICS_SEVERITY.WARNING ? 'text-bg-warning' : 'text-bg-secondary'}`}
                        >
                          {eventLabel(event)}
                        </span>
                      </summary>
                      <dl class="small mt-2 mb-0">
                        <dt>Connection ID</dt>
                        <dd class="text-break">
                          {event.connectionId == null ? (
                            'Not assigned'
                          ) : (
                            <span class="font-monospace">{event.connectionId}</span>
                          )}
                        </dd>
                        <dt>Gateway reason</dt>
                        <dd>
                          {event.gatewayReason ? (
                            <span class="font-monospace">{event.gatewayReason}</span>
                          ) : (
                            'Not observed'
                          )}
                        </dd>
                        <dt>First observed close</dt>
                        <dd>
                          {event.firstObservedClose
                            ? `${event.firstObservedClose.side}: ${event.firstObservedClose.event}`
                            : 'Not observed'}
                        </dd>
                        <dt>Socket error</dt>
                        <dd>
                          <SocketError event={event} />
                        </dd>
                        <dt>Upgrade HTTP status</dt>
                        <dd>{event.statusCode ?? 'Not observed'}</dd>
                        <dt>Upstream handshake / tunnel duration</dt>
                        <dd>
                          {event.handshakeMs === null ? (
                            'Not observed'
                          ) : (
                            <span class="font-monospace">{event.handshakeMs.toFixed(1)} ms</span>
                          )}
                          {' / '}
                          {event.durationMs === null ? (
                            'Not observed'
                          ) : (
                            <span class="font-monospace">{(event.durationMs / 1000).toFixed(1)} s</span>
                          )}
                        </dd>
                        <dt>Socket upload / download</dt>
                        <dd>
                          <Bytes value={event.uploadBytes} /> / <Bytes value={event.downloadBytes} />
                        </dd>
                        <dt>Upstream socket upload / download</dt>
                        <dd>
                          <Bytes value={event.upstreamUploadBytes} /> / <Bytes value={event.upstreamDownloadBytes} />
                        </dd>
                        <dt>Immediate peer / upstream</dt>
                        <dd class="text-break">
                          {event.socketPeerIp ? (
                            <span class="font-monospace">{event.socketPeerIp}</span>
                          ) : (
                            'Not observed'
                          )}
                          {' / '}
                          {event.upstreamAddress ? (
                            <span class="font-monospace">
                              {event.upstreamAddress}:{event.upstreamPort}
                            </span>
                          ) : (
                            'Not observed'
                          )}
                        </dd>
                        {event.maxConcurrentIps !== null && (
                          <>
                            <dt>Observed active IPs / limit</dt>
                            <dd>
                              {event.activeIpCount ?? 'Unknown'} / {event.maxConcurrentIps}
                            </dd>
                          </>
                        )}
                      </dl>
                    </details>
                  </td>
                </tr>
              ))}
              {!events.length && (
                <tr>
                  <td colSpan={4}>{emptyEventsMessage(stale, diagnostics)}</td>
                </tr>
              )}
            </Table>
            <p class="small text-body-secondary mb-0">
              Reports exclude credentials, subscription URLs, cookies, and payloads, but include IPs and subscription
              names. Share only with trusted support.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
