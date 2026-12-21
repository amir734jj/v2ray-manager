import grpc from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import lodash from 'lodash';
import { fileURLToPath } from 'node:url';
import { protocolPorts, protocols, grpcProtocolPorts, httpUpgradeProtocolPorts, h2ProtocolPorts } from '@v2ray-manager/generator';

const root = protobuf.loadSync(fileURLToPath(new URL('./v2ray-api.proto', import.meta.url)));
const namespace = 'v2ray.core.app.proxyman.command';
const type = name => root.lookupType(`${namespace}.${name}`);
const encode = (name, value) => Buffer.from(type(name).encode(value).finish());
function rpcMethod(service, method, request, response) {
  return {
    path: `/${service}/${method}`,
    requestStream: false,
    responseStream: false,
    requestSerialize: value => encode(request, value),
    requestDeserialize: value => type(request).decode(value),
    responseSerialize: value => encode(response, value),
    responseDeserialize: value => type(response).decode(value),
  };
}
const HandlerClient = grpc.makeGenericClientConstructor({
  alterInbound: rpcMethod(`${namespace}.HandlerService`, 'AlterInbound', 'AlterInboundRequest', 'AlterInboundResponse'),
  addInbound: rpcMethod(`${namespace}.HandlerService`, 'AddInbound', 'AddInboundRequest', 'AddInboundResponse'),
  removeInbound: rpcMethod(`${namespace}.HandlerService`, 'RemoveInbound', 'RemoveInboundRequest', 'RemoveInboundResponse'),
}, 'HandlerService');
const StatsClient = grpc.makeGenericClientConstructor({
  queryStats: rpcMethod('v2ray.core.app.stats.command.StatsService', 'QueryStats', 'QueryStatsRequest', 'QueryStatsResponse'),
  getSysStats: rpcMethod('v2ray.core.app.stats.command.StatsService', 'GetSysStats', 'SysStatsRequest', 'SysStatsResponse'),
}, 'StatsService');
const LoggerClient = grpc.makeGenericClientConstructor({
  followLog: {
    ...rpcMethod('v2ray.core.app.log.command.LoggerService', 'FollowLog', 'FollowLogRequest', 'FollowLogResponse'),
    responseStream: true,
  },
}, 'LoggerService');
const typedMessage = (name, value) => ({ typeUrl: `types.v2fly.org/${name}`, value });
const missingInbound = 'not enough information for making a decision';
// V2Fly's v4 JSON config cannot declare HTTPUpgrade, so its shared inbounds are added through HandlerService.
const httpTransports = {
  httpupgrade: {
    ports: httpUpgradeProtocolPorts,
    dynamicInbounds: true,
    shadowsocksPorts: { from: 54000, to: 57000 },
    protocolName: 'httpupgrade',
    settings: path => typedMessage('v2ray.core.transport.internet.request.httpupgrade.Config',
      encode('HttpUpgradeConfig', { path })),
  },
  h2: {
    ports: h2ProtocolPorts,
    dynamicInbounds: false,
    shadowsocksPorts: { from: 57000, to: 60000 },
    protocolName: 'http',
    settings: path => typedMessage('v2ray.core.transport.internet.http.Config', encode('HttpConfig', { path })),
  },
};
export const httpTransportNames = Object.keys(httpTransports);
const inboundProxySettings = {
  vless: () => typedMessage('v2ray.core.proxy.vless.inbound.Config', encode('VlessInboundConfig', { decryption: 'none' })),
  vmess: () => typedMessage('v2ray.core.proxy.vmess.inbound.Config',
    encode('VmessInboundConfig', { secureEncryptionOnly: true })),
  trojan: () => typedMessage('v2ray.core.proxy.trojan.ServerConfig', encode('TrojanServerConfig', {})),
};

function httpTransportReceiver(transport, port, path) {
  const { protocolName, settings } = httpTransports[transport];
  return typedMessage('v2ray.core.app.proxyman.ReceiverConfig', encode('ReceiverConfig', {
    portRange: { from: port, to: port },
    listen: { ip: Buffer.from([0, 0, 0, 0]) },
    streamSettings: { protocolName, transportSettings: [{ protocolName, settings: settings(path) }] },
    sniffingSettings: { enabled: true, destinationOverride: ['http', 'tls'] },
  }));
}

function shadowsocksServerSettings(connection) {
  return typedMessage('v2ray.core.proxy.shadowsocks.ServerConfig', encode('ShadowsocksServerConfig', {
    user: {
      email: `connection-${connection.id}`,
      account: typedMessage('v2ray.core.proxy.shadowsocks.Account',
        encode('ShadowsocksAccount', { password: connection.credential, cipherType: 2 })), // AES_256_GCM.
    },
  }));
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
  const transportShadowsocks = new Map(httpTransportNames.map(transport => [transport, { states: new Map(), removed: new Set() }]));
  const sharedInbounds = new Set();
  function handlerCall(method, request, expectedMessage) {
    return new Promise((resolve, reject) => {
      client[method](request, { deadline: Date.now() + 5000 }, error => {
        if (!error) return resolve(true);
        if (error.code === grpc.status.UNKNOWN && error.details === expectedMessage) return resolve(false);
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
    return handlerCall('alterInbound', {
      tag: httpTransports[transport]
        ? `${protocol}-${transport}-${httpTransports[transport].ports[protocol]}`
        : transport === 'grpc' ? `${protocol}-grpc-${grpcProtocolPorts[protocol]}` : `${protocol}-${protocolPorts[protocol]}`,
      operation: typedMessage(`${namespace}.${operation}`, encode(operation, value)),
    }, expectedMessage);
  }
  async function addShadowsocks(connection, transport = 'ws') {
    const states = transport === 'grpc' ? grpcShadowsocks : shadowsocks;
    const removed = transport === 'grpc' ? removedGrpcShadowsocks : removedShadowsocks;
    let state = states.get(connection.id);
    if (state?.applied && state.credential === connection.credential) return;
    if (!state) {
      const used = new Set([...states.values()].map(item => item.port));
      let port = transport === 'grpc' ? 11000 : 20000;
      const limit = transport === 'grpc' ? 20000 : protocolPorts.vless;
      while (used.has(port) && port < limit) port++;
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
        receiverSettings: typedMessage('v2ray.core.app.proxyman.ReceiverConfig', encode('ReceiverConfig', {
          portRange: { from: state.port, to: state.port },
          listen: { ip: Buffer.from([0, 0, 0, 0]) },
          streamSettings: {
            protocolName: transportName,
            transportSettings: [{
              protocolName: transportName,
              settings: transport === 'grpc'
                ? typedMessage('v2ray.core.transport.internet.grpc.encoding.Config',
                  encode('GrpcConfig', { serviceName: 'shadowsocks' }))
                : typedMessage('v2ray.core.transport.internet.websocket.Config',
                  encode('WebSocketConfig', { path: '/shadowsocks' })),
            }],
          },
          sniffingSettings: { enabled: true, destinationOverride: ['http', 'tls'] },
        })),
        proxySettings: typedMessage('v2ray.core.proxy.shadowsocks.ServerConfig', encode('ShadowsocksServerConfig', {
          user: {
            email: `connection-${connection.id}`,
            account: typedMessage('v2ray.core.proxy.shadowsocks.Account',
              encode('ShadowsocksAccount', { password: connection.credential, cipherType: 2 })), // AES_256_GCM.
          },
        })),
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
    return alter(protocol, 'AddUserOperation', {
      user: {
        email,
        account: typedMessage(`v2ray.core.proxy.${protocol}.Account`,
          encode('Credential', { value: connection.credential })),
      },
    }, `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User ${email} already exists.`, transport);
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
      const used = new Set([...states.values()].map(item => item.port));
      const { from, to } = httpTransports[transport].shadowsocksPorts;
      let port = from;
      while (used.has(port) && port < to) port++;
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
      if (protocol === 'shadowsocks') return addShadowsocks(connection);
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
      if (protocol === 'shadowsocks') return addTransportShadowsocks(transport, connection);
      const key = `${protocol}:${transport}:${connection.id}`;
      if (httpTransports[transport].dynamicInbounds) await ensureSharedInbound(transport, protocol);
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, transport);
      users.set(key, connection.credential);
    },
    async removeTransport(transport, protocol, connection) {
      if (!httpTransports[transport]) throw new TypeError('Unsupported tunnel transport');
      if (protocol === 'shadowsocks') return removeTransportShadowsocks(transport, connection);
      const key = `${protocol}:${transport}:${connection.id}`;
      if (users.get(key) === null) return;
      // A shared inbound not yet created by this gateway has no users; creating it starts empty.
      if (!httpTransports[transport].dynamicInbounds || sharedInbounds.has(`${transport}:${protocol}`)) {
        await alter(protocol, 'RemoveUserOperation', { email: `connection-${connection.id}` },
          `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User connection-${connection.id} not found.`, transport);
      }
      users.set(key, null);
    },
    async addGrpc(protocol, connection) {
      if (protocol === 'shadowsocks') return addShadowsocks(connection, 'grpc');
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, 'grpc');
      users.set(key, connection.credential);
    },
    async removeGrpc(protocol, connection) {
      if (protocol === 'shadowsocks') return removeShadowsocks(connection, 'grpc');
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === null) return;
      await alter(protocol, 'RemoveUserOperation', { email: `connection-${connection.id}` },
        `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User connection-${connection.id} not found.`, 'grpc');
      users.set(key, null);
    },
    async remove(protocol, connection) {
      if (protocol === 'shadowsocks') return removeShadowsocks(connection);
      const key = `${protocol}:${connection.id}`;
      if (users.has(key) && users.get(key) === null) return;
      const email = `connection-${connection.id}`;
      await alter(protocol, 'RemoveUserOperation', { email },
        `proxy/${protocol}${protocol === 'vmess' ? '/inbound' : ''}: User ${email} not found.`);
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
        counters: lodash.map(response.stat, counter => ({ name: counter.name, value: counter.value.toString() })),
      };
    },
    close() {
      client.close();
      statsClient.close();
      loggerClient.close();
    },
  };
}
