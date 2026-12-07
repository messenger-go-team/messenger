#!/bin/sh
set -eu

[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/tidingm.ru ] || exit 0
/usr/bin/docker --host unix:///var/run/docker.sock exec messenger36-ingress nginx -t
/usr/bin/docker --host unix:///var/run/docker.sock exec messenger36-ingress nginx -s reload
