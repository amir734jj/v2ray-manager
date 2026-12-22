import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import uPlot from 'uplot';
import { api, errorMessage } from '../api.js';
import Table from '../components/Table.jsx';

const destinationRanges = [['6h', 'Last 6 hours'], ['24h', 'Last 24 hours']];
const destinationPalette = ['#6ea8fe', '#75b798', '#ffda6a', '#ea868f', '#a98eda', '#6edff6', '#feb272', '#e685b5', '#79dfc1', '#c5b3e6'];

function DestinationActivityPlot({ history }) {
  const container = useRef(null);
  const chart = useRef(null);
  const bounds = useRef(null);

  useEffect(() => {
    const styles = getComputedStyle(container.current);
    const color = styles.getPropertyValue('--bs-body-color').trim() || '#adb5bd';
    const fontFamily = styles.getPropertyValue('--font-geist-mono').trim();
    const tickFont = `12px ${fontFamily}`;
    const subscriptions = history.subscriptions ?? [];
    const plot = new uPlot({
      width: Math.max(1, container.current.clientWidth),
      height: 230,
      tzDate: timestamp => new Date(timestamp * 1000),
      scales: { x: { time: true }, y: { range: [0, 1] } },
      axes: [
        { stroke: color, font: tickFont, grid: { stroke: 'rgba(128, 128, 128, 0.2)' } },
        { stroke: color, font: tickFont, grid: { stroke: 'rgba(128, 128, 128, 0.2)' }, size: 70,
          values: (_plot, values) => values.map(value => Math.round(value).toLocaleString()) },
      ],
      series: [
        { label: 'Time', value: (_plot, value) => value == null ? '—' : new Date(value * 1000).toLocaleString() },
        ...subscriptions.map((subscription, index) => ({
          label: subscription.name ?? subscription.id,
          stroke: destinationPalette[index % destinationPalette.length],
          width: 2,
          points: { show: true, size: 5 },
          value: (_plot, value) => value == null ? '—' : Math.round(value).toLocaleString(),
        })),
      ],
    }, [[], ...subscriptions.map(() => [])], container.current);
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
  }, [history.bucketCount]);

  useEffect(() => {
    const plot = chart.current;
    if (!plot) return;
    const subscriptions = history.subscriptions ?? [];
    const timestamps = Array.from({ length: history.bucketCount }, (_, index) =>
      (history.start + (index + 1) * 60 * 60 * 1000) / 1000);
    plot.setData([timestamps, ...subscriptions.map(subscription => subscription.values)], false);
    plot.setScale('x', { min: timestamps[0], max: timestamps.at(-1) });
    const maximum = subscriptions.reduce((top, subscription) =>
      subscription.values.reduce((max, value) => Math.max(max, value), top), 0);
    plot.setScale('y', { min: 0, max: maximum || 1 });
    bounds.current = { start: timestamps[0], end: timestamps.at(-1) };
  }, [history]);

  return <>
    <div ref={container} role="img" aria-label="Domain observations per hourly interval for each subscription" />
    <button class="btn btn-sm btn-outline-secondary mt-2" onClick={() => {
      if (chart.current && bounds.current) {
        chart.current.setScale('x', { min: bounds.current.start, max: bounds.current.end });
      }
    }} aria-label="Reset zoom for domain activity history">Reset zoom</button>
  </>;
}

function RetentionForm({ hours, onSave }) {
  const [draft, setDraft] = useState(String(hours));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => setDraft(String(hours)), [hours]);

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      await api.post('/api/destinations/retention', { hours: Number(draft) });
      setSaved(true);
      onSave();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <div class="mb-4">
    <form class="d-flex flex-column flex-sm-row align-items-sm-end gap-2" onSubmit={save}>
      <div>
        <label class="form-label" for="destination-retention">Domain retention (hours)</label>
        <input id="destination-retention" class="form-control" type="number" min="1" step="1"
          required value={draft} disabled={busy} aria-describedby="destination-retention-help"
          onInput={event => {
            setDraft(event.currentTarget.value);
            setSaved(false);
          }} />
      </div>
      <button class="btn btn-outline-primary" type="submit" disabled={busy || Number(draft) === hours}>
        {busy ? 'Saving...' : 'Save retention'}
      </button>
    </form>
    <p id="destination-retention-help" class="small text-body-secondary mt-2">
      Applies to all subscriptions. Older domains expire after this many hours without another observation.
      Shortening retention removes older history; increasing it cannot restore deleted history.
    </p>
    {error && <div class="alert alert-danger" role="alert">{error}</div>}
    {saved && <p class="text-success" role="status">Domain retention saved.</p>}
  </div>;
}

function DestinationList() {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState({ query: '', cursors: [null] });
  const [range, setRange] = useState('24h');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retentionHours, setRetentionHours] = useState(null);

  function navigate(next) {
    setData(null);
    setLoading(true);
    setSearch(next);
  }

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setData(null);
    setError('');
    setLoading(true);
    api.get('/api/destinations', {
      params: { q: search.query, cursor: search.cursors.at(-1) ?? undefined, range },
      signal: controller.signal,
    }).then(response => {
      if (active) {
        setData(response.data);
        setRetentionHours(response.data.destinationRetentionHours);
      }
    }).catch(failure => {
      if (active && !controller.signal.aborted) setError(errorMessage(failure));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [search, range]);

  return <>
    {retentionHours !== null && <RetentionForm hours={retentionHours}
      onSave={() => navigate({ query: search.query, cursors: [null] })} />}
    <p class="text-body-secondary">
      All saved domains{retentionHours !== null ? ` from the last ${retentionHours} hours` : ''}, including background apps.
      One row per subscription and domain.
    </p>
    <form class="d-flex flex-column flex-sm-row align-items-sm-end gap-2 mb-3" onSubmit={event => {
      event.preventDefault();
      navigate({ query: draft.trim(), cursors: [null] });
    }}>
      <div class="flex-grow-1">
        <label class="form-label" for="destination-search">Domain or subscription name</label>
        <input id="destination-search" class="form-control" type="search" maxLength={253} value={draft}
          onInput={event => setDraft(event.currentTarget.value)} />
      </div>
      <button class="btn btn-primary" type="submit">Search</button>
      <button class="btn btn-outline-secondary" type="button" disabled={loading}
        onClick={() => navigate({ query: search.query, cursors: [null] })}>Refresh</button>
    </form>
    {error && <div class="alert alert-danger" role="alert">{error}</div>}
    {data?.destinationStats?.error && <div class="alert alert-warning" role="alert">{data.destinationStats.error}</div>}
    {data?.destinationStats?.status === 'loading' && <p role="status">Waiting for the V2Ray destination stream...</p>}
    {loading && <p role="status">Loading destinations...</p>}
    {data && <>
      <section class="mb-4" aria-label="Destination activity history">
        <div class="d-flex flex-wrap align-items-center gap-3 mb-2">
          <h2 class="h5 mb-0">Domain activity history</h2>
          <label for="destination-range">Time range</label>
          <select id="destination-range" class="form-select w-auto" value={range}
            onChange={event => setRange(event.currentTarget.value)}>
            {destinationRanges.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </div>
        <p class="small text-body-secondary">
          Domains observed in each hourly interval, grouped by subscription. Counts show the latest observation for each domain.
          The graph refreshes when the page is refreshed or the time range changes.
        </p>
        {data.destinationHistory?.subscriptions?.some(subscription =>
          subscription.values.some(value => value > 0)) ? <DestinationActivityPlot history={data.destinationHistory} />
          : <p class="text-body-secondary">No domains observed in this time range.</p>}
      </section>
      {data.destinationSummaries?.length > 0 && <section class="mb-4" aria-label="Subscription activity summaries">
        <h2 class="h5">Activity summaries</h2>
        <p class="small text-body-secondary">
          Classified locally from observed domains in the retained period. This describes domain patterns, not exact usage or guaranteed intent.
        </p>
        <div class="d-grid gap-2">
          {data.destinationSummaries.map(summary => <div class="border rounded p-3" key={summary.subscriptionId}>
            <div class="fw-semibold text-break">{summary.subscriptionName}</div>
            <p class="mb-1">{summary.sentence}</p>
            {summary.categories?.length > 0 && <p class="small text-body-secondary mb-0">
              {summary.categories.slice(0, 4).map((category, index) => <Fragment key={category.name}>
                {index > 0 && ' | '}{category.name} <span class="font-monospace">{category.percentage}%</span>
              </Fragment>)}
              {' '}— {summary.domainCount} domains in {summary.retentionHours} hours
            </p>}
          </div>)}
        </div>
      </section>}
      <Table headings={['Domain', 'Subscription', 'Last observed']}>
        {data.destinations.map(destination => <tr key={`${destination.subscriptionId}:${destination.domain}`}>
          <th scope="row"><code class="text-break">{destination.domain}</code></th>
          <td class="text-break">{destination.subscriptionName}</td>
          <td><time dateTime={destination.lastSeen}>{new Date(destination.lastSeen).toLocaleString()}</time></td>
        </tr>)}
        {!data.destinations.length && <tr><td colSpan={3}>
          {search.query ? `No matching destinations in the last ${data.destinationRetentionHours} hours.`
            : `No domains observed in the last ${data.destinationRetentionHours} hours.`}
        </td></tr>}
      </Table>
    </>}
    <nav class="d-flex flex-wrap align-items-center gap-3 mt-3" aria-label="Destination pages">
      <button class="btn btn-outline-primary" type="button" disabled={loading || search.cursors.length === 1}
        onClick={() => navigate({ ...search, cursors: search.cursors.slice(0, -1) })}>Previous</button>
      <span aria-live="polite">Page {search.cursors.length}{data ? ` (${data.destinations.length} rows)` : ''}</span>
      <button class="btn btn-outline-primary" type="button" disabled={loading || !data?.nextCursor}
        onClick={() => navigate({ ...search, cursors: [...search.cursors, data.nextCursor] })}>Next</button>
    </nav>
  </>;
}

export default function Destinations({ user }) {
  return <section aria-label="Destination history">
    <h1>Destinations</h1>
    {user.admin ? <DestinationList /> : <div class="alert alert-danger" role="alert">Administrator access is required.</div>}
  </section>;
}
