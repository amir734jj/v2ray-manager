import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, TRANSPORT } from '../shared';
import { staticConfig } from '../config';
import { protocolPorts, protocols, grpcProtocolPorts, httpUpgradeProtocolPorts, xhttpProtocolPorts } from '../services';
import { V2RayTypes, type V2RayType } from './index.ts';

type UnaryCallback = (error: grpc.ServiceError | null) => void;
type TypedMessage = { typeUrl: string; value: Buffer };
type ProtoMessageType = { serialize(value: object): Buffer; deserialize(buffer: Buffer): unknown };
type HandlerMethod = 'alterInbound' | 'addInbound' | 'removeInbound';
type HandlerClient = { close(): void } & Record<
  HandlerMethod,
  (request: object, options: grpc.CallOptions, callback: UnaryCallback) => unknown
>;
type QueryStatsResponse = { stat?: { name: string; value: string }[] };
type SysStatsResponse = { alloc?: string | null; sys?: string | null; uptime: number };
type StatsClient = {
  close(): void;
  queryStats(
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: QueryStatsResponse) => void,
  ): unknown;
  getSysStats(
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: SysStatsResponse) => void,
  ): unknown;
};
export type LogStream = {
  on(event: 'metadata', listener: () => void): LogStream;
  on(event: 'data', listener: (response: { message?: unknown }) => void): LogStream;
  on(event: 'error', listener: (error: unknown) => void): LogStream;
  on(event: 'end', listener: () => void): LogStream;
  cancel(): void;
};
type LoggerClient = { close(): void; followLog(request: object): LogStream };

export type V2RayConnection = { id: string; credential: string };
export type V2RayStatsSample = {
  sampledAt: string;
  uptimeSeconds: number;
  bootWindow: { min: number; max: number };
  memory: { allocBytes: number | null; sysBytes: number | null };
  counters: { name: string; value: string }[];
};

type ServiceClientCtor<T> = new (address: string, credentials: grpc.ChannelCredentials) => T;
type HandlerPackage = Record<string, ProtoMessageType> & { HandlerService: ServiceClientCtor<HandlerClient> };
type StatsPackage = Record<string, ProtoMessageType> & { StatsService: ServiceClientCtor<StatsClient> };
type LoggerPackage = Record<string, ProtoMessageType> & { LoggerService: ServiceClientCtor<LoggerClient> };

const loaderOptions = { keepCase: false, longs: String, enums: String, oneofs: true };
async function loadPackage<T>(file: string, ...path: string[]): Promise<T> {
  let current: unknown = grpc.loadPackageDefinition(
    await protoLoader.load(fileURLToPath(new URL(file, import.meta.url)), loaderOptions),
  );
  for (const part of path) current = (current as Record<string, unknown>)[part];
  return current as T;
}
const handlerPackage = await loadPackage<HandlerPackage>(
  './v2ray-handler.proto',
  'v2ray',
  'core',
  'app',
  'proxyman',
  'command',
);
const statsPackage = await loadPackage<StatsPackage>('./v2ray-stats.proto', 'v2ray', 'core', 'app', 'stats', 'command');
const loggerPackage = await loadPackage<LoggerPackage>('./v2ray-logger.proto', 'v2ray', 'core', 'app', 'log', 'command');
const statBytes = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const bytes = Number(String(value));
  return lodash.isFinite(bytes) && bytes >= 0 ? bytes : null;
};
const encode = (name: string, value: object): Buffer => Buffer.from(handlerPackage[name].serialize(value));
const typedMessage = (messageType: V2RayType, value: object): TypedMessage => ({
  typeUrl: messageType.typeUrl,
  value: encode(messageType.protoName, value),
});
const accountTypes: Record<string, V2RayType> = {
  [PROTOCOL.VLESS]: V2RayTypes.vlessAccount,
  [PROTOCOL.VMESS]: V2RayTypes.vmessAccount,
  [PROTOCOL.TROJAN]: V2RayTypes.trojanAccount,
};
const missingInbound = 'not enough information for making a decision';
type HttpTransportConfig = {
  ports: Record<string, number>;
  shadowsocksPorts: { from: number; to: number };
  protocolName: string;
  settings?: (path: string) => TypedMessage;
};
// V2Fly's v4 JSON config cannot declare HTTPUpgrade, so its shared inbounds are added through HandlerService.
const httpTransports: Record<string, HttpTransportConfig> = {
  [TRANSPORT.HTTPUPGRADE]: {
    ports: httpUpgradeProtocolPorts,
    shadowsocksPorts: staticConfig.upstream.shadowsocksPorts.httpupgrade,
    protocolName: TRANSPORT.HTTPUPGRADE,
    settings: (path: string) => typedMessage(V2RayTypes.httpUpgradeConfig, { path }),
  },
  [TRANSPORT.XHTTP]: {
    ports: xhttpProtocolPorts,
    shadowsocksPorts: staticConfig.upstream.shadowsocksPorts.xhttp,
    protocolName: 'tcp',
  },
};
const httpTransportNames = Object.keys(httpTransports);
const inboundProxySettings: Record<string, () => TypedMessage> = {
  [PROTOCOL.VLESS]: () => typedMessage(V2RayTypes.vlessInboundConfig, { decryption: 'none' }),
  [PROTOCOL.VMESS]: () => typedMessage(V2RayTypes.vmessInboundConfig, { secureEncryptionOnly: true }),
  [PROTOCOL.TROJAN]: () => typedMessage(V2RayTypes.trojanInboundConfig, {}),
};

function httpTransportReceiver(transport: string, port: number, path: string): TypedMessage {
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

function inboundTag(protocol: string, transport?: string): string {
  const transportConfig = transport ? httpTransports[transport] : undefined;
  if (transportConfig) return `${protocol}-${transport}-${transportConfig.ports[protocol]}`;
  if (transport === TRANSPORT.GRPC) {
    return `${protocol}-grpc-${grpcProtocolPorts[protocol as keyof typeof grpcProtocolPorts]}`;
  }
  return `${protocol}-${protocolPorts[protocol as keyof typeof protocolPorts]}`;
}

function shadowsocksServerSettings(connection: V2RayConnection): TypedMessage {
  return typedMessage(V2RayTypes.shadowsocksServerConfig, {
    user: {
      email: `connection-${connection.id}`,
      account: typedMessage(V2RayTypes.shadowsocksAccount, { password: connection.credential, cipherType: 2 }), // AES_256_GCM.
    },
  });
}

type ShadowsocksState = { port: number; applied: boolean; credential?: string };
type TransportShadowsocksState = { states: Map<string, ShadowsocksState>; removed: Set<string> };

export type V2RayApi = ReturnType<typeof createV2rayApi>;

const deadlineAfterSeconds = (seconds: number): number => DateTime.now().plus({ seconds }).toMillis();

export function createV2rayApi(address: string | undefined) {
  if (!address) throw new Error('V2RAY_API_ADDRESS is required');
  const client = new handlerPackage.HandlerService(address, grpc.credentials.createInsecure());
  const statsClient = new statsPackage.StatsService(address, grpc.credentials.createInsecure());
  const loggerClient = new loggerPackage.LoggerService(address, grpc.credentials.createInsecure());
  const shadowsocks = new Map<string, ShadowsocksState>();
  const grpcShadowsocks = new Map<string, ShadowsocksState>();
  const users = new Map<string, string | null>();
  const removedShadowsocks = new Set<string>();
  const removedGrpcShadowsocks = new Set<string>();
  const transportShadowsocks = new Map<string, TransportShadowsocksState>(
    lodash.map(httpTransportNames, (transport): [string, TransportShadowsocksState] => [
      transport,
      { states: new Map(), removed: new Set() },
    ]),
  );
  const sharedInbounds = new Set<string>();
  function handlerCall(method: HandlerMethod, request: object, expectedMessage?: string): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      client[method](request, { deadline: deadlineAfterSeconds(5) }, (error) => {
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
  function queryStats(request: object): Promise<QueryStatsResponse> {
    return new Promise((resolve, reject) => {
      statsClient.queryStats(request, { deadline: deadlineAfterSeconds(5) }, (error, response) => {
        if (error) reject(error);
        else resolve(response);
      });
    });
  }
  function getSysStats(request: object): Promise<SysStatsResponse> {
    return new Promise((resolve, reject) => {
      statsClient.getSysStats(request, { deadline: deadlineAfterSeconds(5) }, (error, response) => {
        if (error) reject(error);
        else resolve(response);
      });
    });
  }
  function transportShadowsocksState(transport: string): TransportShadowsocksState {
    const state = transportShadowsocks.get(transport);
    if (!state) throw new TypeError('Unsupported tunnel transport');
    return state;
  }
  function alter(
    protocol: string,
    operation: V2RayType,
    value: object,
    expectedMessage: string,
    transport: string = TRANSPORT.WS,
  ): Promise<boolean> {
    if (!lodash.includes(protocols, protocol)) throw new TypeError('Unsupported tunnel protocol');
    return handlerCall(
      'alterInbound',
      {
        tag: inboundTag(protocol, transport),
        operation: typedMessage(operation, value),
      },
      expectedMessage,
    );
  }
  const vmessInboundSuffix = (protocol: string): string => (protocol === PROTOCOL.VMESS ? '/inbound' : '');
  async function addShadowsocks(connection: V2RayConnection, transport: string = TRANSPORT.WS): Promise<void> {
    const states = transport === TRANSPORT.GRPC ? grpcShadowsocks : shadowsocks;
    const removed = transport === TRANSPORT.GRPC ? removedGrpcShadowsocks : removedShadowsocks;
    let state = states.get(connection.id);
    if (state?.applied && state.credential === connection.credential) return;
    if (!state) {
      const used = new Set(lodash.map(Array.from(states.values()), (item) => item.port));
      const range =
        transport === TRANSPORT.GRPC
          ? staticConfig.upstream.shadowsocksPorts.grpc
          : staticConfig.upstream.shadowsocksPorts.ws;
      let port = range.from;
      while (used.has(port) && port < range.to) port += 1;
      if (port >= range.to) throw new Error(`No private Shadowsocks ${transport} inbound ports available`);
      state = { port, applied: false };
      states.set(connection.id, state);
    }
    state.applied = false;
    const tag = transport === TRANSPORT.GRPC ? `shadowsocks-grpc-${connection.id}` : `shadowsocks-${connection.id}`;
    const transportName = transport === TRANSPORT.GRPC ? 'gun' : 'websocket';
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
                  transport === TRANSPORT.GRPC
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

  async function removeShadowsocks(connection: V2RayConnection, transport: string = TRANSPORT.WS): Promise<void> {
    const states = transport === TRANSPORT.GRPC ? grpcShadowsocks : shadowsocks;
    const removed = transport === TRANSPORT.GRPC ? removedGrpcShadowsocks : removedShadowsocks;
    if (removed.has(connection.id)) return;
    const tag = transport === TRANSPORT.GRPC ? `shadowsocks-grpc-${connection.id}` : `shadowsocks-${connection.id}`;
    await handlerCall('removeInbound', { tag }, missingInbound);
    states.delete(connection.id);
    removed.add(connection.id);
  }

  async function addUser(
    protocol: string,
    connection: V2RayConnection,
    transport: string = TRANSPORT.WS,
  ): Promise<boolean> {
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
      `proxy/${protocol}${vmessInboundSuffix(protocol)}: User ${email} already exists.`,
      transport,
    );
  }

  async function ensureSharedInbound(transport: string, protocol: string): Promise<void> {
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

  async function addTransportShadowsocks(transport: string, connection: V2RayConnection): Promise<void> {
    const { states, removed } = transportShadowsocksState(transport);
    let state = states.get(connection.id);
    if (state?.applied && state.credential === connection.credential) return;
    if (!state) {
      const used = new Set(lodash.map(Array.from(states.values()), (item) => item.port));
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

  async function removeTransportShadowsocks(transport: string, connection: V2RayConnection): Promise<void> {
    const { states, removed } = transportShadowsocksState(transport);
    if (removed.has(connection.id)) return;
    await handlerCall('removeInbound', { tag: `shadowsocks-${transport}-${connection.id}` }, missingInbound);
    states.delete(connection.id);
    removed.add(connection.id);
  }

  return {
    async probe(connection: V2RayConnection): Promise<void> {
      // One real AddUser probes the core's user state even when uptime is ambiguous.
      if (await addUser(PROTOCOL.VLESS, connection)) {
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
      users.set(`${PROTOCOL.VLESS}:${connection.id}`, connection.credential);
    },
    forget(id: string) {
      for (const protocol of protocols) {
        users.delete(`${protocol}:${id}`);
        users.delete(`${protocol}:grpc:${id}`);
        for (const transport of httpTransportNames) users.delete(`${protocol}:${transport}:${id}`);
      }
      removedShadowsocks.delete(id);
      removedGrpcShadowsocks.delete(id);
      for (const { removed } of transportShadowsocks.values()) removed.delete(id);
    },
    followLogs(): LogStream {
      return loggerClient.followLog({});
    },
    shadowsocksPort(id: string, transport: string = TRANSPORT.WS): number | undefined {
      if (transportShadowsocks.has(transport)) {
        const state = transportShadowsocksState(transport).states.get(id);
        return state?.applied ? state.port : undefined;
      }
      const state = (transport === TRANSPORT.GRPC ? grpcShadowsocks : shadowsocks).get(id);
      return state?.applied ? state.port : undefined;
    },
    async add(protocol: string, connection: V2RayConnection): Promise<void> {
      if (protocol === PROTOCOL.SHADOWSOCKS) {
        await addShadowsocks(connection);
        return;
      }
      const key = `${protocol}:${connection.id}`;
      if (users.get(key) === connection.credential) return;
      const added = await addUser(protocol, connection);
      users.set(key, connection.credential);
      // Fresh VLESS users also identify a restarted core with no dynamic inbounds.
      if (added && protocol === PROTOCOL.VLESS) {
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
    async addTransport(transport: string, protocol: string, connection: V2RayConnection): Promise<void> {
      if (!httpTransports[transport]) throw new TypeError('Unsupported tunnel transport');
      if (protocol === PROTOCOL.SHADOWSOCKS) {
        await addTransportShadowsocks(transport, connection);
        return;
      }
      const key = `${protocol}:${transport}:${connection.id}`;
      await ensureSharedInbound(transport, protocol);
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, transport);
      users.set(key, connection.credential);
    },
    async removeTransport(transport: string, protocol: string, connection: V2RayConnection): Promise<void> {
      if (!httpTransports[transport]) throw new TypeError('Unsupported tunnel transport');
      if (protocol === PROTOCOL.SHADOWSOCKS) {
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
          `proxy/${protocol}${vmessInboundSuffix(protocol)}: User connection-${connection.id} not found.`,
          transport,
        );
      }
      users.set(key, null);
    },
    async addGrpc(protocol: string, connection: V2RayConnection): Promise<void> {
      if (protocol === PROTOCOL.SHADOWSOCKS) {
        await addShadowsocks(connection, TRANSPORT.GRPC);
        return;
      }
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === connection.credential) return;
      await addUser(protocol, connection, TRANSPORT.GRPC);
      users.set(key, connection.credential);
    },
    async removeGrpc(protocol: string, connection: V2RayConnection): Promise<void> {
      if (protocol === PROTOCOL.SHADOWSOCKS) {
        await removeShadowsocks(connection, TRANSPORT.GRPC);
        return;
      }
      const key = `${protocol}:grpc:${connection.id}`;
      if (users.get(key) === null) return;
      await alter(
        protocol,
        V2RayTypes.removeUserOperation,
        { email: `connection-${connection.id}` },
        `proxy/${protocol}${vmessInboundSuffix(protocol)}: User connection-${connection.id} not found.`,
        TRANSPORT.GRPC,
      );
      users.set(key, null);
    },
    async remove(protocol: string, connection: V2RayConnection): Promise<void> {
      if (protocol === PROTOCOL.SHADOWSOCKS) {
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
        `proxy/${protocol}${vmessInboundSuffix(protocol)}: User ${email} not found.`,
      );
      users.set(key, null);
    },
    async stats(): Promise<V2RayStatsSample> {
      const beforeStart = DateTime.now().toMillis();
      const before = await getSysStats({});
      const beforeEnd = DateTime.now().toMillis();
      const response = await queryStats({ pattern: 'user>>>connection-', reset: false });
      const stats = response.stat ?? [];
      if (!lodash.isArray(stats)) throw new TypeError('V2Ray returned invalid traffic counters');
      const afterStart = DateTime.now().toMillis();
      const after = await getSysStats({});
      const afterEnd = DateTime.now().toMillis();
      // Uptime is rounded to seconds; RPC timings bound the actual process start.
      const bootWindow = {
        min: Math.max(beforeStart - (before.uptime + 1) * 1000, afterStart - (after.uptime + 1) * 1000),
        max: Math.min(beforeEnd - before.uptime * 1000, afterEnd - after.uptime * 1000),
      };
      if (after.uptime < before.uptime || bootWindow.min > bootWindow.max) {
        throw new Error('V2Ray restarted while collecting statistics; retrying on the next sample');
      }
      return {
        sampledAt: DateTime.fromMillis(afterEnd, { zone: 'utc' }).toISO()!,
        uptimeSeconds: after.uptime,
        bootWindow,
        memory: {
          allocBytes: statBytes(after.alloc),
          sysBytes: statBytes(after.sys),
        },
        counters: lodash.map(stats, (counter) => ({ name: counter.name, value: counter.value.toString() })),
      };
    },
    close() {
      client.close();
      statsClient.close();
      loggerClient.close();
    },
  };
}
