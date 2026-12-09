# Contributing

Thanks for helping! Issues and pull requests are welcome.

- Setup: Node.js 20+, `npm ci`. Build and type check: `npx tsc`. Tests: `npm test` (`node --test`, no network).
- Runtime dependencies are the official MCP SDK and `zod` (which the SDK needs) only; HTTP goes through Node's built-in `fetch`. Please don't add others.
- Keep the server thin: one tool per REST call. The API is the source of truth for permissions; the few client-side guards (own notes and evidence, checklist merge, no `canceled`) are a safety net for well-behaved agents, not a security boundary.
- Tool names, argument names, defaults and output text are a compatibility surface: agents' permission allowlists (`mcp__slash-pro__*`) and habits depend on them. `test/server.test.ts` compares `tools/list` with `test/fixtures/python_0.2.1_tools.json`; change both only on purpose.
- Tool descriptions are English and describe API semantics only; team process rules belong in the workspace rules page.
- Do not add tools for human-only actions (re-parenting, merges, outcome judgements, answering questions, cancelling, token management).
- Every path segment that comes from a tool argument goes through `pathSegment` (`src/client.ts`). User-written content returned to the model goes through `untrusted` (`src/render.ts`).
- Add a test with the fake API (`test/helpers.ts`) for every behaviour change. Use obviously fake ids (`00000000-0000-7000-8000-0000000000xx`), `example.com` addresses and placeholder names.
- Never commit tokens, real workspace ids or internal URLs. CI runs gitleaks.
- Security issues: see [SECURITY.md](https://github.com/sigcrew/slash-pro-mcp/blob/main/SECURITY.md). Please don't open a public issue for them.
