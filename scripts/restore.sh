#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: sh scripts/restore.sh <backup-directory>" >&2
  exit 2
fi
backup=$1
if [ ! -f "$backup/database.dump" ] || [ ! -f "$backup/euroflow.key" ] || [ ! -f "$backup/manifest.txt" ]; then
  echo 'Backup must contain database.dump, euroflow.key and manifest.txt.' >&2
  exit 1
fi
expected=$(docker compose config --format json | node --input-type=module -e '
let json = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { json += chunk; });
process.stdin.on("end", () => {
  const key = JSON.parse(json).services?.app?.environment?.EUROFLOW_KEY ?? "";
  process.stdout.write(String(key));
});')
saved=$(cat "$backup/euroflow.key")
if ! printf '%s' "$expected" | grep -Eq '^[[:xdigit:]]{64}$' || [ "$expected" != "$saved" ]; then
  echo 'Target EUROFLOW_KEY does not match the backup; encrypted credentials cannot be recovered safely.' >&2
  exit 1
fi
expected_hash=$(sed -n 's/^dump_sha256=//p' "$backup/manifest.txt")
actual_hash=$(shasum -a 256 "$backup/database.dump" | awk '{print $1}')
if [ -z "$expected_hash" ] || [ "$expected_hash" != "$actual_hash" ]; then
  echo 'Database archive checksum does not match the manifest.' >&2
  exit 1
fi
if docker compose ps --status running --services | grep -qx app; then
  echo 'Stop the application and restore only into a fresh isolated database fixture.' >&2
  exit 1
fi

tables=$(docker compose exec -T db psql -X -U euroflow -d euroflow -Atc \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')")
if [ "$tables" != 0 ]; then
  echo 'Target database is not empty. Refusing to overwrite any existing data.' >&2
  exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT HUP INT TERM
docker compose run --rm --no-deps provision
docker compose exec -T db pg_restore --no-owner --no-acl --exit-on-error --file=- \
  < "$backup/database.dump" > "$scratch/restore.sql"
cat scripts/restore-runtime-grants.sql >> "$scratch/restore.sql"
docker compose exec -T db psql -X -U euroflow -d euroflow -v ON_ERROR_STOP=1 --single-transaction -f - \
  < "$scratch/restore.sql" > /dev/null
echo 'Database restored. The matching EUROFLOW_KEY is already configured in the target Compose environment; keep it protected.'
echo 'Start the app to run pending migrations: docker compose up -d --wait'
