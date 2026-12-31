import { connect } from 'node:http2';
import lodash from 'lodash';
import { readGatewayPort, type GatewayPortName } from './config';

type HealthCheck = (port: number, label: string) => Promise<void>;

async function checkHttp(port: number, label: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`${label} health check returned ${response.status}`);
}

function checkHttp2(port: number, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const session = connect(`http://127.0.0.1:${port}`);
    const timer = setTimeout(() => {
      reject(new Error(`${label} health check timed out`));
      session.destroy();
    }, 4000);
    session.once('error', reject);
    session.once('close', () => clearTimeout(timer));
    const request = session.request({ ':path': '/healthz' });
    request.once('error', reject);
    request.once('response', (headers) => {
      if (headers[':status'] !== 200) reject(new Error(`${label} health check returned ${headers[':status']}`));
      else resolve();
      session.close();
    });
    request.resume();
    request.end();
  });
}

type HealthCheckEntry = [variable: GatewayPortName, label: string, check: HealthCheck, enabled: unknown];

try {
  const checks: HealthCheckEntry[] = [
    ['GATEWAY_PORT', 'WebSocket', checkHttp, true],
    ['GATEWAY_GRPC_PORT', 'gRPC', checkHttp2, process.env.V2RAY_GRPC_HOST],
    ['GATEWAY_HTTPUPGRADE_PORT', 'HTTPUpgrade', checkHttp, process.env.V2RAY_HTTPUPGRADE_HOST],
    ['GATEWAY_XHTTP_PORT', 'XHTTP', checkHttp2, process.env.V2RAY_XHTTP_HOST],
  ];
  const activeChecks = lodash.map(
    lodash.filter(checks, (entry: HealthCheckEntry) => Boolean(entry[3])),
    ([variable, label, check]: HealthCheckEntry) => ({ port: readGatewayPort(variable), label, check }),
  );
  await Promise.all(lodash.map(activeChecks, ({ port, label, check }) => check(port, label)));
} catch (error) {
  // eslint-disable-next-line no-console
  console.error('Gateway health check failed:', lodash.isError(error) ? error.message : error);
  process.exitCode = 1;
}
