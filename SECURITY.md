# Security policy

Report suspected vulnerabilities privately to the maintainers. Do not include
credentials, customer data, or exploitable details in a public issue.

## Dependency-audit exception

`GHSA-rgw5-rvv9-x895` is temporarily ignored by the production dependency
audit. The only installed path is Google Cloud Speech/Text-to-Speech →
`google-gax@5.0.7` → `rimraf` → `glob` → `minimatch` →
`brace-expansion@5.0.8`.

`google-gax@5.0.7` declares `rimraf` as a runtime dependency but does not import
it from its distributed JavaScript, so no application or user-controlled glob
is passed to the vulnerable expansion function. The advisory names
`brace-expansion@5.0.9` as fixed, but that version is not yet available from the
npm install endpoint. The newer Google clients currently depend on another
unpublished package (`google-auth-library@^11`) and cannot be installed either.

Remove the exception in `pnpm-workspace.yaml` as soon as either fixed chain is
fully available, then regenerate the lockfile and run `pnpm audit:prod`.
