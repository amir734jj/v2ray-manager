#!/usr/bin/env node
// Tests every connection combination of a subscription through a real Xray-core
// client (the core v2rayNG uses). Each combination gets its own client config and
// SOCKS inbound, and is checked by fetching a test URL through it.

import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { SubscriptionTestReport } from '../gateway/shared/subscription-test.ts';

const PROXY_PROTOCOLS = new Set(['vless', 'vmess', 'trojan', 'shadowsocks']);
const DEFAULT_TARGET = 'https://www.gstatic.com/generate_204';

type Credentials = { username?: string; password?: string; cookie?: string };
type Subscription = { id: string; name: string; enabled: boolean; syncStatus?: string | null };
type Profile = { key: string };
type TestInput = { configs: Record<string, unknown>; profiles: (Profile | string)[] };
type TestOptions = { target: string; timeout: number; concurrency: number; xray: string; basePort?: number };
type TestResult = Omit<SubscriptionTestReport['results'][number], 'label'>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isProfile(value: unknown): value is Profile {
  return isRecord(value) && typeof value.key === 'string';
}

const USAGE = `Tests every connection combination of a subscription through Xray-core.

Usage: test-subscription.mts [options]

Options:
  -s, --subscription <name|id>  Subscription to test (prompts when omitted on a TTY)
  -u, --username <name>         Gateway account (or GATEWAY_USERNAME)
  -p, --password <password>     Gateway password (or GATEWAY_PASSWORD)
      --cookie <cookie>         Existing gateway session cookie instead of a login
      --gateway <url>           Gateway base URL (default http://127.0.0.1:53217 or GATEWAY_URL)
      --target <url>            URL fetched through each tunnel (default ${DEFAULT_TARGET})
      --timeout <seconds>       Per-combination fetch timeout (default 15)
  -j, --concurrency <n>         Combinations tested in parallel (default 4)
      --xray <path>             Xray-core binary (default xray or XRAY_BINARY)
      --base-port <port>        First local SOCKS port (default 20808)
      --report <file>           Write the results as JSON
      --list                    List subscriptions and exit
  -h, --help                    Show this help
`;

function parseOptions() {
  const { values } = parseArgs({
    options: {
      subscription: { type: 'string', short: 's' },
      username: { type: 'string', short: 'u' },
      password: { type: 'string', short: 'p' },
      cookie: { type: 'string' },
      gateway: { type: 'string' },
      target: { type: 'string' },
      timeout: { type: 'string' },
      concurrency: { type: 'string', short: 'j' },
      xray: { type: 'string' },
      'base-port': { type: 'string' },
      report: { type: 'string' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  return {
    subscription: values.subscription ?? process.env.SUBSCRIPTION,
    username: values.username ?? process.env.GATEWAY_USERNAME,
    password: values.password ?? process.env.GATEWAY_PASSWORD,
    cookie: values.cookie ?? process.env.GATEWAY_SESSION,
    gateway: values.gateway ?? process.env.GATEWAY_URL ?? 'http://127.0.0.1:53217',
    target: values.target ?? process.env.TEST_TARGET ?? DEFAULT_TARGET,
    timeout: positiveNumber('timeout', values.timeout ?? process.env.TEST_TIMEOUT ?? '15'),
    concurrency: positiveNumber('concurrency', values.concurrency ?? process.env.TEST_CONCURRENCY ?? '4'),
    xray: values.xray ?? process.env.XRAY_BINARY ?? 'xray',
    basePort: positiveNumber('base-port', values['base-port'] ?? process.env.TEST_BASE_PORT ?? '20808'),
    report: values.report,
    list: Boolean(values.list),
    help: Boolean(values.help),
  };
}

function positiveNumber(name: string, value: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive number`);
  return parsed;
}

async function describeError(response: Response) {
  const text = await response.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && typeof parsed.error === 'string') return parsed.error;
  } catch {
    // Not JSON; fall through to the raw body.
  }
  return text.trim() || response.statusText;
}

async function authenticate(gateway: string, { username, password, cookie }: Credentials) {
  if (cookie) {
    if (cookie.includes('=')) return cookie;
    const name = gateway.startsWith('https:') ? '__Host-gateway_session' : 'gateway_session';
    return `${name}=${cookie}`;
  }
  if (!username || !password) {
    throw new Error('Provide --username and --password (or GATEWAY_USERNAME/GATEWAY_PASSWORD) or --cookie');
  }
  const response = await fetch(`${gateway}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(gateway).origin },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) throw new Error(`Login failed (HTTP ${response.status}): ${await describeError(response)}`);
  const cookies = response.headers.getSetCookie().map((value) => value.split(';')[0]);
  if (!cookies.length) throw new Error('Login response did not return a session cookie');
  return cookies.join('; ');
}

async function apiJson(gateway: string, path: string, cookie: string): Promise<unknown> {
  const response = await fetch(`${gateway}${path}`, { headers: { cookie } });
  if (!response.ok) throw new Error(`${path} failed (HTTP ${response.status}): ${await describeError(response)}`);
  return response.json();
}

function describeConnection(connection: Subscription) {
  const flags = [];
  if (!connection.enabled) flags.push('disabled');
  if (connection.syncStatus && connection.syncStatus !== 'applied') flags.push(connection.syncStatus);
  return `${connection.name} (${connection.id})${flags.length ? ` [${flags.join(', ')}]` : ''}`;
}

function isSubscription(value: unknown): value is Subscription {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.enabled === 'boolean' &&
    (value.syncStatus == null || typeof value.syncStatus === 'string')
  );
}

async function listSubscriptions(gateway: string, cookie: string) {
  const snapshot = await apiJson(gateway, '/api/connections', cookie);
  if (!isRecord(snapshot)) throw new Error('The gateway returned an invalid subscription list');
  const connections = snapshot.connections ?? [];
  if (!Array.isArray(connections) || !connections.every(isSubscription)) {
    throw new Error('The gateway returned an invalid subscription list');
  }
  return connections;
}

async function selectSubscription(connections: Subscription[], query: string | undefined, interactive: boolean) {
  if (!connections.length) throw new Error('The gateway has no subscriptions');
  if (!query) {
    const listing = connections.map((connection) => `  ${describeConnection(connection)}`).join('\n');
    if (!interactive) throw new Error(`Choose a subscription with --subscription <name|id>. Available:\n${listing}`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const numbered = connections.map((connection, index) => `  ${index + 1}. ${describeConnection(connection)}`);
      console.log(`Subscriptions:\n${numbered.join('\n')}`);
      const index = Number((await prompt.question('Select a subscription: ')).trim()) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= connections.length) throw new Error('Invalid selection');
      return connections[index];
    } finally {
      prompt.close();
    }
  }
  const exactId = connections.find((connection) => connection.id === query);
  if (exactId) return exactId;
  const lower = query.toLowerCase();
  const exactName = connections.filter((connection) => connection.name.toLowerCase() === lower);
  if (exactName.length === 1) return exactName[0];
  const partial = connections.filter((connection) => connection.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  const listing = connections.map((connection) => `  ${describeConnection(connection)}`).join('\n');
  throw new Error(`Subscription "${query}" not found. Available:\n${listing}`);
}

function combinationKeys(profiles: TestInput['profiles']) {
  return profiles.map((profile) => (typeof profile === 'string' ? profile : profile.key)).filter(Boolean);
}

function describeKey(key: string) {
  const [protocol, ...rest] = key.split('-');
  if (!rest.length) return `${protocol} / ws`;
  if (rest[0] === 'xhttp') {
    const [alpn, ...mode] = rest.slice(1);
    return `${protocol} / xhttp ${alpn} ${mode.join('-') || 'stream-one'}`;
  }
  return `${protocol} / ${rest.join('-')}`;
}

function prepareClientConfig(config: unknown, socksPort: number) {
  if (!isRecord(config)) throw new Error('client config must be an object');
  const prepared = structuredClone(config);
  const outbounds: unknown[] = Array.isArray(prepared.outbounds) ? prepared.outbounds : [];
  const outbound = outbounds.find(
    (item) => isRecord(item) && typeof item.protocol === 'string' && PROXY_PROTOCOLS.has(item.protocol),
  );
  if (!outbound) throw new Error('client config has no proxy outbound');
  // As the first outbound the proxy becomes the default route; dns/routing are dropped so the
  // test does not depend on geoip.dat or DoH resolvers.
  delete prepared.dns;
  delete prepared.routing;
  prepared.log = { loglevel: 'warning' };
  prepared.outbounds = [outbound, { tag: 'direct', protocol: 'freedom' }, { tag: 'blocked', protocol: 'blackhole' }];
  const firstInbound: unknown = Array.isArray(prepared.inbounds) ? prepared.inbounds[0] : undefined;
  const inbound = isRecord(firstInbound) ? firstInbound : {};
  const settings = isRecord(inbound.settings) ? inbound.settings : {};
  prepared.inbounds = [
    {
      ...inbound,
      listen: '127.0.0.1',
      port: socksPort,
      protocol: 'socks',
      settings: { ...settings, udp: true },
    },
  ];
  return prepared;
}

function canConnect(port: number) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

type TesterProcess = ChildProcessByStdio<null, Readable, Readable> & { spawnError?: Error };

async function waitForPort(port: number, child: TesterProcess, logs: () => string) {
  const deadline = Date.now() + 15000;
  for (;;) {
    if (child.spawnError) throw child.spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`xray exited with code ${child.exitCode}: ${logs().trim() || 'no output'}`);
    }
    if (await canConnect(port)) return;
    if (Date.now() > deadline) throw new Error(`xray did not listen on 127.0.0.1:${port}: ${logs().trim()}`);
    await delay(50);
  }
}

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local TCP port');
  return address.port;
}

function requestThroughProxy(port: number, target: string, timeoutSeconds: number, bodyFile: string) {
  return new Promise<{ status: number; ms: number }>((resolve, reject) => {
    const curl = spawn(
      'curl',
      [
        '--silent',
        '--show-error',
        '--noproxy',
        '',
        '--socks5-hostname',
        `127.0.0.1:${port}`,
        '--max-time',
        String(timeoutSeconds),
        '--output',
        bodyFile,
        '--write-out',
        '%{http_code} %{time_total}',
        target,
      ],
      { windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    curl.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    curl.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    curl.once('error', reject);
    curl.once('close', (code) => {
      const [statusText, timeText] = stdout.trim().split(' ');
      const status = Number(statusText);
      if (code !== 0 || !Number.isFinite(status) || status === 0) {
        reject(new Error(`curl exited with ${code}: ${stderr.trim() || 'no response'}`));
        return;
      }
      resolve({ status, ms: Math.round(Number(timeText) * 1000) });
    });
  });
}

async function stopProcess(child: TesterProcess) {
  if (child.exitCode !== null || child.signalCode !== null || child.spawnError) return;
  const exited = once(child, 'exit').then(() => true);
  child.kill();
  if (await Promise.race([exited, delay(3000, false, { ref: false })])) return;

  child.kill('SIGKILL');
  if (!(await Promise.race([exited, delay(3000, false, { ref: false })]))) {
    throw new Error(`Could not confirm Xray test process ${child.pid} exited`);
  }
}

async function testCombination({
  key,
  config,
  port,
  options,
  workDir,
}: {
  key: string;
  config: unknown;
  port: number;
  options: TestOptions;
  workDir: string;
}): Promise<TestResult> {
  if (!config) return { key, ok: false, status: null, ms: null, error: 'gateway returned no client config' };
  if (await canConnect(port)) {
    return { key, ok: false, status: null, ms: null, error: `local SOCKS port ${port} is already in use` };
  }
  const configFile = join(workDir, `${key}.json`);
  const bodyFile = join(workDir, `${key}.body`);
  try {
    await writeFile(configFile, JSON.stringify(prepareClientConfig(config, port)));
  } catch (error) {
    return { key, ok: false, status: null, ms: null, error: errorMessage(error) };
  }
  const child: TesterProcess = spawn(options.xray, ['run', '-config', configFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.once('error', (error) => {
    child.spawnError = error;
  });
  let logs = '';
  const capture = (chunk: Buffer) => {
    logs = `${logs}${chunk}`.slice(-4000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  try {
    await waitForPort(port, child, () => logs);
    const { status, ms } = await requestThroughProxy(port, options.target, options.timeout, bodyFile);
    const ok = status >= 200 && status < 400;
    return { key, ok, status, ms, error: ok ? null : `HTTP ${status}` };
  } catch (error) {
    return { key, ok: false, status: null, ms: null, error: errorMessage(error).trim() };
  } finally {
    await stopProcess(child);
  }
}

async function runPool<Item, Result>(
  items: readonly Item[],
  limit: number,
  worker: (item: Item, index: number) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, run));
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function xrayVersion(xray: string) {
  const result = spawnSync(xray, ['version'], { encoding: 'utf8', windowsHide: true });
  if (result.error) {
    throw new Error(
      `Xray binary "${xray}" could not be executed (${result.error.message}). ` +
        'Pass --xray <path> / XRAY_BINARY, or run through Docker: docker compose run --rm client-test ...',
    );
  }
  if (result.status !== 0) throw new Error(`Xray version check failed: ${(result.stderr || '').trim()}`);
  return (result.stdout || result.stderr).split(/\r?\n/)[0].trim();
}

export async function runSubscriptionTest(
  { configs, profiles }: TestInput,
  overrides: Partial<TestOptions> = {},
): Promise<SubscriptionTestReport> {
  const options: TestOptions = {
    ...overrides,
    target: overrides.target ?? DEFAULT_TARGET,
    timeout: overrides.timeout ?? 15,
    concurrency: overrides.concurrency ?? 4,
    xray: overrides.xray ?? process.env.XRAY_BINARY ?? 'xray',
  };
  const keys = combinationKeys(profiles);
  if (!keys.length) throw new Error('The gateway returned no connection combinations for this subscription');
  const version = xrayVersion(options.xray);
  const workDir = await mkdtemp(join(tmpdir(), 'v2ray-client-test-'));
  const ports = new Set();
  try {
    const results = await runPool(keys, options.concurrency, async (key, index) => {
      let port = options.basePort === undefined ? await availablePort() : options.basePort + index;
      while (options.basePort === undefined && ports.has(port)) port = await availablePort();
      ports.add(port);
      try {
        return await testCombination({
          key,
          config: configs[key],
          port,
          options,
          workDir,
        });
      } finally {
        ports.delete(port);
      }
    });
    return {
      testedAt: new Date().toISOString(),
      target: options.target,
      client: version,
      passed: results.filter((result) => result.ok).length,
      total: results.length,
      results: results.map((result) => ({ ...result, label: describeKey(result.key) })),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function printResults(results: SubscriptionTestReport['results']) {
  const labels = results.map((result) => describeKey(result.key));
  const width = Math.max(...labels.map((label) => label.length), 4);
  results.forEach((result, index) => {
    const verdict = result.ok ? 'PASS' : 'FAIL';
    const status = result.status === null ? '-' : `HTTP ${result.status}`;
    const time = result.ms === null ? '-' : `${result.ms} ms`;
    const error = result.error ? `  ${result.error}` : '';
    console.log(`  ${verdict}  ${labels[index].padEnd(width)}  ${status.padEnd(9)}  ${time.padStart(8)}${error}`);
  });
}

async function main() {
  const options = parseOptions();
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const gateway = options.gateway.replace(/\/+$/, '');
  const cookie = await authenticate(gateway, options);
  const connections = await listSubscriptions(gateway, cookie);
  if (options.list) {
    for (const connection of connections) console.log(describeConnection(connection));
    return 0;
  }
  const subscription = await selectSubscription(connections, options.subscription, Boolean(process.stdin.isTTY));
  const input = await apiJson(
    gateway,
    `/api/connections/${encodeURIComponent(subscription.id)}/profiles`,
    cookie,
  );
  if (!isRecord(input)) throw new Error('The gateway returned invalid subscription profiles');
  const { configs = {}, profiles = [] } = input;
  if (
    !isRecord(configs) ||
    !Array.isArray(profiles) ||
    !profiles.every((profile: unknown): profile is Profile | string => typeof profile === 'string' || isProfile(profile))
  ) {
    throw new Error('The gateway returned invalid subscription profiles');
  }
  console.log(`Gateway:      ${gateway}`);
  console.log(`Subscription: ${subscription.name} (${subscription.id})`);
  console.log(`Target:       ${options.target}`);
  const report = await runSubscriptionTest({ configs, profiles }, options);
  console.log(`Client:       ${report.client}`);
  console.log(`Combinations: ${report.total}\n`);
  printResults(report.results);
  console.log(`\n${report.passed}/${report.total} combinations passed.`);
  if (options.report) {
    await writeFile(
      options.report,
      `${JSON.stringify({ ...report, gateway, subscription: { id: subscription.id, name: subscription.name } }, null, 2)}\n`,
    );
    console.log(`Report written to ${options.report}`);
  }
  return report.passed === report.total ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Error: ${errorMessage(error)}`);
      process.exitCode = 2;
    },
  );
}
