export type SubscriptionTestReport = {
  testedAt: string;
  target: string;
  client: string;
  passed: number;
  total: number;
  results: { key: string; label: string; ok: boolean; status: number | null; ms: number | null; error: string | null }[];
};

export type SubscriptionTestJob = {
  connectionId: string;
  status: 'running' | 'complete' | 'error';
  report?: SubscriptionTestReport;
  error?: string;
};
