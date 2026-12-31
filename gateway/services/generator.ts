import { createOutbound, createConnectionUrl } from 'v2ray-tools';

export const protocolPorts = {
  vless: 53217,
  vmess: 53218,
  trojan: 53219,
  shadowsocks: 53220,
};
export const protocols = Object.keys(protocolPorts);
export const shadowsocksMethod = 'aes-256-gcm';
export const grpcProtocolPorts = { vless: 53221, vmess: 53223, trojan: 53224 };
export const httpUpgradeProtocolPorts = { vless: 53225, vmess: 53226, trojan: 53227 };
export const xhttpProtocolPorts = { vless: 53234, vmess: 53235, trojan: 53236 };
const dnsAddresses = ['1.1.1.1', '8.8.8.8'];
const clientDnsTag = 'proxy-dns';
const pilotTcpKeepAlive = { tcpKeepAliveIdle: 60, tcpKeepAliveInterval: 60 };

function configureHostnameRecovery(inbound) {
  inbound.sniffing = {
    ...inbound.sniffing,
    enabled: true,
    destOverride: ['http', 'tls'],
    metadataOnly: false,
  };
  delete inbound.sniffing.routeOnly;
}

export function validateHost(host) {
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

export function configureServerTransports(config, dnsServer) {
  config.dns = {
    ...config.dns,
    servers: dnsServer ? [dnsServer] : dnsAddresses.map((address) => `https+local://${address}/dns-query`),
  };
  for (const outbound of config.outbounds ?? []) {
    if (outbound.protocol === 'freedom') {
      outbound.settings = { ...outbound.settings, domainStrategy: 'UseIP' };
    }
  }
  if (!config.inbounds.some((inbound) => inbound.protocol === 'shadowsocks')) {
    const password = config.inbounds.find((inbound) => inbound.protocol === 'trojan')?.settings?.clients?.[0]?.password;
    if (!password) throw new Error('Missing Shadowsocks password; use the WebSocket server template');
    config.inbounds.push({
      tag: `shadowsocks-${protocolPorts.shadowsocks}`,
      listen: '0.0.0.0',
      port: protocolPorts.shadowsocks,
      protocol: 'shadowsocks',
      settings: { method: shadowsocksMethod, password, network: 'tcp' },
      streamSettings: { network: 'ws' },
    });
  }
  for (const protocol of protocols) {
    const inbound = config.inbounds.find((item) => item.protocol === protocol && item.streamSettings?.network === 'ws');
    if (!inbound) throw new Error(`Missing ${protocol} ws inbound; use the WebSocket server template`);
    configureHostnameRecovery(inbound);
    inbound.streamSettings = {
      network: 'ws',
      security: 'none',
      wsSettings: { path: `/${protocol}` },
    };
  }
  return config;
}

function connectionOptions(serverConfig, protocol, host) {
  const inbound = serverConfig.inbounds.find(
    (item) => item.protocol === protocol && item.streamSettings?.network === 'ws',
  );
  if (!inbound) throw new Error(`Missing ${protocol} ws inbound`);
  return {
    inbound,
    address: host,
    port: 443,
    tag: `${protocol}-ws`,
    streamSettings: {
      network: 'ws',
      security: 'tls',
      tlsSettings: { serverName: host },
      wsSettings: {
        path: inbound.streamSettings.wsSettings.path,
        headers: { Host: host },
      },
    },
  };
}

export function configureClient(config, serverConfig, host) {
  validateHost(host);
  const existing = (config.outbounds ?? []).filter((outbound) => protocols.includes(outbound.protocol));
  if (existing.length === 0) throw new Error('Client has no supported proxy outbound');
  if (existing.some((outbound) => outbound.streamSettings?.network !== 'ws')) {
    throw new Error('Client proxy outbounds must use WebSocket; regenerate from templates');
  }
  const proxyTag = existing[0].tag;
  if (typeof proxyTag !== 'string' || !proxyTag.trim()) {
    throw new Error('Client proxy outbound must have a tag for tunneled DNS');
  }
  config.outbounds = config.outbounds.map((outbound) =>
    protocols.includes(outbound.protocol)
      ? createOutbound({ ...connectionOptions(serverConfig, outbound.protocol, host), tag: outbound.tag })
      : outbound,
  );

  config.dns = {
    ...config.dns,
    tag: clientDnsTag,
    servers: dnsAddresses.map((address) => `https://${address}/dns-query`),
  };
  config.routing = {
    ...config.routing,
    rules: [
      { type: 'field', inboundTag: [clientDnsTag], outboundTag: proxyTag },
      ...(config.routing?.rules ?? []).filter(
        (rule) => rule.inboundTag?.length !== 1 || rule.inboundTag[0] !== clientDnsTag,
      ),
    ],
  };
  for (const inbound of config.inbounds ?? []) {
    if (['socks', 'http'].includes(inbound.protocol)) configureHostnameRecovery(inbound);
  }

  return config;
}

export function createClientConfigs(serverConfig, host) {
  return Object.fromEntries(
    [...protocols, 'client'].map((name) => {
      const combined = name === 'client';
      const config = {
        inbounds: [
          {
            listen: '127.0.0.1',
            port: 10808,
            protocol: 'socks',
            settings: { udp: true },
          },
        ],
        outbounds: [
          ...(combined ? protocols : [name]).map((protocol) => ({
            tag: combined ? protocol : 'proxy',
            protocol,
            streamSettings: { network: 'ws' },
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

export function createConnectionUrls(serverConfig, host, { client = '' } = {}) {
  validateHost(host);
  return Object.fromEntries(
    protocols.map((protocol) => {
      const options = connectionOptions(serverConfig, protocol, host);
      if (protocol !== 'vmess') options.tag = options.inbound.tag;
      return [protocol, createConnectionUrl({ ...options, client })];
    }),
  );
}

export function createGrpcProfiles(connection, host) {
  validateHost(host);
  return Object.fromEntries(protocols.map((protocol) => [protocol, grpcProfile(connection, protocol, host)]));
}

function grpcProfile(connection, protocol, host) {
  const serviceName = `${protocol}-${connection.credential}`;
  const tag = `${protocol}-grpc-${connection.id.slice(0, 8)}`;
  const options = {
    inbound: {
      protocol,
      settings:
        protocol === 'shadowsocks'
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === 'trojan' ? { password: connection.credential } : { id: connection.credential, alterId: 0 },
              ],
            },
    },
    address: host,
    port: 443,
    tag,
    client: protocol === 'shadowsocks' ? 'v2rayng' : '',
    streamSettings: {
      network: 'grpc',
      security: 'tls',
      tlsSettings: { serverName: host, alpn: ['h2'] },
      grpcSettings: { serviceName, multiMode: false },
    },
  };
  let link = createConnectionUrl(options);
  if (protocol === 'vless' || protocol === 'trojan') {
    const url = new URL(link);
    url.searchParams.set('alpn', 'h2');
    url.searchParams.set('mode', 'gun');
    link = url.href;
  }
  return {
    link,
    config: {
      inbounds: [
        {
          listen: '127.0.0.1',
          port: 10808,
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
      dns: { tag: clientDnsTag, servers: dnsAddresses.map((address) => `https://${address}/dns-query`) },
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

const httpUpgradeAlpn = 'http/1.1';

export function createHttpUpgradeProfiles(connection, host) {
  validateHost(host);
  return Object.fromEntries(protocols.map((protocol) => [protocol, httpUpgradeProfile(connection, protocol, host)]));
}

// v2ray-tools does not fully encode HTTPUpgrade links.
function nativeShadowsocksLink(options, host, path, mode) {
  const { network, tlsSettings } = options.streamSettings;
  const profile = {
    IndexId: options.tag,
    ConfigType: 3,
    Remarks: options.tag,
    Address: options.address,
    Port: options.port,
    Password: options.inbound.settings.password,
    Network: network,
    StreamSecurity: 'tls',
    Sni: host,
    AllowInsecure: 'false',
    Alpn: tlsSettings.alpn[0],
    ProtoExtraObj: { SsMethod: options.inbound.settings.method },
    TransportExtraObj: { Host: host, Path: path, ...(mode && { XhttpMode: mode }) },
  };
  return `v2rayn://${Buffer.from(JSON.stringify(profile)).toString('base64url')}`;
}

function httpUpgradeLink(options, host, path) {
  const { protocol } = options.inbound;
  if (protocol === 'shadowsocks') {
    return nativeShadowsocksLink(options, host, path);
  }
  const link = createConnectionUrl(options);
  if (protocol === 'vmess') {
    const profile = JSON.parse(Buffer.from(link.slice('vmess://'.length), 'base64').toString('utf8'));
    Object.assign(profile, { host, path, alpn: httpUpgradeAlpn });
    return `vmess://${Buffer.from(JSON.stringify(profile)).toString('base64')}`;
  }
  const url = new URL(link);
  url.searchParams.set('path', path);
  url.searchParams.set('host', host);
  url.searchParams.set('alpn', httpUpgradeAlpn);
  return url.href;
}

function httpUpgradeProfile(connection, protocol, host) {
  const path = `/${protocol}/${connection.credential}`;
  const tag = `${protocol}-httpupgrade-${connection.id.slice(0, 8)}`;
  const options = streamingClientOptions(connection, protocol, host, tag, httpUpgradeAlpn, {
    network: 'httpupgrade',
    httpupgradeSettings: { path, host },
  });
  return { link: httpUpgradeLink(options, host, path), config: streamingClientConfig(options) };
}

export function createXhttpProfiles(connection, host) {
  validateHost(host);
  const modes = ['stream-one', 'stream-up', 'packet-up'];
  return Object.fromEntries(
    modes.flatMap((mode) =>
      ['h2', 'h3'].flatMap((alpn) =>
        protocols.map((protocol) => {
          const key = `${protocol}-xhttp-${alpn}${mode === 'stream-one' ? '' : `-${mode}`}`;
          const tag = `${key}-${connection.id.slice(0, 8)}`;
          const path = `/${protocol}/${connection.credential}/`;
          const options = streamingClientOptions(connection, protocol, host, tag, alpn, {
            network: 'xhttp',
            xhttpSettings: { host, path, mode },
          });
          let link;
          if (protocol === 'shadowsocks') {
            link = nativeShadowsocksLink(options, host, path, mode);
          } else {
            const url = new URL(`${protocol}://${connection.credential}@${host}:443`);
            url.hash = tag;
            url.search = new URLSearchParams({
              type: 'xhttp',
              security: 'tls',
              sni: host,
              alpn,
              host,
              path,
              mode,
              ...(protocol === 'vless' && { encryption: 'none' }),
            }).toString();
            link = url.href;
          }
          return [key, { link, config: streamingClientConfig(options) }];
        }),
      ),
    ),
  );
}

function v2rayNgProfileRemarks(key) {
  const protocol = protocols.find((name) => key === name || key.startsWith(`${name}-`));
  if (!protocol) throw new Error(`Unsupported v2rayNG profile: ${key}`);
  const prefix = `${protocol}-`;
  const transport = key === protocol ? 'ws' : key.slice(prefix.length);
  const name = protocol.toUpperCase();
  if (transport === 'ws') return `${name} / WebSocket`;
  if (transport === 'grpc') return `${name} / gRPC (HTTP/2)`;
  if (transport === 'httpupgrade') return `${name} / HTTPUpgrade`;
  if (transport.startsWith('xhttp-')) {
    const [, alpn, ...modeParts] = transport.split('-');
    if (!['h2', 'h3'].includes(alpn)) throw new Error(`Unsupported v2rayNG XHTTP profile: ${key}`);
    const mode = modeParts.length ? modeParts.join('-') : 'stream-one';
    if (!['stream-one', 'stream-up', 'packet-up'].includes(mode)) {
      throw new Error(`Unsupported v2rayNG XHTTP mode: ${key}`);
    }
    return `${name} / XHTTP (HTTP/${alpn === 'h2' ? '2' : '3'}, ${mode})`;
  }
  throw new Error(`Unsupported v2rayNG transport profile: ${key}`);
}

export function createV2rayNgSubscriptionProfiles(configs) {
  return Object.entries(configs)
    .filter(([key]) => key !== 'client')
    .map(([key, sourceConfig]) => {
      const config = JSON.parse(JSON.stringify(sourceConfig));
      const outbound = config.outbounds?.find((item) => item.tag === 'proxy');
      if (!outbound?.streamSettings) throw new Error(`Missing proxy outbound for v2rayNG profile: ${key}`);

      config.remarks = v2rayNgProfileRemarks(key);
      const usesHttp3 =
        outbound.streamSettings.network === 'xhttp' && outbound.streamSettings.tlsSettings?.alpn?.includes('h3');
      if (!usesHttp3) {
        outbound.streamSettings.sockopt = {
          ...outbound.streamSettings.sockopt,
          ...pilotTcpKeepAlive,
        };
      }
      return config;
    });
}

function streamingClientOptions(connection, protocol, host, tag, alpn, transportSettings) {
  return {
    inbound: {
      protocol,
      settings:
        protocol === 'shadowsocks'
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === 'trojan' ? { password: connection.credential } : { id: connection.credential, alterId: 0 },
              ],
            },
    },
    address: host,
    port: 443,
    tag,
    streamSettings: {
      ...transportSettings,
      security: 'tls',
      tlsSettings: { serverName: host, alpn: [alpn] },
    },
  };
}

function streamingClientConfig(options) {
  return {
    inbounds: [
      {
        listen: '127.0.0.1',
        port: 10808,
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
    dns: { tag: clientDnsTag, servers: dnsAddresses.map((address) => `https://${address}/dns-query`) },
    routing: {
      domainStrategy: 'IPIfNonMatch',
      rules: [
        { type: 'field', inboundTag: [clientDnsTag], outboundTag: 'proxy' },
        { type: 'field', ip: ['geoip:private'], outboundTag: 'direct' },
      ],
    },
  };
}
