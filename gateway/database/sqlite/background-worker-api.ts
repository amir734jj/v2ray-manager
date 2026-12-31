import type { DestinationSummaryStatus } from '../../shared';

export type SerializedError = {
  name?: string;
  message: string;
  stack?: string;
  status?: number;
  code?: string;
};

export type WorkerResult<T> = { ok: true; value: T } | { ok: false; error: SerializedError };

export type TrafficCounterValue = { uploadBytes?: string; downloadBytes?: string };
export type TrafficCounterEntries = [string, TrafficCounterValue][];

export type TrafficSample = {
  sampledAt: string;
  uptimeSeconds: number;
  bootWindow: { min: number; max: number };
};

export type TrafficSnapshot = {
  sampledAt: string | null;
  uptimeSeconds: number | null;
  counters: Map<string, { uploadBytes: string; downloadBytes: string }>;
};

export type TrafficHistoryPoint = {
  timestamp: number;
  uploadBytes: string;
  downloadBytes: string;
  recorded: boolean;
};

export type TrafficHistoryResult = {
  range: string;
  start: number;
  end: number;
  points: TrafficHistoryPoint[];
  subscriptions?: {
    id: string;
    uploadBytes: (string | null)[];
    downloadBytes: (string | null)[];
  }[];
};

export type ActivityEntry = {
  id: string;
  lastTrafficAt: string | null;
  connectedSince: string | null;
};

export type ActivityObservation = ActivityEntry;

export type DestinationObservation = {
  connectionId: string;
  domain: string;
  lastSeen: number;
};

export type DestinationRow = {
  connectionId: string;
  domain: string;
  lastSeen: number | string | bigint;
};

export type DestinationListEntry = {
  domain: string;
  lastSeen: string;
};

export type DestinationSearchOptions = {
  ids: string[];
  matchingIds: string[];
  query?: string;
  after: { lastSeen: number; connectionId: string; domain: string } | null;
};

export type DestinationSearchResult = {
  rows: DestinationRow[];
  hasMore: boolean;
};

export type DestinationSummaryCategory = {
  name: string;
  count: number;
  percentage: number;
  colorIndex: number | null;
};

export type DestinationSummary = {
  status: DestinationSummaryStatus;
  sentence: string;
  domainCount: number;
  retentionHours: number;
  categories: DestinationSummaryCategory[];
};

export type DestinationSummaries = Record<string, DestinationSummary>;

export type ResourceSample = {
  timestamp: number;
  cpuPercent: number;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  uploadBytesPerSecond?: number;
  downloadBytesPerSecond?: number;
  openClientSockets?: number;
  connectionAttempts?: number;
  proxyFailures?: number;
};

export type ResourcePoint = {
  timestamp: number;
  value: number;
};

export type ResourceSeries = {
  min: number | null;
  max: number | null;
  count: number;
  points: ResourcePoint[];
};

export type ResourceHistoryResult = {
  start: number;
  end: number;
  count: number;
  series: Record<string, ResourceSeries>;
};

export type ConnectionSnapshotPayload = {
  groups: {
    subscription: string;
    ip: string;
    protocols: Iterable<string> | string[];
    tunnels: number;
    sampled: number;
    upload: number;
    download: number;
  }[];
  protocols: {
    protocol: string;
    tunnels: number;
    intervalSeconds: number | null;
    uploadBytesPerSecond: number | null;
    downloadBytesPerSecond: number | null;
  }[];
  subscriptionCount: number;
  ipCount: number;
};

export type InitialState = {
  trafficUsage: TrafficSnapshot;
  activity: [string, ActivityEntry][];
  destinationsRetentionHours: number;
};

export type BackgroundWorkerEvent =
  | { type: 'sample'; result: TrafficSnapshot; sampledAt: string }
  | { type: 'failure'; error: SerializedError; overflow?: boolean };

export type BackgroundWorkerApi = {
  init(): Promise<WorkerResult<InitialState>>;
  subscribe(callback: (event: BackgroundWorkerEvent) => void): void;
  enqueue(sample: TrafficSample, counters: TrafficCounterEntries, ids: string[]): void;
  record(
    sample: TrafficSample,
    counters: TrafficCounterEntries,
    ids: string[],
    resetId?: string,
  ): Promise<WorkerResult<TrafficSnapshot>>;
  removeTraffic(id: string): Promise<WorkerResult<TrafficSnapshot>>;
  history(
    ids: string[],
    range: string | undefined,
    options?: { breakdown?: boolean },
  ): Promise<WorkerResult<TrafficHistoryResult>>;
  recordResourceSample(sample: ResourceSample): Promise<WorkerResult<void>>;
  readResourceHistory(range: string): Promise<WorkerResult<ResourceHistoryResult>>;
  recordActivity(observations: ActivityObservation[]): Promise<WorkerResult<[string, ActivityEntry][]>>;
  removeActivity(entryId: string): Promise<WorkerResult<[string, ActivityEntry][]>>;
  recordDestinations(observations: DestinationObservation[], ids: string[]): Promise<WorkerResult<void>>;
  listDestinations(ids: string[]): Promise<WorkerResult<Map<string, DestinationListEntry[]>>>;
  searchDestinations(options: DestinationSearchOptions): Promise<WorkerResult<DestinationSearchResult>>;
  removeDestinations(subscriptionId: string): Promise<WorkerResult<void>>;
  setDestinationsRetention(hours: number): Promise<WorkerResult<number>>;
  summarize(
    groups: [string, { domain?: string }[]][],
    retentionHours: number,
  ): Promise<WorkerResult<DestinationSummaries>>;
  formatConnectionSnapshot(snapshot: ConnectionSnapshotPayload): Promise<WorkerResult<string>>;
  close(): Promise<WorkerResult<void>>;
};
