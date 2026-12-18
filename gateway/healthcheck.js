import { connect } from 'node:http2';

function checkGrpc() {
  return new Promise((resolve, reject) => {
    const session = connect(`http://127.0.0.1:${process.env.GATEWAY_GRPC_PORT ?? '53222'}`);
    const timer = setTimeout(() => {
      reject(new Error('gRPC health check timed out'));
      session.destroy();
    }, 4000);
    session.once('error', reject);
    session.once('close', () => clearTimeout(timer));
    const request = session.request({ ':path': '/healthz' });
    request.once('error', reject);
    request.once('response', headers => {
      if (headers[':status'] !== 200) reject(new Error(`gRPC health check returned ${headers[':status']}`));
      else resolve();
      session.close();
    });
    request.resume();
    request.end();
  });
}

try {
  await Promise.all([
    fetch(`http://127.0.0.1:${process.env.GATEWAY_PORT ?? '53217'}/healthz`, {
      signal: AbortSignal.timeout(4000),
    }).then(response => {
      if (!response.ok) throw new Error(`WebSocket health check returned ${response.status}`);
    }),
    ...(process.env.V2RAY_GRPC_HOST ? [checkGrpc()] : []),
  ]);
} catch (error) {
  console.error('Gateway health check failed:', error.message);
  process.exitCode = 1;
}
