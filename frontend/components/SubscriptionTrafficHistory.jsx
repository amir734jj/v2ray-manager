import { useEffect, useRef, useState } from 'preact/hooks';
import prettyBytes from 'pretty-bytes';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { api, errorMessage } from '../api.js';

const ranges = [['30d', 'Last 30 days'], ['7d', 'Last 7 days'], ['24h', 'Last 24 hours']];
const hourFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', timeZone: 'UTC' });
const fullHourFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
});
const formatBytes = value => prettyBytes(Number(value), { binary: true });
const pointTime = point => `${fullHourFormat.format(point.timestamp)} UTC`;

function TrafficPlot({ history, name }) {
  const container = useRef(null);
  const chart = useRef(null);

  useEffect(() => {
    const color = getComputedStyle(container.current).getPropertyValue('--bs-body-color').trim() || '#adb5bd';
    const plot = new uPlot({
      width: Math.max(1, container.current.clientWidth),
      height: 230,
      tzDate: timestamp => new Date(timestamp * 1000),
      scales: { x: { time: true, min: history.start / 1000, max: history.end / 1000 }, y: { range: [0, 1] } },
      axes: [
        { stroke: color, grid: { stroke: 'rgba(128, 128, 128, 0.2)' },
          values: (_plot, values) => values.map(value => hourFormat.format(value * 1000)) },
        { stroke: color, grid: { stroke: 'rgba(128, 128, 128, 0.2)' }, size: 85,
          values: (_plot, values) => values.map(formatBytes) },
      ],
      series: [
        { label: 'Hour (UTC)', value: (_plot, value) => value == null ? '—' : `${fullHourFormat.format(value * 1000)} UTC` },
        { label: 'Upload', stroke: '#6ea8fe', width: 2, points: { show: false },
          value: (_plot, value) => value == null ? '—' : formatBytes(value) },
        { label: 'Download', stroke: '#75b798', width: 2, points: { show: false },
          value: (_plot, value) => value == null ? '—' : formatBytes(value) },
      ],
    }, [[], [], []], container.current);
    chart.current = plot;
    const observer = new ResizeObserver(entries => {
      const width = Math.floor(entries[0].contentRect.width);
      if (width > 0) plot.setSize({ width, height: 230 });
    });
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      plot.destroy();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    if (!chart.current) return;
    const plot = chart.current;
    const points = history.points;
    plot.setData([
      points.map(point => point.timestamp / 1000),
      points.map(point => point.recorded ? Number(point.uploadBytes) : null),
      points.map(point => point.recorded ? Number(point.downloadBytes) : null),
    ], false);
    plot.setScale('x', { min: history.start / 1000, max: history.end / 1000 });
    const maximum = points.reduce((max, point) => Math.max(max, Number(point.uploadBytes), Number(point.downloadBytes)), 0);
    plot.setScale('y', { min: 0, max: maximum || 1 });
    plot.series[1].value = (_plot, value, _series, index) => value == null ? '—' : formatBytes(index == null ? value : points[index].uploadBytes);
    plot.series[2].value = (_plot, value, _series, index) => value == null ? '—' : formatBytes(index == null ? value : points[index].downloadBytes);
  }, [history]);

  return <div ref={container} role="img" aria-label={`Hourly upload and download traffic for ${name}; exact values are available in the table below`} />;
}

export default function SubscriptionTrafficHistory({ connectionId, name }) {
  const [range, setRange] = useState('30d');
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    let pending = false;
    const controller = new AbortController();
    setHistory(null);
    setLoading(true);
    setError('');
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await api.get(`/api/connections/${connectionId}/traffic-history`, {
          params: { range }, signal: controller.signal,
        });
        if (active) {
          setHistory(response.data);
          setError('');
        }
      } catch (failure) {
        if (active && !controller.signal.aborted) setError(`Traffic history unavailable; displayed data may be stale. ${errorMessage(failure)}`);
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

  const hasData = history?.points.some(point => point.recorded);
  return <div class="my-3" aria-label={`Hourly traffic for ${name}`}>
    <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
      <label class="form-label mb-0" for={`traffic-range-${connectionId}`}>Time range</label>
      <select id={`traffic-range-${connectionId}`} class="form-select w-auto" value={range}
        onChange={event => setRange(event.currentTarget.value)}>
        {ranges.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
    <p class="small text-body-secondary">Hourly authenticated V2Ray usage (UTC), not gateway throughput. Upload is client to proxy; download is proxy to client. The current hour is incomplete. Gaps mean no samples were recorded. The graph refreshes every 30 seconds.</p>
    {loading && <p role="status">Loading traffic history...</p>}
    {error && <div class="alert alert-danger" role="alert">{error} <button class="btn btn-sm btn-outline-danger" onClick={() => setRetry(value => value + 1)}>Retry</button></div>}
    {history?.coreStats?.status === 'error' && <div class="alert alert-warning" role="status">{history.coreStats.error}</div>}
    {history && (hasData ? <>
      <TrafficPlot history={history} name={name} />
      <details class="mt-2">
        <summary>View hourly values</summary>
        <div class="table-responsive mt-2"><table class="table table-striped align-middle">
          <thead><tr><th scope="col">Hour (UTC)</th><th scope="col">Upload</th><th scope="col">Download</th></tr></thead>
          <tbody>{history.points.map(point => <tr key={point.timestamp}>
            <th scope="row"><time dateTime={new Date(point.timestamp).toISOString()}>{pointTime(point)}</time></th>
            <td title={`${point.uploadBytes} bytes`}>{point.recorded ? formatBytes(point.uploadBytes) : 'No samples'}</td>
            <td title={`${point.downloadBytes} bytes`}>{point.recorded ? formatBytes(point.downloadBytes) : 'No samples'}</td>
          </tr>)}</tbody>
        </table></div>
      </details>
    </> : <p class="text-body-secondary">No hourly traffic has been recorded in this time range.</p>)}
  </div>;
}
