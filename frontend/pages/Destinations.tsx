import { useEffect, useState } from 'preact/hooks';
import lodash from 'lodash';
import { COLLECTION_STATUS } from '@v2ray-manager/gateway/shared';
import { api, errorMessage, formatDateTime } from '..';
import { Table } from '../components';

const OTHER_CATEGORY = 'other';
const OTHER_COLOR = '#868e96';
const TOP_CATEGORY_LIMIT = 4;
const MATRIX_ROW_LIMIT = 8;
const MATRIX_COLUMN_LIMIT = 5;

// Fixed, visually distinct colours per category so a category keeps the same colour in every subscription.
const CATEGORY_COLORS: Record<string, string> = {
  'social media': '#82b5ef',
  messaging: '#49e9b8',
  video: '#e66e6a',
  'music and audio': '#ffba81',
  gaming: '#a780e6',
  news: '#e8c944',
  search: '#80d8fe',
  email: '#00a7d8',
  shopping: '#da6ea8',
  productivity: '#808ef3',
  'software and development': '#3aaca8',
  'content delivery networks (cdn)': '#e1773b',
  'dns and network tools': '#8fa8c8',
  'cloud services': '#c7c2ff',
  advertising: '#a29e00',
  'analytics and telemetry': '#ce8700',
  finance: '#71a970',
  'iranian services': '#f8a9ff',
  'maps and transport': '#8ae48a',
  education: '#cfac64',
  sports: '#00b388',
  weather: '#bed95f',
  security: '#e99a85',
  'operating system updates': '#00e5f5',
  'device services': '#b7b669',
  'ai services': '#ffb3bb',
};

type DestinationCategory = {
  name: string;
  count: number;
  percentage: number;
};

type DestinationSummary = {
  subscriptionId: string;
  subscriptionName: string;
  domainCount: number;
  categories?: DestinationCategory[];
};

type SortMode = 'top' | 'domains' | 'name';

function categoryColor(name: string): string {
  if (name === OTHER_CATEGORY) return OTHER_COLOR;
  const known = CATEGORY_COLORS[name];
  if (known) return known;
  const hue = lodash.reduce(
    name,
    (total: number, character: string): number => (total * 31 + character.charCodeAt(0)) % 360,
    0,
  );
  return `hsl(${hue} 65% 68%)`;
}

const CATEGORY_ACRONYMS = new Set(['ai', 'cdn', 'dns']);

function categoryLabel(name: string): string {
  if (name === OTHER_CATEGORY) return 'Other / unclassified';
  return lodash
    .map(name.split(' '), (word, index) => {
      const bare = word.replace(/^\(|\)$/g, '');
      if (CATEGORY_ACRONYMS.has(bare)) return word.replace(bare, bare.toUpperCase());
      return index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word;
    })
    .join(' ');
}

function orderedCategories(summary: DestinationSummary): DestinationCategory[] {
  return lodash.orderBy(summary.categories ?? [], ['count', 'name'], ['desc', 'asc']);
}

function topCategory(summary: DestinationSummary): DestinationCategory | null {
  return orderedCategories(summary)[0] ?? null;
}

function sortSummaries(summaries: DestinationSummary[], sort: SortMode): DestinationSummary[] {
  if (sort === 'name')
    return lodash.orderBy(summaries, [(summary: DestinationSummary): string => summary.subscriptionName.toLowerCase()]);
  if (sort === 'domains')
    return lodash.orderBy(
      summaries,
      ['domainCount', (summary: DestinationSummary): string => summary.subscriptionName.toLowerCase()],
      ['desc', 'asc'],
    );
  return lodash.orderBy(
    summaries,
    [
      (summary: DestinationSummary): string => {
        const top = topCategory(summary);
        return !top || top.name === OTHER_CATEGORY ? '\uffff' : top.name.toLowerCase();
      },
      (summary: DestinationSummary): number => -(topCategory(summary)?.percentage ?? 0),
      (summary: DestinationSummary): string => summary.subscriptionName.toLowerCase(),
    ],
    ['asc', 'asc', 'asc'],
  );
}

function combinedCategories(summaries: DestinationSummary[]): DestinationCategory[] {
  const totals = new Map<string, DestinationCategory>();
  for (const summary of summaries) {
    for (const category of summary.categories ?? []) {
      const total = totals.get(category.name) ?? { ...category, count: 0 };
      total.count += category.count;
      totals.set(category.name, total);
    }
  }
  const all = Array.from(totals.values());
  const totalCount = lodash.sumBy(all, 'count');
  return lodash.orderBy(all, ['count', 'name'], ['desc', 'asc']).map((category) => ({
    ...category,
    percentage: totalCount ? Math.round((category.count * 100) / totalCount) : 0,
  }));
}

function combinedTopCategories(summaries: DestinationSummary[]): DestinationCategory[] {
  return combinedCategories(summaries).slice(0, TOP_CATEGORY_LIMIT);
}

function CategorySwatch({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      class="d-inline-block rounded-circle me-1"
      style={{ width: '0.7rem', height: '0.7rem', verticalAlign: '0.02em', background: categoryColor(name) }}
    />
  );
}

function CategoryBarList({ summary }: { summary: DestinationSummary }) {
  const [showAll, setShowAll] = useState(false);
  const categories = orderedCategories(summary);
  const top = categories[0] ?? null;
  const visible = showAll ? categories : categories.slice(0, TOP_CATEGORY_LIMIT);
  return (
    <>
      <ul class="list-unstyled d-grid gap-2 mb-0" aria-label={`Category breakdown for ${summary.subscriptionName}`}>
        {lodash.map(visible, (category) => (
          <li key={category.name}>
            <div class="d-flex justify-content-between align-items-baseline gap-2 small mb-1">
              <span class={`text-break${category === top ? ' fw-semibold' : ''}`}>
                <CategorySwatch name={category.name} />
                {categoryLabel(category.name)}
              </span>
              <span class="font-monospace text-body-secondary flex-shrink-0">
                {category.percentage}%{' '}
                <span class="text-body-tertiary">
                  · {category.count} {category.count === 1 ? 'domain' : 'domains'}
                </span>
              </span>
            </div>
            <div class="progress" role="presentation" style={{ height: '0.4rem' }}>
              <div
                class="progress-bar"
                role="progressbar"
                aria-label={`${categoryLabel(category.name)}: ${category.percentage}%`}
                aria-valuenow={category.percentage}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{ width: `${Math.max(category.percentage, 1)}%`, backgroundColor: categoryColor(category.name) }}
              />
            </div>
          </li>
        ))}
      </ul>
      {categories.length > TOP_CATEGORY_LIMIT && (
        <button
          type="button"
          class="btn btn-sm btn-link px-0 mt-2"
          aria-expanded={showAll}
          onClick={() => setShowAll((value) => !value)}
        >
          {showAll ? `Show top ${TOP_CATEGORY_LIMIT} categories` : `Show all ${categories.length} categories`}
        </button>
      )}
    </>
  );
}

function MatrixPercentage({ category }: { category: DestinationCategory }) {
  return (
    <div class="category-matrix-value d-inline-block text-end">
      <span class="font-monospace small">{category.percentage}%</span>
      <div class="progress mt-1" role="presentation" style={{ height: '0.3rem' }}>
        <div
          class="progress-bar"
          role="progressbar"
          aria-label={`${categoryLabel(category.name)}: ${category.percentage}%`}
          aria-valuenow={category.percentage}
          aria-valuemin={0}
          aria-valuemax={100}
          style={{ width: `${Math.max(category.percentage, 1)}%`, backgroundColor: categoryColor(category.name) }}
        />
      </div>
    </div>
  );
}

function defaultMatrixColumns(summaries: DestinationSummary[]): string[] {
  return lodash
    .orderBy(
      summaries,
      ['domainCount', (summary: DestinationSummary): string => summary.subscriptionName.toLowerCase()],
      ['desc', 'asc'],
    )
    .slice(0, MATRIX_COLUMN_LIMIT)
    .map((summary) => summary.subscriptionId);
}

function CategoryMatrix({ summaries, sort }: { summaries: DestinationSummary[]; sort: SortMode }) {
  const [showAll, setShowAll] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[] | null>(null);
  const ordered = sortSummaries(summaries, sort);
  const defaults = defaultMatrixColumns(summaries);
  const chosen = (selectedIds ?? defaults).filter((id) =>
    lodash.some(summaries, (summary) => summary.subscriptionId === id),
  );
  const activeIds = new Set(selectedIds?.length && !chosen.length ? defaults : chosen);
  const columns = lodash.filter(ordered, (summary) => activeIds.has(summary.subscriptionId));
  const overall = combinedCategories(summaries);
  const rows = showAll ? overall : overall.slice(0, MATRIX_ROW_LIMIT);
  const perColumn = lodash.map(
    columns,
    (summary) =>
      new Map<string, DestinationCategory>(
        lodash.map(summary.categories ?? [], (category) => [category.name, category]),
      ),
  );
  function toggle(summaryId: string) {
    setSelectedIds((previous) => {
      const base = previous ?? defaults;
      return lodash.includes(base, summaryId) ? lodash.without(base, summaryId) : [...base, summaryId];
    });
  }
  function showDefaults() {
    setSelectedIds(null);
  }
  return (
    <div class="card shadow-sm mb-3">
      <div class="card-body">
        <h3 class="h6 mb-1">Compare across subscriptions</h3>
        <p class="small text-body-secondary mb-3">
          Each column is that subscription&apos;s own share of domains in a category, so reading a row across shows who
          leans on it. The last column combines all subscriptions. Pick which subscriptions to compare below.
        </p>
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3" role="group" aria-label="Subscriptions to compare">
          <span class="small text-body-secondary">Compare:</span>
          {lodash.map(ordered, (summary) => {
            const selected = activeIds.has(summary.subscriptionId);
            return (
              <button
                type="button"
                key={summary.subscriptionId}
                class={`btn btn-sm rounded-pill text-break ${selected ? 'btn-primary' : 'btn-outline-secondary'}`}
                aria-pressed={selected}
                onClick={() => toggle(summary.subscriptionId)}
              >
                {summary.subscriptionName}
              </button>
            );
          })}
          {selectedIds !== null && (
            <button type="button" class="btn btn-sm btn-link px-0" onClick={showDefaults}>
              {summaries.length > MATRIX_COLUMN_LIMIT ? `Reset to top ${MATRIX_COLUMN_LIMIT}` : 'Show all'}
            </button>
          )}
        </div>
        <p class="small text-body-secondary d-sm-none mb-2">Swipe the table sideways to see the rest of the columns.</p>
        <div class="table-responsive" tabIndex={0} role="region" aria-label="Category share by subscription">
          <table class="table table-sm align-middle mb-0 category-matrix" aria-label="Category share by subscription">
            <thead>
              <tr>
                <th scope="col">Category</th>
                {lodash.map(columns, (summary) => (
                  <th scope="col" class="text-end text-break" key={summary.subscriptionId}>
                    {summary.subscriptionName}
                  </th>
                ))}
                <th scope="col" class="text-end text-nowrap">
                  All
                </th>
              </tr>
            </thead>
            <tbody>
              {columns.length ? (
                lodash.map(rows, (category) => (
                  <tr key={category.name}>
                    <th scope="row" class="fw-normal text-break">
                      <CategorySwatch name={category.name} />
                      {categoryLabel(category.name)}
                    </th>
                    {lodash.map(columns, (summary, index) => {
                      const match = perColumn[index].get(category.name);
                      return (
                        <td class="text-end" key={summary.subscriptionId}>
                          {match ? (
                            <MatrixPercentage category={match} />
                          ) : (
                            <span class="text-body-tertiary" aria-label="None">
                              –
                            </span>
                          )}
                        </td>
                      );
                    })}
                    <td class="text-end">
                      <MatrixPercentage category={category} />
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={2} class="text-center text-body-secondary py-3">
                    No subscriptions selected. Pick one or more above to compare them.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {overall.length > MATRIX_ROW_LIMIT && (
          <button
            type="button"
            class="btn btn-sm btn-link px-0 mt-2"
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll ? `Show top ${MATRIX_ROW_LIMIT} categories` : `Show all ${overall.length} categories`}
          </button>
        )}
      </div>
    </div>
  );
}

function CategoryUsage({ summaries, sort }: { summaries: DestinationSummary[]; sort: SortMode }) {
  const ordered = sortSummaries(summaries, sort);
  const overall = combinedTopCategories(summaries);
  return (
    <>
      {overall.length > 0 && (
        <div
          class="d-flex flex-wrap align-items-center gap-2 small mb-3"
          aria-label="Most common categories across all subscriptions"
        >
          <span class="text-body-secondary">All subscriptions combined (top categories):</span>
          {lodash.map(overall, (category) => (
            <span class="d-inline-flex align-items-center border rounded-pill px-2 py-1" key={category.name}>
              <CategorySwatch name={category.name} />
              <span class={category.name === OTHER_CATEGORY ? 'text-body-secondary' : undefined}>
                {categoryLabel(category.name)}
              </span>
              <span class="font-monospace ms-1">{category.percentage}%</span>
            </span>
          ))}
        </div>
      )}
      {overall.length > 0 && <CategoryMatrix summaries={summaries} sort={sort} />}
      <div class="card shadow-sm">
        <ul class="list-group list-group-flush">
          {lodash.map(ordered, (summary) => {
            const categories = orderedCategories(summary);
            const top = categories[0] ?? null;
            const topNamed = lodash.find(categories, (category) => category.name !== OTHER_CATEGORY) ?? null;
            return (
              <li class="list-group-item p-3" key={summary.subscriptionId}>
                <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
                  <div>
                    <h3 class="h6 mb-1 text-break">{summary.subscriptionName}</h3>
                    {top ? (
                      <p class="small mb-0">
                        Mostly{' '}
                        <strong class={top.name === OTHER_CATEGORY ? 'text-body-secondary' : undefined}>
                          {categoryLabel(top.name)}
                        </strong>{' '}
                        <span class="font-monospace">{top.percentage}%</span>
                        {top.name === OTHER_CATEGORY && topNamed && (
                          <>
                            {' '}
                            · highest named category: <strong>{categoryLabel(topNamed.name)}</strong>{' '}
                            <span class="font-monospace">{topNamed.percentage}%</span>
                          </>
                        )}
                      </p>
                    ) : (
                      <p class="small text-body-secondary mb-0">No categorized domains.</p>
                    )}
                  </div>
                  <span class="badge text-bg-secondary rounded-pill flex-shrink-0">
                    {summary.domainCount} {summary.domainCount === 1 ? 'domain' : 'domains'}
                  </span>
                </div>
                {categories.length > 0 && <CategoryBarList summary={summary} />}
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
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

  return (
    <div class="card card-body shadow-sm mb-4">
      <h2 class="h5 mb-3">Observation window</h2>
      <form class="d-flex flex-column flex-sm-row align-items-sm-end gap-2" onSubmit={save}>
        <div>
          <label class="form-label" htmlFor="destination-retention">
            Domain retention (hours)
          </label>
          <input
            id="destination-retention"
            class="form-control"
            type="number"
            min="1"
            step="1"
            required
            value={draft}
            disabled={busy}
            aria-describedby="destination-retention-help"
            onInput={(event) => {
              setDraft(event.currentTarget.value);
              setSaved(false);
            }}
          />
        </div>
        <button class="btn btn-outline-primary" type="submit" disabled={busy || Number(draft) === hours}>
          {busy ? 'Saving...' : 'Save retention'}
        </button>
      </form>
      <p id="destination-retention-help" class="small text-body-secondary mt-2 mb-0">
        Applies to all subscriptions. Older domains expire after this many hours without another observation. Shortening
        retention removes older history; increasing it cannot restore deleted history.
      </p>
      {error && (
        <div class="alert alert-danger mt-3 mb-0" role="alert">
          {error}
        </div>
      )}
      {saved && (
        <p class="text-success mt-3 mb-0" role="status">
          Domain retention saved.
        </p>
      )}
    </div>
  );
}

function DestinationList() {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState({ query: '', cursors: [null] });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retentionHours, setRetentionHours] = useState(null);
  const [domainsOpen, setDomainsOpen] = useState(false);
  const [sort, setSort] = useState<SortMode>('top');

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
    api
      .get('/api/destinations', {
        params: { q: search.query, cursor: search.cursors.at(-1) ?? undefined },
        signal: controller.signal,
      })
      .then((response) => {
        if (active) {
          setData(response.data);
          setRetentionHours(response.data.destinationRetentionHours);
        }
      })
      .catch((failure) => {
        if (active && !controller.signal.aborted) setError(errorMessage(failure));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [search]);

  return (
    <>
      {retentionHours !== null && (
        <RetentionForm hours={retentionHours} onSave={() => navigate({ query: search.query, cursors: [null] })} />
      )}
      <p class="text-body-secondary">
        All saved domains
        {retentionHours !== null ? ` from the last ${retentionHours} hours` : ''}, including background apps. One row
        per subscription and domain.
      </p>
      <form
        class="card card-body shadow-sm mb-4"
        onSubmit={(event) => {
          event.preventDefault();
          navigate({ query: draft.trim(), cursors: [null] });
        }}
      >
        <div class="d-flex flex-column flex-sm-row align-items-sm-end gap-2">
          <div class="flex-grow-1">
            <label class="form-label" htmlFor="destination-search">
              Domain or subscription name
            </label>
            <input
              id="destination-search"
              class="form-control"
              type="search"
              maxLength={253}
              value={draft}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
          </div>
          <button class="btn btn-primary" type="submit">
            Search
          </button>
          <button
            class="btn btn-outline-secondary"
            type="button"
            disabled={loading}
            onClick={() => navigate({ query: search.query, cursors: [null] })}
          >
            Refresh
          </button>
        </div>
      </form>
      {error && (
        <div class="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      {data?.destinationStats?.error && (
        <div class="alert alert-warning" role="alert">
          {data.destinationStats.error}
        </div>
      )}
      {data?.destinationStats?.status === COLLECTION_STATUS.LOADING && (
        <p class="d-flex align-items-center gap-2 text-body-secondary" role="status">
          <span class="spinner-border spinner-border-sm" aria-hidden="true" />
          Waiting for the V2Ray destination stream...
        </p>
      )}
      {loading && (
        <p class="d-flex align-items-center gap-2 text-body-secondary" role="status">
          <span class="spinner-border spinner-border-sm" aria-hidden="true" />
          Loading destinations...
        </p>
      )}
      {data && (
        <>
          {data.destinationSummaries?.length > 0 && (
            <section class="mb-5" aria-label="Category usage by subscription">
              <div class="d-flex flex-wrap justify-content-between align-items-end gap-2 mb-2">
                <div>
                  <h2 class="h4 mb-1">Who uses which categories</h2>
                  <p class="small text-body-secondary mb-0">
                    Category mix of each subscription&apos;s unique domains
                    {retentionHours !== null ? ` in the last ${retentionHours} hours` : ''}, largest category first.
                    Shows the top 4 categories; expand a subscription to see all. Use the comparison table to line
                    subscriptions up by category. This describes domain patterns, not exact usage or intent.
                  </p>
                </div>
                <div class="d-flex align-items-center gap-2">
                  <label class="form-label mb-0 text-nowrap" htmlFor="destination-sort">
                    Sort by
                  </label>
                  <select
                    id="destination-sort"
                    class="form-select form-select-sm w-auto"
                    value={sort}
                    onChange={(event) => setSort(event.currentTarget.value as SortMode)}
                  >
                    <option value="top">Top category</option>
                    <option value="domains">Domain count</option>
                    <option value="name">Subscription name</option>
                  </select>
                </div>
              </div>
              <CategoryUsage summaries={data.destinationSummaries} sort={sort} />
            </section>
          )}
          <section class="mb-3" aria-label="Observed domains">
            <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
              <h2 class="h5 mb-0">Observed domains</h2>
              <button
                type="button"
                class="btn btn-outline-secondary"
                aria-expanded={domainsOpen}
                aria-controls="destination-domains"
                onClick={() => setDomainsOpen((value) => !value)}
              >
                {domainsOpen ? 'Hide domains' : 'Show domains'}
              </button>
            </div>
            <div id="destination-domains" hidden={!domainsOpen}>
              {domainsOpen && (
                <div class="card shadow-sm">
                  <div class="card-body p-0">
                    <Table headings={['Domain', 'Subscription', 'Last observed']}>
                      {lodash.map(data.destinations, (destination) => (
                        <tr key={`${destination.subscriptionId}:${destination.domain}`}>
                          <th scope="row">
                            <code class="text-break">{destination.domain}</code>
                          </th>
                          <td class="text-break">{destination.subscriptionName}</td>
                          <td>
                            <time dateTime={destination.lastSeen}>{formatDateTime(destination.lastSeen)}</time>
                          </td>
                        </tr>
                      ))}
                      {!data.destinations.length && (
                        <tr>
                          <td colSpan={3} class="text-center text-body-secondary py-4">
                            {search.query
                              ? `No matching destinations in the last ${data.destinationRetentionHours} hours.`
                              : `No domains observed in the last ${data.destinationRetentionHours} hours.`}
                          </td>
                        </tr>
                      )}
                    </Table>
                  </div>
                </div>
              )}
            </div>
          </section>
        </>
      )}
      {domainsOpen && (
        <nav class="d-flex flex-wrap align-items-center gap-3 mt-3" aria-label="Destination pages">
          <button
            class="btn btn-outline-primary"
            type="button"
            disabled={loading || search.cursors.length === 1}
            onClick={() => navigate({ ...search, cursors: lodash.dropRight(search.cursors, 1) })}
          >
            Previous
          </button>
          <span aria-live="polite">
            Page {search.cursors.length}
            {data ? ` (${data.destinations.length} rows)` : ''}
          </span>
          <button
            class="btn btn-outline-primary"
            type="button"
            disabled={loading || !data?.nextCursor}
            onClick={() => navigate({ ...search, cursors: [...search.cursors, data.nextCursor] })}
          >
            Next
          </button>
        </nav>
      )}
    </>
  );
}

export default function Destinations({ user }) {
  return (
    <section aria-label="Destination history">
      <div class="mb-4">
        <h1 class="h2 mb-1">Destinations</h1>
        <p class="text-body-secondary mb-0">
          Domains observed through gateway tunnels, grouped by category and summarized per subscription.
        </p>
      </div>
      {user.admin ? (
        <DestinationList />
      ) : (
        <div class="alert alert-warning" role="alert">
          Administrator access is required.
        </div>
      )}
    </section>
  );
}
