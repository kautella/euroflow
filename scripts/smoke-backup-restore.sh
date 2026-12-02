#!/bin/sh
set -eu

scratch=$(mktemp -d)
project="euroflow-restore-check-$(date -u +%Y%m%d%H%M%S)-$$"
cleanup() {
  COMPOSE_PROJECT_NAME=$project docker compose down --volumes >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT HUP INT TERM

override_key=$(openssl rand -hex 32)
export EUROFLOW_KEY=$override_key
docker compose up -d --force-recreate --wait app
docker compose exec -T -e SMOKE_SECRET_MODE=write app node --input-type=module - \
  < scripts/smoke-secret-backup.mjs
sh scripts/backup.sh "$scratch/backup"
test "$(cat "$scratch/backup/euroflow.key")" = "$override_key"
if sh scripts/backup.sh "$scratch/backup" > "$scratch/existing-backup.log" 2>&1; then
  echo 'Backup unexpectedly overwrote an existing destination.' >&2
  exit 1
fi

export COMPOSE_PROJECT_NAME=$project
docker compose up -d --wait db

table_count() {
  docker compose exec -T db psql -X -U euroflow -d euroflow -Atc \
    "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')"
}
test "$(table_count)" = 0

wrong_key=$(openssl rand -hex 32)
if env EUROFLOW_KEY="$wrong_key" sh scripts/restore.sh "$scratch/backup" > "$scratch/wrong-key.log" 2>&1; then
  echo 'Restore unexpectedly accepted a mismatched effective Compose key.' >&2
  exit 1
fi
test "$(table_count)" = 0

cp -R "$scratch/backup" "$scratch/bad-checksum"
sed 's/^dump_sha256=.*/dump_sha256=invalid/' "$scratch/bad-checksum/manifest.txt" > "$scratch/bad-checksum/manifest.tmp"
mv "$scratch/bad-checksum/manifest.tmp" "$scratch/bad-checksum/manifest.txt"
if sh scripts/restore.sh "$scratch/bad-checksum" > "$scratch/bad-checksum.log" 2>&1; then
  echo 'Restore unexpectedly accepted a mismatched archive checksum.' >&2
  exit 1
fi
test "$(table_count)" = 0

# Inject a late SQL failure after the archive and ACL statements. The restore
# transaction must roll all schema, data and grants back so the normal command
# can safely retry against the same target.
docker compose run --rm --no-deps provision >/dev/null
docker compose exec -T db pg_restore --no-owner --no-acl --exit-on-error --file=- \
  < "$scratch/backup/database.dump" > "$scratch/interrupted-restore.sql"
cat scripts/restore-runtime-grants.sql >> "$scratch/interrupted-restore.sql"
printf '\nSELECT 1 / 0;\n' >> "$scratch/interrupted-restore.sql"
if docker compose exec -T db psql -X -U euroflow -d euroflow -v ON_ERROR_STOP=1 --single-transaction -f - \
  < "$scratch/interrupted-restore.sql" > "$scratch/interrupted-restore.log" 2>&1; then
  echo 'Injected transactional restore failure unexpectedly succeeded.' >&2
  exit 1
fi
test "$(table_count)" = 0

sh scripts/restore.sh "$scratch/backup"

# The restored project needs only the base app and database. Avoid binding the
# development inbox or a fixed host port while the source fixture is still up.
export COMPOSE_FILE=compose.yaml:.github/compose.ci.yaml
unset COMPOSE_PROFILES
export EUROFLOW_PORT=0
docker compose up -d --build --wait --wait-timeout 120
docker compose exec -T -e SMOKE_SECRET_MODE=verify app node --input-type=module - \
  < scripts/smoke-secret-backup.mjs
sh scripts/smoke-compose.sh
