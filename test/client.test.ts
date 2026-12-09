/** SlashClient: headers, error translation, ETag / If-Match with one 409 retry. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { NotFound, parseError, SlashApiError, SlashClient, VersionConflict } from "../src/client.js";
import { TOKEN, jsonResponse, makeConfig, setup, textResponse, wsPath, type FakeRequest } from "./helpers.js";

const TICKET = { id: "t-1", number: 3, status: "todo", updated_at: "2026-09-18T00:00:00Z" };

test("every request carries bearer and no requested-by by default", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, []));
  await client.listProjects();
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!("x-requested-by" in fake.calls[0].headers));
});

test("request unwraps data envelope and keeps etag", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, TICKET, { etag: '"v1"' }));
  const response = await client.getTicketByKey("abc-3");
  assert.deepEqual(response.data, TICKET);
  assert.equal(response.etag, '"v1"');
  assert.ok(fake.calls[0].path.endsWith("/tickets/by-key/ABC-3"));
});

test("markdown response is returned as text", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3/context"), textResponse(200, "# ABC-3 제목"));
  assert.equal(await client.getText("/tickets/by-key/ABC-3/context", { params: { format: "markdown" } }), "# ABC-3 제목");
  assert.deepEqual(fake.calls[0].query, { format: "markdown" });
});

test("workspace false hits the API root", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", "/api/meetings/m-1", jsonResponse(200, { id: "m-1" }));
  assert.deepEqual(await client.getData("/meetings/m-1", { workspace: false }), { id: "m-1" });
});

test("parse error carries message and errors verbatim", () => {
  const error = parseError(422, '{"message": "Unprocessable Entity", "errors": [{"loc": ["body", "title"], "msg": "too long"}]}');
  assert.equal(String(error), "HTTP 422: Unprocessable Entity\nbody.title: too long");
  assert.equal(String(parseError(403, '{"detail": "scope_required: tickets:write"}')), "HTTP 403: scope_required: tickets:write");
  assert.match(String(parseError(401, '{"detail": "Invalid token"}')), /만료/);
  assert.equal(String(parseError(502, "<html>bad gateway</html>")), "HTTP 502: <html>bad gateway</html>");
  const coded = parseError(409, JSON.stringify({ message: "many", code: "ambiguous_series", candidates: Array.from({ length: 12 }, (_, i) => `t${i}`) }));
  assert.equal(String(coded), "HTTP 409: many\ncode: ambiguous_series\n후보: " + Array.from({ length: 10 }, (_, i) => `t${i}`).join(", "));
  assert.equal(coded.code, "ambiguous_series");
  assert.ok(!String(parseError(500, JSON.stringify({ message: "x", code: 500 }))).includes("code:"));
  const conflict = parseError(409, '{"message": "version_conflict", "current": {}}', '"v2"');
  assert.ok(conflict instanceof VersionConflict);
  assert.equal(conflict.etag, '"v2"');
});

test("http error raises SlashApiError", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/NOPE-1"), jsonResponse(404, null, { raw: { message: "Ticket not found" } }));
  await assert.rejects(client.getTicketByKey("NOPE-1"), (e: unknown) => e instanceof SlashApiError && e.status === 404 && String(e) === "HTTP 404: Ticket not found");
});

test("resolve project is case-insensitive and 404s", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, [{ id: "p-1", key: "ABC" }]));
  assert.equal((await client.resolveProject("abc")).id, "p-1");
  await assert.rejects(client.resolveProject("CORE"), (e: unknown) => e instanceof NotFound && /CORE/.test(e.message));
});

test("ticket write sends If-Match from a fresh GET", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, TICKET, { etag: '"v1"' }));
  fake.on("PATCH", wsPath("/tickets/t-1"), jsonResponse(200, { ...TICKET, status: "review" }, { etag: '"v2"' }));
  const response = await client.ticketWrite("abc-3", "PATCH", "", { status: "review" });
  assert.equal(response.data.status, "review");
  const patch = fake.callsTo("PATCH", wsPath("/tickets/t-1"))[0];
  assert.equal(patch.headers["if-match"], '"v1"');
  assert.deepEqual(patch.body, { status: "review" });
  assert.deepEqual(fake.calls.map((c) => c.method), ["GET", "PATCH"]);
});

test("ticket write retries once after 409", async (t) => {
  const { fake, client } = setup(t);
  const etags = ['"v1"', '"v2"'];
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), () => jsonResponse(200, TICKET, { etag: etags.shift() }));
  fake.on("PATCH", wsPath("/tickets/t-1"), (r: FakeRequest) =>
    r.headers.get("If-Match") === '"v1"'
      ? jsonResponse(409, null, { raw: { message: "version_conflict" }, etag: '"v2"' })
      : jsonResponse(200, { ...TICKET, status: "done" }, { etag: '"v3"' }),
  );
  const response = await client.ticketWrite("ABC-3", "PATCH", "", { status: "done" });
  assert.equal(response.data.status, "done");
  assert.deepEqual(fake.calls.map((c) => c.method), ["GET", "PATCH", "GET", "PATCH"]);
  assert.deepEqual(fake.callsTo("PATCH", ".*").map((c) => c.headers["if-match"]), ['"v1"', '"v2"']);
});

test("ticket write gives up after a second 409", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, TICKET, { etag: '"v1"' }));
  fake.on("POST", wsPath("/tickets/t-1/notes"), jsonResponse(409, null, { raw: { message: "version_conflict" }, etag: '"v9"' }));
  await assert.rejects(
    client.ticketWrite("ABC-3", "POST", "/notes", { body: "x" }),
    (e: unknown) => e instanceof VersionConflict && /다른 곳에서 두 번 바뀜/.test(String(e)) && /version_conflict/.test(String(e)),
  );
  assert.equal(fake.callsTo("POST", ".*").length, 2);
});

test("explicit non-ASCII requested-by is sent as UTF-8", async (t) => {
  const { fake } = setup(t);
  const client = new SlashClient(makeConfig({ requestedBy: "팀장" }), { fetch: fake.fetch });
  fake.on("GET", wsPath("/projects"), jsonResponse(200, []));
  await client.listProjects();
  assert.equal(Buffer.from(fake.calls[0].headers["x-requested-by"], "latin1").toString("utf8"), "팀장");
});

test("explicit agent model is sent on every request", async (t) => {
  const { fake } = setup(t);
  const client = new SlashClient(makeConfig({ modelId: "gpt-6-astra" }), { fetch: fake.fetch });
  fake.on("GET", wsPath("/projects"), jsonResponse(200, []));
  await client.listProjects();
  assert.equal(fake.calls[0].headers["x-agent-model"], "gpt-6-astra");
});

test("business conflict does not refresh the etag and retry", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-23"), jsonResponse(200, { id: "t" }, { etag: '"v1"' }));
  fake.on("PATCH", wsPath("/tickets/t"), jsonResponse(409, null, { raw: { message: "answer_revalidation_required" } }));
  await assert.rejects(
    client.ticketWrite("ABC-23", "PATCH", "", { status: "review" }),
    (e: unknown) => e instanceof SlashApiError && !(e instanceof VersionConflict) && /answer_revalidation_required/.test(String(e)),
  );
  assert.equal(fake.calls.length, 2);
});
