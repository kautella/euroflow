#!/bin/sh
set -eu

repo=$(git rev-parse --show-toplevel)
scratch=$(mktemp -d)
fixture="euroflow-upgrade-check-$(date -u +%Y%m%d%H%M%S)-$$"
m5="$scratch/m5"
fixture_env="$scratch/.env"
m5_ref=${EUROFLOW_UPGRADE_BASE_REF:-d659e5f83ab5d1961d4674b2e3dba2a4d1cdee59}
unset COMPOSE_PROFILES
export EUROFLOW_PORT=0

m5_compose() {
  docker compose --env-file "$fixture_env" -p "$fixture" -f "$m5/compose.yaml" "$@"
}
m6_compose() {
  docker compose --env-file "$fixture_env" -p "$fixture" \
    -f "$repo/compose.yaml" -f "$repo/.github/compose.ci.yaml" "$@"
}
cleanup() {
  m6_compose down --volumes >/dev/null 2>&1 || true
  m5_compose down --volumes >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT HUP INT TERM

if ! git -C "$repo" cat-file -e "$m5_ref^{commit}" 2>/dev/null; then
  git -C "$repo" fetch --no-tags --depth=1 origin "$m5_ref"
  m5_ref=FETCH_HEAD
fi
mkdir -p "$m5"
git -C "$repo" archive "$m5_ref" | tar -x -C "$m5"

{
  printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)"
  printf 'APP_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)"
  printf 'EUROFLOW_KEY=%s\n' "$(openssl rand -hex 32)"
  printf 'EUROFLOW_BOOTSTRAP_TOKEN=%s\n' "$(openssl rand -hex 32)"
} > "$fixture_env"
chmod 600 "$fixture_env"

m5_compose up -d --build --wait --wait-timeout 120
m5_compose exec -T db psql -X -U euroflow -d euroflow -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO "Household" (id, name) VALUES (1, 'M5 Upgrade Fixture');
INSERT INTO "Member" (id, email, role, enabled)
  VALUES ('11000000-0000-4000-8000-000000000001', 'synthetic-upgrade@example.test', 'ADMIN', true);
INSERT INTO "Account" (id, name, type, currency, "openingBalanceCents", "updatedAt")
  VALUES ('22000000-0000-4000-8000-000000000001', 'M5 Upgrade checking', 'CHECKING', 'EUR', 100000, now());
INSERT INTO "Transaction" (id, "accountId", date, "amountCents", currency, memo, "createdBy", "updatedAt")
  VALUES ('33000000-0000-4000-8000-000000000001', '22000000-0000-4000-8000-000000000001',
    '2026-01-15', -1234, 'EUR', 'M5 preserved purchase', '11000000-0000-4000-8000-000000000001', now());
SQL

migrations_before=$(m5_compose exec -T db psql -X -U euroflow -d euroflow -Atc \
  'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name')
test -n "$migrations_before"
m5_compose stop app

m6_compose up -d --build --wait --wait-timeout 120
m6_compose run --rm --no-deps migrate npm run db:status

preserved=$(m6_compose exec -T db psql -X -U euroflow -d euroflow -Atc \
  'SELECT h.name || chr(124) || a.name || chr(124) || t.memo || chr(124) || t."amountCents" FROM "Household" h JOIN "Account" a ON a."householdId" = h.id JOIN "Transaction" t ON t."accountId" = a.id WHERE h.id = 1')
test "$preserved" = 'M5 Upgrade Fixture|M5 Upgrade checking|M5 preserved purchase|-1234'

migrations_after=$(m6_compose exec -T db psql -X -U euroflow -d euroflow -Atc \
  'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name')
for migration in $migrations_before; do
  case "$migrations_after" in
    *"$migration"*) ;;
    *) echo "Upgrade lost completed migration $migration." >&2; exit 1 ;;
  esac
done
failed=$(m6_compose exec -T db psql -X -U euroflow -d euroflow -Atc \
  'SELECT count(*) FROM "_prisma_migrations" WHERE rolled_back_at IS NOT NULL OR (finished_at IS NULL AND logs IS NOT NULL)')
test "$failed" = 0
echo 'M5-to-M6 upgrade preserved the synthetic ledger and completed migration history.'
