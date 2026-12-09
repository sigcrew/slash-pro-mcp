/** document_tree / get_document / search_documents / write_document / create_document and AI doc updates. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { call, callError, callUntrusted, jsonResponse, lines, setup, textResponse, unfence, wsPath, type FakeRequest } from "./helpers.js";

const PROJECTS = [{ id: "p-demo", key: "ABC" }];
const CHILD = "00000000-0000-7000-8000-000000000031";
const PAGES = [
  { id: "root-a", parent_id: null, title: "결정", page_type: "decisions", sort_order: 1, plain_text: "ETag 낙관적 잠금을 쓴다\nMCP는 stdio", updated_at: "2026-09-18T01:00:00Z", meeting_id: null },
  { id: CHILD, parent_id: "root-a", title: "MCP 서버", page_type: "general", sort_order: 0, plain_text: "", updated_at: "2026-09-18T02:00:00Z", meeting_id: null },
  { id: "root-b", parent_id: null, title: "회의록", page_type: "minutes", sort_order: 0, plain_text: "회의에서 mcp 얘기", updated_at: "2026-09-18T03:00:00Z", meeting_id: "m-1" },
];

test("document_tree resolves the project and indents children", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/projects/p-demo/documents/tree"), jsonResponse(200, PAGES));
  assert.deepEqual(lines(await callUntrusted(client, "document_tree", { project_key: "abc" })), [
    "- 회의록 (minutes) `root-b`",
    "- 결정 (decisions) `root-a`",
    `  - MCP 서버 (general) \`${CHILD}\``,
  ]);
  assert.match(await callError(client, "document_tree", { project_key: "NOPE" }), /프로젝트 없음: NOPE/);
});

test("get_document renders plain text, an empty body and markdown", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/documents/pages/root-b"), jsonResponse(200, PAGES[2]));
  assert.equal(await callUntrusted(client, "get_document", { page_id: "root-b" }), "# 회의록\n\n- id: root-b · 유형: minutes · 회의: m-1 · 수정: 2026-09-18T03:00:00Z\n\n회의에서 mcp 얘기");
  fake.on("GET", wsPath(`/documents/pages/${CHILD}`), jsonResponse(200, PAGES[1]));
  assert.ok((await callUntrusted(client, "get_document", { page_id: CHILD })).endsWith("(본문 없음)"));
  fake.on("GET", wsPath("/documents/pages/p1"), textResponse(200, "## 전략\n\n- [ ] 할 일"));
  assert.equal(await callUntrusted(client, "get_document", { page_id: "p1", markdown: true }), "## 전략\n\n- [ ] 할 일");
  assert.deepEqual(fake.calls.at(-1)!.query, { format: "markdown" });
});

test("search_documents uses server ranking in order", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on(
    "GET",
    wsPath("/documents/search"),
    jsonResponse(200, {
      results: [
        { id: "child", title: "MCP 서버", pageType: "GENERAL", snippet: "" },
        { id: "root-a", title: "결정", pageType: "DECISION", snippet: "MCP는 stdio" },
      ],
      tookMs: 3,
    }),
  );
  assert.equal(await callUntrusted(client, "search_documents", { text: "mcp", project_key: "ABC" }), "- MCP 서버 `child` (GENERAL)\n- 결정 `root-a` (DECISION)\n  MCP는 stdio");
  assert.deepEqual(fake.callsTo("GET", wsPath("/documents/search")).map((c) => c.query), [{ q: "mcp", projectId: "p-demo" }]);
  fake.on("GET", wsPath("/documents/search"), jsonResponse(200, { results: [], tookMs: 1 }));
  assert.equal(await callUntrusted(client, "search_documents", { text: "없는말" }), "'없는말' 일치 없음");
  assert.deepEqual(fake.callsTo("GET", wsPath("/documents/search")).at(-1)!.query, { q: "없는말" });
});

test("search_documents within one page, no match, blank text", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/documents/pages/root-a"), jsonResponse(200, PAGES[0]));
  assert.equal(await callUntrusted(client, "search_documents", { text: "잠금", page_id: "root-a" }), "## 결정 `root-a`\n- L1: ETag 낙관적 잠금을 쓴다");
  assert.equal(await callUntrusted(client, "search_documents", { text: "없는말", page_id: "root-a" }), "'없는말' 일치 없음");
  assert.deepEqual(fake.callsTo("GET", wsPath("/projects")), []);
  assert.match(await callError(client, "search_documents", { text: "  ", page_id: "p" }), /text가 비어 있음/);
});

test("write_document appends markdown with source; replace; validation; errors", async (t) => {
  const { fake, client } = setup(t);
  fake.on("PUT", wsPath(`/documents/pages/${CHILD}/content`), jsonResponse(200, { ...PAGES[1], plain_text: "x" }));
  const text = await callUntrusted(client, "write_document", { page_id: CHILD, markdown: "## 결론\n- stdio", source: "ABC-23 구현" });
  assert.equal(text, `문서 append: MCP 서버 \`${CHILD}\``);
  const [put] = fake.callsTo("PUT", ".*");
  assert.deepEqual(put.body, { format: "markdown", content: "## 결론\n- stdio", mode: "append", source: "ABC-23 구현" });
  assert.ok(!("x-requested-by" in put.headers) && !("if-match" in put.headers));
  assert.equal(await callUntrusted(client, "write_document", { page_id: CHILD, markdown: "본문", mode: "replace" }), `문서 replace: MCP 서버 \`${CHILD}\``);
  assert.deepEqual(fake.calls.at(-1)!.body, { format: "markdown", content: "본문", mode: "replace" });
  assert.match(await callError(client, "write_document", { page_id: CHILD, markdown: "x", mode: "upsert" }), /알 수 없는 mode: upsert/);
  assert.match(await callError(client, "write_document", { page_id: CHILD, markdown: " " }), /markdown이 비어 있음/);
  fake.on("PUT", wsPath(`/documents/pages/${CHILD}/content`), jsonResponse(403, null, { raw: { detail: "scope_required: document:write" } }));
  assert.match(await callError(client, "write_document", { page_id: CHILD, markdown: "x" }), /HTTP 403: scope_required: document:write/);
});

test("create_document under a section root", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/documents/ensure-roots"), jsonResponse(200, null));
  fake.on(
    "GET",
    wsPath("/projects/p-demo/documents/tree"),
    jsonResponse(200, [
      { id: "r-prod", parentId: null, pageType: "product", title: "Product" },
      { id: "r-spec", parentId: null, pageType: "feature_spec", title: "Feature Specs" },
    ]),
  );
  fake.on("POST", wsPath("/projects/p-demo/documents/pages"), jsonResponse(201, { id: "pg-1", title: "스펙" }));
  const md = "## 표\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [ ] 할 일";
  const text = await call(client, "create_document", { project_key: "abc", section: "feature-specs", title: "스펙", markdown: md });
  assert.equal(unfence(text, "document write"), "문서 생성: 스펙 `pg-1` (feature-specs)");
  assert.deepEqual(fake.calls.at(-1)!.body, { title: "스펙", parentId: "r-spec", format: "markdown", content: md });
  assert.match(await callError(client, "create_document", { project_key: "abc", section: "nope", title: "x", markdown: "y" }), /section/);
});

const STRATEGY = "00000000-0000-7000-8000-000000000032";

test("create_document product uses the strategy page, appending once people wrote in it", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p-demo/documents/ensure-one-pager"), jsonResponse(200, { id: STRATEGY, title: "ABC 제품 전략" }));
  fake.on("PUT", wsPath(`/documents/pages/${STRATEGY}/content`), jsonResponse(200, { id: STRATEGY }));
  const text = await call(client, "create_document", { project_key: "ABC", section: "product", title: "무시됨", markdown: "## 가설" });
  assert.equal(unfence(text, "document write"), `제품 전략 페이지 작성: ABC 제품 전략 \`${STRATEGY}\``);
  assert.deepEqual(fake.calls.at(-1)!.body, { format: "markdown", content: "## 가설", mode: "replace" });

  const modes: string[] = [];
  fake.on("PUT", wsPath(`/documents/pages/${STRATEGY}/content`), (r: FakeRequest) => {
    modes.push(r.body.mode);
    return r.body.mode === "replace"
      ? jsonResponse(409, null, { raw: { message: "제품 전략 문서는 항목 추가로만", code: "not_empty" } })
      : jsonResponse(200, { id: STRATEGY });
  });
  assert.ok(unfence(await call(client, "create_document", { project_key: "ABC", section: "product", title: "x", markdown: "## 가설" }), "document write").startsWith("제품 전략 페이지 작성"));
  assert.deepEqual(modes, ["replace", "append"]);

  fake.on("PUT", wsPath(`/documents/pages/${STRATEGY}/content`), jsonResponse(409, null, { raw: { message: "busy", code: "document_busy" } }));
  const puts = fake.callsTo("PUT", ".*").length;
  assert.match(await callError(client, "create_document", { project_key: "ABC", section: "product", title: "x", markdown: "y" }), /code: document_busy/);
  assert.equal(fake.callsTo("PUT", ".*").length, puts + 1);
});

// -- doc updates ------------------------------------------------------------------------

const PAGE = "00000000-0000-7000-8000-000000000041";
const RULES = "00000000-0000-7000-8000-000000000020";
const UPD = "00000000-0000-7000-8000-000000000042";
const MEETING = "00000000-0000-7000-8000-000000000043";
const UPDATE = {
  id: UPD,
  pageId: PAGE,
  state: "proposed",
  op: "append",
  anchorHeading: "결정",
  newContent: [{ type: "paragraph", content: [{ type: "text", text: "stdio로 간다" }] }],
  meetingTitle: "스크럼",
};

test("doc updates: list and accept", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath(`/documents/pages/${PAGE}/doc-updates`), jsonResponse(200, [UPDATE]));
  assert.equal(unfence(await call(client, "list_doc_updates", { page_id: PAGE }), "doc updates"), `- [proposed] append @ 결정: stdio로 간다 (id ${UPD}, 페이지 ${PAGE}, 회의 스크럼)`);
  fake.on("POST", wsPath(`/documents/doc-updates/${UPD}/accept`), jsonResponse(200, { ...UPDATE, state: "accepted" }));
  assert.ok(unfence(await call(client, "resolve_doc_update", { update_id: UPD, page_id: PAGE, action: "accept" }), "doc update").startsWith("accept: - [accepted]"));
  assert.match(await callError(client, "list_doc_updates"), /하나만 지정/);
});

test("doc update writes are guarded", async (t) => {
  const { fake, client } = setup(t);
  fake.rules(RULES);
  for (const [tool, args] of [
    ["resolve_doc_update", { update_id: UPD, page_id: RULES, action: "accept" }],
    ["resolve_doc_update", { update_id: UPD, page_id: RULES.toUpperCase(), action: "revert" }],
    ["resolve_doc_update", { update_id: UPD, page_id: RULES, action: "reject" }],
    ["accept_all_doc_updates", { page_id: RULES }],
  ] as const) {
    assert.match(await callError(client, tool, args), /사람만 고칠 수 있음/);
  }
  assert.deepEqual(new Set(fake.calls.map((c) => c.method)), new Set(["GET"])); // only the rules lookups
  // an update id that is not on the named page is refused before any write
  fake.on("GET", wsPath(`/documents/pages/${PAGE}/doc-updates`), jsonResponse(200, []));
  assert.match(await callError(client, "resolve_doc_update", { update_id: UPD, page_id: PAGE, action: "revert" }), /최근 200개 업데이트에 없음/);
  assert.deepEqual(fake.callsTo("POST", ".*"), []);
  assert.match(await callError(client, "refresh_doc_update", { update_id: "../x" }), /잘못된 update_id/);
});

test("accept_all reports skipped rows", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", wsPath(`/documents/pages/${PAGE}/doc-updates/accept-all`), jsonResponse(200, null, { raw: { data: [UPDATE], skipped: [{ id: "u-9", code: "duplicate" }] } }));
  const text = unfence(await call(client, "accept_all_doc_updates", { page_id: PAGE }), "doc updates");
  assert.equal(lines(text)[0], "수락 1개, 건너뜀 1개");
  assert.equal(lines(text).at(-1), "- 건너뜀 u-9: duplicate");
});

test("doc updates: reject, revert, refresh and by meeting", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath(`/meetings/${MEETING}/doc-updates`), jsonResponse(200, [UPDATE]));
  assert.ok(unfence(await call(client, "list_doc_updates", { meeting_id: MEETING }), "doc updates").includes("[proposed]"));
  fake.on("GET", wsPath(`/documents/pages/${PAGE}/doc-updates`), jsonResponse(200, [UPDATE]));
  for (const action of ["revert", "refresh"]) fake.on("POST", wsPath(`/documents/doc-updates/${UPD}/${action}`), jsonResponse(200, UPDATE));
  fake.on("POST", wsPath(`/documents/doc-updates/${UPD}/reject`), jsonResponse(200, { ...UPDATE, state: "rejected" }));
  assert.ok(unfence(await call(client, "resolve_doc_update", { update_id: UPD, page_id: PAGE, action: "revert" }), "doc update").startsWith("revert:"));
  assert.ok((await call(client, "resolve_doc_update", { update_id: UPD, page_id: PAGE, action: "reject" })).includes("[rejected]"));
  assert.ok(unfence(await call(client, "refresh_doc_update", { update_id: UPD }), "doc update").startsWith("refresh:"));
});
