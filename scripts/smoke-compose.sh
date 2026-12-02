#!/bin/sh
set -eu

address=$(docker compose port app 3000)
base="http://$address"
html=$(curl -fsS "$base/")
asset=$(printf '%s' "$html" | sed -n 's/.*<script[^>]*src="\(\/assets\/[^"]*\.js\)".*/\1/p')
test -n "$asset"
curl -fsS "$base$asset" -o /dev/null
health=$(curl -fsS "$base/api/health")
ready=$(curl -fsS "$base/api/ready")
printf '%s' "$health" | jq -e '.status == "ok"'
printf '%s' "$ready" | jq -e '.status == "ready"'
docker compose run --rm --no-deps migrate npm run db:status
for migration in 20261201000000_foundation 20261201010000_household 20261201020000_verified_members 20261201030000_ledger 20261201040000_budget 20261202010000_m4_recurring_banking; do
  applied=$(docker compose exec -T db psql -U euroflow -d euroflow -Atc \
    "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '$migration' AND finished_at IS NOT NULL AND rolled_back_at IS NULL")
  test "$applied" = 1
done
