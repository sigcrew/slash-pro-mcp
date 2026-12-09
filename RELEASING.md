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
