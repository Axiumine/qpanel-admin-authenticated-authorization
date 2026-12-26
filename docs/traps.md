# qpanel-admin-authenticated-authorization: traps

The traps of this repo, grouped by the task they bite on. `CLAUDE.md` keeps the few rules every change needs and points here; open the section your task needs.
The reference project is the blueprint's `marketplace-dev-admin-authenticated-authorization`; when this file and the README are silent, do what it does.

Contents:

- [Refresh and sessions](#refresh-and-sessions)
- [Errors, logging and error reporting](#errors-logging-and-error-reporting)
- [The admin table and the audit rows](#the-admin-table-and-the-audit-rows)
- [Sources, wiring and typecheck](#sources-wiring-and-typecheck)
- [Environment and boot](#environment-and-boot)
- [Running the tests](#running-the-tests)
- [Mutation gate](#mutation-gate)
- [Dependencies, CI and gates](#dependencies-ci-and-gates)
- [TODO(common)](#todocommon)

## Refresh and sessions

⚠️ **The rotation, the grace window, the reuse detection, the rate limits and the cap are qpanel-common's.** `resolveRefreshSession`
and `rotateSession` do all of it. Nothing here builds a Redis key, issues a command, or re-implements a check: a missing behaviour is
a change to qpanel-common, which reaches this repo only by being published (parent `CLAUDE.md`). Never `yarn link`, `file:` or
`portal:`.

⚠️ **The whole refresh happens inside the resolver, not in a Koa middleware.** Resolving a refresh token _claims_ it (a ten-second
marker in Redis): a middleware that ran for every request to the endpoint would claim the token for a malformed document or a
`ping`, and the real refresh a moment later would lose the race. The resolver runs after the document has been parsed, validated and
found to be `refresh`.

⚠️ **One `Keygrip` for the life of the service.** `keygrip` keeps a reference to the array it is given, and
`createKeygripRing` of qpanel-common replaces its content when `watchKeygrip` hands over a new key set. Never copy that array or build a second
`Keygrip`: a rotation would stop reaching the cookies. A key younger than `KEYGRIP_SIGN_DELAY_MS` verifies and does not sign, and
the watch does not call again when the delay ends: the timer of the ring does.

## Errors, logging and error reporting

⚠️ **Errors never say which check failed.** A refused token is 498 for all four reasons (`missing`, `replayed`, `capReached`,
`malformed`), byte for byte; an unexpected failure is a generic 500 that quotes nothing and is reported. The cookie problems of
`@axiumine/koa-utils` (412, 499, 401) pass through as they are and describe the request's own cookie only. Do not add a reason, a
class name or a message to any answer.

⚠️ **Nothing that reveals a token goes anywhere.** Not the log (`reportError` prints the error's class and what failed, never a
message), not Sentry (no error text, request, user or transaction leaves: qpanel-common's `withholdText`, then its scrubber),
not the audit row (`detail` is `{"adminId"}`, `entity_id` is the family id, which is a random UUID). Semgrep's `qpanel-no-log-credential`
and `qpanel-no-credential-in-error` fail the build on the obvious mistakes.

⚠️ **Sentry gets events alone.** No session is sent, neither for a request nor for the process: `withoutSessionIntegrations`
takes out the process one, so `integrations` in `src/observability.mts` must stay a function (a test reads the envelope types).

⚠️ **The error handler is `createKoaErrorHandler` with `src/httpErrors.mts`**, as in the other services. koa-utils'
`tdwKoaErrorHandler` sends 4xx errors to Sentry in development: do not put it back.

⚠️ **A process error is one line.** `src/instrument.mts` installs `watchUncaught` first: one line with the error's name, events flushed,
exit 1. The SDK's rejection mode stays `'none'`, and Apollo keeps `stopOnTerminationSignals: false`.

## The admin table and the audit rows

⚠️ **The `admin` table is read, never written.** `createReadClaims` is the one place that touches it, with a `SELECT email`. The
integration tests never write it either: the end-to-end tests inject the claims, and the real SQL is proved by a read that accepts
"a row" and "no row" alike. A test that needs an admin row builds a session for account `2`, which `CHECK (id = 1)` makes impossible.

⚠️ **Audit rows cannot be cleaned up.** The app role has no `UPDATE`, `DELETE` or `TRUNCATE` on `audit_event`, which is the point
of the table. The tests add rows to `qpanel_test` and leave them; each uses a family id of its own, so none reads another's.

## Sources, wiring and typecheck

- **Node runs the `.mts` files directly** (native type stripping): imports need the `.mts` extension, and `tsconfig.json` has
  `erasableSyntaxOnly`, so no `enum`, no namespace, no parameter properties. There is no build.
- **`src/main.mts` and `src/instrument.mts` are wiring only**, and are covered and mutated like every other file (parent
  ADR-094). Anything that decides something still goes in a module of its own. Their tests (and the one of
  `scripts/mutation-infra-check.mjs`) import them in process after `vi.resetModules()`, with what they wire replaced by
  `vi.mock`: a child process adds no v8 coverage and runs no mutant. Spy `process.on` and `process.exit` there, or a handler of
  the service stays on the vitest worker.
- **`yarn typecheck` reads `test/` too**, and `skipLibCheck` is on: koa-utils' declaration files import `mongoose` types that nothing
  here uses and that are not installed. This service's own code is still checked strictly.

## Environment and boot

⚠️ **`@axiumine/koa-utils` builds its Redis client from `process.env` the moment it is first imported.** `src/loadEnv.mts` is the first
import of both entry points, and `test/support/setupEnv.mts` loads the same files before a test file's imports run.

- **Running the service by hand** reads only the env files at and above the checkout. A linked worktree has no env file of its own: the hooks
  and the tests borrow the one of the repo's main working tree (`.githooks/env-file.sh`, `test/support/borrowedEnv.mts`; parent ADR-029),
  but the service run by hand does not.

## Running the tests

⚠️ **Integration tests connect as `qpanel_dev` and `qpanel_test_app` and as no one else**, under `qpanel_dev:test:<run id>:`
(`test/support/redis.mts`, `test/support/postgres.mts` refuse anything else). A run deletes exactly the keys it saw: the ACL has no
`SCAN`. Without the Redis and `DATABASE_URL_TEST` variables the integration tests, and so `yarn test:cov`, fail; they come from the
workspace's `.env.shared`, which the suite reads itself. Never print or commit it.

⚠️ **`graphql` must be one copy.** `@axiumine/koa-utils` and Apollo Server load its CommonJS build under Node; Vite would pick the ES
one for the code it transforms, and `instanceof GraphQLError` across the two is false. Both vitest configs alias `graphql` to the file
Node resolves. Production runs under Node alone and has the one copy.

- **Kysely's `destroy()` reaches the driver only after a query ran**, so a unit test that asks whether the pool was closed spies on
  the instance (`test/support/fakeDatabase.mts`), not on the driver.
- **Test names are capped at 256 characters** (`vitest.testNames.mts`): an `it.each` row that formats an object into the name breaks
  the mutation gate. Lead the row with a short label.
- **A Semgrep rule that looks like a vendor key**: a test value of the shape `key-` plus 32 hex characters is read as a Mailgun key.
  Test key material is an obvious made-up sentence.

## Mutation gate

⚠️ **Mutation survivors and equivalent mutants.** Reproduce a survivor by applying the mutant to the source by hand and running
`yarn test`. Never lower a threshold, never exclude a file in `stryker.config.mjs`, never write `ignoreStatic`. An equivalent mutant gets a
`// Stryker disable next-line <Mutator>: <why>` with the argument next to it; prefer to restructure the code so that it does not exist.

⚠️ **A mutation score is only as good as the datastores under it** (README, "Mutation gate"). A test that fails because PostgreSQL
refused a connection or cancelled a statement counts as a kill. `stryker.config.mjs` bounds the workers by the app role's 40
connections (the worker count is in that file), from 6 per worker: the pool of `DB_POOL_SIZE` 3 and the test file's 3. Redo the
arithmetic when a pool grows or a test opens one more (a lock needs `statement_timeout = 0` on its connection), and never raise a
number because "it still scores 100". `scripts/mutation-infra-check.mjs` fails the gate on such a death: never delete a pattern
from `scripts/mutation-infra.mjs` to get a push through.

## Dependencies, CI and gates

- **`@as-integrations/koa` 3.0.0 still names Apollo Server 5 as its peer**, so `yarn install` warns. It runs on Apollo Server 6 and
  the HTTP tests cover it; do not pin Apollo back for the warning.
- **CI builds `qpanel_test` from `@axiumine/qpanel-db-setup`**, a devDependency: its `sql/bootstrap.sql`, then `yarn qpanel-db-setup migrate up --test` (README, §CI). A new migration reaches this repo's CI by a release of that package and a range bump here. Never
  copy a table or a role into this repo, and never give the tests a migrator URL: the job sets it on the migrate step alone.
- **`qodana.yaml` allows `AGPL-3.0-or-later`** for `@axiumine/qpanel-common`, `@axiumine/qpanel-db-setup` and
  `@axiumine/koa-utils`, for those licences only.
- **`semgrep` is native here**, and the trivy gate needs a writable cache: if `~/.cache/trivy/db` is owned by root, run it with
  `TRIVY_CACHE_DIR` pointing elsewhere.

## TODO(common)

Marked `// TODO(common):` in the source; each is a candidate for a later qpanel-common release.

- **Claims in the refresh hash.** `resolveRefreshSession` asks for `readClaims(adminId)`, so this service reads the `admin` row on
  every refresh and needs PostgreSQL for it. If login stored the claims in the refresh hash, the service would need PostgreSQL for
  the audit write alone.
