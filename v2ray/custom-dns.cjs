const { readFile, writeFile } = require('node:fs/promises');
const { isIP } = require('node:net');

const address = process.env.V2RAY_DNS_SERVER;
if (!isIP(address)) {
  throw new Error('V2RAY_DNS_SERVER must be an IP address');
}

(async () => {
  const config = JSON.parse(await readFile('/etc/v2ray/server.json', 'utf8'));
  config.dns.servers = [address];
  await writeFile('/tmp/v2ray-server.json', JSON.stringify(config));
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
