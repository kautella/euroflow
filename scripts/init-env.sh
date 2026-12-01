#!/bin/sh
set -euC
umask 077

admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)
key=$(openssl rand -hex 32)
token=$(openssl rand -hex 32)
{
  printf 'POSTGRES_PASSWORD=%s\n' "$admin_password"
  printf 'APP_DB_PASSWORD=%s\n' "$app_password"
  printf 'EUROFLOW_KEY=%s\n' "$key"
  printf 'EUROFLOW_BOOTSTRAP_TOKEN=%s\n' "$token"
} > .env
