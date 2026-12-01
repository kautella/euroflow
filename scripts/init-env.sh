#!/bin/sh
set -euC
umask 077

admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)
printf 'POSTGRES_PASSWORD=%s\nAPP_DB_PASSWORD=%s\n' "$admin_password" "$app_password" > .env
