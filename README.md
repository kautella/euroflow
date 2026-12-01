# Euroflow

Euroflow is a self-hosted household budgeting project. The M0 foundation serves a system status page backed by a Fastify API and PostgreSQL. The application and its fonts are served from the same origin.

## Run locally

On an Apple Silicon Mac, start a Docker engine with Compose v2.20 or newer. The images run natively on ARM64. From a fresh clone, run these commands once to create the local database credential and start the stack.

```sh
git clone https://github.com/kautella/euroflow.git
cd euroflow
(umask 077 && printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" > .env)
docker compose up --build --wait
```

Open [Euroflow](http://127.0.0.1:3000). **Ready** means the API completed a query against PostgreSQL. **Check again** repeats the query. The host port binds to loopback. To use a different port, add `EUROFLOW_PORT=3100` to `.env` and open that port.

| Endpoint | Result |
| --- | --- |
| `GET /api/health` | HTTP 200 while the API is running |
| `GET /api/ready` | HTTP 200 when PostgreSQL answers, HTTP 503 when unavailable |

### Stop, restart and upgrade

```sh
docker compose down
docker compose up --build --wait
```

Compose preserves the named PostgreSQL volume across these commands. Keep the original `.env` with that volume. PostgreSQL uses its password setting during the first initialization. Removing the volume deletes the database.

On startup, Compose waits for PostgreSQL to accept TCP connections, runs `prisma migrate deploy` in the one-shot `migrate` service, then starts the app after the migration exits successfully. A stopped `migrate` container with exit code 0 is expected. M0 records an empty baseline in the migration history. Subsequent starts apply only pending migrations.

For an upgrade, back up PostgreSQL and stop the old stack before updating the source and running the startup command again. If startup fails, inspect the services and migration history before retrying.

```sh
docker compose ps -a
docker compose logs db migrate app
docker compose run --rm --no-deps migrate npm run db:status
```

Create future migrations against a disposable development database with `prisma migrate dev`, review the generated SQL, and commit it alongside its schema change. Deployment uses the committed migration history.

## Contribute

If the maintainer's local Project Brain is available, start at `.brain/README.md` in the canonical checkout. It is private, ignored by Git and excluded from Docker builds. A public clone has everything required to run and validate M0.

Use Node.js 24 and its bundled npm. Two npm workspaces share one lockfile and the TypeScript and ESLint tooling. `apps/web` owns the React/Vite client. `apps/api` owns Fastify, the Prisma schema and migrations. Fastify serves the built Vite assets, keeping Compose to one application image and one published port.

```sh
npm ci
npm run db:generate
npm run lint
npm run typecheck
npm test
npm run build
```

Client generation is explicit and works without a database. With the Compose stack running on its default port, `npm run dev:web` starts Vite with hot reload and proxies `/api` to Fastify on port 3000. Rebuild and restart Compose after API changes.

Enable the versioned Git hook in a fresh contributor clone.

```sh
git config --local core.hooksPath .githooks
```

The pre-commit hook checks staged whitespace and lints the workspace. It needs no database, container or generated client. CI runs typechecking, unit tests and the build separately. A second CI job starts the documented Compose topology on a Linux ARM64 runner. It checks the HTML and bundled script, both API endpoints and the applied migration, then repeats the checks after recreating all services with the same volume. Run `sh scripts/smoke-compose.sh` against a running local stack to repeat the checks (requires curl and jq).

## Mail delivery in M1

The planned email-code transport is an operator-configured SMTP relay. M1 will require the SMTP host, port, sender and relay credentials, supplied to the server through deployment configuration, with TLS and certificate verification. Missing configuration or delivery failure should leave sign-in unavailable and give the operator a diagnostic without including codes or credentials. Restore relay access and request a new code after a delivery failure.

For development, M1 will offer Mailpit behind an explicitly enabled development profile with local inbox access. Its capture transport must require development mode and explicit selection. M0 includes the transport decision only.

## License

Euroflow is licensed under the [GNU Affero General Public License v3.0](LICENSE).
