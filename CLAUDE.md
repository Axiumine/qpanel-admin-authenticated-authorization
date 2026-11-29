# qpanel-admin-authenticated-authorization

qPanel's refresh service (port 4142): one GraphQL mutation, `refresh`, that rotates the signed refresh cookie and answers a new
access token. Koa 3, Apollo Server 5, POST only. No domain data, no login, no logout.

**Read the parent first**: `../../CLAUDE.md` (workspace rules: stack, git flow, secrets, registry, CI). This file holds only the
traps of this repo. The reference project is the blueprint's `marketplace-dev-admin-authenticated-authorization`; when this file is
silent, do what it does.

| Need | File |
|---|---|
| the operation, the cookie and rotation rules, the audit row, the environment, how to run, the gates | [`README.md`](./README.md) |
| the session helpers, their Redis key shapes, the rate limits | `@thedoctorweb_agency/qpanel-common` README, §Sessions |
| why secrets and sessions are built this way | parent `docs/security.md`, `docs/architecture.md` |

## Hard rules

⚠️ **The rotation, the grace window, the reuse detection, the rate limits and the cap are qpanel-common's.** `resolveRefreshSession`
and `rotateSession` do all of it. Nothing here builds a Redis key, issues a command, or re-implements a check: a missing behaviour is
a change to qpanel-common, which reaches this repo only by being published (parent `CLAUDE.md`). Never `yarn link`, `file:` or
`portal:`.

⚠️ **The whole refresh happens inside the resolver, not in a Koa middleware.** Resolving a refresh token *claims* it (a ten-second
marker in Redis): a middleware that ran for every request to the endpoint would claim the token for a malformed document or a
`ping`, and the real refresh a moment later would lose the race. The resolver runs after the document has been parsed, validated and
found to be `refresh`.

⚠️ **Errors never say which check failed.** A refused token is 498 for all four reasons (`missing`, `replayed`, `capReached`,
`malformed`), byte for byte; an unexpected failure is a generic 500 that quotes nothing and is reported. The cookie problems of
`@axiumine/koa-utils` (412, 499, 401) pass through as they are and describe the request's own cookie only. Do not add a reason, a
class name or a message to any answer.

⚠️ **Nothing that reveals a token goes anywhere.** Not the log (`reportError` prints the error's class and what failed, never a
message), not Sentry (no error text, request, user or transaction leaves: `withholdText` in `src/observability.mts`, then qpanel-common's scrubber),
not the audit row (`detail` is `{"adminId"}`, `entity_id` is the family id, which is a random UUID). Semgrep's `qpanel-no-log-credential`
and `qpanel-no-credential-in-error` fail the build on the obvious mistakes.

⚠️ **A process error is one line.** `src/instrument.mts` installs `watchUncaught` first: one line with the error's name, events flushed,
exit 1. The SDK's rejection mode stays `'none'`, and Apollo keeps `stopOnTerminationSignals: false`.

⚠️ **The `admin` table is read, never written.** `createReadClaims` is the one place that touches it, with a `SELECT email`. The
integration tests never write it either: the end-to-end tests inject the claims, and the real SQL is proved by a read that accepts
"a row" and "no row" alike. A test that needs an admin row builds a session for account `2`, which `CHECK (id = 1)` makes impossible.

⚠️ **Audit rows cannot be cleaned up.** The app role has no `UPDATE`, `DELETE` or `TRUNCATE` on `audit_event`, which is the point
of the table. The tests add rows to `qpanel_test` and leave them; each uses a family id of its own, so none reads another's.

⚠️ **Integration tests connect as `qpanel_dev` and `qpanel_test_app` and as no one else**, under `qpanel_dev:test:<run id>:`
(`test/support/redis.mts`, `test/support/postgres.mts` refuse anything else). A run deletes exactly the keys it saw: the ACL has no
`SCAN`. Without the Redis and `DATABASE_URL_TEST` variables the integration tests, and so `yarn test:cov`, fail; they come from the
workspace's `.env.shared`, which the suite reads itself. Never read or print it.

⚠️ **Never run `yarn test:mutation` / `stryker` by hand.** `pre-push` and CI are its callers. Reproduce a survivor by applying the
mutant to the source by hand and running `yarn test`. Never lower a threshold, never exclude a file in `stryker.config.mjs`, never
write `ignoreStatic`. An equivalent mutant gets a `// Stryker disable next-line <Mutator>: <why>` with the argument next to it;
prefer to restructure the code so that it does not exist.

⚠️ **A mutation score is only as good as the datastores under it** (README, "Mutation gate"). A test that fails because PostgreSQL
refused a connection or cancelled a statement counts as a kill. `stryker.config.mjs` bounds the workers by the app role's 40
connections (4 on a workstation, 5 on CI), from 6 per worker: the pool of `DB_POOL_SIZE` 3 and the test file's 3. Redo the
arithmetic when a pool grows or a test opens one more (a lock needs `statement_timeout = 0` on its connection), and never raise a
number because "it still scores 100". `scripts/mutation-infra-check.mjs` fails the gate on such a death: never delete a pattern
from `scripts/mutation-infra.mjs` to get a push through.

⚠️ **`graphql` must be one copy.** `@axiumine/koa-utils` and Apollo Server load its CommonJS build under Node; Vite would pick the ES
one for the code it transforms, and `instanceof GraphQLError` across the two is false. Both vitest configs alias `graphql` to the file
Node resolves. Production runs under Node alone and has the one copy.

⚠️ **`@axiumine/koa-utils` builds its Redis client from `process.env` the moment it is first imported.** `src/loadEnv.mts` is the first
import of both entry points, and `test/support/setupEnv.mts` loads the same files before a test file's imports run.

## Traps

- **Node runs the `.mts` files directly** (native type stripping): imports need the `.mts` extension, and `tsconfig.json` has
  `erasableSyntaxOnly`, so no `enum`, no namespace, no parameter properties. There is no build.
- **`src/main.mts` and `src/instrument.mts` are wiring only** and are named, file by file, in `coverage-exempt.txt`,
  `vitest.config.mts` and `stryker.config.mjs`. Anything that decides something goes in a module that is covered and mutated.
- **`yarn typecheck` reads `test/` too**, and `skipLibCheck` is on: koa-utils' declaration files import `mongoose` types that nothing
  here uses and that are not installed. This service's own code is still checked strictly.
- **Kysely's `destroy()` reaches the driver only after a query ran**, so a unit test that asks whether the pool was closed spies on
  the instance (`test/support/fakeDatabase.mts`), not on the driver.
- **Test names are capped at 256 characters** (`vitest.testNames.mts`): an `it.each` row that formats an object into the name breaks
  the mutation gate. Lead the row with a short label.
- **A Semgrep rule that looks like a vendor key**: a test value of the shape `key-` plus 32 hex characters is read as a Mailgun key.
  Test key material is an obvious made-up sentence.
- **`package.json` has one `resolutions` entry**: Apollo Server 5.5.2 declares `@graphql-tools/utils` as `>=12.0.0 <12.0.2`, a range that
  excludes the release fixing CVE-2026-114604 (a HIGH, which blocks `pre-push`'s trivy gate). The entry points that one range at
  `^12.1.0`, which the rest of the tree already uses. Drop it when an Apollo release lifts its cap.
- **CI builds `qpanel_test` from `@thedoctorweb_agency/qpanel-db-setup`**, a devDependency: its `sql/bootstrap.sql`, then `yarn qpanel-db-setup
  migrate up --test` (README, §CI). A new migration reaches this repo's CI by a release of that package and a range bump here. Never
  copy a table or a role into this repo, and never give the tests a migrator URL: the job sets it on the migrate step alone.
- **The Qodana gate needs `QODANA_TOKEN` in this repo's `.env`** (see `env.example`). Without it `pre-commit` and `pre-push` block;
  `SKIP_QODANA=1` skips that gate only. Never read or print `.env`. `qodana.yaml` allows `AGPL-3.0-or-later` for
  `@thedoctorweb_agency/qpanel-common`, `@thedoctorweb_agency/qpanel-db-setup` and `@axiumine/koa-utils`, for those licences only.
- **A linked worktree needs no env file of its own** (parent ADR-029): when it has no `.env`, the hooks, `qodana.sh` and the tests
  read the one of this repo's main working tree (`.githooks/env-file.sh`, `test/support/borrowedEnv.mts`). Nothing is copied, and a
  file in the worktree wins. Running the service by hand is not covered: it reads only the files at and above the checkout.
- **`semgrep` is native here**, and the trivy gate needs a writable cache: if `~/.cache/trivy/db` is owned by root, run it with
  `TRIVY_CACHE_DIR` pointing elsewhere.

## TODO(common)

Marked `// TODO(common):` in the source; each is a candidate for a later qpanel-common release.

- **Claims in the refresh hash.** `resolveRefreshSession` asks for `readClaims(adminId)`, so this service reads the `admin` row on
  every refresh and needs PostgreSQL for it. If login stored the claims in the refresh hash, the service would need PostgreSQL for
  the audit write alone.
- **`withholdText`** (`src/observability.mts`) is copied in the four services; it belongs in qpanel-common's `observability/sentry`.
- **A live Keygrip reload.** The key set is read once, at boot, so a rotation reaches this service at its next restart.

## Version control

Parent rules apply: never commit on `main`, branch `git switch -c <type>/<slug>`, commit with `<type>(<scope>): <subject>` (AI commits
start with 🤖, no `Co-Authored-By` trailer), merge `--ff-only`, push `main` over HTTPS with `gh` as the credential helper, delete the
branch. Two spaces, no semicolons, single quotes, `printWidth` 129, `trailingComma` none; shell scripts and hooks stay tab-indented.
Everything is English. Node `^26.13.1`, Yarn 4.18.1.
