#!/bin/sh
set -eu

scratch=$(mktemp -d)
project="euroflow-restore-check-$(date -u +%Y%m%d%H%M%S)-$$"
cleanup() {
  COMPOSE_PROJECT_NAME=$project docker compose down --volumes >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT HUP INT TERM

docker compose exec -T -e SMOKE_SECRET_MODE=write app node --input-type=module - \
  < scripts/smoke-secret-backup.mjs
sh scripts/backup.sh "$scratch/backup"

export COMPOSE_PROJECT_NAME=$project
docker compose up -d --wait db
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
