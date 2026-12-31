# V2Ray Manager

A gateway and dashboard for VLESS, VMess, Trojan and Shadowsocks subscriptions.
The gateway handles subscription URLs and tunnel authentication, then forwards
each tunnel to the matching V2Ray inbound. The dashboard tracks connections,
traffic and resources.

```text
Client :443 -> Cloudflare -> Coolify -> gateway -> V2Ray
```

![alt text](image.png)

## Deploy

Deploy [docker-compose.yaml](./docker-compose.yaml) with:

```text
V2RAY_HOST=<public hostname>
DATABASE_URL=<PostgreSQL connection URL>
```

Point the public WebSocket hostname at the gateway (`GATEWAY_PORT`, default
`53217`), not at V2Ray. gRPC, HTTPUpgrade and XHTTP are enabled by setting the
matching `V2RAY_*_HOST` variables; compose already has the Traefik routers.

Keep Cloudflare proxying and WebSockets on, use Full (strict) TLS, and exclude
tunnel paths, `/subscriptions/` and `/socket.io/` from caching and challenges.
The first account registered at `/register` becomes the administrator. Create
a subscription, then import its URL into your client.

Administrators can use **Test subscription** on a subscription card to test
each generated profile through Xray from the tester container. Results reflect
the server's network, not the user's device. In Compose, the gateway sends test
requests over a private Unix socket; the tester does not use a gateway listener
port. Only one test runs at a time.
The test uses `https://www.gstatic.com/generate_204` by default; set
`TEST_TARGET` on the `subscription-tester` service to change it. Results are
kept in memory until the gateway restarts. Tests generate real tunnel traffic
and may be affected by subscription IP limits. The tester waits for its own
Xray clients to exit before reporting completion. Existing user sessions are
not disconnected.

Don't publish V2Ray's internal ports, and keep the `gateway-metrics` volume
between deploys.

## Local development

You need Node.js, Bun and PostgreSQL.

```bash
npm ci
npm run lint
npm run build
# Set DATABASE_URL, V2RAY_HOST, V2RAY_API_ADDRESS and GATEWAY_SECURE_COOKIES=false.
bun --smol gateway/server.ts
```

Run `npm run dev` in another terminal for the frontend dev server.
For local development outside Compose, use Node.js 22.18+ and start
`node client-test/server.mts` alongside the gateway to enable UI testing over
`127.0.0.1:53240`. The tester requires `curl` and Xray-core 26.11.9 on its PATH
(or set `XRAY_BINARY` to the Xray executable). Run `npm run typecheck:client-test`
to check the tester types.
