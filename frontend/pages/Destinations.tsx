import { Fragment } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import lodash from 'lodash';
import { clampChroma, converter, differenceCiede2000, formatHex } from 'culori';
import { COLLECTION_STATUS } from '@v2ray-manager/gateway/shared';
import { api, errorMessage, formatDateTime } from '..';
import { Table } from '../components';

const colorDistance = differenceCiede2000();
const toRgb = converter('rgb');
const colorCandidates = lodash.flatMap([0.64, 0.75], (lightness) =>
  lodash.times(24, (index) => ({
    hue: index * 15,
    color: toRgb(
      clampChroma(
        {
          mode: 'oklch',
          l: lightness,
          c: 0.13,
          h: index * 15,
        },
        'oklch',
        'rgb',
      ),
    ),
  })),
);
const categoryPalette = [];

function categoryColor(index: number | null) {
  if (index === null) return '#78838d';
  while (categoryPalette.length <= index && colorCandidates.length) {
    let bestIndex = 0;
    let bestDistance = -Infinity;
    lodash.forEach(colorCandidates, (candidate, candidateIndex) => {
      const distance = categoryPalette.length
        ? lodash.min(lodash.map(categoryPalette, (color) => colorDistance(candidate.color, color)))
        : -Math.abs(candidate.hue - 240);
      if (distance > bestDistance) {
        bestDistance = distance;
        bestIndex = candidateIndex;
      }
    });
    categoryPalette.push(lodash.pullAt(colorCandidates, bestIndex)[0].color);
  }
  if (index < categoryPalette.length) return formatHex(categoryPalette[index]);
  return formatHex({
    mode: 'hsl',
    h: (index * 137.508) % 360,
    s: 0.55,
    l: 0.65,
  });
}

type DestinationCategory = {
  name: string;
  count: number;
  percentage: number;
  colorIndex: number | null;
};

type DestinationSummary = {
  subscriptionId: string;
  subscriptionName: string;
  domainCount: number;
  retentionHours: number;
  sentence: string;
  categories?: DestinationCategory[];
};

type SortMode = 'top' | 'domains' | 'name';

const OTHER_CATEGORY = 'other';

function categoryLabel(name: string): string {
  if (name === OTHER_CATEGORY) return 'Other / unclassified';
  const [first, ...rest] = name.split(' ');
  const firstLabel = first === 'cdn' ? 'CDN' : `${first.charAt(0).toUpperCase()}${first.slice(1)}`;
  return [firstLabel, ...rest].join(' ');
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

function combinedTopCategories(summaries: DestinationSummary[]): DestinationCategory[] {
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
  return lodash
    .orderBy(all, ['count', 'name'], ['desc', 'asc'])
    .slice(0, 4)
    .map((category) => ({
      ...category,
      percentage: totalCount ? Math.round((category.count * 100) / totalCount) : 0,
    }));
}

function CategorySwatch({ index }: { index: number | null }) {
  return (
    <span
      aria-hidden="true"
      class="d-inline-block rounded me-1"
      style={{ width: '0.75rem', height: '0.75rem', verticalAlign: '-0.1rem', background: categoryColor(index) }}
    />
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
              <CategorySwatch index={category.colorIndex} />
              <span class={category.name === OTHER_CATEGORY ? 'text-body-secondary' : undefined}>
                {categoryLabel(category.name)}
              </span>
              <span class="font-monospace ms-1">{category.percentage}%</span>
            </span>
          ))}
        </div>
      )}
      <div class="card shadow-sm">
        <ul class="list-group list-group-flush">
          {lodash.map(ordered, (summary) => {
            const categories = orderedCategories(summary);
            const top = categories[0] ?? null;
            const topNamed = lodash.find(categories, (category) => category.name !== OTHER_CATEGORY) ?? null;
            return (
              <li class="list-group-item p-3" key={summary.subscriptionId}>
                <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-1">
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
                {categories.length > 0 && (
                  <>
                    <div
                      class="d-flex overflow-hidden rounded mt-2 mb-2"
                      style={{ height: '1.5rem' }}
                      role="img"
                      aria-label={`${summary.subscriptionName}: ${lodash.join(
                        lodash.map(
                          categories,
                          (category) =>
                            `${categoryLabel(category.name)} ${category.count} domains (${category.percentage}%)`,
                        ),
                        ', ',
                      )}`}
                    >
                      {lodash.map(categories, (category) => (
                        <div
                          key={category.name}
                          title={`${categoryLabel(category.name)}: ${category.count} domains (${category.percentage}%)`}
                          style={{ flex: `${category.count} 1 0%`, background: categoryColor(category.colorIndex) }}
                        />
                      ))}
                    </div>
                    <ul
                      class="list-unstyled d-flex flex-wrap gap-2 small mb-0"
                      aria-label={`Category breakdown for ${summary.subscriptionName}`}
                    >
                      {lodash.map(categories, (category) => (
                        <li
                          key={category.name}
                          class={category === top ? 'fw-semibold' : undefined}
                          title={`${category.count} ${category.count === 1 ? 'domain' : 'domains'}`}
                        >
                          <CategorySwatch index={category.colorIndex} />
                          <span class={category.name === OTHER_CATEGORY ? 'text-body-secondary' : undefined}>
                            {categoryLabel(category.name)}
                          </span>{' '}
                          <span class="font-monospace text-body-secondary">{category.percentage}%</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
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
  const [summariesOpen, setSummariesOpen] = useState(false);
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
                    This describes domain patterns, not exact usage or intent.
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
          {data.destinationSummaries?.length > 0 && (
            <section class="mb-5" aria-label="Subscription activity summaries">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
                <h2 class="h5 mb-0">Activity summaries</h2>
                <button
                  type="button"
                  class="btn btn-outline-secondary"
                  aria-expanded={summariesOpen}
                  aria-controls="destination-summaries"
                  onClick={() => setSummariesOpen((value) => !value)}
                >
                  {summariesOpen ? 'Hide activity summaries' : 'Show activity summaries'}
                </button>
              </div>
              <div id="destination-summaries" hidden={!summariesOpen}>
                {summariesOpen && (
                  <>
                    <p class="small text-body-secondary">
                      Classified locally from observed domains in the retained period. This describes domain patterns,
                      not exact usage or guaranteed intent.
                    </p>
                    <div class="d-grid gap-2">
                      {lodash.map(data.destinationSummaries, (summary) => (
                        <div class="border rounded p-3" key={summary.subscriptionId}>
                          <div class="fw-semibold text-break">{summary.subscriptionName}</div>
                          <p class="mb-1">{summary.sentence}</p>
                          {summary.categories?.length > 0 && (
                            <p class="small text-body-secondary mb-0">
                              {lodash.map(
                                lodash.take(summary.categories, 4),
                                (category: { name: string; percentage: number }, index) => (
                                  <Fragment key={category.name}>
                                    {index > 0 && ' | '}
                                    {category.name} <span class="font-monospace">{category.percentage}%</span>
                                  </Fragment>
                                ),
                              )}{' '}
                              —{summary.domainCount} domains in {summary.retentionHours} hours
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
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
