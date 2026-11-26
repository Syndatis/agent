# Security policy

## Reporting a vulnerability

Report a suspected vulnerability privately through GitHub's private
vulnerability reporting: open the repository's **Security** tab and choose
**Report a vulnerability**. Do not open a public issue for it, and do not
include credentials, personal data or a working exploit in any public place.

Say which package and version (or commit) you tested, how to reproduce the
problem, and what an attacker gains. The maintainers will answer in the
advisory thread.

## What the project assumes

The server is meant to run on the user's own machine and binds to `127.0.0.1`
unless `HOST` says otherwise. API routes require an API key or the launch
token, except `GET /api/health`, the sign-in route, the knowledge MCP bridge
(which takes a per-run bearer lease) and deliverable and artifact links (which
carry a signed token in the URL). Tool permission packs check tool calls, not
their effects on the system; they are not a sandbox. The README's "Security"
section lists the rest.

## Dependency-audit exception

`GHSA-vfj7-8cjw-p6xm`, an advisory against `braces`, is ignored by the
production dependency audit (`auditConfig.ignoreGhsas` in
`pnpm-workspace.yaml`). GitHub has withdrawn the advisory and no `braces`
release carries a fix, but the registry's audit data still reports it. The
installed path is `fast-glob` → `micromatch` → `braces@3.0.3`, reached through
`@syndatis-agent/harness` and through `shelljs` in `@syndatis-agent/core`.

Remove the entry once `pnpm audit:prod` stops listing the advisory.
