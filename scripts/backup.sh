#!/bin/sh
set -eu
umask 077

if [ "$#" -ne 1 ]; then
  echo "Usage: sh scripts/backup.sh <new-backup-directory>" >&2
  exit 2
fi
destination=$1
if ! docker compose ps --status running --services | grep -qx app; then
  echo 'The application must be running to back up its effective encryption key.' >&2
  exit 1
fi
running_key=$(docker compose exec -T app node -p 'process.env.EUROFLOW_KEY ?? ""')
target_key=$(docker compose config --format json | node --input-type=module -e '
let json = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { json += chunk; });
process.stdin.on("end", () => {
  const key = JSON.parse(json).services?.app?.environment?.EUROFLOW_KEY ?? "";
  process.stdout.write(String(key));
});')
if ! printf '%s' "$running_key" | grep -Eq '^[[:xdigit:]]{64}$' || [ "$running_key" != "$target_key" ]; then
  echo 'The running app key is missing, malformed, or differs from the effective Compose key. Restart with matching configuration before backing up.' >&2
  exit 1
fi

parent=$(dirname "$destination")
mkdir -p -m 700 "$parent"
if ! mkdir -m 700 "$destination"; then
  echo "Refusing to overwrite existing backup: $destination" >&2
  exit 1
fi
trap 'rm -rf "$destination"' EXIT HUP INT TERM
docker compose exec -T db pg_dump -U euroflow -d euroflow --format=custom --no-owner --no-acl > "$destination/database.dump"
printf '%s\n' "$running_key" > "$destination/euroflow.key"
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
