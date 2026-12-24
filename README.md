# V2Ray Manager

Manage VLESS, VMess, Trojan, and Shadowsocks subscriptions over WebSocket or
gRPC through a single gateway, with a dashboard for access and monitoring.

```text
Client :443 -> Cloudflare -> Coolify -> gateway -> V2Ray
```

## Deploy

1. Deploy [docker-compose.yaml](./docker-compose.yaml) in Coolify with:

   ```text
   V2RAY_HOST=<public hostname>
   DATABASE_URL=<PostgreSQL connection URL>
   ```

   The database user needs permission to create and update tables and indexes.
2. Attach the public WebSocket hostname to **`GATEWAY_PORT` (default 53217)** on
   the gateway, not V2Ray.
   For gRPC, follow the separate
   [deployment instructions](./docs/operations.md#grpc-alongside-websocket).
3. Enable Cloudflare proxying and WebSockets with **Full (strict)** TLS and a
   valid origin certificate. Exclude tunnel paths, `/subscriptions/`, and
   `/socket.io/` from caching and interactive challenges.
4. Restrict access to the management page and open `/register` over HTTPS.
   **The first registrant becomes the administrator**; later accounts require
   approval.
5. Create a subscription under **Subscriptions**, then import its private URL
   into your client. Clients connect on port **443**.

Keep V2Ray's internal ports and unauthenticated management API private. Preserve
the `gateway-metrics` volume across redeployments. Existing deployments must
already have the current database schema; legacy schemas are not upgraded
automatically.

## Subscriptions

Subscriptions are independent of dashboard accounts. Administrators can pause,
resume, rename, reset credentials, replace the private URL, delete a subscription,
and set a concurrent public-IP limit (`0` means unlimited). Shared public IPs
count together; an IP limit is not a device limit.

Each subscription offers WebSocket profiles and, when `V2RAY_GRPC_HOST` is
configured, gRPC profiles. Compose also enables HTTPUpgrade at
`http-upgrade.hesamian.com` and XHTTP (`stream-one`, `stream-up`, and `packet-up`)
over HTTP/2 and HTTP/3 at
`xhttp.hesamian.com` by default. Current v2rayNG users should
import the subscription URL for Shadowsocks; other clients may require
`v2ray-plugin` for WebSocket or native-profile/JSON support for gRPC.
**Show downloads and QR codes** provides the subscription QR code and individual
links, QR codes, and JSON for each enabled transport. Share these only with
the intended user. It also offers an opt-in experimental v2rayNG JSON subscription
with transport-scoped TCP keepalive settings; HTTP/3 remains unchanged. Test the
custom profile's DNS/routing and Android VPN behavior before using it as a
replacement for the regular subscription.

See [subscription management](./docs/operations.md#independent-subscriptions-and-live-controls),
[gRPC setup](./docs/operations.md#grpc-alongside-websocket),
[HTTPUpgrade setup](./docs/operations.md#httpupgrade),
[XHTTP setup](./docs/operations.md#xhttp-stream-one), and
[DNS poisoning protection](./docs/operations.md#dns-poisoning-protection).

## Status and monitoring

The Status page shows live connections, gateway resources, throughput, and
optional history graphs. Administrators can inspect subscription activity and
block IPs. Online means a tunnel is open, not that browsing is working.
Subscription names and associated IPs are visible only to administrators.

The Destinations page records observed domains, including background activity;
it is not browser history or proof of a page visit. Inform subscribers about
this monitoring. Gateway logs and diagnostic reports can contain subscription
names and IPs; restrict access and retention.

See [status and logs](./docs/operations.md#status-and-logs),
[destination history](./docs/operations.md#recent-destination-domains), and
[tunnel diagnostics](./docs/operations.md#tunnel-diagnostics).

## Local development

Install Node.js LTS, npm, Bun, and PostgreSQL:

```bash
npm ci
npm run build
# Set DATABASE_URL, V2RAY_HOST, V2RAY_API_ADDRESS, and
# GATEWAY_SECURE_COOKIES=false for local HTTP.
bun gateway/server.ts
```

For frontend development, run `npm run dev` in another terminal. Keep secure
cookies enabled in production.

## Offline profile generation

```bash
npm run rotate -- <public-hostname>
# Or keep or specify a UUID:
npm run rotate -- <public-hostname> --uuid <uuid>
```

These are standalone profiles, not managed subscriptions. Use **Reset
credentials** on **Subscriptions** to change managed credentials.

For configuration, security, migration, and troubleshooting details, see the
[operations reference](./docs/operations.md).
