#!/bin/sh
set -eu
umask 077

if [ "$#" -ne 1 ]; then
  echo "Usage: sh scripts/backup.sh <new-backup-directory>" >&2
  exit 2
fi
destination=$1
if [ -e "$destination" ]; then
  echo "Refusing to overwrite existing backup: $destination" >&2
  exit 1
fi
if [ ! -f .env ]; then
  echo 'Missing .env; create and configure the deployment first.' >&2
  exit 1
fi
key=$(sed -n 's/^EUROFLOW_KEY=//p' .env)
if [ "${#key}" -ne 64 ]; then
  echo 'EUROFLOW_KEY is missing or malformed in .env.' >&2
  exit 1
fi

mkdir -m 700 -p "$destination"
trap 'rm -rf "$destination"' EXIT HUP INT TERM
docker compose exec -T db pg_dump -U euroflow -d euroflow --format=custom --no-owner --no-acl > "$destination/database.dump"
printf '%s\n' "$key" > "$destination/euroflow.key"
chmod 600 "$destination/database.dump" "$destination/euroflow.key"
{
  printf 'format=Euroflow PostgreSQL custom archive\n'
  printf 'created_utc=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'database=Euroflow application database\n'
  printf 'key_file=euroflow.key\n'
  printf 'dump_sha256=%s\n' "$(shasum -a 256 "$destination/database.dump" | awk '{print $1}')"
} > "$destination/manifest.txt"
chmod 600 "$destination/manifest.txt"
trap - EXIT HUP INT TERM
echo "Backup created at $destination. Store this directory and the deployment .env in separate protected locations."
