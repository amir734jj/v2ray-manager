FROM v2fly/v2fly-core
RUN apk add --no-cache nodejs
COPY v2ray/templates/server.template.json /etc/v2ray/server.json
COPY v2ray/custom-dns.cjs /etc/v2ray/custom-dns.cjs
COPY v2ray/entrypoint.sh /etc/v2ray/entrypoint.sh
ENTRYPOINT ["/bin/sh", "/etc/v2ray/entrypoint.sh"]