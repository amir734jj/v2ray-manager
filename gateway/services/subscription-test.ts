import createError from 'http-errors';
import type { SubscriptionTestJob, SubscriptionTestReport } from '../shared';
import type { ConnectionService } from '../types';

async function runSubscriptionTest(profiles: Awaited<ReturnType<ConnectionService['profiles']>>) {
  const socket = process.env.SUBSCRIPTION_TEST_SOCKET;
  let response: Response;
  try {
    response = await fetch(socket ? 'http://localhost/test' : 'http://127.0.0.1:53240/test', {
      ...(socket ? { unix: socket } : {}),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ configs: profiles.configs, profiles: profiles.profiles.map(({ key }) => ({ key })) }),
    });
  } catch (error) {
    throw new Error('Subscription tester is unavailable; check that the subscription-tester service is running', {
      cause: error,
    });
  }
  if (!response.ok) {
    const body: { error?: string } = await response.json();
    throw new Error(body.error || `Subscription tester returned HTTP ${response.status}`);
  }
  return (await response.json()) as SubscriptionTestReport;
}

export function createSubscriptionTester(
  tunnels: Pick<ConnectionService, 'profiles'> | undefined,
  run = runSubscriptionTest,
) {
  const jobs = new Map<string, SubscriptionTestJob>();
  let running = false;
  return {
    get(id: string) {
      const job = jobs.get(id);
      if (!job) throw createError(404, 'No test found for this subscription');
      return job;
    },
    async start(id: string) {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      if (running) throw createError(409, 'A subscription test is already running');
      const current: SubscriptionTestJob = { connectionId: id, status: 'running' };
      running = true;
      jobs.delete(id);
      if (jobs.size >= 100) {
        const oldest = jobs.keys().next().value;
        if (oldest !== undefined) jobs.delete(oldest);
      }
      jobs.set(id, current);
      try {
        const profiles = await tunnels.profiles(id);
        void run(profiles).then(
          (report) => {
            current.report = report;
            current.status = 'complete';
            running = false;
          },
          (error: unknown) => {
            current.error = error instanceof Error ? error.message : 'Subscription test failed';
            current.status = 'error';
            running = false;
          },
        );
      } catch (error) {
        jobs.delete(id);
        running = false;
        throw error;
      }
      return current;
    },
  };
}
