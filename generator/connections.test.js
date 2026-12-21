import assert from 'node:assert/strict';
import test from 'node:test';
import { createXhttpProfiles } from './connections.js';

test('XHTTP links and downloads agree on the endpoint, stream-one mode, and HTTP version', () => {
  const connection = { id: '84df8d89-d179-44d1-ae95-2f5976fdb0e3', credential: 'bf61f9ba-e4a5-4db4-b6fc-26f9053f9d8b' };
  const hostname = 'xhttp.example.com';
  const profiles = createXhttpProfiles(connection, hostname);
  assert.equal(Object.keys(profiles).length, 8);

  for (const protocol of ['vless', 'vmess', 'trojan', 'shadowsocks']) {
    for (const alpn of ['h2', 'h3']) {
      const { link, config } = profiles[`${protocol}-xhttp-${alpn}`];
      const { streamSettings } = config.outbounds.find(outbound => outbound.tag === 'proxy');
      const path = `/${protocol}/${connection.credential}/`;
      assert.equal(streamSettings.network, 'xhttp');
      assert.deepEqual(streamSettings.xhttpSettings, { host: hostname, path, mode: 'stream-one' });
      assert.deepEqual(streamSettings.tlsSettings, { serverName: hostname, alpn: [alpn] });

      if (protocol === 'shadowsocks') {
        assert.ok(link.startsWith('v2rayn://'));
        const profile = JSON.parse(Buffer.from(link.slice('v2rayn://'.length), 'base64url'));
        assert.equal(profile.Network, 'xhttp');
        assert.equal(profile.Alpn, alpn);
        assert.deepEqual(profile.TransportExtraObj, { Host: hostname, Path: path, XhttpMode: 'stream-one' });
      } else {
        const url = new URL(link);
        assert.equal(url.host, `${hostname}:443`);
        assert.equal(url.protocol, `${protocol}:`);
        for (const [name, value] of Object.entries({ type: 'xhttp', mode: 'stream-one', alpn, path })) {
          assert.equal(url.searchParams.get(name), value);
        }
      }
    }
  }
});
