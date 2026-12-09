# Test fixtures

`route_scopes.json` is a **subset** of the SLASH server's API-token scope table
(`"METHOD /path/{param}"` → required token scope): only the routes this package's tools call.
The fake API in `test/helpers.ts` fails a test when a tool requests a route that is missing
here or has no scope. `"any"` marks a route any valid token may call, with no scope (`GET /api-tokens/me`; also `POST /device-codes` and `/device-codes/token`, which need no token at all).

Refresh it from the server's table whenever a tool starts calling a new route (add only that
route), and drop routes no tool calls anymore.

`python_0.2.1_tools.json` is the `tools/list` reply of the last Python release (0.2.1). `test/server.test.ts` checks
the Node server publishes exactly this list, so tool names, arguments and annotations stay compatible.
