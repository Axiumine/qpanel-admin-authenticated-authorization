# Security policy

qPanel stores the credentials of production systems, so a vulnerability in it matters. Reports are handled in private
until a fix is available.

## Reporting a vulnerability

Report privately: do not open a public issue, and do not describe the problem in a pull request.

Use GitHub private vulnerability reporting:
<https://github.com/Axiumine/qpanel-admin-authenticated-authorization/security/advisories/new> (also reachable from the repository's **Security** tab,
*Report a vulnerability*). Only the maintainers see the report until an advisory is published. It needs a GitHub account.

Please include the affected repository and commit, what an attacker gains, and the steps or the request that reproduce it.
Never include a real credential or somebody else's data: made-up values are enough.

## What to expect

| Stage | Target |
|---|---|
| acknowledgement of your report | 3 working days |
| first assessment, with a severity | 10 working days |
| fix or documented mitigation of a confirmed HIGH or CRITICAL issue | 30 days |
| coordinated public disclosure | after the fix, by agreement with you |

A confirmed finding is published as a GitHub security advisory once a fix is available, crediting you unless you ask
otherwise. If a report is declined, you are told why, and you are then free to disclose it yourself.

## Scope

This repository is one of the eight that make up [qPanel](https://github.com/Axiumine/qpanel). A finding that crosses repositories needs one report only: name the repositories you
believe are affected.

In scope: this repository's source, configuration, dependency tree, and build and release plumbing.

Out of scope: findings that require an attacker who already controls the machine qPanel runs on; scanner output with no
demonstrated effect on this code; an advisory of a third-party dependency that has no fixed version yet. qPanel is meant
to run on a private network only: a report that assumes it is exposed to the internet should say so.

## Supported versions

Only the latest state of `main` is supported, and the latest published release of the npm packages
(`qpanel-common`, `qpanel-db-setup`). There are no maintained release branches.

## Design

How qPanel protects secrets and sessions: <https://github.com/Axiumine/qpanel/blob/main/docs/security.md>.
