# Euroflow

## Enable Banking sandbox

Euroflow supports Enable Banking account-information access only. For a synthetic
local walkthrough, set `EUROFLOW_BANK_MODE=mock` on the API process, sign in as
an administrator, open **Banks**, and use the “Enable Banking Sandbox” institution.
The mock returns one synthetic EUR account and one synthetic booked transaction;
map the remote account to a ledger account before syncing. The mock never contacts
a bank. Clear the setting and restart the API before configuring a real provider.

For a provider sandbox run, register a sandbox application with Enable Banking,
allowlist `https://<your-host>/api/banks/callback` (or the matching local origin),
and configure the application ID and RSA private key in Banks. Euroflow encrypts
those values at rest with `EUROFLOW_KEY`. Start consent from the signed-in admin
browser. The provider callback stores a short lived, one time continuation and
returns to the same origin; the browser then resumes only if the original admin
session is still active. This keeps the strict session cookie unchanged. Explicitly
map each remote account to a ledger account and choose **Sync now**. Consent uses
the selected institution's maximum validity and the returned session expiry.
Imports keep a stable account identity and source reference. Rows with ambiguous
identifiers, locked statement dates, invalid values, or currency conflicts remain
available for administrator review. Large provider pages resume from their saved
continuation key and report an incomplete sync until all pages have been fetched.

Do not use production accounts or credentials for development validation. The
Enable Banking sandbox may require provider-side application activation and bank
specific sandbox access; this repository has only been validated with its mocked
provider unless a separate sandbox run is recorded.

Euroflow is a self-hosted budgeting project for one household. Each person uses an individual account and an emailed sign-in code. The current milestone includes setup, an operational status page, member management, sessions, and a manual ledger of accounts, payees, entries, splits, transfers and reconciliations.

## Run locally

On an Apple Silicon Mac, start Docker Desktop with Compose v2.20 or newer. The Compose file selects `linux/arm64` by default. From a fresh checkout, generate the deployment configuration and start the stack.

```sh
sh scripts/init-env.sh
docker compose up --build --wait
```

Open [Euroflow](http://127.0.0.1:3000). Configure SMTP before completing setup. Use the household name, an administrator email address and `EUROFLOW_BOOTSTRAP_TOKEN` from the generated `.env`. Finish setup with the code delivered to that inbox. The first successful setup closes the bootstrap endpoints. Remove the bootstrap token from `.env` and recreate the app service once setup is complete.

The host port binds to loopback. Change `EUROFLOW_PORT` to use another port. To reach the server from the household LAN, configure an HTTPS reverse proxy that forwards to the loopback binding and set `EUROFLOW_ORIGIN` to the exact HTTPS browser origin. The browser must trust the proxy certificate. Euroflow requires HTTPS for non-loopback origins and sets a Secure session cookie for HTTPS. HTTP loopback is supported for local setup and development.

### Deliver email codes with SMTP

Set these values in the server's `.env`, then recreate the app with `docker compose up -d --wait app`.

| Variable | Value |
| --- | --- |
| `EUROFLOW_MAIL` | `smtp` |
| `SMTP_HOST`, `SMTP_PORT` | The relay's hostname and port |
| `SMTP_TLS` | `implicit` for TLS on connection or `starttls` for a mandatory upgrade |
| `SMTP_USER`, `SMTP_PASSWORD` | The relay's SMTP credentials |
| `SMTP_FROM` | The sender address authorized by the relay |

Euroflow verifies the relay's TLS certificate and hostname. For a dedicated Gmail sender, enable 2-Step Verification and generate an app password on that account. Set `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_TLS=implicit`, the full sender address for `SMTP_USER` and `SMTP_FROM`, and the app password without spaces for `SMTP_PASSWORD`. Gmail also supports port `587` with `SMTP_TLS=starttls`. If app passwords are unavailable for the account, use an SMTP relay that supports credentials. [Google app passwords](https://support.google.com/accounts/answer/185833) · [Gmail SMTP settings](https://support.google.com/mail/answer/7104828)

Codes expire after 10 minutes and allow up to five guesses. Requests and verification attempts are also limited by email address and source IP. A reverse proxy counts as one source IP. Members sign in using the address entered by their administrator, including the case before `@`. If delivery fails, check `docker compose logs app` for a mail failure and verify the relay settings, credentials and network access. Once delivery works, start over to request a new code. Server logs omit codes and credentials.

### Develop with a local inbox

Use the explicit development override and synthetic `.test` recipients.

```sh
docker compose -f compose.yaml -f compose.development.yaml --profile development up --build --wait
```

Read the captured code in [Mailpit](http://127.0.0.1:8025). The inbox binds to loopback and capture is restricted to development mode. Use the same Compose files and profile to stop the stack. The base configuration has mail delivery off until SMTP is configured.

### Roles, sessions and read-only access

Administrators add members, change roles, and disable or restore accounts. The server checks the current account and role for protected operations. The household must retain an enabled administrator who has verified their email by signing in. An invited administrator counts after their first successful sign-in. Disabling an account cancels its pending sign-in code and revokes its active sessions. Restoring it requires a new sign-in.

Sessions last seven days. Use **Sessions** to revoke another session for your account or sign out the current device. When the home server is unavailable, the open tab can display data already loaded in memory. All edits require a live connection. Reloading or opening a new tab needs the server to load household data.

### Accounts, payees and reconciliation

Administrators create cash, checking and savings accounts with an explicit opening balance in EUR. Balances are derived from entries plus that opening balance; Euroflow stores every amount as an integer number of cents and never uses floating point arithmetic. Members see the same household ledger, but only administrators can change accounts, payees, entries, transfers or reconciliations.

An entry can be a single line or a set of split lines. Split lines must add up exactly to the entry amount. Transfers link two distinct accounts and apply financial edits and deletions to both sides in one database transaction. Each side has its own posting date and clears independently when it appears on its account statement. Posting dates default to the transfer date.

Reconciliation matches the cleared entries dated on or before a statement date to the statement closing balance. A successful reconciliation stores an audited record and locks those cleared entries. A mismatch returns the difference instead of locking anything. Resolve it by posting an explicit adjustment with a written reason, or by reopening the latest locked statement for the account. Reopening unlocks its entries and preserves the record in the reconciliation history. A cleared entry cannot be added to a locked statement period.

Every ledger write carries a retry key in the `X-Idempotency-Key` header. If the response is lost, the open tab can retry the original request with the same key, including after the same administrator signs in again. Repeating the same request returns the original answer; reusing a key with different values returns `idempotency_conflict`. Edits and deletes include the record version the tab rendered with. An outdated version returns `stale_record` with the current version, so an older tab cannot overwrite a newer change.

Euroflow records setup, account, session and stored-secret changes in an append-only audit table with actor, target, request ID and timestamp. The server-only secret store encrypts values with AES-256-GCM and binds each envelope to its secret name. Its encryption key and the email code verification key are derived independently from `EUROFLOW_KEY`. SMTP configuration stays in the server's deployment environment.

### Monthly budget

The shared EUR budget starts in the current UTC month when the household is first set up. For an existing household, the upgrade migration starts it in the month the migration runs. The first month begins with the opening balances of cash, checking and savings accounts plus every EUR ledger posting before that month. An account added later contributes its opening balance to To assign in its creation month. Transfers wholly before or after budget start never change budget totals; a transfer with one posting on each side is shown as an opening settlement on its later posting date.

The Budget page shows To assign, monthly assignments, ledger activity and category balances. Uncategorised positive entries increase To assign; uncategorised spending reduces it until an administrator assigns that entry or each split line to a category. Positive activity assigned to a category returns money there, as with a refund. Category balances above zero carry forward. A category left below zero is reset to zero in the next month and its shortfall is deducted once from To assign with the category named.

Administrators can change assignments for the current or a past month; those edits are audited and later months recalculate from the updated history. Future months can be viewed, but assignments open when the month begins. Administrators can create groups and categories and categorize reconciled entries without changing their locked financial details. Members can view the shared budget. Offline views remain read-only.

### AI assistance

AI assistance is optional and off until an administrator explicitly selects the
supported OpenAI provider, model and encrypted API credential. A server-built,
short-lived preview shows the exact selected transaction details and prompt
before the user confirms an explanation request or category proposal. AI
suggestions are saved for review; they never change a category until an
administrator confirms the versioned proposal. A separate confirmation saves
an exact payee or memo rule for future uncategorized manual, confirmed recurring
or imported transactions only. Proposal review, history and rule controls stay
available when provider calls are off. See [AI assistance and data handling](docs/ai-assistance.md)
for the provider boundary and the exact information sent.

### Stop, restart and upgrade

```sh
docker compose down
docker compose up --build --wait
```

Compose preserves the PostgreSQL volume across these commands. Keep the existing `.env` with that volume. Never run `docker compose down --volumes` on a deployment you intend to keep. The setup script refuses to overwrite an existing `.env`. When upgrading a pre-M1 installation, retain both database passwords and add independent values from `openssl rand -hex 32` for `EUROFLOW_KEY` and `EUROFLOW_BOOTSTRAP_TOKEN`. Configure mail and use the normal startup command. The first release is M6; existing M0 through M5 databases upgrade through the same reviewed Prisma history on normal startup.

Compose provisions the runtime database login, then applies pending migrations as the database administrator. The application receives only the runtime login. Use `docker compose ps -a`, `docker compose logs db provision migrate app`, and `docker compose run --rm --no-deps migrate npm run db:status` to diagnose startup issues. Before upgrading, make and verify a backup, then stop the old app. Keep the same volume and `.env`, update the checkout, and run `docker compose up --build --wait`; pending migrations complete before the app starts. Do not remove the volume to troubleshoot startup.

For an upgrade from M5, create the backup before changing the checkout: M5 does not include `scripts/backup.sh`. Run this from the still-running M5 checkout, choose a new directory, and keep the `.env` and archive in protected storage:

```sh
umask 077
backup="$HOME/euroflow-backups/m5-before-upgrade-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$(dirname "$backup")"
mkdir -m 700 "$backup"
docker compose exec -T db pg_dump -U euroflow -d euroflow --format=custom --no-owner --no-acl > "$backup/database.dump"
docker compose exec -T app node -p 'process.env.EUROFLOW_KEY' > "$backup/euroflow.key"
chmod 600 "$backup/database.dump" "$backup/euroflow.key"
{
  printf 'format=Euroflow PostgreSQL custom archive\n'
  printf 'created_utc=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'database=Euroflow application database\n'
  printf 'key_file=euroflow.key\n'
  printf 'dump_sha256=%s\n' "$(shasum -a 256 "$backup/database.dump" | awk '{print $1}')"
} > "$backup/manifest.txt"
chmod 600 "$backup/manifest.txt"
docker compose exec -T db pg_restore --list < "$backup/database.dump" > /dev/null
test "$(shasum -a 256 "$backup/database.dump" | awk '{print $1}')" = "$(sed -n 's/^dump_sha256=//p' "$backup/manifest.txt")"
```

The saved key is the key used by the running M5 app; keep the same effective `EUROFLOW_KEY` for the M6 app after switching revisions. If an exported environment value overrides `.env`, preserve that value in the protected deployment environment or update `.env` with a protected editor before starting M6. Do not print the key. After the archive check succeeds, stop the old app, update the checkout, and start M6 with the same Compose project and PostgreSQL volume. Confirm the household and ledger data, then run `docker compose run --rm --no-deps migrate npm run db:status` to confirm migration status. CI rehearses this path by seeding a populated synthetic M5 database, upgrading the same volume to M6, and checking the preserved ledger and completed migration history.

### Backup and restore

Backups contain a PostgreSQL archive and the 32-byte `EUROFLOW_KEY`; they do not contain SMTP credentials or the rest of `.env`. Create a new, access-restricted backup directory while the stack is running:

```sh
umask 077
sh scripts/backup.sh "$HOME/euroflow-backups/$(date -u +%Y%m%dT%H%M%SZ)"
```

The command refuses to overwrite a directory. Keep the complete backup directory and deployment `.env` in separate encrypted, access-restricted storage. The database archive contains household financial data. The key permits decryption of bank and AI credentials stored in that database. Anyone with both can access those credentials; protect both, include them in your recovery plan, and never put them in source control or an ordinary shared folder. The manifest includes an archive checksum.

To rehearse recovery, use a second checkout of the same Euroflow release and a freshly generated `.env`; keep the existing checkout and deployment untouched. In the second checkout, generate `.env`, then set its `EUROFLOW_KEY` to the value in the backup's `euroflow.key` using a protected editor or secret manager. Keep the target's newly generated database passwords. Set a free host port for the rehearsal app. Run the following from the second checkout:

```sh
export COMPOSE_PROJECT_NAME=euroflow-restore-check
export EUROFLOW_PORT=3301
docker compose up -d db
sh scripts/restore.sh "$HOME/euroflow-backups/<backup-directory>"
docker compose up -d --build --wait
docker compose run --rm --no-deps migrate npm run db:status
```

Restore verifies the archive checksum and compares its saved key with the key Compose will actually pass to the target app, provisions the runtime database role, and refuses to run while the app is running or when the target database contains tables. Schema, data and least-privilege runtime grants apply in one PostgreSQL transaction. A checksum or key mismatch is rejected before database changes. If an import or grant fails, PostgreSQL rolls back the transaction; verify the target remains empty before retrying the same restore. If it contains any application tables, stop and use a different isolated Compose project and volume. Restore never drops or cleans tables. Do not remove volumes or overwrite an existing household to make a rehearsal pass. Confirm the recovered household, ledger totals and bank/AI credential status through the app without displaying credential values. Retain the original deployment until the recovery has been checked.

The Compose release targets Apple Silicon (`linux/arm64`). Startup, database readiness, and migration execution are health-gated. CI covers clean installation, database interruption/recovery, and migration continuity. Live Enable Banking validation is a separate operator check requiring an approved sandbox application and remains unperformed by the synthetic checks.

| Endpoint | Result |
| --- | --- |
| `GET /api/health` | HTTP 200 while the API is running |
| `GET /api/ready` | HTTP 200 when PostgreSQL answers or HTTP 503 when unavailable |
| `GET /api/openapi.json` | Setup, sign-in, member, session and ledger API contract |
| `GET /api/accounts`, `POST /api/accounts` | List balances or create an account |
| `GET /api/accounts/:id` | Account summary, register entries and reconciliation history |
| `PATCH /api/accounts/:id`, `DELETE /api/accounts/:id` | Change or remove an empty account |
| `POST /api/accounts/:id/adjustments` | Post an explicit audited reconciliation adjustment |
| `GET /api/payees`, `POST /api/payees` | List or create payees |
| `PATCH /api/payees/:id`, `DELETE /api/payees/:id` | Rename or remove an unused payee |
| `POST /api/transactions`, `PATCH /api/transactions/:id`, `DELETE /api/transactions/:id` | Create, edit or remove a standard entry with optional splits |
| `POST /api/transfers`, `PATCH /api/transfers/:id`, `DELETE /api/transfers/:id` | Create, edit or remove both sides of a transfer |
| `POST /api/reconciliations` | Lock cleared entries through a statement date |
| `POST /api/reconciliations/:id/reopen` | Unlock a reconciliation and keep its history |
| `GET /api/budget/:month` | Server-derived monthly budget, category balances and linked activity (`YYYY-MM`) |
| `POST /api/budget/groups`, `POST /api/budget/categories` | Create category groups and categories |
| `PATCH /api/budget/assignments/:categoryId/:month` | Save a versioned monthly assignment |
| `PATCH /api/transactions/:id/categories` | Categorize an entry or its split lines, including reconciled entries |
| `GET /api/recurring` | List active templates and due or upcoming previews without writing transactions |
| `POST /api/recurring` | Create an administrator-managed recurring template |
| `POST /api/recurring/:id/occurrences/confirm` | Confirm one occurrence and create its ledger entry atomically |
| `DELETE /api/recurring/:id` | Remove a template only when it has no confirmed occurrences |
| `GET /api/banks/aspsps`, `POST /api/banks/connect` | List Enable Banking institutions and start consent |
| `GET /api/ai/config`, `PUT /api/ai/config`, `DELETE /api/ai/config` | Read configuration status, configure the OpenAI model and encrypted key, or disable AI |
| `POST /api/ai/explanations/preview`, `POST /api/ai/proposals/preview` | Build a local, short-lived context preview without provider egress |
| `POST /api/ai/explanations`, `POST /api/ai/proposals` | Confirm a preview and explicitly send its exact context to the configured model |
| `GET /api/ai/proposals?status=pending|history` | Page through pending proposals and reviewed history |
| `POST /api/ai/proposals/:id/accept`, `/reject`, `/rule` | Confirm a category, dismiss a proposal, or separately save a future-only exact-match rule |
| `GET /api/ai/rules`, `DELETE /api/ai/rules/:id` | Inspect or remove household category rules |
| `GET /api/banks/callback`, `POST /api/banks/continue` | Return from provider consent and resume the original admin session |
| `PUT /api/banks/configuration` | Store encrypted Enable Banking application credentials |
| `POST /api/banks/accounts/map` | Map or unmap a provider account to a ledger account |
| `POST /api/banks/:id/sync` | Fetch a bounded page of read-only account activity into the canonical ledger |
| `GET /api/banks/imports?offset=0&review=needed` | Page through unresolved source records, including items held for administrator review |
| `POST /api/banks/imports/:id/review` | Mark an imported or held source record as reviewed |

Recurring templates generate dated previews only. Each occurrence creates a
ledger entry only after an administrator chooses **Review and create entry**.
Monthly and yearly dates follow the original schedule anchor, including when a
month has fewer days.

## Contribute

If the maintainer's local Project Brain is available, start at `.brain/README.md` in the canonical checkout. It is private, ignored by Git and excluded from Docker builds.

Use Node.js 24 and its bundled npm. The API owns Fastify and Prisma. The web workspace owns React and Vite. Fastify serves the built Vite assets and the local fonts.

The lockfile temporarily overrides Prisma 7.10.1's exact `effect` dependency to the upstream patched 3.22.1 release for [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw). Remove the override after Prisma updates its pin, then confirm `npm audit --omit=dev` remains clean.

```sh
npm ci
npm run db:generate
npm run lint
npm run typecheck
npm test
npm run build
```

Run `npm run test:integration` with a disposable PostgreSQL database named `euroflow_access_test`. Run `scripts/create-app-role.sql` as its administrator with `APP_DB_PASSWORD` set and run `npm run db:deploy` against it. Set `TEST_DB_ADMIN` and `TEST_DB_RUNTIME` to the respective connection URLs.

For Vite hot reload, set `EUROFLOW_ORIGIN=http://127.0.0.1:5173` on the Compose app and keep its upstream port at 3000. Start Vite with `npm run dev:web -- --host 127.0.0.1 --strictPort`. Rebuild and restart Compose after API changes. Enable the versioned whitespace and lint checks with `git config --local core.hooksPath .githooks` in a fresh contributor clone.

CI checks fresh startup, mail delivery, database stall and recovery, runtime login reprovisioning, migration history across restart, browser flows, a populated M5-to-M6 volume upgrade, and archive recovery into a new isolated Compose fixture with synthetic ledger and encrypted credential data. The recovery smoke also checks effective-key matching, checksum rejection, transactional rollback after an injected late import failure, an unchanged empty target, and a successful retry. Use `sh scripts/smoke-compose.sh` against a running stack for the web and database checks. Run `node scripts/smoke-access.mjs fresh` on an empty development stack to exercise bootstrap through Mailpit, then `node scripts/smoke-access.mjs restart` after recreating the stack with the same volume. Use the same Compose configuration for the stack and for the smoke scripts.

After a successful SMTP smoke run, install Chromium with `npm exec --workspace @euroflow/web -- playwright install --only-shell chromium` and run `npm run test:browser` against the same disposable stack. The browser tests sign in through Mailpit, verify the roster during disconnection and recovery, then create account register entries and a reconciliation before signing out. For alternate loopback ports, set `EUROFLOW_BROWSER_BASE_URL` and `EUROFLOW_BROWSER_MAIL_URL`.

## License

Euroflow is licensed under the [GNU Affero General Public License v3.0](LICENSE).
