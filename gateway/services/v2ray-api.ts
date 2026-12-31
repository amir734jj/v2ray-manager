import grpc from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import lodash from 'lodash';
import { fileURLToPath } from 'node:url';
import {
  protocolPorts,
  protocols,
  grpcProtocolPorts,
  httpUpgradeProtocolPorts,
  xhttpProtocolPorts,
} from './generator.ts';
import { V2RayPackages, V2RayServices, V2RayTypes } from './v2ray-types.ts';

const root = await protobuf.load(fileURLToPath(new URL('./v2ray-api.proto', import.meta.url)));
const namespace = V2RayPackages.command;
const statBytes = (value) => {
  if (value === null || value === undefined) return null;
  const bytes = Number(value.toString());
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
};
const type = (name) => root.lookupType(`${namespace}.${name}`);
const encode = (name, value) => Buffer.from(type(name).encode(value).finish());
function rpcMethod(service, method, request, response) {
  return {
    path: `/${service}/${method}`,
    requestStream: false,
    responseStream: false,
    requestSerialize: (value) => encode(request, value),
    requestDeserialize: (value) => type(request).decode(value),
    responseSerialize: (value) => encode(response, value),
    responseDeserialize: (value) => type(response).decode(value),
  };
}
const HandlerClient = grpc.makeGenericClientConstructor(
  {
    alterInbound: rpcMethod(V2RayServices.handler, 'AlterInbound', 'AlterInboundRequest', 'AlterInboundResponse'),
    addInbound: rpcMethod(V2RayServices.handler, 'AddInbound', 'AddInboundRequest', 'AddInboundResponse'),
    removeInbound: rpcMethod(V2RayServices.handler, 'RemoveInbound', 'RemoveInboundRequest', 'RemoveInboundResponse'),
  },
  'HandlerService',
);
const StatsClient = grpc.makeGenericClientConstructor(
  {
    queryStats: rpcMethod(V2RayServices.stats, 'QueryStats', 'QueryStatsRequest', 'QueryStatsResponse'),
    getSysStats: rpcMethod(V2RayServices.stats, 'GetSysStats', 'SysStatsRequest', 'SysStatsResponse'),
  },
  'StatsService',
);
const LoggerClient = grpc.makeGenericClientConstructor(
  {
    followLog: {
      ...rpcMethod(V2RayServices.logger, 'FollowLog', 'FollowLogRequest', 'FollowLogResponse'),
      responseStream: true,
    },
  },
  'LoggerService',
);
const typedMessage = (messageType, value) => ({
  typeUrl: messageType.typeUrl,
  value: encode(messageType.protoName, value),
});
const accountTypes = {
  vless: V2RayTypes.vlessAccount,
  vmess: V2RayTypes.vmessAccount,
  trojan: V2RayTypes.trojanAccount,
};
const missingInbound = 'not enough information for making a decision';
// V2Fly's v4 JSON config cannot declare HTTPUpgrade, so its shared inbounds are added through HandlerService.
const httpTransports = {
  httpupgrade: {
    ports: httpUpgradeProtocolPorts,
    shadowsocksPorts: { from: 54000, to: 57000 },
    protocolName: 'httpupgrade',
    settings: (path) => typedMessage(V2RayTypes.httpUpgradeConfig, { path }),
  },
  xhttp: {
    ports: xhttpProtocolPorts,
    shadowsocksPorts: { from: 57000, to: 60000 },
    protocolName: 'tcp',
  },
};
const httpTransportNames = Object.keys(httpTransports);
const inboundProxySettings = {
  vless: () => typedMessage(V2RayTypes.vlessInboundConfig, { decryption: 'none' }),
  vmess: () => typedMessage(V2RayTypes.vmessInboundConfig, { secureEncryptionOnly: true }),
  trojan: () => typedMessage(V2RayTypes.trojanInboundConfig, {}),
};

function httpTransportReceiver(transport, port, path) {
  const { protocolName, settings } = httpTransports[transport];
  return typedMessage(V2RayTypes.receiverConfig, {
    portRange: { from: port, to: port },
    listen: { ip: Buffer.from([0, 0, 0, 0]) },
    streamSettings: {
      protocolName,
      ...(settings && { transportSettings: [{ protocolName, settings: settings(path) }] }),
    },
    sniffingSettings: { enabled: true, destinationOverride: ['http', 'tls'] },
  });
}

function inboundTag(protocol, transport) {
  if (httpTransports[transport]) return `${protocol}-${transport}-${httpTransports[transport].ports[protocol]}`;
  if (transport === 'grpc') return `${protocol}-grpc-${grpcProtocolPorts[protocol]}`;
  return `${protocol}-${protocolPorts[protocol]}`;
}

function shadowsocksServerSettings(connection) {
  return typedMessage(V2RayTypes.shadowsocksServerConfig, {
    user: {
      email: `connection-${connection.id}`,
      account: typedMessage(V2RayTypes.shadowsocksAccount, { password: connection.credential, cipherType: 2 }), // AES_256_GCM.
    },
  });
}

export function createV2rayApi(address) {
  if (!address) throw new Error('V2RAY_API_ADDRESS is required');
  const client = new HandlerClient(address, grpc.credentials.createInsecure());
  const statsClient = new StatsClient(address, grpc.credentials.createInsecure());
  const loggerClient = new LoggerClient(address, grpc.credentials.createInsecure());
  const shadowsocks = new Map();
  const grpcShadowsocks = new Map();
  const users = new Map();
  const removedShadowsocks = new Set();
  const removedGrpcShadowsocks = new Set();
  const transportShadowsocks = new Map(
    httpTransportNames.map((transport) => [transport, { states: new Map(), removed: new Set() }]),
  );
  const sharedInbounds = new Set();
  function handlerCall(method, request, expectedMessage) {
    return new Promise((resolve, reject) => {
      client[method](request, { deadline: Date.now() + 5000 }, (error) => {
        if (!error) {
          resolve(true);
          return;
        }
        if (error.code === grpc.status.UNKNOWN && error.details === expectedMessage) {
          resolve(false);
          return;
        }
        reject(error);
      });
    });
  }
  function readStats(method, request) {
    return new Promise((resolve, reject) => {
      statsClient[method](request, { deadline: Date.now() + 5000 }, (error, response) => {
        if (error) reject(error);
        else resolve(response);
      });
    });
  }
  function alter(protocol, operation, value, expectedMessage, transport = 'ws') {
    if (!protocols.includes(protocol)) throw new TypeError('Unsupported tunnel protocol');
    return handlerCall(
      'alterInbound',
      {
        tag: inboundTag(protocol, transport),
        operation: typedMessage(operation, value),
      },
      expectedMessage,
    );
  }
  async function addShadowsocks(connection, transport = 'ws') {
    const states = transport === 'grpc' ? grpcShadowsocks : shadowsocks;
    const removed = transport === 'grpc' ? removedGrpcShadowsocks : removedShadowsocks;
    let state = states.get(connection.id);
    if (state?.applied && state.credential === connection.credential) return;
    if (!state) {
      const used = new Set([...states.values()].map((item) => item.port));
      let port = transport === 'grpc' ? 11000 : 20000;
      const limit = transport === 'grpc' ? 20000 : protocolPorts.vless;
      while (used.has(port) && port < limit) port += 1;
      if (port >= limit) throw new Error(`No private Shadowsocks ${transport} inbound ports available`);
      state = { port, applied: false };
      states.set(connection.id, state);
    }
    state.applied = false;
    const tag = transport === 'grpc' ? `shadowsocks-grpc-${connection.id}` : `shadowsocks-${connection.id}`;
    const transportName = transport === 'grpc' ? 'gun' : 'websocket';
    await handlerCall('removeInbound', { tag }, missingInbound);
    await handlerCall('addInbound', {
      inbound: {
        tag,
        receiverSettings: typedMessage(V2RayTypes.receiverConfig, {
          portRange: { from: state.port, to: state.port },
          listen: { ip: Buffer.from([0, 0, 0, 0]) },
          streamSettings: {
            protocolName: transportName,
            transportSettings: [
              {
                protocolName: transportName,
                settings:
                  transport === 'grpc'
                    ? typedMessage(V2RayTypes.grpcTransportConfig, { serviceName: 'shadowsocks' })
                    : typedMessage(V2RayTypes.websocketTransportConfig, { path: '/shadowsocks' }),
              },
            ],
          },
          sniffingSettings: { enabled: true, destinationOverride: ['http', 'tls'] },
        }),
        proxySettings: shadowsocksServerSettings(connection),
      },
    });
    state.credential = connection.credential;
    state.applied = true;
    removed.delete(connection.id);
  }

  async function removeShadowsocks(connection, transport = 'ws') {
    const states = transport === 'grpc' ? grpcShadowsocks : shadowsocks;
    const removed = transport === 'grpc' ? removedGrpcShadowsocks : removedShadowsocks;
    if (removed.has(connection.id)) return;
    const tag = transport === 'grpc' ? `shadowsocks-grpc-${connection.id}` : `shadowsocks-${connection.id}`;
    await handlerCall('removeInbound', { tag }, missingInbound);
    states.delete(connection.id);
    removed.add(connection.id);
  }

  async function addUser(protocol, connection, transport = 'ws') {
    const email = `connection-${connection.id}`;
    return alter(
      protocol,
      V2RayTypes.addUserOperation,
      {
        user: {
          email,
          account: typedMessage(accountTypes[protocol], { value: connection.credential }),
        },
      },
      `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User ${email} already exists.`,
      transport,
    );
  }

  async function ensureSharedInbound(transport, protocol) {
    const key = `${transport}:${protocol}`;
    if (sharedInbounds.has(key)) return;
    const port = httpTransports[transport].ports[protocol];
    const tag = `${protocol}-${transport}-${port}`;
    // Recreate once per gateway/core lifetime so users left by an earlier gateway are dropped.
    await handlerCall('removeInbound', { tag }, missingInbound);
    for (const userKey of users.keys()) {
      if (userKey.startsWith(`${protocol}:${transport}:`)) users.delete(userKey);
    }
    await handlerCall('addInbound', {
      inbound: {
        tag,
        receiverSettings: httpTransportReceiver(transport, port, `/${protocol}`),
        proxySettings: inboundProxySettings[protocol](),
      },
    });
    sharedInbounds.add(key);
  }

  async function addTransportShadowsocks(transport, connection) {
    const { states, removed } = transportShadowsocks.get(transport);
    let state = states.get(connection.id);
    if (state?.applied && state.credential === connection.credential) return;
    if (!state) {
      const used = new Set([...states.values()].map((item) => item.port));
      const { from, to } = httpTransports[transport].shadowsocksPorts;
      let port = from;
      while (used.has(port) && port < to) port += 1;
      if (port >= to) throw new Error(`No private Shadowsocks ${transport} inbound ports available`);
      state = { port, applied: false };
      states.set(connection.id, state);
    }
    state.applied = false;
    const tag = `shadowsocks-${transport}-${connection.id}`;
    await handlerCall('removeInbound', { tag }, missingInbound);
    await handlerCall('addInbound', {
      inbound: {
        tag,
        receiverSettings: httpTransportReceiver(transport, state.port, '/shadowsocks'),
        proxySettings: shadowsocksServerSettings(connection),
      },
    });
    state.credential = connection.credential;
    state.applied = true;
    removed.delete(connection.id);
  }

  async function removeTransportShadowsocks(transport, connection) {
    const { states, removed } = transportShadowsocks.get(transport);
    if (removed.has(connection.id)) return;
    await handlerCall('removeInbound', { tag: `shadowsocks-${transport}-${connection.id}` }, missingInbound);
    states.delete(connection.id);
    removed.add(connection.id);
  }

  return {
    async probe(connection) {
      // One real AddUser probes the core's user state even when uptime is ambiguous.
      if (await addUser('vless', connection)) {
        users.clear();
        removedShadowsocks.clear();
        removedGrpcShadowsocks.clear();
        for (const state of shadowsocks.values()) state.applied = false;
        for (const state of grpcShadowsocks.values()) state.applied = false;
        sharedInbounds.clear();
        for (const { states, removed } of transportShadowsocks.values()) {
          removed.clear();
          for (const state of states.values()) state.applied = false;
        }
      }
      users.set(`vless:${connection.id}`, connection.credential);
    },
    forget(id) {
      for (const protocol of protocols) {
        users.delete(`${protocol}:${id}`);
        users.delete(`${protocol}:grpc:${id}`);
        for (const transport of httpTransportNames) users.delete(`${protocol}:${transport}:${id}`);
      }
      removedShadowsocks.delete(id);
      removedGrpcShadowsocks.delete(id);
      for (const { removed } of transportShadowsocks.values()) removed.delete(id);
    },
    followLogs() {
      return loggerClient.followLog({});
    },
    shadowsocksPort(id, transport = 'ws') {
      if (transportShadowsocks.has(transport)) {
        const state = transportShadowsocks.get(transport).states.get(id);
        return state?.applied ? state.port : undefined;
      }
      const state = (transport === 'grpc' ? grpcShadowsocks : shadowsocks).get(id);
      return state?.applied ? state.port : undefined;
    },
    async add(protocol, connection) {
      if (protocol === 'shadowsocks') {
        await addShadowsocks(connection);
        return;
      }
      const key = `${protocol}:${connection.id}`;
      if (users.get(key) === connection.credential) return;
      const added = await addUser(protocol, connection);
      users.set(key, connection.credential);
      // Fresh VLESS users also identify a restarted core with no dynamic inbounds.
      if (added && protocol === 'vless') {
        const state = shadowsocks.get(connection.id);
        if (state) state.applied = false;
        const grpcState = grpcShadowsocks.get(connection.id);
        if (grpcState) grpcState.applied = false;
        for (const { states } of transportShadowsocks.values()) {
          const transportState = states.get(connection.id);
          if (transportState) transportState.applied = false;
        }
      }
    },
    async addTransport(transport, protocol, connection) {
      if (!httpTransports[transport]) throw new TypeError('Unsupported tunnel transport');
      if (protocol === 'shadowsocks') {
        await addTransportShadowsocks(transport, connection);
        return;
      }
      const key = `${protocol}:${transport}:${connection.id}`;
      await ensureSharedInbound(transport, protocol);
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, transport);
      users.set(key, connection.credential);
    },
    async removeTransport(transport, protocol, connection) {
      if (!httpTransports[transport]) throw new TypeError('Unsupported tunnel transport');
      if (protocol === 'shadowsocks') {
        await removeTransportShadowsocks(transport, connection);
        return;
      }
      const key = `${protocol}:${transport}:${connection.id}`;
      if (users.get(key) === null) return;
      // A shared inbound not yet created by this gateway has no users; creating it starts empty.
      if (sharedInbounds.has(`${transport}:${protocol}`)) {
        await alter(
          protocol,
          V2RayTypes.removeUserOperation,
          { email: `connection-${connection.id}` },
          `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User connection-${connection.id} not found.`,
          transport,
        );
      }
      users.set(key, null);
    },
    async addGrpc(protocol, connection) {
      if (protocol === 'shadowsocks') {
        await addShadowsocks(connection, 'grpc');
        return;
      }
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, 'grpc');
      users.set(key, connection.credential);
    },
    async removeGrpc(protocol, connection) {
      if (protocol === 'shadowsocks') {
        await removeShadowsocks(connection, 'grpc');
        return;
      }
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === null) return;
      await alter(
        protocol,
        V2RayTypes.removeUserOperation,
        { email: `connection-${connection.id}` },
        `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User connection-${connection.id} not found.`,
        'grpc',
      );
      users.set(key, null);
    },
    async remove(protocol, connection) {
      if (protocol === 'shadowsocks') {
        await removeShadowsocks(connection);
        return;
      }
      const key = `${protocol}:${connection.id}`;
      if (users.has(key) && users.get(key) === null) return;
      const email = `connection-${connection.id}`;
      await alter(
        protocol,
        V2RayTypes.removeUserOperation,
        { email },
        `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User ${email} not found.`,
      );
      users.set(key, null);
    },
    async stats() {
      const beforeStart = Date.now();
      const before = await readStats('getSysStats', {});
      const beforeEnd = Date.now();
      const response = await readStats('queryStats', { pattern: 'user>>>connection-', reset: false });
      if (!Array.isArray(response.stat)) throw new TypeError('V2Ray returned invalid traffic counters');
      const afterStart = Date.now();
      const after = await readStats('getSysStats', {});
      const afterEnd = Date.now();
      // Uptime is rounded to seconds; RPC timings bound the actual process start.
      const bootWindow = {
        min: Math.max(beforeStart - (before.uptime + 1) * 1000, afterStart - (after.uptime + 1) * 1000),
        max: Math.min(beforeEnd - before.uptime * 1000, afterEnd - after.uptime * 1000),
      };
      if (after.uptime < before.uptime || bootWindow.min > bootWindow.max) {
        throw new Error('V2Ray restarted while collecting statistics; retrying on the next sample');
      }
      return {
        sampledAt: new Date(afterEnd).toISOString(),
        uptimeSeconds: after.uptime,
        bootWindow,
        memory: {
          allocBytes: statBytes(after.alloc),
          sysBytes: statBytes(after.sys),
        },
        counters: lodash.map(response.stat, (counter) => ({ name: counter.name, value: counter.value.toString() })),
      };
    },
    close() {
      client.close();
      statsClient.close();
      loggerClient.close();
    },
  };
}
