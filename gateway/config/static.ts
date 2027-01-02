import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { PROTOCOL } from '@v2ray-manager/gateway/shared';

const portSchema = z.number().int().min(1).max(65535);
const portRangeSchema = z
  .object({ from: portSchema, to: portSchema })
  .refine((range) => range.from < range.to, { message: 'Port ranges must have "from" lower than "to"' });
const protocolPortsSchema = z.object({
  [PROTOCOL.VLESS]: portSchema,
  [PROTOCOL.VMESS]: portSchema,
  [PROTOCOL.TROJAN]: portSchema,
});
const shadowsocksProtocolPortsSchema = protocolPortsSchema.extend({ [PROTOCOL.SHADOWSOCKS]: portSchema });

const staticConfigSchema = z.object({
  gateway: z.object({
    ports: z.object({
      GATEWAY_PORT: portSchema,
      GATEWAY_GRPC_PORT: portSchema,
      GATEWAY_HTTPUPGRADE_PORT: portSchema,
      GATEWAY_XHTTP_PORT: portSchema,
    }),
  }),
  upstream: z.object({
    ports: z.object({
      ws: shadowsocksProtocolPortsSchema,
      grpc: protocolPortsSchema,
      httpupgrade: protocolPortsSchema,
      xhttp: protocolPortsSchema,
    }),
    shadowsocksPorts: z.object({
      ws: portRangeSchema,
      grpc: portRangeSchema,
      httpupgrade: portRangeSchema,
      xhttp: portRangeSchema,
    }),
    apiPort: portSchema,
  }),
  client: z.object({
    localAddress: z.string().min(1),
    localPort: portSchema,
    remotePort: portSchema,
  }),
  dns: z.object({
    tag: z.string().min(1),
    servers: z.array(z.string().min(1)).min(1),
  }),
  shadowsocks: z.object({ method: z.string().min(1) }),
  streaming: z.object({
    httpUpgradeAlpn: z.string().min(1),
    tcpKeepAlive: z.object({
      idleSeconds: z.number().int().min(0),
      intervalSeconds: z.number().int().min(0),
    }),
  }),
  proxy: z.object({
    hosts: z.array(z.string().min(1)).min(1),
    cloudflareRanges: z.array(z.string().min(1)).min(1),
    discoveryIntervalSeconds: z.number().int().min(1),
  }),
});

export type StaticConfig = z.infer<typeof staticConfigSchema>;

async function loadStaticConfig(): Promise<StaticConfig> {
  const parsed = parse(await readFile(new URL('./static.yaml', import.meta.url), 'utf8'));
  const result = staticConfigSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid static configuration: ${details}`);
  }
  return result.data;
}

export const staticConfig = await loadStaticConfig();
