#!/usr/bin/env bash
# Vaultice on an SNI-router box (:443 stream -> 127.0.0.1:8443 proxy_protocol). Never uses certbot --nginx.
set -euo pipefail
DOMAIN=vaultice.cloud; APP=/opt/vaultice; PORT=5640; WEB=/var/www/$DOMAIN
id vaultice >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin vaultice
mkdir -p "$APP" "$WEB/.well-known/acme-challenge"
[ -f "$APP/server.mjs" ] && { mkdir -p /opt/vaultice-bak; tar -czf "/opt/vaultice-bak/pre-$(date +%Y%m%d-%H%M%S).tgz" -C "$APP" .; }
rm -rf "$APP/public"; tar -xzf /tmp/vaultice.tgz -C "$APP"; chown -R vaultice:vaultice "$APP"
cat > /etc/systemd/system/vaultice.service <<UNIT
[Unit]
Description=Vaultice site
After=network-online.target
[Service]
User=vaultice
WorkingDirectory=$APP
ExecStart=$(command -v node) server.mjs
Restart=always
RestartSec=5
Environment=NODE_ENV=production HOST=127.0.0.1 PORT=$PORT DATA_DIR=/var/lib/vaultice
StateDirectory=vaultice
StateDirectoryMode=0700
MemoryMax=300M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload; systemctl enable vaultice >/dev/null 2>&1; systemctl restart vaultice
CONF=/etc/nginx/conf.d/$DOMAIN.conf; [ -f "$CONF" ] && cp "$CONF" "/root/$DOMAIN.nginx.bak"
CERT=/etc/letsencrypt/live/$DOMAIN/fullchain.pem
SITE="server_tokens off; absolute_redirect off; client_max_body_size 64k; location / { proxy_pass http://127.0.0.1:$PORT; proxy_set_header Host \$host; proxy_set_header X-Forwarded-For \$client_ip; proxy_set_header X-Forwarded-Proto \$scheme; }"
{
  echo "# Vaultice: port 80 serves ACME + redirect; HTTPS arrives via the SNI router on :443 -> 127.0.0.1:8443"
  echo "server { listen 80; listen [::]:80; server_name $DOMAIN www.$DOMAIN;"
  echo "  location ^~ /.well-known/acme-challenge/ { root $WEB; default_type text/plain; }"
  if [ -f "$CERT" ]; then echo "  location / { return 301 https://$DOMAIN\$request_uri; } }"; else echo "  set \$client_ip \$remote_addr; $SITE }"; fi
  if [ -f "$CERT" ]; then
    echo "server { listen 127.0.0.1:8443 ssl proxy_protocol; server_name $DOMAIN www.$DOMAIN;"
    echo "  ssl_certificate $CERT; ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;"
    echo "  include /etc/letsencrypt/options-ssl-nginx.conf; ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;"
    echo "  if (\$host = www.$DOMAIN) { return 301 https://$DOMAIN\$request_uri; }"
    echo "  add_header Strict-Transport-Security \"max-age=31536000\" always;"
    echo "  set \$client_ip \$proxy_protocol_addr; $SITE }"
  fi
} > "$CONF"
if ! nginx -t 2>/tmp/vx-nginx.txt; then cat /tmp/vx-nginx.txt; if [ -f "/root/$DOMAIN.nginx.bak" ]; then cp "/root/$DOMAIN.nginx.bak" "$CONF"; else rm -f "$CONF"; fi; nginx -t && systemctl reload nginx; echo "NGINX ROLLED BACK"; exit 1; fi
systemctl reload nginx
sleep 1; echo "app: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/)  via80: $(curl -s -o /dev/null -w '%{http_code}' -H "Host: $DOMAIN" http://127.0.0.1/)  cert: $([ -f "$CERT" ] && echo yes || echo no)"
# first run: get the certificate over port 80 (webroot), then write the HTTPS server block
if [ ! -f "$CERT" ] && [ "$(getent hosts $DOMAIN | awk '{print $1}' | head -1)" = "$(curl -s -4 -m 10 https://ifconfig.me || true)" ]; then
  certbot certonly --webroot -w "$WEB" -d "$DOMAIN" -d "www.$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring && exec bash "$0"
fi
