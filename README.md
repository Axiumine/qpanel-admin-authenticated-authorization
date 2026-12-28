# qpanel-admin-authenticated-authorization

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Axiumine/qpanel-admin-authenticated-authorization/badge)](https://scorecard.dev/viewer/?uri=github.com/Axiumine/qpanel-admin-authenticated-authorization)
[![OpenSSF Best Practices of qPanel](https://www.bestpractices.dev/projects/17444/badge)](https://www.bestpractices.dev/projects/17444)

qPanel's refresh service (port **4142**): it trades the signed refresh cookie for a new access token and a new refresh cookie, and
nothing else. Koa 3 and Apollo Server 6, one GraphQL endpoint, POST only.

Read the workspace [`../../CLAUDE.md`](../../CLAUDE.md) first, then [`CLAUDE.md`](./CLAUDE.md) here for the rules of every change, and [`docs/traps.md`](./docs/traps.md) for the traps by task.
The reference is the blueprint's `marketplace-dev-admin-authenticated-authorization`; the session rules live in the published
`@axiumine/qpanel-common` (its README, §Sessions).

## What it does

| | |
|---|---|
| Endpoint | `POST /admin-authenticated-authorization` (any other method answers 405 with `Allow: POST`) |
| Health | `GET /health`: `200 {"status":"OK","timestamp":…}` when Redis and PostgreSQL answer, `503 {"status":"UNAVAILABLE",…}` and nothing about why otherwise |
| Mutation | `refresh: RefreshType!`, where `RefreshType` is `{ status: Boolean!, accessToken: String! }` |
| Query | `ping: String!` (answers `pong`; GraphQL needs one query) |
| Client | the SPA, through nginx (Phase 11); `Secure` is added to the cookie there |

```graphql
mutation {
  refresh {
    status
    accessToken
  }
}
```

The call carries the refresh cookie (`refresh_token` and `refresh_token.sig`) and, when the SPA has one, `Authorization: Bearer
access:<uuid>`. A page reload has no access token: that is the ordinary case, and the pair is rotated all the same.

### The cookie and the rotation

- **The cookie** is read by `@axiumine/koa-utils` (`verifySignedRefreshToken`) and verified against **every** key of the Keygrip
  set, so a cookie signed before a key rotation still verifies. The set is read from Redis and unwrapped with `KEYGRIP_KEK`; a
  service that cannot read it at boot does not start.
- **A rotation needs no restart.** The record is read again every 10 seconds (`KEYGRIP_POLL_MS`): a new key verifies as soon as it
  is read and signs 60 seconds after it was created (`KEYGRIP_SIGN_DELAY_MS`), and a retired key stops verifying. A read that
  fails is reported and keeps the last keys. `yarn keygrip status` in `qpanel-db-setup` lists the version each service holds. A new
  `KEYGRIP_KEK` comes from the environment, so it still needs a restart.
- **The new cookie** is `refresh_token=<uuid>` plus its signature, set by `ctx.cookies` with the app's keys: `httpOnly`,
  `SameSite=Strict`, `Secure` off (nginx adds it), no `path` override, and a `maxAge` of what is left of the session's cap (1 day, or 30 with `rememberMe`, counted from the login),
  so a browser drops it when the session ends. `src/auth/refreshCookie.mts` overrides koa-utils' fixed 90 days.
- **The rotation is one-shot**: the old refresh token is tombstoned and deleted, the new pair is filed into the same session
  family. The presented access token and the access token recorded with the session are both retired. A session ended while the
  rotation runs (a logout, a password change) is refused like any other: nothing new stays behind, and the answer is 498.
- **Grace window of 10 s**: a second request with the token just consumed is the loser of a multi-tab race. It gets 409
  (`REFRESH_RACE_RETRY`) and is told to retry with the cookie the winner set. Nothing is revoked.
- **Reuse detection**: the same token after the window is a replay. The whole session family is revoked (every access and refresh
  key of the lineage), the caller gets the answer an expired token gets, and an `audit_event` is written (below).
- **The cap is absolute**: 1 day, or 30 days with "remember me", measured from the first login (`originalLogin`) and carried through
  every rotation. Refreshing never extends it, and a session past it is refused and its family revoked.
- **Rate limits**: 20 attempts per token per minute (`refreshToken`), and 20 pairs minted per session family per hour
  (`refreshFamily`). Both are qpanel-common's.
- **The claims** (the email in the access hash) are re-read from the `admin` row on every refresh, so a stale email cannot survive a
  refresh and a session whose account is gone cannot be renewed.

All of it is qpanel-common's (`resolveRefreshSession`, `rotateSession`); this service wires it to HTTP and never re-implements it.
Nothing here builds a Redis key, and no command takes more than one key (a cluster answers `CROSSSLOT` otherwise).

### Answers

The client acts on the HTTP status, which rides in `extensions.http.status`. The answer never says which check failed.

| Status | When | What the SPA does |
|---|---|---|
| 200 | rotated | stores `accessToken` in memory |
| 409 | `REFRESH_RACE_RETRY`: another request is rotating this token | sends the request again with the cookie it just got |
| 412, 499, 401 | no cookie, an incomplete pair, a signature no key made | ends the session |
| 498 | no live session behind the token: expired, revoked, replayed, past its cap, malformed, or its account is gone | ends the session |
| 429 | a rate limit | backs off |
| 500 | anything unexpected: reported, never quoted | shows a generic error |

All four reasons of a refused token answer the same 498, byte for byte, so a replayer learns nothing from the response.

### The audit event

A replay that **revoked a family** writes one row, as the app role (`INSERT` only: the table is append-only for it). A consumed token can be replayed any number of times and only the first replay finds a session left to remove (`RefreshRefusedError.revoked`), so the others answer the same 498 and write nothing (S-12):

| Column | Value |
|---|---|
| `action` | `refresh_reuse_detected` |
| `entity_type` | `session_family` |
| `entity_id` | the family id, a random UUID that names a set of sessions and grants nothing |
| `ip` | the client address, only when it parses as one |
| `user_agent` | the request's, cut to 512 characters |
| `detail` | `{"adminId":"1"}` |

No token, no digest and no key goes in the row. Ordinary refreshes are not audited. A failed write is reported and never changes
the answer: the lineage is already revoked.

## Environment

The names are fixed by `@axiumine/koa-utils`' Redis client and by qpanel-common. `env.example` is the committed template for `.env`;
the Redis, `KEYGRIP_KEK` and database variables come from the workspace's `.env.shared` (loaded by `envrc`, and read again by the
service itself when it is started by hand: values already exported win). Print key names only: `grep -oE '^[A-Za-z_0-9]+' .env`.

| Variable | Where | Meaning |
|---|---|---|
| `PORT` | `.env` | `4142`; `0` asks the system for a free port |
| `HOST` | `.env` | optional, the address to listen on: `127.0.0.1` by default, because nginx on the same host reaches it |
| `NODE_ENV` | `.env` | introspection is on only for `development` and `test`; any other value, or none, turns it off |
| `TRUST_PROXY` | `.env` | optional, `1` reads the client address from the **last** `X-Forwarded-For` entry (the one nginx appends): only behind nginx |
| `DSN` | `.env` | optional Sentry DSN of this service; empty leaves error reporting off (see "Error reporting") |
| `REDIS_IS_CLUSTER`, `REDIS_DB1..3_HOST` / `_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD` | `.env.shared` | the Redis cluster; `REDIS_IS_CLUSTER` must be `1` |
| `REDIS_KEY` | `.env.shared` | `qpanel_<env>:`, the namespace; validated by `createKeyspace` |
| `KEYGRIP_KEK` | `.env.shared` | base64 of 32 bytes; unwraps the cookie-signing keys |
| `SESSION_SIGNING_KEY` | `.env.shared` | base64 of 32 random bytes; signs the sessions this service rotates (ADR-053). A secret held by this service and the public one only |
| `SESSION_VERIFY_KEY` | `.env.shared`, optional | the public key of that signing key; when set and wrong, the service refuses to start |
| `DATABASE_URL` | `.env.shared` | the **app** role of the environment (`qpanel_<env>_app`), never a migrator |
| `DATABASE_URL_TEST` | `.env.shared` | tests only: `qpanel_test_app` on `qpanel_test` |

PostgreSQL is needed for two things only: the `audit_event` insert and the `admin` read for the claims. Everything else is Redis.
The service refuses to boot when a variable is missing (all of them are named at once, never a value), when `REDIS_KEY` names no
environment, when `KEYGRIP_KEK` is not 32 bytes, when the Keygrip record is not in Redis (nobody seeded the namespace, or the KEK is
not the one that wrapped it), or when PostgreSQL does not answer.

### Infisical

With the `INFISICAL_*` settings of the workspace's `env.shared.example`, `src/instrument.mts` then fills every variable
above that is still unset, `NODE_ENV` and `DATABASE_URL_TEST` excepted, from the folders `/shared` and
`/qpanel-admin-authenticated-authorization` of the Infisical project (`INFISICAL_SECRET_PATHS` names others). It runs in
the preloaded module because koa-utils' Redis client reads the environment as `main.mts` imports it. What is already set
wins, nothing else those folders hold reaches the process, and a load that fails stops the boot (`src/infisical.mts`,
parent ADR-040).

The hooks and the tests never ask Infisical: they read the shell and the env files alone (the test settings,
`DATABASE_URL_TEST`, `REDIS_*`). CI has no `INFISICAL_*` setting and never asks.

## Error reporting

Every unexpected failure (a masked `500`, an audit row that could not be written, an idle PostgreSQL client, an uncaught exception or
rejection, a failed boot or shutdown) is logged and, with a `DSN`, sent to Sentry. The refusals of a refresh (`4xx`) are not sent. The
options and the scrubber are qpanel-common's (`observability/sentry`), whose `withholdText` takes the text out of every error
event first: **no exception message, message, extra, breadcrumb, request, user or transaction leaves the service**, only the class of
the error, the stack frames and the runtime. No session is sent, neither for a request nor for the process. The service adds no
tag, extra or request data. koa-utils reports its Redis client's
connection errors through the same SDK, so they lose their text too. `NODE_ENV` is the Sentry environment. A process about to exit
waits at most 2 s for the events still held. Without a `DSN`, Sentry is not started and nothing is sent.

An error nothing caught (a rejection or an exception, also while the modules load) ends the process with exit 1, with a `DSN` or
without: one line, `[error] unhandled rejection:` or `[error] uncaught exception:` with its class, never its message or stack, then
the flush. `instrument.mts` installs the handlers (`watchUncaught`), and the SDK's own print nothing.

## Run

Needs Node 26.15.0, Yarn 4 (`corepack enable`), the environment's Redis user and PostgreSQL roles, and a seeded Keygrip record
(`qpanel-db-setup`'s `keygrip` command).

```bash
yarn install              # also arms the git hooks (the postinstall script sets core.hooksPath)
cp env.example .env       # then fill in what it names (never commit it)
yarn dev                  # node --watch, with Sentry's instrumentation loaded first
yarn start                # node src/main.mts: Node runs the TypeScript directly, there is no build
```

`SIGTERM` and `SIGINT` stop accepting requests, let the ones in flight finish, close PostgreSQL and Redis and exit 0; a failure on
the way exits 1. A failed boot exits 1.

## Layout

| Path | What |
|---|---|
| `src/main.mts`, `src/instrument.mts` | the process entry points: wiring only |
| `src/start.mts` | boots the service: config, Redis, the Keygrip record and its watch, PostgreSQL, the server; returns `{ port, stop }` |
| `src/server.mts`, `src/httpErrors.mts` | the Koa app, `/health`, the POST-only endpoint, Apollo with `csrfPrevention`, the error handler and what it answers |
| `src/graphql/` | the schema, the `refresh` resolver, the error mapping |
| `src/auth/` | the cookie reader and the claims read |
| `src/audit/` | the `refresh_reuse_detected` row |
| `src/config.mts`, `src/env.mts`, `src/loadEnv.mts` | the environment |
| `src/report.mts`, `src/observability.mts`, `src/processHandlers.mts` | error reporting, the Sentry start and the process's handlers |

## Tests and gates

`yarn test:cov` runs the whole suite and the file-count audit: **100% on all four metrics**. Never lower a threshold. `yarn
test:mutation` (Stryker, break at 100) is run by CI on a `v*` tag only, never by hand.

- `test/unit/` runs with stand-ins: the error mapping, the resolver over a mocked `qpanel-common` lifecycle, the HTTP surface over a
  listening server, `start()` over a fake Redis and a recording database, and the two entry points and the mutation check's
  script imported in process with what they wire replaced.
- `test/integration/` is the main event: the real session helpers on the real Redis cluster as `qpanel_dev`, under
  `qpanel_dev:test:<run id>:` (the helper refuses any other user and deletes only the keys it saw), and the audit write on the
  real `qpanel_test` database as `qpanel_test_app`. Sessions are created the way login creates them (`createSession`); the login
  service is not involved and the `admin` row is never written. The audit rows the tests write stay: the app role cannot delete
  them, and each test uses a family id of its own.

Hooks: `.githooks/` runs no test and no scan: `pre-commit` is the secret guard and lint of the staged files, `pre-push` lint and
types. CI (`.github/workflows/gates.yml`, on the self-hosted runners) runs semgrep and trivy on every pull request, on `main` and on a
tag, `yarn test:cov` on a pull request alone (parent ADR-096) and `yarn test:mutation` on a `v*` tag only; run `yarn test:cov`
yourself before a push. Qodana runs once per release
in CI (parent ADR-057); there is no local Qodana gate.
A Dependabot pull request runs its jobs on the CI runners outside the LAN (label `dependabot-ci`).

A change that only adds or edits Markdown runs no gate and no CodeQL analysis in CI, and lint alone in `pre-push` (workspace
ADR-085, `.githooks/docs-only.sh`). A `*.md` under `src/`, `test/`, `migrations/`, `sql/` or `redis/`, a new root `README*` or
`LICENSE*`, and anything in doubt runs every gate.

### CI and the schema it needs

`gates.yml` runs the full suite. The datastores are throwaway containers of the job, both started with `docker run`: a PostgreSQL 19.0 and a
three-master Redis 8.10.3 cluster. The PostgreSQL schema is the real one, built by `@axiumine/qpanel-db-setup`, a
devDependency of this service (the public package of ADR-022 and ADR-048). The job runs the
package's `sql/bootstrap.sql` (`-v env=test`, throwaway passwords) as the container's superuser, then `yarn qpanel-db-setup migrate up
--test` as `qpanel_test_migrator`; the tests themselves connect as `qpanel_test_app` and never see the migrator's URL. There is no
hand copy of a table or a role in this repo. A new migration reaches this service's CI only after a release of `qpanel-db-setup` and
a bump of its range here, as for `qpanel-common`; Dependabot ignores both. `test/integration/auditSchema.test.mts` asserts what
this service relies on (the columns of `audit_event`, its append-only privileges, the `admin` singleton), in CI and on the workstation.

## Mutation gate

Stryker counts a mutant as killed when a covering test fails, for whatever reason. A database that refused a connection or
cancelled a statement therefore "kills" a mutant that no test looked at, and the score reads 100 over a hole. What keeps the
score honest:

- **A bounded worker.** A worker runs one test file at a time, so it holds 6 connections at most: the test file's pool 3
  (`test/support/postgres.mts`) and the pool of a service a test starts beside it 3 (`DB_POOL_SIZE`). No test takes a lock.
- **Workers from the connection budget.** The app role may hold 40 connections (`sql/bootstrap.sql` of `qpanel-db-setup`), shared
  by every suite on the database. Spare: 16 on a workstation, for the other repositories' suites, and 8 on CI, whose database
  belongs to the job. That is **4 workers on a workstation**. On CI the database is the job's own: `gates.yml` raises the role's limit and the server's
  `max_connections` to 6 connections a worker plus 8 spare for every core of the runner, and tells `stryker.config.mjs`
  (`MUTATION_ROLE_CONNECTION_LIMIT`): **one worker per core**. A machine short of cores gets fewer.
- **`scripts/mutation-infra-check.mjs`** runs after Stryker, on `reports/mutation/mutation.json`. It fails the gate when a killed
  or runtime-error mutant died of the infrastructure: too many connections or no slot left, a statement or lock timeout, a server
  starting or stopping, or a connection lost or refused (PostgreSQL's messages in English and in Italian, Redis's and Node's). It
  prints counts and mutant locations, never a reason. When it fails, the score is void: free the datastores (is another mutation
  run on `qpanel_test`?) and run the gate again. A mutant that makes such an error **by itself**, on every run, is a real kill:
  give it a narrow exception in `scripts/mutation-infra.mjs`, tied to its file and mutator, with the argument beside it. Today
  there is none.

⚠️ What the check cannot see: Stryker keeps the reason of the first failed test only, a datastore failure inside the server reaches
a test as a plain 500, and a mutant that timed out carries no such reason. The worker limit is what keeps these from happening.

## Security

Report a vulnerability in private: see [`SECURITY.md`](./SECURITY.md).

## License

AGPL-3.0-or-later (parent ADR-047): the full text is in [`LICENSE`](./LICENSE).
