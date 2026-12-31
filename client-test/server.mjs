import { lstatSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { runSubscriptionTest } from './test-subscription.mjs';

const MAX_BODY_BYTES = 1024 * 1024;

export function createTestServer(run = runSubscriptionTest) {
  let running = false;
  return createServer(async (request, response) => {
    function send(status, body) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    }

    if (request.method !== 'POST' || request.url !== '/test') {
      send(404, { error: 'Not found' });
      return;
    }
    if (request.headers['content-type'] !== 'application/json') {
      send(415, { error: 'Expected application/json' });
      return;
    }
    if (running) {
      send(409, { error: 'A subscription test is already running' });
      return;
    }
    running = true;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          send(413, { error: 'Request is too large' });
          return;
        }
        chunks.push(chunk);
      }
      let input;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        send(400, { error: 'Invalid JSON' });
        return;
      }
      if (
        !input ||
        typeof input.configs !== 'object' ||
        input.configs === null ||
        Array.isArray(input.configs) ||
        !Array.isArray(input.profiles) ||
        !input.profiles.length ||
        input.profiles.length > 100 ||
        input.profiles.some((profile) => !profile || typeof profile.key !== 'string' || !/^[a-z0-9-]+$/.test(profile.key))
      ) {
        send(400, { error: 'Invalid subscription profiles' });
        return;
      }
      const report = await run(input, { target: process.env.TEST_TARGET || undefined });
      send(200, report);
    } catch (error) {
      send(500, { error: error instanceof Error ? error.message : 'Subscription test failed' });
    } finally {
      running = false;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createTestServer();
  const socket = process.env.SUBSCRIPTION_TEST_SOCKET;
  if (socket) {
    // A container restart can leave the previous socket in the shared volume.
    if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
    server.listen({ path: socket, writableAll: true }, () => {
      console.log(`Subscription tester listening on ${socket}`);
    });
  } else {
    server.listen(53240, '127.0.0.1', () => {
      console.log('Subscription tester listening on 127.0.0.1:53240');
    });
  }
}
