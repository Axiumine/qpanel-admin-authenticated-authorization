# qpanel-admin-authenticated-authorization

qPanel's refresh service (port 4142, Koa 3 + Apollo Server 5, POST only): one GraphQL mutation, `refresh`, that rotates the signed
refresh cookie and answers a new access token. No domain data, no login, no logout.

Workspace rules (git flow, secrets, gates, CI) are in `../../CLAUDE.md`; not repeated here.

## Always

- Rotation, grace window, reuse detection, rate limits and cap are qpanel-common's (`resolveRefreshSession`, `rotateSession`): never build a Redis key, issue a command or re-implement a check here; a missing behaviour is a qpanel-common release (docs/traps.md#refresh-and-sessions).
- The whole refresh runs inside the resolver, never in a Koa middleware: resolving a token claims it, so a middleware would claim it for a malformed document or a `ping`.
- Errors never say which check failed: a refused token is 498 for all four reasons, byte for byte; an unexpected failure is a generic 500. Add no reason, class name or message (docs/traps.md#errors-logging-and-error-reporting).
- Nothing that reveals a token goes to the log, Sentry or the audit row (`detail` is `{"adminId"}`).
- The `admin` table is read, never written, in the service and in the tests (`createReadClaims`, a `SELECT email`).
- Node runs the `.mts` files as they are, no build: imports end in `.mts`, `erasableSyntaxOnly` bans `enum`, namespaces and parameter properties (docs/traps.md#sources-wiring-and-typecheck).
- Integration tests connect only as `qpanel_dev` (Redis, under `qpanel_dev:test:<run id>:`) and `qpanel_test_app`; audit rows cannot be cleaned up (docs/traps.md#running-the-tests).

## Read before you

| You are about to | Read |
|---|---|
| change the operation, cookie, rotation, audit row | `README.md` |
| touch sessions, Redis keys, rate limits | qpanel-common `README.md` §Sessions; `docs/traps.md#refresh-and-sessions` |
| touch errors, logging, Sentry | `docs/traps.md#errors-logging-and-error-reporting` |
| write or run tests | `docs/traps.md#running-the-tests` |
| change a pool or `stryker.config.mjs` | `docs/traps.md#mutation-gate`; `README.md` "Mutation gate" |
| touch env loading or boot, run it by hand | `README.md` Environment, Run; `docs/traps.md#environment-and-boot` |
| change dependencies, CI, gates, licences | `docs/traps.md#dependencies-ci-and-gates`; `README.md` "Tests and gates"; `../../docs/ci-and-hooks.md` |
| release qpanel-common or qpanel-db-setup | `../../docs/packages-and-releases.md` |
| need environments, secret and auth rules, data model | `../../docs/environments.md`, `secrets-and-auth-rules.md`, `data-model.md` |
| ask why secrets and sessions are built this way | `../../docs/security.md`, `architecture.md` |
| meet a `TODO(common)` | `docs/traps.md#todocommon` |
