/** Server metadata: tool list (byte-compatible with 0.2.1), annotations, serverInfo, groups, argument coercion, route contract. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { TOOL_GROUPS } from "../src/config.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { buildServer, GROUPS, VERSION } from "../src/server.js";
import { ROUTE_SCOPES, call, callError, connect, jsonResponse, routeTemplate, setup, wsPath } from "./helpers.js";

const DESTRUCTIVE = new Set([
  "delete_evidence",
  "delete_note",
  "delete_relation",
  "accept_all_doc_updates",
  "write_document",
  "replace_checklist",
  "resolve_doc_update",
  "update_outcome",
  "update_project",
  "update_note",
  "update_ticket",
  "remove_ticket_from_outcome",
  "assign_ticket_prd",
  "create_document",
  "create_ticket",
]);

const PYTHON_TOOLS = JSON.parse(readFileSync(new URL("../../test/fixtures/python_0.2.1_tools.json", import.meta.url), "utf8"));

test("tools/list is exactly what the Python 0.2.1 server published", async (t) => {
  // Names, descriptions, argument schemas and annotations, so `mcp__slash-pro__*` allowlists and
  // agent habits keep working. Compared as the raw wire message (the SDK client would re-order
  // keys): key order is part of what clients see and pay for.
  const { client } = setup(t);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(client).connect(serverSide);
  const replies = new Map<unknown, unknown>();
  clientSide.onmessage = (message) => void ("id" in message && replies.set(message.id, message));
  await clientSide.start();
  await clientSide.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  await clientSide.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await clientSide.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await new Promise((resolve) => setImmediate(resolve));
  await clientSide.close();
  const reply = replies.get(2) as { result: { tools: unknown[] } };
  assert.equal(JSON.stringify(reply.result.tools), JSON.stringify(PYTHON_TOOLS));
});

test("tools are annotated", async (t) => {
  const { client } = setup(t);
  const session = await connect(client);
  const { tools } = await session.listTools();
  await session.close();
  assert.equal(tools.length, 50);
  for (const tool of tools) {
    const hints = tool.annotations!;
    assert.equal(typeof hints.readOnlyHint, "boolean", tool.name);
    assert.equal(hints.openWorldHint, false, tool.name);
    if (!hints.readOnlyHint) assert.equal(hints.destructiveHint, DESTRUCTIVE.has(tool.name), tool.name);
  }
  const read = new Set(tools.filter((t) => t.annotations!.readOnlyHint).map((t) => t.name));
  for (const name of ["get_ticket", "list_tickets", "search", "find_transcript_excerpts"]) assert.ok(read.has(name));
  for (const name of ["add_note", "create_ticket", "update_handoff", "readiness_refresh"]) assert.ok(!read.has(name));
  assert.equal(tools.find((t) => t.name === "add_agenda_item")!.annotations!.idempotentHint, true);
  assert.ok(!JSON.stringify(tools).includes("$ref") && !JSON.stringify(tools).includes("$defs"));
});

test("tool groups filter registration", async (t) => {
  const { client } = setup(t);
  assert.deepEqual(new Set(Object.keys(GROUPS)), new Set(TOOL_GROUPS));
  const names = async (groups: Set<string>) => {
    const session = await connect(client, { groups });
    const { tools } = await session.listTools();
    await session.close();
    return tools.map((tool) => tool.name);
  };
  const tickets = await names(new Set(["tickets"]));
  assert.ok(tickets.includes("get_ticket") && !tickets.includes("list_meetings") && !tickets.includes("search"));
  // every tool belongs to exactly one group
  const counts = await Promise.all(Object.keys(GROUPS).map(async (g) => (await names(new Set([g]))).length));
  assert.ok(counts.every(Boolean));
  assert.equal(counts.reduce((a, b) => a + b, 0), 50);
});

test("serverInfo reports the server name and the package version", async (t) => {
  const { client } = setup(t);
  const session = await connect(client);
  const info = session.getServerVersion()!;
  await session.close();
  assert.equal(info.name, "slash-pro");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(info.version, pkg.version);
  assert.equal(VERSION, pkg.version);
});

test("unknown tools and bad arguments are tool errors", async (t) => {
  const { fake, client } = setup(t);
  assert.equal(await callError(client, "nope"), "Unknown tool: nope");
  assert.match(await callError(client, "add_note", { key: "ABC-1" }), /^Error executing tool add_note: validation error/);
  assert.match(await callError(client, "list_tickets", { limit: "many" }), /validation error/);
  assert.deepEqual(fake.calls, []);
});

test("arguments are coerced like the Python server did", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, [{ id: "p", key: "ABC" }]));
  fake.on("GET", wsPath("/tickets"), jsonResponse(200, []));
  await call(client, "list_tickets", { limit: "3", blocked: "true" });
  assert.equal(fake.callsTo("GET", wsPath("/tickets")).at(-1)!.query.is_blocked, "true");
  fake.on("GET", wsPath("/tickets/by-key/ABC-1"), jsonResponse(200, { id: "t-1" }));
  fake.on("POST", wsPath("/tickets/t-1/notes"), jsonResponse(201, { id: "n" }));
  // a list sent as JSON text (some clients do)
  await call(client, "add_handoff", { key: "ABC-1", goal: "g", remaining: '["a", " "]' });
  assert.deepEqual(fake.callsTo("POST", ".*").at(-1)!.body.handoff.remaining, ["a"]);
  // null for an optional argument, extra arguments ignored
  await call(client, "add_handoff", { key: "ABC-1", goal: "g", to: null, unknown: 1 });
});

test("the route contract fixture maps wire paths", () => {
  assert.equal(ROUTE_SCOPES["GET /workspaces/{workspace_id}/tickets/by-key/{key}"], "tickets:read");
  assert.equal(routeTemplate("GET", "/workspaces/w/meetings/search"), "GET /workspaces/{workspace_id}/meetings/search");
  assert.equal(routeTemplate("GET", "/workspaces/w/nope"), null);
});

// Every agent session pays the whole tools/list payload in context before its first call. Keep new
// descriptions terse; raise this only for calling-relevant text.
const TOOLS_LIST_BUDGET = 33_000; // ~32k at 0.1.0

test("the tools/list payload stays within budget", async (t) => {
  const { client } = setup(t);
  const session = await connect(client);
  const { tools } = await session.listTools();
  await session.close();
  const size = JSON.stringify(tools).length;
  assert.ok(size <= TOOLS_LIST_BUDGET, `tools/list is ${size} chars (budget ${TOOLS_LIST_BUDGET})`);
});
