/** Startup: the workspace comes from the token (`GET /api-tokens/me`), seeds `me`, notes missing scopes. */

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { SlashClient } from "../src/client.js";
import { ConfigError, TOOL_GROUPS, type SlashConfig } from "../src/config.js";
import { GROUP_SCOPES, INSTRUCTIONS } from "../src/instructions.js";
import * as cli from "../src/main.js";
import { FakeSlash, ROUTE_SCOPES, jsonResponse, makeConfig, wsPath } from "./helpers.js";

const OTHER_WS = "00000000-0000-7000-8000-000000000099";
const USER = "00000000-0000-7000-8000-000000000042";
const ALL_SCOPES = [...new Set(Object.values(ROUTE_SCOPES).filter((s): s is string => Boolean(s) && s !== "any"))].sort();
const TOKEN_ME = "/api/api-tokens/me";

function tokenMe(fake: FakeSlash, workspace: string, scopes: string[] = ALL_SCOPES): void {
  fake.on("GET", TOKEN_ME, jsonResponse(200, { workspaceId: workspace, userId: USER, name: "나", label: "Codex", scopes }));
}

function stderr(t: TestContext): () => string {
  let text = "";
  t.mock.method(console, "error", (...a: unknown[]) => void (text += a.join(" ") + "\n"));
  return () => text;
}

const startup = (config: SlashConfig, fake: FakeSlash) => cli.startup(config, fake.fetch);

test("the workspace comes from the token", async () => {
  const fake = new FakeSlash();
  tokenMe(fake, OTHER_WS);
  const [resolved, instructions, owner] = await startup(makeConfig({ workspaceId: null }), fake);
  assert.equal(resolved.workspaceId, OTHER_WS);
  assert.equal(instructions, INSTRUCTIONS); // every scope held: no note
  assert.deepEqual(owner, { id: USER, name: "나" });
  assert.ok(fake.callsTo("GET", `/api/workspaces/${OTHER_WS}/documents/agent-instructions`).length);
  assert.ok("authorization" in fake.callsTo("GET", TOKEN_ME)[0].headers);
});

test("a configured workspace must match the token", async () => {
  const fake = new FakeSlash();
  tokenMe(fake, OTHER_WS);
  await assert.rejects(startup(makeConfig(), fake), /token belongs to workspace/);
});

test("older server without the route", async (t) => {
  const err = stderr(t);
  // The fake answers 404 for a route it does not serve, like a server before /api-tokens/me.
  const fake = new FakeSlash();
  const config = makeConfig();
  const [resolved, instructions, owner] = await startup(config, fake);
  assert.deepEqual([resolved.workspaceId, instructions, owner], [config.workspaceId, INSTRUCTIONS, null]);
  assert.equal(err(), "");
  await assert.rejects(startup(makeConfig({ workspaceId: null }), fake), /set SLASH_PRO_WORKSPACE_ID/);
});

for (const [status, message] of [
  [401, /invalid, expired/],
  [403, /membership is inactive/],
] as const) {
  test(`refused token fails startup: ${status}`, async () => {
    const fake = new FakeSlash();
    fake.on("GET", TOKEN_ME, jsonResponse(status, null, { raw: { message: "no" } }));
    await assert.rejects(startup(makeConfig(), fake), (e: unknown) => e instanceof ConfigError && message.test(e.message));
  });
}

test("a network failure needs a configured workspace", async (t) => {
  const err = stderr(t);
  const fake = new FakeSlash();
  fake.on("GET", TOKEN_ME, () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("down"), { name: "ConnectError" }) });
  });
  const config = makeConfig();
  assert.equal((await startup(config, fake))[0].workspaceId, config.workspaceId);
  assert.ok(err().includes("token info not read (ConnectError)"), err());
  await assert.rejects(startup(makeConfig({ workspaceId: null }), fake), /ConnectError/);
});

test("startup does not wait for a slow API", async (t) => {
  const err = stderr(t);
  const saved = { ...cli.startupLimits };
  const savedLoad = cli.deps.loadInstructions;
  t.after(() => {
    Object.assign(cli.startupLimits, saved);
    cli.deps.loadInstructions = savedLoad;
  });
  const fake = new FakeSlash();
  const config = makeConfig();
  tokenMe(fake, config.workspaceId!, ["tickets:read"]);
  cli.startupLimits.timeoutMs = 50;
  cli.deps.loadInstructions = () => new Promise((resolve) => setTimeout(() => resolve("late"), 3000));
  const [, instructions] = await startup(config, fake);
  assert.ok(instructions.startsWith(INSTRUCTIONS) && instructions.includes("lacks scopes")); // token part kept
  assert.ok(err().includes("starting without them"));

  const hang = () => new Promise<Response>(() => {});
  await assert.rejects(cli.startup(makeConfig({ workspaceId: null }), hang), /not read within/);
});

test("missing scopes are noted for registered groups", async () => {
  const fake = new FakeSlash();
  const config = makeConfig({ tools: new Set(["tickets", "prds"]) });
  tokenMe(fake, config.workspaceId!, ["tickets:read", "tickets:write"]);
  const note = (await startup(config, fake))[1].slice(INSTRUCTIONS.length);
  assert.equal(note, "\n\nThis token lacks scopes: document:read (prds); document:write (prds). Tools needing them return 403.");
  assert.deepEqual(new Set(Object.keys(GROUP_SCOPES)), new Set(TOOL_GROUPS));
  assert.deepEqual(new Set(Object.values(GROUP_SCOPES).flat()), new Set(ALL_SCOPES));
});

test("a seeded owner skips /assignees/me", async () => {
  const fake = new FakeSlash();
  const client = new SlashClient(makeConfig(), { fetch: fake.fetch, me: { id: USER, name: "나" } });
  assert.deepEqual(await client.resolveAssignee("me"), { id: USER, name: "나" });
  assert.deepEqual(fake.callsTo("GET", wsPath("/assignees/me")), []);
});
