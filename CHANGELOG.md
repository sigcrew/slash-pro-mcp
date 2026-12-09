# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-09

### Changed
- The server is now a Node.js package: `npx -y @sigcrew/slash-pro-mcp@0.3.0` (and `… login`), Node.js 20 or newer.
  The Python package `slash-pro-mcp` on PyPI stays at 0.2.1 and is no longer maintained.
- Kept as they were: the token file `~/.config/slash-pro/token` and its `chmod 600` rule, every `SLASH_PRO_*`
  variable, the server name `slash-pro`, and every tool's name, description, arguments, defaults and annotations
  (`tools/list` is byte-identical to 0.2.1), so `mcp__slash-pro__*` permission rules keep working. Tool output text,
  `login` options and exit codes, `--help` and `--version` are unchanged.
- Migrating: re-register the server with the new command; see "Migrating from the Python package" in the README for
  each client. No new token is needed.
- Transport failures name the Node error (e.g. `ECONNREFUSED`) where 0.2.x named the Python class (`ConnectError`);
  a malformed tool argument reports a JSON Schema error instead of a pydantic one.
- No longer supported: abbreviated `login` options (`--lab` for `--label`; give the full name), `~user/…` in
  `SLASH_PRO_TOKEN_FILE` (`~/…` still works), and a hyphenless UUID in `add_verification`'s `report.run_id`
  (pass the id as `start_verification` returned it).
- Requests have one overall 60 s deadline (0.2.x also had 10 s connect / 30 s read timeouts). The server refuses to
  start when `NODE_TLS_REJECT_UNAUTHORIZED=0` turns off TLS checks. Node's `NODE_EXTRA_CA_CERTS` and
  `NODE_USE_ENV_PROXY` are honoured by Node itself (0.2.x ignored proxy and CA variables).
- Releases are published to npm with trusted publishing (OIDC) and provenance.

## [0.2.1] - 2026-11-17

### Fixed
- `login` now asks for `tickets:read` and `document:read` by default. A `tickets:write` token cannot read
  tickets, so tokens from 0.2.0's defaults got 403 on every ticket read. Re-run `login --force` to replace one.

## [0.2.0] - 2026-11-17

### Added
- `slash-pro-mcp login`: prints a link and a code, you approve in the browser, and the token is saved to
  `SLASH_PRO_TOKEN_FILE` (default `~/.config/slash-pro/token`, chmod 600; refuses to overwrite without
  `--force`). Options `--label`, `--scopes`, `--days`. Needs a SLASH server with `/device-codes`.

## [0.1.1] - 2026-11-17

### Changed
- `SLASH_PRO_WORKSPACE_ID` is optional. At startup the server reads the token's workspace, owner and
  scopes from `GET /api-tokens/me` (needs a SLASH server with that route; on an older server keep setting
  the variable). If the variable is set it must match the token's workspace, or the server stops with a
  clear message; an invalid, expired or revoked token (401) or an inactive membership (403) stops it too.
- `me`/`나`/`내` uses the token owner from that reply, without a `GET /assignees/me` call.
- The server instructions name the scopes the token lacks for the registered tool groups.

### Fixed
- `--help`: missing space on the `SLASH_PRO_TOOLS` line.

## [0.1.0] - 2026-11-10

### Changed
- Wiki is now called documents. Tools renamed: `wiki_tree` → `document_tree`, `get_wiki_page` → `get_document`,
  `search_wiki` → `search_documents`, `write_wiki_page` → `write_document`, `create_wiki_page` → `create_document`.
  The tools call the server's new `/documents/...` routes (needs a SLASH server with the document rename).
- Tool group `wiki` is now `documents`; token scopes are documented as `document:read` / `document:write`
  (tokens holding the old `wiki:*` scopes keep working).

- `search_documents` uses the server's ranked document search (`GET /documents/search`: title/body BM25,
  title match, recent use) instead of reading pages and matching client-side. `project_key` is optional
  (whole workspace without it); `page_id` still lists matching lines in one page.

### Added
- First public release: a stdio MCP server (`slash-pro-mcp`, server name `slash-pro`) with 50 tools:
  - tickets, verification, handoffs and readiness questions
  - meetings, documents, PRDs and projects
  - outcomes: `list_outcomes`, `get_outcome` (key or id), `create_outcome`, `update_outcome`, `add_outcome_evidence`, `add_ticket_to_outcome`, `remove_ticket_from_outcome`
  - ticket extras:
    - `replace_checklist`: agent rows only; people's rows and review results are preserved
    - `list_evidence`, `add_evidence`, and `delete_evidence` (this session's evidence only)
    - `update_note` / `delete_note` (only notes this agent wrote in the current session)
    - `delete_relation`
  - `search` (`person`: one member's tickets, docs, outcomes and meetings); `assignee`/`person` accept `me` (the token owner); `get_meeting(part=overview|minutes|summary)`; `list_meetings(upcoming=True)`
  - `update_ticket` (status, assignee, due date); `update_handoff(action=claim|heartbeat|complete|block)`
  - AI doc updates: `list_doc_updates`, `resolve_doc_update(action=accept|revert|reject)`, `accept_all_doc_updates`, `refresh_doc_update`; page-changing actions go through the workspace-rules-page guard
- `SLASH_PRO_TOOLS`: register only the named tool groups (e.g. `tickets,documents`); default all.
- Tool results and tool error messages are in Korean (identifiers, enum values, parameter names and ticket keys unchanged); tool descriptions stay in English.
- English tool descriptions limited to API semantics, MCP tool annotations (`readOnlyHint` / `destructiveHint` / `idempotentHint`), and `serverInfo.version` set to the package version.
- `add_verification` takes a typed report matching the server's schema (enums visible in the JSON schema).
- `create_ticket` / `create_prd` report the new key or id even when a follow-up step fails; `create_prd` fills the server's current skeleton headings.
- `canceled` cannot be set through MCP (it needs a reason, chosen in the web app); handoff claims and notes are recorded under the token's label; `list_handoffs` has no default recipient unless `SLASH_PRO_AGENT` is set and shows what blocks each handoff.
- API errors include the server's error `code` and up to 10 `candidates`.
- `list_tickets` covers one project or the whole workspace (one server-filtered call per status), with `assignee`, `blocked` and `limit` (default 50, max 200, "… 외 N개" footer), sorted newest-created first.
- `SLASH_PRO_*` configuration with `https://echo-api.slash.pro` as the default API URL.
- Security hardening:
  - HTTPS-only API URL (loopback HTTP allowed for development), UUID workspace id
  - `chmod 600` token files and token character validation
  - token redaction
  - no redirects, explicit timeouts and a 10 MB response cap
  - validated, percent-encoded path segments
  - the API host is limited to `echo-api.slash.pro` unless `SLASH_PRO_ALLOW_CUSTOM_API` names the exact host (dev/self-host; `=1` is refused); a custom host accepts only a literal `SLASH_PRO_TOKEN`, never a token file
  - tool results capped at 200,000 characters and API error text at 2,000 characters plus 20 field errors; server-returned ids, transport errors and server warnings never reach the agent unfenced or unredacted
  - proxy/CA environment variables ignored, compressed responses refused, a 60 s overall deadline per request
  - server-returned ids validated before use in paths
  - untrusted-content fencing (per-call random tag) for user-written content and server error messages
  - workspace rules (title and body) fenced behind a constant limiting preamble and read at startup within 3 s so the handshake is never held up; agent writes to the rules page refused by canonical UUID, looked up again before every guarded write and failing closed; `SLASH_PRO_WORKSPACE_RULES=0` keeps the body out but the page protected
  - loopback API hosts count as custom hosts (opt-in, literal token only)
  - write confirmations that include workspace text are fenced; a 120 s overall deadline per tool call; `https` only for outcome evidence URLs
  - client-side guards (own notes/evidence, checklist merge, no `canceled`) documented as a safety net, not a security boundary
