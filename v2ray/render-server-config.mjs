// Renders the V2Ray server config from server.template.json, filling in the
// upstream ports, inbound tags and DNS servers from gateway/config/static.yaml
// so the gateway and V2Ray core share a single source of truth for ports.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parse } from 'yaml';

const [staticPath = 'static.yaml', templatePath = 'server.template.json', outputPath = 'server.json'] =
  process.argv.slice(2);

const staticConfig = parse(await readFile(staticPath, 'utf8'));
const config = JSON.parse(await readFile(templatePath, 'utf8'));

const portsByNetwork = {
  ws: staticConfig.upstream?.ports?.ws,
  grpc: staticConfig.upstream?.ports?.grpc,
  httpupgrade: staticConfig.upstream?.ports?.httpupgrade,
  xhttp: staticConfig.upstream?.ports?.xhttp,
};

for (const inbound of config.inbounds ?? []) {
  if (inbound.protocol === 'dokodemo-door') {
    inbound.port = staticConfig.upstream.apiPort;
    continue;
  }
  const network = inbound.streamSettings?.network ?? 'ws';
  const port = portsByNetwork[network]?.[inbound.protocol];
  if (port === undefined) {
    throw new Error(`No configured upstream port for ${inbound.protocol} ${network} inbound`);
  }
  inbound.port = port;
  inbound.tag = network === 'ws' ? `${inbound.protocol}-${port}` : `${inbound.protocol}-${network}-${port}`;
}

if (config.dns) {
  config.dns.servers = staticConfig.dns.servers.map((address) => `https+local://${address}/dns-query`);
}

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`);
