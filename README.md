# V2Ray Manager

A gateway and dashboard for VLESS, VMess, Trojan and Shadowsocks subscriptions.
The gateway handles subscription URLs and tunnel authentication, then forwards
each tunnel to the matching V2Ray inbound. The dashboard tracks connections,
traffic and resources.

```text
Client :443 -> Cloudflare -> Coolify -> gateway -> V2Ray
```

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

Don't publish V2Ray's internal ports, and keep the `gateway-metrics` volume
between deploys.

## Local development

You need Node.js, Bun and PostgreSQL.

```bash
npm ci
npm run build
# Set DATABASE_URL, V2RAY_HOST, V2RAY_API_ADDRESS and GATEWAY_SECURE_COOKIES=false.
bun --smol gateway/server.ts
```

Run `npm run dev` in another terminal for the frontend dev server.

## Offline profiles

```bash
npm run rotate -- <public-hostname>
npm run rotate -- <public-hostname> --uuid <uuid>
```

These are standalone client profiles. Managed subscriptions are reset from the
dashboard.
