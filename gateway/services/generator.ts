import { createOutbound, createConnectionUrl } from 'v2ray-tools';
import lodash from 'lodash';
import { staticConfig } from '../config';
import { ALPN, PROTOCOL, TRANSPORT, XHTTP_MODE, XHTTP_MODES } from '../shared';

export type V2RayWsSettings = { path?: string; headers?: Record<string, string> };
export type V2RayTlsSettings = { serverName?: string; alpn?: string[] };
export type V2RayGrpcSettings = { serviceName?: string; multiMode?: boolean };
export type V2RayHttpUpgradeSettings = { path?: string; host?: string };
export type V2RayXhttpSettings = { host?: string; path?: string; mode?: string };
export type V2RaySockopt = { tcpKeepAliveIdle?: number; tcpKeepAliveInterval?: number };
export type V2RayStreamSettings = {
  network?: string;
  security?: string;
  tlsSettings?: V2RayTlsSettings;
  wsSettings?: V2RayWsSettings;
  grpcSettings?: V2RayGrpcSettings;
  httpupgradeSettings?: V2RayHttpUpgradeSettings;
  xhttpSettings?: V2RayXhttpSettings;
  sockopt?: V2RaySockopt;
};
export type V2RaySniffing = { enabled?: boolean; destOverride?: string[]; metadataOnly?: boolean; routeOnly?: boolean };
export type V2RayClientAccount = { id?: string; password?: string; alterId?: number };
export type V2RayInboundSettings = {
  clients?: V2RayClientAccount[];
  decryption?: string;
  method?: string;
  password?: string;
  network?: string;
  udp?: boolean;
};
export type V2RayInbound = {
  tag?: string;
  listen?: string;
  port?: number;
  protocol: string;
  settings?: V2RayInboundSettings;
  streamSettings?: V2RayStreamSettings;
  sniffing?: V2RaySniffing;
};
export type V2RayOutbound = {
  tag?: string;
  protocol: string;
  settings?: { domainStrategy?: string };
  streamSettings?: V2RayStreamSettings;
};
export type V2RayRoutingRule = {
  type?: string;
  inboundTag?: string[];
  outboundTag?: string;
  ip?: string[];
  network?: string;
};
export type V2RayRouting = { domainStrategy?: string; rules?: V2RayRoutingRule[] };
export type V2RayDns = { tag?: string; servers?: string[] };
export type V2RayConfig = {
  inbounds: V2RayInbound[];
  outbounds?: V2RayOutbound[];
  routing?: V2RayRouting;
  dns?: V2RayDns;
};
export type V2RayClientOptions = {
  inbound: V2RayInbound;
  address: string;
  port: number;
  tag?: string;
  client?: string;
  streamSettings: V2RayStreamSettings;
};
export type ConnectionIdentity = { id: string; credential: string };
export type GeneratedProfile = { link: string; config: V2RayConfig };

export const protocolPorts = staticConfig.upstream.ports.ws;
export const protocols: string[] = Object.values(PROTOCOL);
export const shadowsocksMethod = staticConfig.shadowsocks.method;
export const grpcProtocolPorts = staticConfig.upstream.ports.grpc;
export const httpUpgradeProtocolPorts = staticConfig.upstream.ports.httpupgrade;
export const xhttpProtocolPorts = staticConfig.upstream.ports.xhttp;
const dnsAddresses = staticConfig.dns.servers;
const clientDnsTag = staticConfig.dns.tag;
const pilotTcpKeepAlive = {
  tcpKeepAliveIdle: staticConfig.streaming.tcpKeepAlive.idleSeconds,
  tcpKeepAliveInterval: staticConfig.streaming.tcpKeepAlive.intervalSeconds,
};
const clientLocalAddress = staticConfig.client.localAddress;
const clientLocalPort = staticConfig.client.localPort;
const clientRemotePort = staticConfig.client.remotePort;

function configureHostnameRecovery(inbound: V2RayInbound) {
  inbound.sniffing = {
    ...inbound.sniffing,
    enabled: true,
    destOverride: ['http', 'tls'],
    metadataOnly: false,
  };
  delete inbound.sniffing.routeOnly;
}

export function validateHost(host: string | undefined): string {
  if (!host || host === 'YOUR_SERVER_IP') {
    throw new Error('Public hostnames are required');
  }
  const url = new URL(`https://${host}`);
  if (
    url.hostname !== host ||
    url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error('Server address must be a hostname without a scheme, port, or path');
  }
  return host;
}

export function configureServerTransports(config: V2RayConfig, dnsServer?: string): V2RayConfig {
  config.dns = {
    ...config.dns,
    servers: dnsServer ? [dnsServer] : lodash.map(dnsAddresses, (address) => `https+local://${address}/dns-query`),
  };
  for (const outbound of config.outbounds ?? []) {
    if (outbound.protocol === 'freedom') {
      outbound.settings = { ...outbound.settings, domainStrategy: 'UseIP' };
    }
  }
  if (!lodash.some(config.inbounds, (inbound) => inbound.protocol === PROTOCOL.SHADOWSOCKS)) {
    const password = lodash.find(config.inbounds, (inbound) => inbound.protocol === PROTOCOL.TROJAN)?.settings
      ?.clients?.[0]?.password;
    if (!password) throw new Error('Missing Shadowsocks password; use the WebSocket server template');
    config.inbounds.push({
      tag: `shadowsocks-${protocolPorts[PROTOCOL.SHADOWSOCKS]}`,
      listen: '0.0.0.0',
      port: protocolPorts[PROTOCOL.SHADOWSOCKS],
      protocol: PROTOCOL.SHADOWSOCKS,
      settings: { method: shadowsocksMethod, password, network: 'tcp' },
      streamSettings: { network: TRANSPORT.WS },
    });
  }
  for (const protocol of protocols) {
    const inbound = lodash.find(
      config.inbounds,
      (item) => item.protocol === protocol && item.streamSettings?.network === TRANSPORT.WS,
    );
    if (!inbound) throw new Error(`Missing ${protocol} ws inbound; use the WebSocket server template`);
    configureHostnameRecovery(inbound);
    inbound.streamSettings = {
      network: TRANSPORT.WS,
      security: 'none',
      wsSettings: { path: `/${protocol}` },
    };
  }
  return config;
}

function connectionOptions(serverConfig: V2RayConfig, protocol: string, host: string): V2RayClientOptions {
  const inbound = lodash.find(
    serverConfig.inbounds,
    (item) => item.protocol === protocol && item.streamSettings?.network === TRANSPORT.WS,
  );
  if (!inbound) throw new Error(`Missing ${protocol} ws inbound`);
  return {
    inbound,
    address: host,
    port: clientRemotePort,
    tag: `${protocol}-ws`,
    streamSettings: {
      network: TRANSPORT.WS,
      security: 'tls',
      tlsSettings: { serverName: host },
      wsSettings: {
        path: inbound.streamSettings?.wsSettings?.path,
        headers: { Host: host },
      },
    },
  };
}

export function configureClient(config: V2RayConfig, serverConfig: V2RayConfig, host: string): V2RayConfig {
  validateHost(host);
  const existing = lodash.filter(config.outbounds ?? [], (outbound) => lodash.includes(protocols, outbound.protocol));
  if (existing.length === 0) throw new Error('Client has no supported proxy outbound');
  if (lodash.some(existing, (outbound) => outbound.streamSettings?.network !== TRANSPORT.WS)) {
    throw new Error('Client proxy outbounds must use WebSocket; regenerate from templates');
  }
  const proxyTag = existing[0].tag;
  if (!lodash.isString(proxyTag) || !proxyTag.trim()) {
    throw new Error('Client proxy outbound must have a tag for tunneled DNS');
  }
  config.outbounds = lodash.map(config.outbounds ?? [], (outbound) =>
    lodash.includes(protocols, outbound.protocol)
      ? createOutbound({ ...connectionOptions(serverConfig, outbound.protocol, host), tag: outbound.tag })
      : outbound,
  );

  config.dns = {
    ...config.dns,
    tag: clientDnsTag,
    servers: lodash.map(dnsAddresses, (address) => `https://${address}/dns-query`),
  };
  config.routing = {
    ...config.routing,
    rules: [
      { type: 'field', inboundTag: [clientDnsTag], outboundTag: proxyTag },
      ...lodash.filter(
        config.routing?.rules ?? [],
        (rule) => rule.inboundTag?.length !== 1 || rule.inboundTag[0] !== clientDnsTag,
      ),
    ],
  };
  for (const inbound of config.inbounds ?? []) {
    if (lodash.includes(['socks', 'http'], inbound.protocol)) configureHostnameRecovery(inbound);
  }

  return config;
}

export function createClientConfigs(serverConfig: V2RayConfig, host: string): Record<string, V2RayConfig> {
  return Object.fromEntries(
    lodash.map(lodash.concat(protocols, ['client']), (name) => {
      const combined = name === 'client';
      const config: V2RayConfig = {
        inbounds: [
          {
            listen: clientLocalAddress,
            port: clientLocalPort,
            protocol: 'socks',
            settings: { udp: true },
          },
        ],
        outbounds: [
          ...lodash.map(combined ? protocols : [name], (protocol) => ({
            tag: combined ? protocol : 'proxy',
            protocol,
            streamSettings: { network: TRANSPORT.WS },
          })),
          { tag: 'direct', protocol: 'freedom' },
          { tag: 'blocked', protocol: 'blackhole' },
        ],
        routing: {
          domainStrategy: 'IPIfNonMatch',
          rules: [
            { type: 'field', ip: ['geoip:private'], outboundTag: 'direct' },
            ...(combined ? [{ type: 'field', network: 'tcp,udp', outboundTag: protocols[0] }] : []),
          ],
        },
      };
      return [name, configureClient(config, serverConfig, host)];
    }),
  );
}

export function createConnectionUrls(
  serverConfig: V2RayConfig,
  host: string,
  { client = '' }: { client?: string } = {},
): Record<string, string> {
  validateHost(host);
  return Object.fromEntries(
    lodash.map(protocols, (protocol): [string, string] => {
      const options = connectionOptions(serverConfig, protocol, host);
      if (protocol !== PROTOCOL.VMESS) options.tag = options.inbound.tag;
      return [protocol, createConnectionUrl({ ...options, client })];
    }),
  );
}

export function createGrpcProfiles(connection: ConnectionIdentity, host: string): Record<string, GeneratedProfile> {
  validateHost(host);
  return Object.fromEntries(
    lodash.map(protocols, (protocol): [string, GeneratedProfile] => [
      protocol,
      grpcProfile(connection, protocol, host),
    ]),
  );
}

function grpcProfile(connection: ConnectionIdentity, protocol: string, host: string): GeneratedProfile {
  const serviceName = `${protocol}-${connection.credential}`;
  const tag = `${protocol}-grpc-${connection.id.slice(0, 8)}`;
  const options: V2RayClientOptions = {
    inbound: {
      protocol,
      settings:
        protocol === PROTOCOL.SHADOWSOCKS
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === PROTOCOL.TROJAN
                  ? { password: connection.credential }
                  : { id: connection.credential, alterId: 0 },
              ],
            },
    },
    address: host,
    port: clientRemotePort,
    tag,
    client: protocol === PROTOCOL.SHADOWSOCKS ? 'v2rayng' : '',
    streamSettings: {
      network: TRANSPORT.GRPC,
      security: 'tls',
      tlsSettings: { serverName: host, alpn: [ALPN.H2] },
      grpcSettings: { serviceName, multiMode: false },
    },
  };
  let link = createConnectionUrl(options);
  if (protocol === PROTOCOL.VLESS || protocol === PROTOCOL.TROJAN) {
    const url = new URL(link);
    url.searchParams.set('alpn', ALPN.H2);
    url.searchParams.set('mode', 'gun');
    link = url.href;
  }
  return {
    link,
    config: {
      inbounds: [
        {
          listen: clientLocalAddress,
          port: clientLocalPort,
          protocol: 'socks',
          settings: { udp: true },
          sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: false },
        },
      ],
      outbounds: [
        createOutbound({ ...options, tag: 'proxy' }),
        { tag: 'direct', protocol: 'freedom' },
        { tag: 'blocked', protocol: 'blackhole' },
      ],
      dns: { tag: clientDnsTag, servers: lodash.map(dnsAddresses, (address) => `https://${address}/dns-query`) },
      routing: {
        domainStrategy: 'IPIfNonMatch',
        rules: [
          { type: 'field', inboundTag: [clientDnsTag], outboundTag: 'proxy' },
          { type: 'field', ip: ['geoip:private'], outboundTag: 'direct' },
        ],
      },
    },
  };
}

const httpUpgradeAlpn = staticConfig.streaming.httpUpgradeAlpn;

export function createHttpUpgradeProfiles(
  connection: ConnectionIdentity,
  host: string,
): Record<string, GeneratedProfile> {
  validateHost(host);
  return Object.fromEntries(
    lodash.map(protocols, (protocol): [string, GeneratedProfile] => [
      protocol,
      httpUpgradeProfile(connection, protocol, host),
    ]),
  );
}

// v2ray-tools does not fully encode HTTPUpgrade links.
function nativeShadowsocksLink(options: V2RayClientOptions, host: string, path: string, mode?: string): string {
  const { network, tlsSettings } = options.streamSettings;
  const profile = {
    IndexId: options.tag,
    ConfigType: 3,
    Remarks: options.tag,
    Address: options.address,
    Port: options.port,
    Password: options.inbound.settings?.password,
    Network: network,
    StreamSecurity: 'tls',
    Sni: host,
    AllowInsecure: 'false',
    Alpn: tlsSettings?.alpn?.[0],
    ProtoExtraObj: { SsMethod: options.inbound.settings?.method },
    TransportExtraObj: { Host: host, Path: path, ...(mode && { XhttpMode: mode }) },
  };
  return `v2rayn://${Buffer.from(JSON.stringify(profile)).toString('base64url')}`;
}

function httpUpgradeLink(options: V2RayClientOptions, host: string, path: string): string {
  const { protocol } = options.inbound;
  if (protocol === PROTOCOL.SHADOWSOCKS) {
    return nativeShadowsocksLink(options, host, path);
  }
  const link = createConnectionUrl(options);
  if (protocol === PROTOCOL.VMESS) {
    const profile: Record<string, unknown> = JSON.parse(
      Buffer.from(link.slice('vmess://'.length), 'base64').toString('utf8'),
    );
    Object.assign(profile, { host, path, alpn: httpUpgradeAlpn });
    return `vmess://${Buffer.from(JSON.stringify(profile)).toString('base64')}`;
  }
  const url = new URL(link);
  url.searchParams.set('path', path);
  url.searchParams.set('host', host);
  url.searchParams.set('alpn', httpUpgradeAlpn);
  return url.href;
}

function httpUpgradeProfile(connection: ConnectionIdentity, protocol: string, host: string): GeneratedProfile {
  const path = `/${protocol}/${connection.credential}`;
  const tag = `${protocol}-httpupgrade-${connection.id.slice(0, 8)}`;
  const options = streamingClientOptions(connection, protocol, host, tag, httpUpgradeAlpn, {
    network: TRANSPORT.HTTPUPGRADE,
    httpupgradeSettings: { path, host },
  });
  return { link: httpUpgradeLink(options, host, path), config: streamingClientConfig(options) };
}

export function createXhttpProfiles(connection: ConnectionIdentity, host: string): Record<string, GeneratedProfile> {
  validateHost(host);
  const modes = XHTTP_MODES;
  return Object.fromEntries(
    lodash.flatMap(modes, (mode) =>
      lodash.flatMap(Object.values(ALPN), (alpn) =>
        lodash.map(protocols, (protocol): [string, GeneratedProfile] => {
          const key = `${protocol}-${TRANSPORT.XHTTP}-${alpn}${mode === XHTTP_MODE.STREAM_ONE ? '' : `-${mode}`}`;
          const tag = `${key}-${connection.id.slice(0, 8)}`;
          const path = `/${protocol}/${connection.credential}/`;
          const options = streamingClientOptions(connection, protocol, host, tag, alpn, {
            network: TRANSPORT.XHTTP,
            xhttpSettings: { host, path, mode },
          });
          let link: string;
          if (protocol === PROTOCOL.SHADOWSOCKS) {
            link = nativeShadowsocksLink(options, host, path, mode);
          } else {
            const url = new URL(`${protocol}://${connection.credential}@${host}:${clientRemotePort}`);
            url.hash = tag;
            url.search = new URLSearchParams({
              type: TRANSPORT.XHTTP,
              security: 'tls',
              sni: host,
              alpn,
              host,
              path,
              mode,
              ...(protocol === PROTOCOL.VLESS && { encryption: 'none' }),
            }).toString();
            link = url.href;
          }
          return [key, { link, config: streamingClientConfig(options) }];
        }),
      ),
    ),
  );
}

function v2rayNgProfileRemarks(key: string): string {
  const protocol = lodash.find(protocols, (name) => key === name || key.startsWith(`${name}-`));
  if (!protocol) throw new Error(`Unsupported v2rayNG profile: ${key}`);
  const prefix = `${protocol}-`;
  const transport = key === protocol ? TRANSPORT.WS : key.slice(prefix.length);
  const name = protocol.toUpperCase();
  if (transport === TRANSPORT.WS) return `${name} / WebSocket`;
  if (transport === TRANSPORT.GRPC) return `${name} / gRPC (HTTP/2)`;
  if (transport === TRANSPORT.HTTPUPGRADE) return `${name} / HTTPUpgrade`;
  if (transport.startsWith(`${TRANSPORT.XHTTP}-`)) {
    const [, alpn, ...modeParts] = transport.split('-');
    const alpnValues: readonly string[] = Object.values(ALPN);
    if (!alpn || !lodash.includes(alpnValues, alpn)) throw new Error(`Unsupported v2rayNG XHTTP profile: ${key}`);
    const mode = modeParts.length ? lodash.join(modeParts, '-') : XHTTP_MODE.STREAM_ONE;
    if (!lodash.includes(XHTTP_MODES as readonly string[], mode)) {
      throw new Error(`Unsupported v2rayNG XHTTP mode: ${key}`);
    }
    return `${name} / XHTTP (HTTP/${alpn === ALPN.H2 ? '2' : '3'}, ${mode})`;
  }
  throw new Error(`Unsupported v2rayNG transport profile: ${key}`);
}

export function createV2rayNgSubscriptionProfiles(
  configs: Record<string, V2RayConfig>,
): (V2RayConfig & { remarks: string })[] {
  return lodash.map(
    lodash.filter(lodash.toPairs(configs), ([key]) => key !== 'client'),
    ([key, sourceConfig]) => {
      const config = JSON.parse(JSON.stringify(sourceConfig)) as V2RayConfig & { remarks?: string };
      const outbound = lodash.find(config.outbounds, (item) => item.tag === 'proxy');
      if (!outbound?.streamSettings) throw new Error(`Missing proxy outbound for v2rayNG profile: ${key}`);

      config.remarks = v2rayNgProfileRemarks(key);
      const usesHttp3 =
        outbound.streamSettings.network === TRANSPORT.XHTTP &&
        lodash.includes(outbound.streamSettings.tlsSettings?.alpn ?? [], ALPN.H3);
      if (!usesHttp3) {
        outbound.streamSettings.sockopt = {
          ...outbound.streamSettings.sockopt,
          ...pilotTcpKeepAlive,
        };
      }
      return config as V2RayConfig & { remarks: string };
    },
  );
}

function streamingClientOptions(
  connection: ConnectionIdentity,
  protocol: string,
  host: string,
  tag: string,
  alpn: string,
  transportSettings: V2RayStreamSettings,
): V2RayClientOptions {
  return {
    inbound: {
      protocol,
      settings:
        protocol === PROTOCOL.SHADOWSOCKS
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === PROTOCOL.TROJAN
                  ? { password: connection.credential }
                  : { id: connection.credential, alterId: 0 },
              ],
            },
    },
    address: host,
    port: clientRemotePort,
    tag,
    streamSettings: {
      ...transportSettings,
      security: 'tls',
      tlsSettings: { serverName: host, alpn: [alpn] },
    },
  };
}

function streamingClientConfig(options: V2RayClientOptions): V2RayConfig {
  return {
    inbounds: [
      {
        listen: clientLocalAddress,
        port: clientLocalPort,
        protocol: 'socks',
        settings: { udp: true },
        sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: false },
      },
    ],
    outbounds: [
      createOutbound({ ...options, tag: 'proxy' }),
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'blocked', protocol: 'blackhole' },
    ],
    dns: { tag: clientDnsTag, servers: lodash.map(dnsAddresses, (address) => `https://${address}/dns-query`) },
    routing: {
      domainStrategy: 'IPIfNonMatch',
      rules: [
        { type: 'field', inboundTag: [clientDnsTag], outboundTag: 'proxy' },
        { type: 'field', ip: ['geoip:private'], outboundTag: 'direct' },
      ],
    },
  };
}
