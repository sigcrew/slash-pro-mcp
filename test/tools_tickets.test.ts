/**
 * list_tickets / get_ticket / create_ticket / update_ticket / add_note / add_handoff / mark_deployed /
 * verification / relate_ticket / list_handoffs / update_handoff.
 *
 * Every ticket write must: resolve by key → send `If-Match` from that GET → retry once on 409 →
 * surface the server error text unchanged.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { SlashClient } from "../src/client.js";
import { toolLimits } from "../src/common.js";
import {
  AGENT,
  call,
  callError,
  callUntrusted,
  jsonResponse,
  lines,
  makeConfig,
  setup,
  textResponse,
  unfence,
  wsPath,
  type FakeRequest,
  type FakeSlash,
} from "./helpers.js";

type Row = Record<string, unknown>;
const PROJECTS = [
  { id: "p-demo", key: "ABC" },
  { id: "p-core", key: "CORE" },
];
const RUN_ID = "00000000-0000-7000-8000-000000000060";

const listed = (number: number, status: string, title: string, extra: Row = {}) => ({
  id: `t-${number}`,
  number,
  status,
  priority: "medium",
  title,
  is_blocked: false,
  ...extra,
});
const ticket = (number = 23, status = "todo", extra: Row = {}) => ({
  id: `t-${number}`,
  number,
  status,
  priority: "medium",
  title: "에코 MCP 서버",
  updated_at: "2026-09-18T00:00:00Z",
  ...extra,
});
const byKey = (fake: FakeSlash, key: string, data: Row, etag = '"v1"') => fake.on("GET", wsPath(`/tickets/by-key/${key}`), jsonResponse(200, data, { etag }));
const err = (message: string) => ({ raw: { message } });

// -- list / get ---------------------------------------------------------------------

test("list_tickets without a project uses workspace calls per status", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  const rows = [
    listed(1, "todo", "첫 번째", { projectId: "p-demo" }),
    listed(2, "done", "끝난 것", { projectId: "p-demo" }),
    listed(3, "in_progress", "진행 중", { projectId: "p-demo", is_blocked: true }),
    listed(7, "todo", "코어", { projectId: "p-core" }),
  ];
  fake.on("GET", wsPath("/tickets"), (r: FakeRequest) => {
    const wanted = r.url.searchParams.get("status");
    return jsonResponse(200, rows.filter((row) => wanted === null || row.status === wanted));
  });
  // no createdAt in the reply → merged server order (todo call, then in_progress call)
  assert.deepEqual(lines(await callUntrusted(client, "list_tickets")), [
    "- ABC-1 · todo · medium — 첫 번째",
    "- CORE-7 · todo · medium — 코어",
    "- ABC-3 · in_progress · medium ⛔ — 진행 중",
  ]);
  assert.deepEqual(fake.callsTo("GET", wsPath("/projects/.*/tickets")), []);
  assert.deepEqual(fake.callsTo("GET", wsPath("/tickets")).map((c) => c.query), [{ status: "todo" }, { status: "in_progress" }]);
  fake.calls.length = 0;
  assert.equal(lines(await callUntrusted(client, "list_tickets", { status: "all" })).length, 4);
  assert.deepEqual(fake.callsTo("GET", wsPath("/tickets")).map((c) => c.query), [{}]);
});

test("list_tickets orders by createdAt across projects", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on(
    "GET",
    wsPath("/tickets"),
    jsonResponse(200, [
      listed(9, "todo", "E9", { projectId: "p-demo", createdAt: "2026-10-01T00:00:00Z" }),
      listed(8, "todo", "E8", { projectId: "p-demo", createdAt: "2026-10-03T00:00:00Z" }),
      listed(5, "todo", "C5", { projectId: "p-core", createdAt: "2026-10-02T00:00:00Z" }),
      listed(4, "todo", "C4", { projectId: "p-core", createdAt: "2026-10-03T00:00:00Z" }),
    ]),
  );
  // E8 and C4 tie on createdAt → id desc ("t-8" > "t-4")
  assert.deepEqual(lines(await callUntrusted(client, "list_tickets")).map((l) => l.split(" · ")[0]), ["- ABC-8", "- CORE-4", "- CORE-5", "- ABC-9"]);
});

test("list_tickets sorts mixed offsets by time and labels unknown projects", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on(
    "GET",
    wsPath("/tickets"),
    jsonResponse(200, [
      listed(1, "todo", "older", { projectId: "p-demo", createdAt: "2026-10-01T09:00:00+09:00" }),
      listed(2, "todo", "newer", { projectId: "p-gone-123456", createdAt: "2026-10-01T00:30:00Z" }),
    ]),
  );
  assert.deepEqual(lines(await callUntrusted(client, "list_tickets", { status: "todo" })), [
    "- ?P-GONE-1-2 · todo · medium — newer",
    "- ABC-1 · todo · medium — older",
  ]);
});

test("list_tickets limit and footer", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/tickets"), jsonResponse(200, [1, 2, 3, 4, 5, 6, 7].map((n) => listed(n, "todo", `T${n}`, { projectId: "p-core" }))));
  const out = lines(await callUntrusted(client, "list_tickets", { limit: 3 }));
  assert.deepEqual(out.slice(0, 3), ["- CORE-1 · todo · medium — T1", "- CORE-2 · todo · medium — T2", "- CORE-3 · todo · medium — T3"]);
  assert.equal(out[3], "… 외 4개 — status/assignee/prd로 좁히거나 limit을 올리기 (최대 200)");
  assert.equal(lines(await callUntrusted(client, "list_tickets", { limit: 999 })).length, 7);
});

test("list_tickets assignee and blocked filters", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, [{ id: "u-hong", name: "홍길동" }]));
  fake.on("GET", wsPath("/tickets"), jsonResponse(200, []));
  await callUntrusted(client, "list_tickets", { assignee: "홍길동", blocked: true, status: "todo" });
  assert.deepEqual(fake.callsTo("GET", wsPath("/tickets")).at(-1)!.query, { status: "todo", assignee_id: "u-hong", is_blocked: "true" });
  fake.on("GET", wsPath("/assignees/me"), jsonResponse(200, { id: "u-me", name: "나" }));
  await callUntrusted(client, "list_tickets", { assignee: "me" });
  await callUntrusted(client, "list_tickets", { assignee: " 나 " });
  assert.equal(fake.callsTo("GET", wsPath("/tickets")).at(-1)!.query.assignee_id, "u-me");
  assert.equal(fake.callsTo("GET", wsPath("/assignees/me")).length, 1); // cached per process
});

test("list_tickets pushes a single status and canceled to the API", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/projects/p-demo/tickets"), jsonResponse(200, [listed(2, "done", "끝")]));
  assert.equal(await callUntrusted(client, "list_tickets", { project_key: "abc", status: "done" }), "- ABC-2 · done · medium — 끝");
  assert.deepEqual(fake.callsTo("GET", wsPath("/projects/.*/tickets")).map((c) => [c.path, c.query]), [[wsPath("/projects/p-demo/tickets"), { status: "done" }]]);
  fake.on("GET", wsPath("/projects/p-demo/tickets"), jsonResponse(200, [listed(3, "canceled", "안 함")]));
  assert.equal(await callUntrusted(client, "list_tickets", { project_key: "abc", status: "canceled" }), "- ABC-3 · canceled · medium — 안 함");
});

test("list_tickets all and empty; unknown project and status", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/tickets"), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_tickets", { status: "all" }), "(티켓 없음)");
  assert.match(await callError(client, "list_tickets", { project_key: "NOPE" }), /프로젝트 없음: NOPE/);
  assert.match(await callError(client, "list_tickets", { status: "bogus" }), /알 수 없는 status: bogus/);
});

test("list_tickets shows parent and sub progress", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS.slice(0, 1)));
  fake.on(
    "GET",
    wsPath("/projects/p-demo/tickets"),
    jsonResponse(200, [
      listed(9, "todo", "결제 개편", {
        subTickets: [
          { key: "ABC-3", status: "done" },
          { key: "ABC-4", status: "todo" },
          { key: "ABC-5", status: "canceled" },
        ],
      }),
      listed(3, "todo", "토스 연동", { parent: { id: "t-9", key: "ABC-9", title: "결제 개편" } }),
    ]),
  );
  const text = await callUntrusted(client, "list_tickets", { project_key: "abc", status: "todo" });
  assert.ok(text.includes("- ABC-9 · todo · medium — 결제 개편 · 서브 1/2"));
  assert.ok(text.includes("- ABC-3 · todo · medium — 토스 연동 ↳ ABC-9"));
});

test("get_ticket returns server markdown verbatim and passes errors", async (t) => {
  const { fake, client } = setup(t);
  const markdown = "# ABC-23 에코 MCP 서버\n\n- 상태: in_progress\n";
  fake.on("GET", wsPath("/tickets/by-key/ABC-23/context"), textResponse(200, markdown, { etag: '"v"' }));
  assert.equal(await callUntrusted(client, "get_ticket", { key: "abc-23" }), markdown);
  assert.deepEqual(fake.calls[0].query, { format: "markdown" });
  assert.ok(fake.calls[0].headers.authorization.startsWith("Bearer "));
  fake.on("GET", wsPath("/tickets/by-key/ABC-999/context"), jsonResponse(404, null, { raw: { message: "Ticket not found", errors: [{ field: "key", reason: "unknown" }] } }));
  const text = await callError(client, "get_ticket", { key: "ABC-999" });
  assert.ok(text.includes("HTTP 404: Ticket not found") && text.includes("key: unknown"));
});

// -- create_ticket ------------------------------------------------------------------

test("create_ticket returns the key and reads back", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(41, "backlog")));
  byKey(fake, "ABC-41", ticket(41, "backlog"));
  const text = await call(client, "create_ticket", { project_key: "abc", title: "에코 MCP 서버", description: "설명", priority: "high" });
  assert.equal(unfence(text, "ticket write"), "티켓 생성: ABC-41 · backlog · medium — 에코 MCP 서버");
  assert.deepEqual(fake.callsTo("POST", ".*").map((c) => c.body), [{ priority: "high", title: "에코 MCP 서버", description: "설명" }]);
  assert.deepEqual(fake.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  assert.equal(fake.calls.at(-1)!.path, wsPath("/tickets/by-key/ABC-41"));
});

test("create_ticket with status patches after create", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(42, "backlog")));
  byKey(fake, "ABC-42", ticket(42, "backlog"), '"c1"');
  fake.on("PATCH", wsPath("/tickets/t-42"), jsonResponse(200, ticket(42, "in_progress"), { etag: '"c2"' }));
  const text = await call(client, "create_ticket", { project_key: "ABC", title: "x", status: "in_progress" });
  assert.ok(unfence(text, "ticket write").startsWith("티켓 생성: ABC-42 · in_progress"));
  const [patch] = fake.callsTo("PATCH", ".*");
  assert.deepEqual(patch.body, { status: "in_progress" });
  assert.equal(patch.headers["if-match"], '"c1"');
});

test("create_ticket validation, unknown project, 422 and canceled", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", title: "x", priority: "asap" }), /알 수 없는 priority: asap/);
  assert.match(await callError(client, "create_ticket", { project_key: "NOPE", title: "x" }), /프로젝트 없음: NOPE/);
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", title: "x", model: "m" }), /model에는 to/);
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", title: "t", status: "canceled" }), /취소 사유는 웹 앱에서 선택/);
  assert.match(await callError(client, "create_ticket", { project_key: "abc" }), /title이나 follows가 필요함/);
  assert.deepEqual(fake.callsTo("POST", ".*"), []);
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(422, null, { raw: { message: "Unprocessable Entity", errors: [{ loc: ["body", "title"], msg: "String should have at most 500" }] } }));
  const text = await callError(client, "create_ticket", { project_key: "ABC", title: "x".repeat(501) });
  assert.ok(text.includes("HTTP 422: Unprocessable Entity") && text.includes("body.title: String should have at most 500"));
});

test("create_ticket keeps the new key when a follow-up step fails", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(45, "backlog")));
  byKey(fake, "ABC-45", ticket(45, "backlog"));
  fake.on("PATCH", wsPath("/tickets/t-45"), jsonResponse(422, null, err("prd_page_invalid")));
  const text = unfence(await call(client, "create_ticket", { project_key: "ABC", title: "x", prd_page_id: "prd-9" }), "ticket write");
  assert.equal(lines(text)[0], "티켓 생성: ABC-45 · backlog · medium — 에코 MCP 서버");
  assert.ok(text.includes("ABC-45 생성됨, 그러나 PRD 연결 실패:\nHTTP 422: prd_page_invalid"));
});

test("create_ticket follow-up failure lists skipped steps", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  byKey(fake, "ABC-1", ticket(1));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(46)));
  fake.on("POST", wsPath("/tickets/t-46/relations"), jsonResponse(409, null, err("relation_cycle")));
  const text = unfence(await call(client, "create_ticket", { project_key: "ABC", title: "x", follows: "ABC-1,ABC-2", status: "review" }), "ticket write");
  assert.ok(text.startsWith("티켓 생성: ABC-46"));
  assert.ok(text.includes("ABC-46 생성됨, 그러나 follows ABC-2 연결 실패:\nHTTP 409: relation_cycle"));
  assert.ok(text.endsWith("건너뜀: 티켓 다시 읽기, 상태 review로 변경"));
  const many = Array.from({ length: 21 }, (_, i) => `ABC-${i}`).join(",");
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", follows: many }), /최대 20개/);
});

test("a slow create_ticket follow-up still returns the key", async (t) => {
  const { fake, client } = setup(t);
  const saved = { ...toolLimits };
  Object.assign(toolLimits, { toolDeadlineMs: 500, followUpMarginMs: 300 });
  t.after(() => Object.assign(toolLimits, saved));
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(47)));
  const real = client.getTicketByKey.bind(client);
  client.getTicketByKey = async (key, options) => {
    if (key === "ABC-47") await new Promise((resolve) => setTimeout(resolve, 2000));
    return real(key, options);
  };
  const text = unfence(await call(client, "create_ticket", { project_key: "ABC", title: "x" }), "ticket write");
  assert.ok(text.startsWith("티켓 생성: ABC-47"));
  assert.ok(text.includes("그러나 티켓 다시 읽기 실패:\nTimeoutError"), text);
});

test("create_ticket sub-ticket resolves the parent; an unknown or invalid parent never creates a root ticket", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  byKey(fake, "ABC-10", ticket(10));
  const child = ticket(51, "todo", { parent: { id: "t-10", key: "ABC-10" } });
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, child));
  byKey(fake, "ABC-51", child);
  const text = await call(client, "create_ticket", { project_key: "abc", title: "하위 작업", parent: " abc-10 " });
  assert.ok(text.includes("ABC-51") && text.includes("↳ ABC-10"));
  const [post] = fake.callsTo("POST", ".*");
  assert.equal(post.body.parentId, "t-10");
  assert.ok(!("followsTicketId" in post.body));

  fake.on("GET", wsPath("/tickets/by-key/ABC-999"), jsonResponse(404, null, err("not_found")));
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", title: "하위 작업", parent: "ABC-999" }), /404/);
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(422, null, err("parent_is_sub")));
  assert.match(await callError(client, "create_ticket", { project_key: "ABC", title: "하위 작업", parent: "ABC-10" }), /parent_is_sub/);
  assert.equal(fake.callsTo("POST", ".*").length, 2);
});

test("create_ticket with follows: builder, explicit target, several origins, warnings", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  byKey(fake, "ABC-1", ticket(1, "review"));
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(41, "todo")));
  byKey(fake, "ABC-41", ticket(41, "todo"));
  assert.ok(unfence(await call(client, "create_ticket", { project_key: "abc", follows: "abc-1", request_builder: true }), "ticket write").startsWith("티켓 생성: ABC-41"));
  assert.deepEqual(fake.callsTo("POST", ".*").at(-1)!.body, { priority: "medium", followsTicketId: "t-1", requestBuilder: true });

  await call(client, "create_ticket", { project_key: "abc", follows: "abc-1", to: "Claude Code", model: "claude-opus-4-8" });
  const target = fake.callsTo("POST", ".*").at(-1)!.body;
  assert.deepEqual(target.requestTarget, { toAgent: "Claude Code", toModel: "claude-opus-4-8" });
  assert.ok(!("requestBuilder" in target));

  fake.on("POST", wsPath("/tickets/t-41/relations"), jsonResponse(201, { ...RELATION, from: { ...RELATION.from, key: "ABC-41" }, rejectedAvailable: 1 }));
  fake.calls.length = 0;
  const text = await call(client, "create_ticket", { project_key: "abc", title: "보완", follows: "abc-1, abc-9" });
  assert.ok(text.includes("✗ 항목 1개 복사 가능"));
  const [first, second] = fake.callsTo("POST", ".*");
  assert.equal(first.body.followsTicketId, "t-1");
  assert.deepEqual(second.body, { kind: "follows", targetKey: "ABC-9" });

  const warning = "지금 맡아 일하는 티켓(ABC-1)이 있어요. 보완이면 follows=ABC-1로 만들어야 해요.";
  fake.on("POST", wsPath("/projects/p-demo/tickets"), jsonResponse(201, ticket(41, "todo"), { headers: { "X-Echo-Warnings": encodeURIComponent(JSON.stringify([warning])) } }));
  assert.ok((await call(client, "create_ticket", { project_key: "abc", title: "새 일" })).includes(`경고: ${warning}`));
});

// -- update_ticket --------------------------------------------------------------------

test("update_ticket status uses If-Match; done allowed; canceled and unknown refused", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-23", ticket(), '"s1"');
  fake.on("PATCH", wsPath("/tickets/t-23"), jsonResponse(200, ticket(23, "review"), { etag: '"s2"' }));
  assert.equal(unfence(await call(client, "update_ticket", { key: "abc-23", status: "review" }), "ticket write"), "ABC-23 → review");
  const [patch] = fake.callsTo("PATCH", ".*");
  assert.equal(patch.headers["if-match"], '"s1"');
  assert.ok(!("x-requested-by" in patch.headers));
  assert.deepEqual(patch.body, { status: "review" });
  assert.equal(unfence(await call(client, "update_ticket", { key: "ABC-23", status: "done" }), "ticket write"), "ABC-23 → done");
  fake.calls.length = 0;
  assert.match(await callError(client, "update_ticket", { key: "ABC-23", status: "merged" }), /알 수 없는 status: merged/);
  for (const status of ["canceled", " CANCELED "]) assert.match(await callError(client, "update_ticket", { key: "ABC-23", status }), /취소 사유는 웹 앱에서 선택/);
  assert.deepEqual(fake.calls, []);
});

test("update_ticket retries once on 409 then fails", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-23", ticket(), '"s1"');
  fake.on("PATCH", wsPath("/tickets/t-23"), jsonResponse(409, null, { raw: { message: "version_conflict", current: ticket() }, etag: '"s9"' }));
  const text = await callError(client, "update_ticket", { key: "ABC-23", status: "review" });
  assert.ok(text.includes("ABC-23: 쓰는 동안 다른 곳에서 두 번 바뀜") && text.includes("version_conflict"));
  assert.deepEqual(fake.calls.map((c) => c.method), ["GET", "PATCH", "GET", "PATCH"]);
});

test("update_ticket sets assignee by name and due, clears, validates", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, [{ id: "u-hong", name: "홍길동" }, { id: "u-cs", name: "철수" }]));
  byKey(fake, "ABC-339", ticket(339), '"a1"');
  fake.on("PATCH", wsPath("/tickets/t-339"), jsonResponse(200, ticket(339), { etag: '"a2"' }));
  const text = await call(client, "update_ticket", { key: "abc-339", status: "review", assignee: "철수", due: "2026-10-31" });
  assert.equal(unfence(text, "ticket write"), "ABC-339 → review · 담당자 → 철수 · 마감일 → 2026-10-31");
  assert.deepEqual(fake.callsTo("PATCH", ".*")[0].body, { status: "review", assignee_id: "u-cs", due_date: "2026-10-31" });
  fake.calls.length = 0;
  assert.equal(unfence(await call(client, "update_ticket", { key: "ABC-339", due: "없음" }), "ticket write"), "ABC-339 마감일 → 없음");
  assert.deepEqual(fake.callsTo("PATCH", ".*").at(-1)!.body, { due_date: null });
  assert.equal(unfence(await call(client, "update_ticket", { key: "ABC-339", assignee: "none" }), "ticket write"), "ABC-339 담당자 → 없음");
  assert.deepEqual(fake.callsTo("PATCH", ".*").at(-1)!.body, { assignee_id: null });
  assert.deepEqual(fake.callsTo("GET", wsPath("/assignees")), []);
  fake.calls.length = 0;
  assert.match(await callError(client, "update_ticket", { key: "ABC-339" }), /status, assignee, due 중 하나가 필요함/);
  assert.match(await callError(client, "update_ticket", { key: "ABC-339", due: "10월 31일" }), /YYYY-MM-DD 형식이어야 함/);
  assert.deepEqual(fake.calls, []);
});

// -- notes, handoffs, deployed, verification -----------------------------------------------

test("add_note posts the body with If-Match and recovers from one 409", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-23", ticket(), '"n1"');
  fake.on("POST", wsPath("/tickets/t-23/notes"), jsonResponse(201, { id: "note-1" }, { etag: '"n2"' }));
  assert.equal(await call(client, "add_note", { key: "ABC-23", body: "커밋 abc123" }), "노트 추가: note-1 (ABC-23)");
  const [post] = fake.callsTo("POST", ".*");
  assert.deepEqual(post.body, { body: "커밋 abc123" });
  assert.equal(post.headers["if-match"], '"n1"');

  const etags = ['"n1"', '"n2"'];
  fake.on("GET", wsPath("/tickets/by-key/ABC-23"), () => jsonResponse(200, ticket(), { etag: etags.shift() }));
  fake.on("POST", wsPath("/tickets/t-23/notes"), (r: FakeRequest) =>
    r.headers.get("If-Match") === '"n1"' ? jsonResponse(409, null, { raw: { message: "version_conflict" }, etag: '"n2"' }) : jsonResponse(201, { id: "note-2" }, { etag: '"n3"' }),
  );
  fake.calls.length = 0;
  assert.equal(await call(client, "add_note", { key: "ABC-23", body: "x" }), "노트 추가: note-2 (ABC-23)");
  assert.deepEqual(fake.callsTo("POST", ".*").map((c) => c.headers["if-match"]), ['"n1"', '"n2"']);
});

test("add_note: empty body and missing ticket", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-999"), jsonResponse(404, null, err("Ticket not found")));
  assert.match(await callError(client, "add_note", { key: "ABC-23", body: "  " }), /body가 비어 있음/);
  assert.match(await callError(client, "add_note", { key: "ABC-999", body: "x" }), /HTTP 404: Ticket not found/);
});

test("add_handoff payload, defaults and validation", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-23", ticket(), '"h1"');
  fake.on("POST", wsPath("/tickets/t-23/notes"), jsonResponse(201, { id: "note-h" }, { etag: '"h2"' }));
  const text = await call(client, "add_handoff", {
    key: "ABC-23",
    goal: "MCP 서버 완성",
    to: "Codex",
    done: "읽기 도구 8개",
    remaining: ["쓰기 도구", " ", "문서"],
    acceptance: ["pytest 통과"],
    verification: "uv run pytest tests/slash_pro_mcp",
  });
  assert.equal(text, "인계 노트 추가: note-h (ABC-23)");
  const [post] = fake.callsTo("POST", ".*");
  assert.deepEqual(post.body, {
    kind: "handoff",
    handoff: {
      goal: "MCP 서버 완성",
      to_agent: "Codex",
      done: "읽기 도구 8개",
      remaining: ["쓰기 도구", "문서"],
      acceptance: ["pytest 통과"],
      verification: "uv run pytest tests/slash_pro_mcp",
    },
  });
  assert.equal(post.headers["if-match"], '"h1"');
  await call(client, "add_handoff", { key: "ABC-23", goal: "g" });
  assert.deepEqual(fake.callsTo("POST", ".*").at(-1)!.body.handoff, { goal: "g", to_agent: null, done: "", remaining: [], acceptance: [], verification: "" });
  assert.match(await callError(client, "add_handoff", { key: "ABC-23", goal: " " }), /goal이 비어 있음/);
});

test("add_handoff sends role, trigger, anchor and model", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-23"), jsonResponse(200, { id: "t-23" }, { etag: '"h1"' }));
  fake.on("POST", wsPath("/tickets/t-23/notes"), jsonResponse(201, { id: "note-h" }, { etag: '"h2"' }));
  await call(client, "add_handoff", {
    key: "ABC-23",
    goal: "검증 요청",
    to: "Codex",
    role: "verifier",
    trigger: "human",
    pr_urls: ["https://example.com/pull/1", " "],
    head_shas: ["abc1234"],
  });
  const body = fake.callsTo("POST", ".*")[0].body.handoff;
  assert.equal(body.requested_role, "verifier");
  assert.equal(body.trigger, "human");
  assert.deepEqual(body.anchor, { pr_urls: ["https://example.com/pull/1"], head_shas: ["abc1234"] });
  assert.match(await callError(client, "add_handoff", { key: "ABC-23", goal: "g", role: "boss" }), /알 수 없는 role: boss/);
  assert.match(await callError(client, "add_handoff", { key: "ABC-23", goal: "g", trigger: "cron" }), /알 수 없는 trigger: cron/);
  await call(client, "add_handoff", { key: "ABC-23", goal: "검증 요청", to: "Codex", model: " gpt-5 " });
  assert.equal(fake.callsTo("POST", ".*").at(-1)!.body.handoff.to_model, "gpt-5");
  await call(client, "add_handoff", { key: "ABC-23", goal: "g", to: "Codex" });
  assert.ok(!("to_model" in fake.callsTo("POST", ".*").at(-1)!.body.handoff));
  await call(client, "add_handoff", { key: "ABC-23", goal: "g", to: " " });
  assert.equal(fake.callsTo("POST", ".*").at(-1)!.body.handoff.to_agent, null);
});

test("mark_deployed is idempotent and skips missing tickets", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-1", ticket(1, "done", { notes: [] }), '"d1"');
  byKey(fake, "ABC-2", ticket(2, "done", { notes: [{ kind: "system", body: "0.9.0으로 배포됨" }, { kind: "manual", body: "x" }] }));
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(404, null, err("Ticket not found")));
  fake.on("POST", wsPath("/tickets/t-1/notes"), jsonResponse(201, { id: "sys-1" }));
  const text = await call(client, "mark_deployed", { version: "0.9.0", keys: ["abc-1", "ABC-2", "ABC-3"] });
  assert.deepEqual(lines(text), ["ABC-1: 기록함", "ABC-2: 이미 기록됨", "ABC-3: 없음 (건너뜀)"]);
  const [post] = fake.callsTo("POST", ".*");
  assert.deepEqual(post.body, { kind: "system", body: "0.9.0으로 배포됨" });
  assert.equal(post.headers["if-match"], '"d1"');
  assert.deepEqual(fake.callsTo("GET", wsPath("/tickets/by-key/ABC-1"))[0].query, { include: "notes" });
});

test("mark_deployed validation and other errors", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-1"), jsonResponse(500, null, err("boom")));
  assert.match(await callError(client, "mark_deployed", { version: " ", keys: ["ABC-1"] }), /version이 비어 있음/);
  assert.equal(await call(client, "mark_deployed", { version: "1.0.0", keys: [] }), "(티켓 없음)");
  assert.match(await callError(client, "mark_deployed", { version: "1.0.0", keys: Array.from({ length: 51 }, (_, i) => `ABC-${i}`) }), /최대 50개/);
  assert.match(await callError(client, "mark_deployed", { version: "1.0.0", keys: ["ABC-1"] }), /HTTP 500: boom/);
});

test("verification start is explicit and the report keeps the run", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-23", ticket(), '"fresh"');
  fake.on("POST", wsPath("/tickets/t-23/verification-runs"), jsonResponse(201, { id: "run-1", payload: { verification_basis: { answer_revision: 1, new_answer_question_ids: ["q-1"] } } }));
  const started = await callUntrusted(client, "start_verification", { key: "ABC-23", commits: ["repo@abc"] });
  assert.equal(started, '{"id": "run-1", "payload": {"verification_basis": {"answer_revision": 1, "new_answer_question_ids": ["q-1"]}}}');
  fake.on("POST", wsPath("/tickets/t-23/notes"), jsonResponse(201, { id: "note-1", payload: { basis_current_at_report: false } }));
  const report = { run_id: RUN_ID.toUpperCase(), commits: ["repo@abc"], stage: "review", verdict: "passed", answers_acknowledged: ["q-1"] };
  const response = await callUntrusted(client, "add_verification", { key: "ABC-23", report });
  assert.equal(JSON.parse(response).payload.basis_current_at_report, false);
  const posts = fake.callsTo("POST", ".*");
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].body, { kind: "verification", verification: { ...report, run_id: RUN_ID } });
  assert.equal(posts[1].headers["if-match"], '"fresh"');
});

test("add_verification schema rejects bad reports before any call", async (t) => {
  const { fake, client } = setup(t);
  for (const bad of [
    { verdict: "ok", stage: "review" },
    { verdict: "passed", stage: "review", tests: [{ command: "pytest", result: "green" }] },
    { verdict: "passed", stage: "review", issues_found: [{ text: "x", severity: "critical" }] },
    { verdict: "passed", stage: "review", extra: 1 },
  ]) {
    assert.match(await callError(client, "add_verification", { key: "ABC-23", report: bad }), /validation error/);
  }
  assert.deepEqual(fake.calls, []);
});

// -- relations ----------------------------------------------------------------------------

const RELATION = {
  id: "r-1",
  kind: "follows",
  source: "api",
  actorLabel: "Claude Code",
  createdAt: "2026-09-20T00:00:00Z",
  from: { key: "ABC-2", id: "t-2", title: "B", status: "todo" },
  to: { key: "ABC-1", id: "t-1", title: "A", status: "review" },
};

test("relate_ticket posts and renders; existing and reverse; errors", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-2", ticket(2, "todo"));
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(201, RELATION));
  assert.equal(await callUntrusted(client, "relate_ticket", { key: "abc-2", kind: "follows", target_key: "ABC-1" }), "관계 추가: ABC-2 follows ABC-1");
  assert.deepEqual(fake.callsTo("POST", ".*")[0].body, { kind: "follows", targetKey: "ABC-1", reverse: false });
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(200, { ...RELATION, kind: "blocks", from: RELATION.to, to: RELATION.from }));
  assert.equal(await callUntrusted(client, "relate_ticket", { key: "ABC-2", kind: "blocks", target_key: "ABC-1", reverse: true }), "이미 있음: ABC-1 blocks ABC-2");
  assert.deepEqual(fake.callsTo("POST", ".*").at(-1)!.body, { kind: "blocks", targetKey: "ABC-1", reverse: true });
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(409, null, { raw: { message: "relation_cycle", code: 409, path: ["t-1", "t-2"] } }));
  assert.match(await callError(client, "relate_ticket", { key: "ABC-2", kind: "blocks", target_key: "ABC-1" }), /relation_cycle/);
  assert.match(await callError(client, "relate_ticket", { key: "ABC-2", kind: "relates", target_key: "ABC-1" }), /kind/);
});

test("relate_ticket rejected rows and warnings", async (t) => {
  const { fake, client } = setup(t);
  byKey(fake, "ABC-2", ticket(2, "todo"));
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(201, { ...RELATION, rejectedAvailable: 2, rejectedTaken: 0, warnings: [] }));
  const text = await call(client, "relate_ticket", { key: "ABC-2", kind: "follows", target_key: "ABC-1" });
  assert.ok(text.includes("관계 추가: ABC-2 follows ABC-1") && text.includes("✗ 항목 2개 복사 가능") && text.includes("take_rejected=True"));
  assert.ok(!("takeRejected" in fake.callsTo("POST", ".*")[0].body));
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(201, { ...RELATION, rejectedAvailable: 0, rejectedTaken: 2, warnings: [] }));
  assert.ok((await call(client, "relate_ticket", { key: "ABC-2", kind: "follows", target_key: "ABC-1", take_rejected: true })).includes("ABC-1에서 ✗ 항목 2개 복사"));
  assert.equal(fake.callsTo("POST", ".*").at(-1)!.body.takeRejected, true);
  fake.on("POST", wsPath("/tickets/t-2/relations"), jsonResponse(201, { ...RELATION, kind: "blocks", warnings: ["ABC-1는 이미 review 상태예요. 이어받음(follows)으로 걸어 주세요."] }));
  assert.ok((await call(client, "relate_ticket", { key: "ABC-2", kind: "blocks", target_key: "ABC-1" })).includes("경고: ABC-1는 이미 review 상태예요"));
});

// -- handoff delivery ----------------------------------------------------------------------

const handoff = (extra: Row = {}) => ({
  id: "h-1",
  ticketId: "t-23",
  ticketKey: "ABC-23",
  ticketTitle: "검증 대상",
  toAgent: "Codex",
  requestedRole: "verifier",
  trigger: "human",
  anchor: { pr_urls: ["https://example.com/pull/1"], head_shas: [] },
  state: "open",
  claimedBy: null,
  leaseExpiresAt: null,
  createdAt: "2026-09-19T01:00:00+00:00",
  actorLabel: "Claude Code",
  summary: "검증 요청: PR #1",
  ...extra,
});

test("list_handoffs defaults to the own label", async (t) => {
  const { fake, client } = setup(t);
  fake.on(
    "GET",
    wsPath("/handoffs"),
    jsonResponse(200, [handoff({ id: "h-2", state: "claimed", claimedBy: "Codex", leaseExpiresAt: "2026-09-19T03:00:00+00:00", trigger: "agent", requestedRole: null }), handoff()]),
  );
  const text = await callUntrusted(client, "list_handoffs");
  assert.deepEqual(fake.calls[0].query, { to: AGENT, limit: "50" });
  assert.equal(
    text,
    "- ABC-23 · claimed · - · agent — 검증 요청: PR #1  (id h-2; Claude Code 2026-09-19T01:00:00+00:00; 맡음 Codex · lease 2026-09-19T03:00:00+00:00)\n" +
      "- ABC-23 · open · verifier · human — 검증 요청: PR #1  (id h-1; Claude Code 2026-09-19T01:00:00+00:00)",
  );
});

test("list_handoffs forwards to and state; no agent label omits to; shows model", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/handoffs"), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_handoffs", { to: "Codex", state: "completed, blocked" }), "(인계 없음)");
  assert.deepEqual(fake.calls.at(-1)!.query, { to: "Codex", limit: "50", state: "completed,blocked" });
  await callUntrusted(client, "list_handoffs", { to: "Codex", state: "all" });
  assert.equal(fake.calls.at(-1)!.query.state, "all");
  assert.match(await callError(client, "list_handoffs", { state: "bogus" }), /알 수 없는 state: bogus/);

  fake.on("GET", wsPath("/handoffs"), jsonResponse(200, [handoff({ blockedBy: [{ key: "ABC-9" }, { manual: true }], toModel: "gpt-5" })]));
  const api = new SlashClient(makeConfig({ agent: null }), { fetch: fake.fetch });
  const text = await callUntrusted(api, "list_handoffs");
  assert.deepEqual(fake.calls.at(-1)!.query, { limit: "50" }); // the server then lists every recipient
  assert.ok(text.endsWith("; 모델 gpt-5; 기다리는 중 ABC-9, 수동 (-))"), text);
});

test("update_handoff: claim, heartbeat, complete, block", async (t) => {
  const { fake, client } = setup(t);
  const claimed = handoff({ state: "claimed", claimedBy: "Codex", leaseExpiresAt: "2026-09-19T03:00:00+00:00" });
  fake.on("POST", wsPath("/handoffs/h-1/claim"), jsonResponse(200, claimed));
  fake.on("POST", wsPath("/handoffs/h-1/heartbeat"), jsonResponse(200, claimed));
  fake.on("POST", wsPath("/handoffs/h-1/complete"), jsonResponse(200, handoff({ state: "completed", claimedBy: "Codex" })));
  fake.on("POST", wsPath("/handoffs/h-1/block"), jsonResponse(200, handoff({ state: "blocked", claimedBy: "Codex", blockedReason: "토큰 없음" })));

  assert.equal(
    unfence(await call(client, "update_handoff", { handoff_id: " h-1 ", action: "claim" }), "handoff"),
    "claim: ABC-23 인계 h-1 → claimed · 맡음 Codex · lease 2026-09-19T03:00:00+00:00",
  );
  const post = fake.calls.at(-1)!;
  assert.deepEqual(post.body, { agent: null }); // the server records the token's label
  assert.ok(!("if-match" in post.headers) && !("x-requested-by" in post.headers));
  await call(client, "update_handoff", { handoff_id: "h-1", action: "heartbeat" });
  assert.deepEqual(fake.calls.at(-1)!.body, { agent: null });
  assert.equal(unfence(await call(client, "update_handoff", { handoff_id: "h-1", action: "complete", note_id: "note-9" }), "handoff"), "complete: ABC-23 인계 h-1 → completed · 맡음 Codex");
  assert.deepEqual(fake.calls.at(-1)!.body, { agent: null, note_id: "note-9" });
  await call(client, "update_handoff", { handoff_id: "h-1", action: "complete" });
  assert.deepEqual(fake.calls.at(-1)!.body, { agent: null, note_id: null });
  // clients that send every parameter: empty strings for unused ones are not errors
  await call(client, "update_handoff", { handoff_id: "h-1", action: "heartbeat", note_id: "", reason: "" });
  assert.deepEqual(fake.calls.at(-1)!.body, { agent: null });
  assert.equal(unfence(await call(client, "update_handoff", { handoff_id: "h-1", action: "block", reason: "토큰 없음" }), "handoff"), "block: ABC-23 인계 h-1 → blocked · 맡음 Codex");
  assert.deepEqual(fake.calls.at(-1)!.body, { agent: null, reason: "토큰 없음" });
  const count = fake.calls.length;
  for (const [args, message] of [
    [{ action: "block", reason: " " }, "reason이 비어 있음"],
    [{ action: "block" }, "reason이 비어 있음"],
    [{ action: "claim", note_id: "n" }, "note_id는 action=complete에서만"],
    [{ action: "complete", reason: "r" }, "reason은 action=block에서만"],
  ] as const) {
    assert.ok((await callError(client, "update_handoff", { handoff_id: "h-1", ...args })).includes(message));
  }
  assert.equal(fake.calls.length, count);
});

test("a taken claim surfaces the holder without retry", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", wsPath("/handoffs/h-1/claim"), jsonResponse(409, null, { raw: { message: "이미 맡은 인계입니다 (Codex)", code: 409, claimed_by: "Codex" } }));
  assert.ok((await callError(client, "update_handoff", { handoff_id: "h-1", action: "claim" })).includes("HTTP 409: 이미 맡은 인계입니다 (Codex)"));
  assert.equal(fake.calls.length, 1);
});
