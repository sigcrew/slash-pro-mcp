# Releasing

1. On a branch, bump the version:
   - `version` in `package.json` (the only source; `--version` and `serverInfo.version` read it), then `npm install --package-lock-only`
   - every `@sigcrew/slash-pro-mcp@x.y.z` pin in `README.md` and `README.ko.md` (`grep -rn "slash-pro-mcp@" README*`)
2. Move the `CHANGELOG.md` entries under a new `## [x.y.z] - YYYY-MM-DD` heading.
3. If a tool now calls a new server route (or stopped calling one), refresh
   `test/fixtures/route_scopes.json` from the server's API-token scope table: add only the routes
   the tools call, with their scope (see `test/fixtures/README.md`).
4. If a tool's name, description or arguments changed on purpose, update
   `test/fixtures/python_0.2.1_tools.json` (rename it to say it is the published tool list) and say so in the changelog:
   agents' permission allowlists match tool names.
5. Run `npm ci`, `npx tsc`, `npm test`, `npm pack --dry-run` (only `dist/`, `README*`, `CHANGELOG.md`, `LICENSE`, `package.json`).
6. Merge the PR into `main`, then tag the merge commit: `git tag vx.y.z && git push origin vx.y.z`.
   The tag must match the `package.json` version and point to a commit on `main` (the workflow checks both).
7. The `release.yml` workflow builds, tests, packs and waits on the `npm` environment: a maintainer approves it,
   and it publishes the tested tarball to npm with trusted publishing (OIDC) and provenance.
8. Check `npx -y @sigcrew/slash-pro-mcp@x.y.z --version` from a clean machine.

## First release only (0.3.0): bootstrap npm

1. Confirm the `@sigcrew` scope (npm organisation) exists and the maintainers publishing it have 2FA.
2. If npm does not let you register a trusted publisher for a package that does not exist yet, publish 0.3.0 once by
   hand from a clean checkout of the `v0.3.0` tag: `npm ci && npm test && npm publish --access public`.
   (Skip this if npm accepts a pending trusted publisher; then the tag workflow does the first publish.)
3. On the package's npm settings page, add the trusted publisher: GitHub Actions, repository `sigcrew/slash-pro-mcp`,
   workflow `release.yml`, environment `npm`.
4. In the same settings, require two-factor authentication and disallow tokens for publishing, so only the
   workflow can publish from then on. Revoke any token used for step 2.
