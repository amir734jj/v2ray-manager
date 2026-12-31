const ANY_TYPE_PREFIX = 'types.v2fly.org/';

export const V2RayPackages = Object.freeze({
  command: 'v2ray.core.app.proxyman.command',
  stats: 'v2ray.core.app.stats.command',
  log: 'v2ray.core.app.log.command',
});

export const V2RayServices = Object.freeze({
  handler: `${V2RayPackages.command}.HandlerService`,
  stats: `${V2RayPackages.stats}.StatsService`,
  logger: `${V2RayPackages.log}.LoggerService`,
});

export class V2RayType {
  readonly name: string;

  readonly protoName: string;

  constructor(name: string, protoName: string) {
    this.name = name;
    this.protoName = protoName;
  }

  get typeUrl() {
    return `${ANY_TYPE_PREFIX}${this.name}`;
  }
}

export const V2RayTypes = Object.freeze({
  vlessInboundConfig: new V2RayType('v2ray.core.proxy.vless.inbound.Config', 'VlessInboundConfig'),
  vmessInboundConfig: new V2RayType('v2ray.core.proxy.vmess.inbound.Config', 'VmessInboundConfig'),
  trojanInboundConfig: new V2RayType('v2ray.core.proxy.trojan.ServerConfig', 'TrojanServerConfig'),
  shadowsocksServerConfig: new V2RayType('v2ray.core.proxy.shadowsocks.ServerConfig', 'ShadowsocksServerConfig'),
  shadowsocksAccount: new V2RayType('v2ray.core.proxy.shadowsocks.Account', 'ShadowsocksAccount'),
  vlessAccount: new V2RayType('v2ray.core.proxy.vless.Account', 'Credential'),
  vmessAccount: new V2RayType('v2ray.core.proxy.vmess.Account', 'Credential'),
  trojanAccount: new V2RayType('v2ray.core.proxy.trojan.Account', 'Credential'),
  receiverConfig: new V2RayType('v2ray.core.app.proxyman.ReceiverConfig', 'ReceiverConfig'),
  httpUpgradeConfig: new V2RayType('v2ray.core.transport.internet.request.httpupgrade.Config', 'HttpUpgradeConfig'),
  grpcTransportConfig: new V2RayType('v2ray.core.transport.internet.grpc.encoding.Config', 'GrpcConfig'),
  websocketTransportConfig: new V2RayType('v2ray.core.transport.internet.websocket.Config', 'WebSocketConfig'),
  addUserOperation: new V2RayType('v2ray.core.app.proxyman.command.AddUserOperation', 'AddUserOperation'),
  removeUserOperation: new V2RayType('v2ray.core.app.proxyman.command.RemoveUserOperation', 'RemoveUserOperation'),
});
