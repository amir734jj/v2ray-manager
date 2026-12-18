import { createOutbound, createConnectionUrl } from 'v2ray-tools';

export const protocolPorts = { vless: 53217, vmess: 53218, trojan: 53219, shadowsocks: 53220 };
export const protocols = Object.keys(protocolPorts);
export const shadowsocksMethod = 'aes-256-gcm';
export const grpcProtocolPorts = { vless: 53221, vmess: 53223, trojan: 53224 };
const dnsAddresses = ['1.1.1.1', '8.8.8.8'];
const clientDnsTag = 'proxy-dns';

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
  if (url.hostname !== host || url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('Server address must be a hostname without a scheme, port, or path');
  }
  return host;
}

export function configureServerTransports(config, dnsServer) {
  config.dns = {
    ...config.dns,
    servers: dnsServer ? [dnsServer] : dnsAddresses.map(address => `https+local://${address}/dns-query`),
  };
  for (const outbound of config.outbounds ?? []) {
    if (outbound.protocol === 'freedom') {
      outbound.settings = { ...outbound.settings, domainStrategy: 'UseIP' };
    }
  }
  if (!config.inbounds.some(inbound => inbound.protocol === 'shadowsocks')) {
    const password = config.inbounds.find(inbound => inbound.protocol === 'trojan')?.settings?.clients?.[0]?.password;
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
    const inbound = config.inbounds.find(item => item.protocol === protocol && item.streamSettings?.network === 'ws');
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
    item => item.protocol === protocol && item.streamSettings?.network === 'ws',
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
  const existing = (config.outbounds ?? []).filter(outbound => protocols.includes(outbound.protocol));
  if (existing.length === 0) throw new Error('Client has no supported proxy outbound');
  if (existing.some(outbound => outbound.streamSettings?.network !== 'ws')) {
    throw new Error('Client proxy outbounds must use WebSocket; regenerate from templates');
  }
  const proxyTag = existing[0].tag;
  if (typeof proxyTag !== 'string' || !proxyTag.trim()) {
    throw new Error('Client proxy outbound must have a tag for tunneled DNS');
  }
  config.outbounds = config.outbounds.map(outbound => protocols.includes(outbound.protocol)
    ? createOutbound({ ...connectionOptions(serverConfig, outbound.protocol, host), tag: outbound.tag })
    : outbound);

  config.dns = {
    ...config.dns,
    tag: clientDnsTag,
    servers: dnsAddresses.map(address => `https://${address}/dns-query`),
  };
  config.routing = {
    ...config.routing,
    rules: [
      { type: 'field', inboundTag: [clientDnsTag], outboundTag: proxyTag },
      ...(config.routing?.rules ?? []).filter(rule => (
        rule.inboundTag?.length !== 1 || rule.inboundTag[0] !== clientDnsTag
      )),
    ],
  };
  for (const inbound of config.inbounds ?? []) {
    if (['socks', 'http'].includes(inbound.protocol)) configureHostnameRecovery(inbound);
  }

  return config;
}

export function createClientConfigs(serverConfig, host) {
  return Object.fromEntries([...protocols, 'client'].map(name => {
    const combined = name === 'client';
    const config = {
      inbounds: [{
        listen: '127.0.0.1',
        port: 10808,
        protocol: 'socks',
        settings: { udp: true },
      }],
      outbounds: [
        ...(combined ? protocols : [name]).map(protocol => ({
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
  }));
}

export function createConnectionUrls(serverConfig, host, { client = '' } = {}) {
  validateHost(host);
  return Object.fromEntries(protocols.map(protocol => {
    const options = connectionOptions(serverConfig, protocol, host);
    if (protocol !== 'vmess') options.tag = options.inbound.tag;
    return [protocol, createConnectionUrl({ ...options, client })];
  }));
}

export function createGrpcProfiles(connection, host) {
  validateHost(host);
  return Object.fromEntries(protocols.map(protocol => [protocol, grpcProfile(connection, protocol, host)]));
}

function grpcProfile(connection, protocol, host) {
  const serviceName = `${protocol}-${connection.credential}`;
  const tag = `${protocol}-grpc-${connection.id.slice(0, 8)}`;
  const options = {
    inbound: {
      protocol,
      settings: protocol === 'shadowsocks'
        ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
        : { clients: [protocol === 'trojan' ? { password: connection.credential } : { id: connection.credential, alterId: 0 }] },
    },
    address: host, port: 443, tag,
    client: protocol === 'shadowsocks' ? 'v2rayng' : '',
    streamSettings: {
      network: 'grpc', security: 'tls',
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
      inbounds: [{
        listen: '127.0.0.1', port: 10808, protocol: 'socks', settings: { udp: true },
        sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: false },
      }],
      outbounds: [
        createOutbound({ ...options, tag: 'proxy' }),
        { tag: 'direct', protocol: 'freedom' }, { tag: 'blocked', protocol: 'blackhole' },
      ],
      dns: { tag: clientDnsTag, servers: dnsAddresses.map(address => `https://${address}/dns-query`) },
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
