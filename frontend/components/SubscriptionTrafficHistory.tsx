import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import prettyBytes from 'pretty-bytes';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import uPlot from 'uplot';
import { COLLECTION_STATUS, TRAFFIC_HISTORY_RANGE } from '@v2ray-manager/gateway/shared';
import { api, errorMessage, secondsToJsDate } from '..';

const ranges = [
  [TRAFFIC_HISTORY_RANGE.D30, 'Last 30 days'],
  [TRAFFIC_HISTORY_RANGE.D7, 'Last 7 days'],
  [TRAFFIC_HISTORY_RANGE.H24, 'Last 24 hours'],
  [TRAFFIC_HISTORY_RANGE.H6, 'Last 6 hours'],
];
const formatBytes = (value) => prettyBytes(Number(value), { binary: true });
const metrics = [
  ['both', 'Upload and download'],
  ['upload', 'Upload'],
  ['download', 'Download'],
];
const palette = [
  '#6ea8fe',
  '#75b798',
  '#ffda6a',
  '#ea868f',
  '#a98eda',
  '#6edff6',
  '#feb272',
  '#e685b5',
  '#79dfc1',
  '#c5b3e6',
];
const downloadDash = [6, 4];

function timeTickValues(plot, values, format, fontFamily) {
  const context = plot.ctx;
  const pixelRatio = uPlot.pxRatio;
  let previousRight = -Infinity;
  context.save();
  context.font = `${12 * pixelRatio}px ${fontFamily}`;
  const labels = lodash.map(values, (value) => {
    const label = format.format(value * 1000);
    const position = plot.valToPos(value, 'x', true);
    const halfWidth = context.measureText(label).width / 2;
    const left = position - halfWidth;
    const right = position + halfWidth;
    if (left < 0 || right > context.canvas.width || left < previousRight + 8 * pixelRatio) return null;
    previousRight = right;
    return label;
  });
  context.restore();
  return labels;
}

type TrafficLine = {
  label: string;
  color: string;
  values: (string | null)[];
  group?: { key: string; name: string };
  direction?: 'upload' | 'download';
  dash?: number[];
};

type TrafficHistorySubscription = {
  id: string;
  name?: string;
  uploadBytes: (string | null)[];
  downloadBytes: (string | null)[];
};

function linesFor(history, metric): TrafficLine[] {
  if (!history.subscriptions) {
    return [
      {
        label: 'Upload',
        color: '#6ea8fe',
        values: lodash.map(history.points, (point) => (point.recorded ? point.uploadBytes : null)),
      },
      {
        label: 'Download',
        color: '#75b798',
        values: lodash.map(history.points, (point) => (point.recorded ? point.downloadBytes : null)),
      },
    ];
  }
  const subscriptions = history.subscriptions as TrafficHistorySubscription[];
  return lodash.flatMap(subscriptions, (subscription, index): TrafficLine[] => {
    const name = subscription.name ?? subscription.id;
    const color = palette[index % palette.length];
    const group = { key: subscription.id, name };
    return [
      ...(metric === 'download'
        ? []
        : [
            {
              label: `${name} - Upload`,
              color,
              group,
              direction: 'upload' as const,
              values: subscription.uploadBytes,
            },
          ]),
      ...(metric === 'upload'
        ? []
        : [
            {
              label: `${name} - Download`,
              color,
              dash: downloadDash,
              group,
              direction: 'download' as const,
              values: subscription.downloadBytes,
            },
          ]),
    ];
  });
}

function legendGroups(lines) {
  const groups = new Map();
  lodash.forEach(lines, (line, index) => {
    if (!line.group) return;
    if (!groups.has(line.group.key)) groups.set(line.group.key, { ...line.group, color: line.color, lines: [] });
    groups.get(line.group.key).lines.push({ ...line, index });
  });
  return Array.from(groups.values());
}

function isolatedSamples(plot, seriesIndex) {
  const values = plot.data[seriesIndex];
  const indices = lodash.filter(
    lodash.times(values.length),
    (index) => values[index] != null && values[index - 1] == null && values[index + 1] == null,
  );
  return indices.length ? indices : null;
}

function TrafficPlot({ history, lines, name, timeDisplay }) {
  const container = useRef(null);
  const chart = useRef(null);
  const currentTimeDisplay = useRef(timeDisplay);
  const signature = JSON.stringify(lodash.map(lines, (line) => [line.label, line.color, line.dash]));
  const groups = useMemo(() => legendGroups(lines), [lines]);
  const grouped = groups.length > 0;
  const [hidden, setHidden] = useState(() => new Set());
  const hiddenRef = useRef(hidden);
  const [cursorIndex, setCursorIndex] = useState(null);

  function toggle(group) {
    const next = new Set(hiddenRef.current);
    if (next.has(group.key)) next.delete(group.key);
    else next.add(group.key);
    hiddenRef.current = next;
    setHidden(next);
    const plot = chart.current;
    if (plot) {
      const { min, max } = plot.scales.y;
      plot.batch(() => {
        for (const line of group.lines) plot.setSeries(line.index + 1, { show: !next.has(group.key) });
        plot.setScale('y', { min, max });
      });
    }
  }

  useEffect(() => {
    const styles = getComputedStyle(container.current);
    const color = styles.getPropertyValue('--bs-body-color').trim() || '#adb5bd';
    const fontFamily = styles.getPropertyValue('--font-geist-mono').trim();
    const tickFont = `12px ${fontFamily}`;
    const plot = new uPlot(
      {
        width: Math.max(1, container.current.clientWidth),
        height: 230,
        tzDate: secondsToJsDate,
        scales: { x: { time: true, min: history.start / 1000, max: history.end / 1000 }, y: { range: [0, 1] } },
        axes: [
          {
            stroke: color,
            font: tickFont,
            space: 120,
            grid: { stroke: 'rgba(128, 128, 128, 0.2)' },
            values: (instance, values) =>
              timeTickValues(instance, values, currentTimeDisplay.current.ticks, fontFamily),
          },
          {
            stroke: color,
            font: tickFont,
            grid: { stroke: 'rgba(128, 128, 128, 0.2)' },
            size: 85,
            values: (_plot, values) => lodash.map(values, (value) => formatBytes(value)),
          },
        ],
        series: [
          {
            label: 'Time',
            value: (_plot, value) => (value == null ? '—' : currentTimeDisplay.current.format(value * 1000)),
          },
          ...lodash.map(lines, (line) => ({
            label: line.label,
            stroke: line.color,
            width: 2,
            dash: line.dash,
            spanGaps: true,
            show: !line.group || !hiddenRef.current.has(line.group.key),
            points: {
              show: false,
              filter: isolatedSamples,
              fill: line.color,
              size: 6,
            },
            value: (_plot, value) => (value == null ? '—' : formatBytes(value)),
          })),
        ],
        legend: { show: !grouped },
        hooks: grouped ? { setCursor: [(current) => setCursorIndex(current.cursor.idx ?? null)] } : {},
      },
      [[], ...lodash.map(lines, () => [])],
      container.current,
    );
    chart.current = plot;
    document.fonts.ready.then(() => {
      if (chart.current === plot) plot.redraw(false, true);
    });
    const observer = new ResizeObserver((entries) => {
      const width = Math.floor(entries[0].contentRect.width);
      if (width > 0) plot.setSize({ width, height: 230 });
    });
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      plot.destroy();
      chart.current = null;
    };
    // The chart instance is rebuilt only when the line signature changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  useEffect(() => {
    if (!chart.current) return;
    const plot = chart.current;
    const series = lodash.map(lines, (line) =>
      lodash.map(line.values, (value) => (value == null ? null : Number(value))),
    );
    plot.setData([lodash.map(history.points, (point) => point.timestamp / 1000), ...series], false);
    plot.setScale('x', { min: history.start / 1000, max: history.end / 1000 });
    const maximum = lodash.reduce(
      series,
      (max, values) => lodash.reduce(values, (top, value) => Math.max(top, value ?? 0), max),
      0,
    );
    plot.setScale('y', { min: 0, max: maximum || 1 });
  }, [history, lines]);

  useEffect(() => {
    if (currentTimeDisplay.current === timeDisplay) return;
    currentTimeDisplay.current = timeDisplay;
    const plot = chart.current;
    plot.redraw(false, true);
    if (plot.legend.show) plot.setLegend({});
  }, [timeDisplay]);

  const cursorPoint = cursorIndex == null ? null : history.points[cursorIndex];
  return (
    <>
      <div
        ref={container}
        role="img"
        aria-label={`Traffic history for ${name}; exact values are available in the table below`}
      />
      {grouped && (
        <div
          class="d-flex flex-wrap justify-content-center align-items-center gap-3 small mt-2"
          aria-label="Chart legend"
        >
          <span class="text-body-secondary">
            {cursorPoint ? (
              <time dateTime={DateTime.fromMillis(cursorPoint.timestamp, { zone: 'utc' }).toISO()!}>
                {timeDisplay.format(cursorPoint.timestamp)}
              </time>
            ) : (
              'Solid line: upload. Dashed line: download.'
            )}
          </span>
          {lodash.map(groups, (group) => (
            <button
              type="button"
              key={group.key}
              aria-pressed={!hidden.has(group.key)}
              class="btn btn-link btn-sm p-0 text-body text-decoration-none"
              style={{ opacity: hidden.has(group.key) ? 0.4 : 1 }}
              title={hidden.has(group.key) ? `Show ${group.name}` : `Hide ${group.name}`}
              onClick={() => toggle(group)}
            >
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-block',
                  width: '1em',
                  height: '1em',
                  marginRight: '0.35em',
                  verticalAlign: '-0.15em',
                  border: `2px solid ${group.color}`,
                }}
              />
              {group.name}
              {cursorPoint &&
                lodash.map(group.lines, (line) => (
                  <span key={line.direction} class="ms-1 font-monospace text-body-secondary">
                    {line.direction === 'upload' ? '↑' : '↓'}{' '}
                    {line.values[cursorIndex] == null ? '—' : formatBytes(line.values[cursorIndex])}
                  </span>
                ))}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export default function SubscriptionTrafficHistory({ connectionId, name, timeZone = 'UTC' }) {
  const [range, setRange] = useState<string>(TRAFFIC_HISTORY_RANGE.H6);
  const [metric, setMetric] = useState('both');
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [valuesOpen, setValuesOpen] = useState(false);

  useEffect(() => {
    let active = true;
    let pending = false;
    const controller = new AbortController();
    setHistory(null);
    setLoading(true);
    setError('');
    const path = connectionId ? `/api/connections/${connectionId}/traffic-history` : '/api/connections/traffic-history';
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await api.get(path, {
          params: { range },
          signal: controller.signal,
        });
        if (!connectionId && !lodash.isArray(response.data?.subscriptions)) {
          throw new Error('The gateway did not return per-subscription history.');
        }
        if (active) {
          setHistory(response.data);
          setError('');
        }
      } catch (failure) {
        if (active && !controller.signal.aborted)
          setError(`Traffic history unavailable; displayed data may be stale. ${errorMessage(failure)}`);
      } finally {
        pending = false;
        if (active) setLoading(false);
      }
    };
    load();
    const timer = setInterval(load, 30000);
    return () => {
      active = false;
      clearInterval(timer);
      controller.abort();
    };
  }, [connectionId, range, retry]);

  const timeDisplay = useMemo(() => {
    const label = timeZone === 'Asia/Tehran' ? 'Iran time' : 'UTC';
    const ticks = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
    });
    const points = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone });
    return { label, ticks, format: (timestamp) => `${points.format(timestamp)} ${label}` };
  }, [timeZone]);
  const lines = useMemo(() => (history ? linesFor(history, metric) : []), [history, metric]);
  const hasData = lodash.some(lines, (line) => lodash.some(line.values, (value) => value != null));
  const rangeId = `traffic-range-${connectionId ?? 'all'}`;
  return (
    <div class="my-3" aria-label={`Traffic history for ${name}`}>
      <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
        <label class="form-label mb-0" htmlFor={rangeId}>
          Time range
        </label>
        <select
          id={rangeId}
          class="form-select w-auto"
          value={range}
          onChange={(event) => setRange(event.currentTarget.value)}
        >
          {lodash.map(ranges, ([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {!connectionId && (
          <>
            <label class="form-label mb-0" htmlFor="traffic-metric-all">
              Traffic
            </label>
            <select
              id="traffic-metric-all"
              class="form-select w-auto"
              value={metric}
              onChange={(event) => setMetric(event.currentTarget.value)}
            >
              {lodash.map(metrics, ([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </>
        )}
      </div>
      <p class="small text-body-secondary">
        Authenticated V2Ray usage in 10-minute UTC intervals, not gateway throughput. Times are shown in{' '}
        {timeDisplay.label}. The current interval is incomplete. Older hourly totals remain at their original
        timestamps. Lines connect recorded samples across gaps; missing values remain unknown. Recorded intervals with
        no traffic are zero. The graph refreshes every 30 seconds.
        {!connectionId &&
          ' Each subscription has solid upload and dashed download lines. Click a legend entry to hide or show it.'}
      </p>
      {loading && <p role="status">Loading traffic history...</p>}
      {error && (
        <div class="alert alert-danger" role="alert">
          {error}{' '}
          <button type="button" class="btn btn-sm btn-outline-danger" onClick={() => setRetry((value) => value + 1)}>
            Retry
          </button>
        </div>
      )}
      {history?.coreStats?.status === COLLECTION_STATUS.ERROR && (
        <div class="alert alert-warning" role="status">
          {history.coreStats.error}
        </div>
      )}
      {history &&
        (hasData ? (
          <>
            <TrafficPlot history={history} lines={lines} name={name} timeDisplay={timeDisplay} />
            <details class="mt-2" open={valuesOpen} onToggle={(event) => setValuesOpen(event.currentTarget.open)}>
              <summary>View interval values</summary>
              {valuesOpen && (
                <div class="table-responsive mt-2" tabIndex={0} role="region" aria-label="Interval values">
                  <table class="table table-striped align-middle text-nowrap">
                    <thead>
                      <tr>
                        <th scope="col">Time ({timeDisplay.label})</th>
                        {lodash.map(lines, (line) => (
                          <th scope="col" key={line.label}>
                            {line.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {lodash.map(history.points, (point, index) => (
                        <tr key={point.timestamp}>
                          <th scope="row">
                            <time dateTime={DateTime.fromMillis(point.timestamp, { zone: 'utc' }).toISO()!}>
                              {timeDisplay.format(point.timestamp)}
                            </time>
                          </th>
                          {lodash.map(lines, (line) => (
                            <td
                              key={line.label}
                              title={line.values[index] == null ? undefined : `${line.values[index]} bytes`}
                            >
                              {line.values[index] == null ? (
                                'No samples'
                              ) : (
                                <span class="font-monospace">{formatBytes(line.values[index])}</span>
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </details>
          </>
        ) : (
          <p class="text-body-secondary">No traffic has been recorded in this time range.</p>
        ))}
    </div>
  );
}
