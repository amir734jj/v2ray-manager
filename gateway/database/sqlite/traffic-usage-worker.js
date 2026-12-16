import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Sequelize } from 'sequelize';
import { createTrafficUsage } from './traffic-usage.js';
import { TRAFFIC_WORKER_MESSAGE as MESSAGE } from './traffic-usage-messages.js';

const HOUR = 60 * 60 * 1000;
const MAX_PENDING = 60;
const database = new Sequelize({
  dialect: 'sqlite', storage: join(workerData.path, 'metrics.sqlite'), logging: false,
  retry: { match: [/SQLITE_BUSY/], max: 5 },
});
let usage;
let running = false;
let closing = false;
let overflow = false;
const pending = [];

function failure(error) {
  return { name: error.name, message: error.message, stack: error.stack, status: error.status, code: error.code };
}

function counters(message) {
  return new Map(message.counters);
}

function canCoalesce(previous, next) {
  const nextIds = new Set(next.ids);
  if (Date.parse(next.sample.sampledAt) < Date.parse(previous.sample.sampledAt)
    || Math.floor(Date.parse(previous.sample.sampledAt) / HOUR) !== Math.floor(Date.parse(next.sample.sampledAt) / HOUR)
    || previous.sample.uptimeSeconds > next.sample.uptimeSeconds
    || previous.sample.bootWindow.min > next.sample.bootWindow.max || previous.sample.bootWindow.max < next.sample.bootWindow.min
    || previous.ids.length !== next.ids.length || previous.ids.some(id => !nextIds.has(id))) return false;
  const old = counters(previous);
  const current = counters(next);
  for (const [id, values] of old) {
    const latest = current.get(id);
    if (!latest) return false;
    for (const field of ['uploadBytes', 'downloadBytes']) {
      if (values[field] !== undefined && (latest[field] === undefined || BigInt(latest[field]) < BigInt(values[field]))) return false;
    }
  }
  return true;
}

async function operation(message) {
  if (message.type === MESSAGE.ENQUEUE || message.type === MESSAGE.RECORD) {
    return usage.record(message.sample, counters(message), message.ids, message.resetId);
  }
  if (message.type === MESSAGE.REMOVE) return usage.remove(message.subscriptionId);
  if (message.type === MESSAGE.HISTORY) return usage.history(message.subscriptionIds, message.range, message.options);
}

async function drain() {
  if (running || closing) return;
  running = true;
  while (pending.length) {
    const message = pending.shift();
    try {
      const result = message.type === MESSAGE.CLOSE ? undefined : await operation(message);
      if (message.type === MESSAGE.ENQUEUE) {
        parentPort.postMessage({ type: MESSAGE.SAMPLE, result, sampledAt: message.sample.sampledAt });
      } else if (message.type !== MESSAGE.CLOSE) {
        parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id, result });
      }
    } catch (error) {
      if (message.type === MESSAGE.ENQUEUE) parentPort.postMessage({ type: MESSAGE.FAILURE, error: failure(error) });
      else if (message.type !== MESSAGE.CLOSE) parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id, error: failure(error) });
    }
    if (message.type === MESSAGE.CLOSE) {
      closing = true;
      try {
        await database.close();
        parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id });
      } catch (error) {
        parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id, error: failure(error) });
      }
      parentPort.close();
    }
  }
  running = false;
}

function enqueue(message) {
  const previous = pending.at(-1);
  if (previous?.type === MESSAGE.ENQUEUE && canCoalesce(previous, message)) {
    pending[pending.length - 1] = message;
    return;
  }
  if (pending.filter(item => item.type === MESSAGE.ENQUEUE).length >= MAX_PENDING) {
    const oldest = pending.findIndex(item => item.type === MESSAGE.ENQUEUE);
    pending.splice(oldest, 1);
    if (!overflow) {
      overflow = true;
      parentPort.postMessage({ type: MESSAGE.FAILURE, overflow: true, error: failure(new Error('Traffic history writer queue is full; an older sample was dropped.')) });
    }
  } else if (overflow && pending.filter(item => item.type === MESSAGE.ENQUEUE).length < MAX_PENDING / 2) {
    overflow = false;
  }
  pending.push(message);
}

parentPort.on('message', message => {
  if (message.type === MESSAGE.HISTORY) {
    operation(message).then(result => parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id, result }))
      .catch(error => parentPort.postMessage({ type: MESSAGE.RESULT, id: message.id, error: failure(error) }));
    return;
  }
  if (message.type === MESSAGE.ENQUEUE) enqueue(message);
  else pending.push(message);
  drain();
});

try {
  usage = await createTrafficUsage(database);
  parentPort.postMessage({ type: MESSAGE.READY, result: usage.snapshot() });
} catch (error) {
  parentPort.postMessage({ type: MESSAGE.READY, error: failure(error) });
  await database.close();
  parentPort.close();
}
