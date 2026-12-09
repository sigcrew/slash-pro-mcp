/** PRDs, projects, readiness questions, outcomes, ticket extras (checklist / evidence / notes / relations) and search. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeChecklist } from "../src/tools/ticket_extras.js";
import { call, callError, callUntrusted, jsonResponse, lines, setup, textResponse, unfence, wsPath, type FakeRequest } from "./helpers.js";

// -- PRDs ----------------------------------------------------------------------------------

const PRD_ID = "00000000-0000-7000-8000-000000000033";
const prd = (extra: Record<string, unknown> = {}) => ({ pageId: PRD_ID, title: "온보딩 개선", ticketTotal: 3, ticketDone: 1, updatedAt: "2026-09-19T01:00:00+00:00", ...extra });
const DEMO = [{ id: "p-demo", key: "ABC" }];

test("list_prds and get_prd", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, DEMO));
  fake.on("GET", wsPath("/projects/p-demo/prds"), jsonResponse(200, [prd(), prd({ pageId: "00000000-0000-7000-8000-000000000034", title: "결제", ticketTotal: 0, ticketDone: 0 })]));
  assert.equal(await callUntrusted(client, "list_prds", { project_key: "abc" }), `- 온보딩 개선 · 1/3 (id ${PRD_ID})\n- 결제 · 0/0 (id 00000000-0000-7000-8000-000000000034)`);
  fake.on("GET", wsPath("/projects/p-demo/prds"), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_prds", { project_key: "ABC" }), "(PRD 없음)");
  assert.match(await callError(client, "list_prds", { project_key: "NOPE" }), /프로젝트 없음: NOPE/);
  fake.on("GET", wsPath(`/prds/${PRD_ID}`), textResponse(200, "# 온보딩 개선\n\n## 소속 티켓 (1/3)"));
  assert.equal(await callUntrusted(client, "get_prd", { prd_page_id: ` ${PRD_ID} ` }), "# 온보딩 개선\n\n## 소속 티켓 (1/3)");
  assert.deepEqual(fake.calls.at(-1)!.query, { format: "markdown" });
});

test("create_prd builds sections and assigns keys", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, DEMO));
  fake.on("POST", wsPath("/projects/p-demo/prds"), jsonResponse(201, prd({ ticketTotal: 0, ticketDone: 0 })));
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  fake.on("PATCH", wsPath("/tickets/t-3"), jsonResponse(200, { id: "t-3", prdPageId: PRD_ID }, { etag: '"v2"' }));
  const text = await call(client, "create_prd", {
    project_key: "ABC",
    title: "온보딩 개선",
    problem: "이탈 40%",
    scope: ["가입"],
    out_of_scope: ["결제", " "],
    verification: "가입 1분",
    ticket_keys: ["abc-3"],
  });
  assert.deepEqual(fake.callsTo("POST", ".*")[0].body, { title: "온보딩 개선", sections: { 문제: "이탈 40%", "투입 범위 · 식욕": "- 가입", "범위 밖": "- 결제", "결과 확인": "가입 1분" } });
  const [patch] = fake.callsTo("PATCH", ".*");
  assert.deepEqual(patch.body, { prd_page_id: PRD_ID });
  assert.equal(patch.headers["if-match"], '"v1"');
  assert.equal(unfence(text, "prd write"), `PRD 생성: 온보딩 개선 (id ${PRD_ID})\n연결: ABC-3`);
  assert.match(await callError(client, "create_prd", { project_key: "ABC", title: " " }), /title이 비어 있음/);
  assert.match(await callError(client, "create_prd", { project_key: "ABC", title: "t", ticket_keys: Array.from({ length: 21 }, (_, i) => `ABC-${i}`) }), /최대 20개/);
});

test("create_prd keeps the new id when attaching fails; markdown replaces the skeleton", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, DEMO));
  fake.on("POST", wsPath("/projects/p-demo/prds"), jsonResponse(201, prd()));
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  fake.on("PATCH", wsPath("/tickets/t-3"), jsonResponse(422, null, { raw: { message: "prd_page_invalid" } }));
  const text = unfence(await call(client, "create_prd", { project_key: "ABC", title: "t", ticket_keys: ["ABC-3"] }), "prd write");
  assert.ok(text.startsWith(`PRD 생성: 온보딩 개선 (id ${PRD_ID})\n`));
  assert.ok(text.includes("그러나 ABC-3 연결 실패:\nHTTP 422: prd_page_invalid"));

  fake.on("PUT", wsPath(`/documents/pages/${PRD_ID}/content`), jsonResponse(200, { id: PRD_ID }));
  const md = "## 문제\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [ ] 할 일";
  const written = await call(client, "create_prd", { project_key: "ABC", title: "온보딩 개선", markdown: md });
  assert.deepEqual(fake.calls.at(-1)!.body, { format: "markdown", content: md, mode: "replace" });
  assert.equal(unfence(written, "prd write"), `PRD 생성: 온보딩 개선 (id ${PRD_ID})`);
  assert.match(await callError(client, "create_prd", { project_key: "ABC", title: "x", problem: "y", markdown: md }), /함께 쓸 수 없음/);
});

test("assign_ticket_prd attaches and detaches; list_tickets forwards the prd filter", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  fake.on("PATCH", wsPath("/tickets/t-3"), jsonResponse(200, { id: "t-3", prd: { pageId: PRD_ID, title: "온보딩 개선" } }, { etag: '"v2"' }));
  assert.equal(await callUntrusted(client, "assign_ticket_prd", { key: "abc-3", prd_page_id: PRD_ID }), "ABC-3 → PRD 온보딩 개선");
  assert.deepEqual(fake.calls.at(-1)!.body, { prd_page_id: PRD_ID });
  fake.on("PATCH", wsPath("/tickets/t-3"), jsonResponse(200, { id: "t-3", prd: null }, { etag: '"v3"' }));
  assert.equal(await callUntrusted(client, "assign_ticket_prd", { key: "ABC-3" }), "ABC-3 → PRD 없음");
  assert.deepEqual(fake.calls.at(-1)!.body, { prd_page_id: null });
  fake.on("GET", wsPath("/projects"), jsonResponse(200, DEMO));
  fake.on("GET", wsPath("/projects/p-demo/tickets"), jsonResponse(200, []));
  await callUntrusted(client, "list_tickets", { project_key: "ABC", prd: PRD_ID });
  assert.equal(fake.calls.at(-1)!.query.prd_page_id, PRD_ID);
  await callUntrusted(client, "list_tickets", { project_key: "ABC", prd: "none" });
  assert.equal(fake.calls.at(-1)!.query.prd_page_id, "none");
});

// -- projects --------------------------------------------------------------------------------

test("create_project and update_project", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", wsPath("/projects"), jsonResponse(201, { id: "p-1", key: "DEMO", name: "Demo" }));
  assert.equal(unfence(await call(client, "create_project", { key: "demo", name: "Demo", description: "데모 앱" }), "project write"), "프로젝트 생성: DEMO — Demo `p-1`");
  assert.deepEqual(fake.calls.at(-1)!.body, { key: "DEMO", name: "Demo", description: "데모 앱" });
  for (const bad of [" ", "A", "1AB", "A-B", "A".repeat(21)]) assert.match(await callError(client, "create_project", { key: bad, name: "x" }), /형식이어야 함/);
  assert.match(await callError(client, "create_project", { key: "AB", name: " " }), /name이 비어 있음/);
  fake.on("POST", wsPath("/projects"), jsonResponse(403, null, { raw: { detail: "scope_required: projects:write" } }));
  assert.match(await callError(client, "create_project", { key: "XY", name: "x" }), /scope_required: projects:write/);

  fake.on("GET", wsPath("/projects"), jsonResponse(200, [{ id: "p-1", key: "DEMO" }]));
  fake.on("PATCH", wsPath("/projects/p-1"), jsonResponse(200, { key: "DEMO", name: "Demo 2" }));
  assert.equal(unfence(await call(client, "update_project", { key: "demo", name: "Demo 2" }), "project write"), "프로젝트 수정: DEMO — Demo 2");
  assert.deepEqual(fake.calls.at(-1)!.body, { name: "Demo 2" });
  assert.match(await callError(client, "update_project", { key: "DEMO" }), /name이나 description이 필요함/);
});

// -- readiness questions ----------------------------------------------------------------------

const q = (extra: Record<string, unknown> = {}) => ({
  id: "q-1",
  ticketId: "t-3",
  ticketKey: "ABC-3",
  ticketTitle: "가입 축소",
  rubricKey: "acceptance",
  rubricLabel: "완료 조건",
  question: "무엇을 보면 끝?",
  options: ["가입 1분", "이탈 30%"],
  state: "open",
  askedByLabel: "Claude Code",
  askedAt: "2026-09-19T01:00:00+00:00",
  handoffNoteId: null,
  ...extra,
});

test("ask_questions maps aliases and the handoff; surfaces the cap", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  fake.on("POST", wsPath("/tickets/t-3/questions"), jsonResponse(201, [q()]));
  const text = await callUntrusted(client, "ask_questions", { key: "abc-3", questions: [{ rubric_key: "완료조건", question: "무엇을 보면 끝?", options: ["가입 1분", "이탈 30%"] }], handoff_id: "h-1" });
  assert.deepEqual(fake.callsTo("POST", ".*")[0].body, {
    questions: [{ rubric_key: "acceptance", question: "무엇을 보면 끝?", options: ["가입 1분", "이탈 30%"], source_bullet: null }],
    handoff_note_id: "h-1",
  });
  assert.equal(text, "질문 1개 등록 (ABC-3) · 인계 h-1 → input_required\n- [open · 완료 조건] 무엇을 보면 끝? (선택: 가입 1분 / 이탈 30%) — q-1");
  assert.match(await callError(client, "ask_questions", { key: "ABC-3", questions: [{ rubric_key: "담당", question: "?" }] }), /알 수 없는 rubric_key: 담당/);
  assert.match(await callError(client, "ask_questions", { key: "ABC-3", questions: [] }), /questions는 1~4개/);
  fake.on("POST", wsPath("/tickets/t-3/questions"), jsonResponse(409, null, { raw: { message: "열린 질문이 이미 4개입니다", code: "questions_open", open: [q()] } }));
  assert.match(await callError(client, "ask_questions", { key: "ABC-3", questions: [{ rubric_key: "goal", question: "왜?" }] }), /HTTP 409: 열린 질문이 이미 4개입니다/);
});

test("list_questions by key and inbox", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  fake.on("GET", wsPath("/tickets/t-3/questions"), jsonResponse(200, [q()]));
  const text = await callUntrusted(client, "list_questions", { key: "ABC-3" });
  assert.deepEqual(fake.calls.at(-1)!.query, { state: "open" });
  assert.equal(text, "- [open · 완료 조건] ABC-3 무엇을 보면 끝? (선택: 가입 1분 / 이탈 30%) — Claude Code 2026-09-19T01:00:00+00:00 (id q-1) → /tickets?ticket=t-3");
  fake.on("GET", wsPath("/questions/inbox"), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_questions", { to: "me" }), "(질문 없음)");
  assert.deepEqual(fake.calls.at(-1)!.query, { to: "me" });
  assert.match(await callError(client, "list_questions", { state: "answered" }), /state는 key와 함께만 씀/);
  assert.match(await callError(client, "list_questions", { key: "ABC-3", to: "me" }), /key와 to 중 하나만/);
  const member = "00000000-0000-7000-8000-0000000000aa";
  await callUntrusted(client, "list_questions", { to: member.toUpperCase() });
  assert.deepEqual(fake.calls.at(-1)!.query, { to: member });
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, [{ id: member, name: "철수" }]));
  await callUntrusted(client, "list_questions", { to: "철수" });
  assert.deepEqual(fake.calls.at(-1)!.query, { to: member });
});

test("readiness_refresh posts the judge and renders skips", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/ABC-3"), jsonResponse(200, { id: "t-3" }, { etag: '"v1"' }));
  const judged = q({ rubricKey: "scope", rubricLabel: "범위", question: "구현자는 '결제는 제외'라고 가정할 것 같습니다. 맞나요?", options: ["결제는 제외", "결제 포함"] });
  fake.on("POST", wsPath("/tickets/t-3/readiness/judge"), jsonResponse(200, { judged: true, skipped: null, remaining: 1, judgedAt: "2026-09-20T01:00:00+00:00", questions: [judged] }));
  const text = await callUntrusted(client, "readiness_refresh", { key: "abc-3" });
  assert.equal(fake.callsTo("POST", ".*")[0].body, null);
  assert.equal(lines(text)[0], "남은 가정: 1 (ABC-3) · 판정함");
  assert.ok(text.includes("[open · 범위] 구현자는 '결제는 제외'라고 가정할 것 같습니다. 맞나요? (선택: 결제는 제외 / 결제 포함) — q-1"));
  fake.on("POST", wsPath("/tickets/t-3/readiness/judge"), jsonResponse(200, { judged: false, skipped: "open_questions", remaining: 2, judgedAt: null, questions: [q(), q({ id: "q-2" })] }));
  assert.equal(lines(await callUntrusted(client, "readiness_refresh", { key: "ABC-3" }))[0], "남은 가정: 2 (ABC-3) · 열린 질문이 있음: 사람의 답을 기다리기");
  fake.on("POST", wsPath("/tickets/t-3/readiness/judge"), jsonResponse(409, null, { raw: { code: "judge_limit", message: "오늘 판정 3회를 다 썼습니다" } }));
  assert.match(await callError(client, "readiness_refresh", { key: "ABC-3" }), /judge_limit/);
});

// -- outcomes ---------------------------------------------------------------------------------

const PROJECTS = [{ id: "p", key: "CORE" }];
const OID = "00000000-0000-7000-8000-000000000040";
const MEETING = "00000000-0000-7000-8000-000000000043";
const OUTCOME = {
  id: OID,
  key: "CORE-45",
  title: "신규 사용자가 첫날 회의를 녹음한다",
  stage: "executing",
  revision: 3,
  resultStatus: null,
  ownerName: "홍길동",
  description: "설명",
  tickets: [{ key: "CORE-12", status: "todo", title: "온보딩" }],
  evidence: [{ body: "주간 활성 +5%", url: "https://example.com/m" }],
  judgements: [],
};
const TICKET = { id: "t-12", number: 12, status: "todo", outcomeId: null };

test("list and get an outcome by key", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("GET", wsPath("/projects/p/outcomes"), jsonResponse(200, [OUTCOME]));
  assert.equal(unfence(await call(client, "list_outcomes", { project_key: "core" }), "outcome list"), `- CORE-45 · 실행 중 — 신규 사용자가 첫날 회의를 녹음한다 (티켓 1, id ${OID})`);
  fake.on("GET", wsPath("/keys/CORE-45"), jsonResponse(200, { kind: "outcome", id: OID }));
  fake.on("GET", wsPath(`/outcomes/${OID}`), jsonResponse(200, OUTCOME));
  assert.equal(
    unfence(await call(client, "get_outcome", { outcome: "core-45" }), "outcome"),
    [
      "# CORE-45 신규 사용자가 첫날 회의를 녹음한다",
      "",
      `- id: ${OID} · revision 3`,
      "- 상태: 실행 중 · 결과: -",
      "- 책임자: 홍길동",
      "- 일정: ? → ? · 검토 -",
      "",
      "## 설명",
      "설명",
      "",
      "## 소속 티켓 (1)",
      "  - CORE-12 · todo — 온보딩",
      "",
      "## 근거 (1)",
      "  - 주간 활성 +5% <https://example.com/m>",
    ].join("\n"),
  );
  fake.on("GET", wsPath("/keys/CORE-12"), jsonResponse(200, { kind: "ticket", id: "t-12" }));
  assert.match(await callError(client, "get_outcome", { outcome: "CORE-12" }), /CORE-12: 아웃컴 키가 아님/);
  assert.match(await callError(client, "get_outcome", { outcome: "../x" }), /잘못된 outcome key/);
});

test("create and update an outcome send the revision", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on("POST", wsPath("/projects/p/outcomes"), jsonResponse(201, OUTCOME));
  assert.equal(unfence(await call(client, "create_outcome", { project_key: "CORE", title: " 변화 ", target_date: "2026-12-01" }), "outcome"), `아웃컴 생성: CORE-45 — 신규 사용자가 첫날 회의를 녹음한다 (id ${OID})`);
  assert.deepEqual(fake.calls.at(-1)!.body, { title: "변화", stage: "draft", targetDate: "2026-12-01" });
  assert.match(await callError(client, "create_outcome", { project_key: "CORE", title: "x", stage: "closed" }), /stage/);
  fake.on("GET", wsPath(`/outcomes/${OID}`), jsonResponse(200, OUTCOME));
  fake.on("PATCH", wsPath(`/outcomes/${OID}`), jsonResponse(200, { ...OUTCOME, revision: 4 }));
  assert.ok(unfence(await call(client, "update_outcome", { outcome: OID, scope: "온보딩만" }), "outcome").endsWith("(revision 4)"));
  assert.deepEqual(fake.calls.at(-1)!.body, { expectedRevision: 3, scope: "온보딩만" });
  assert.match(await callError(client, "update_outcome", { outcome: OID }), /하나 이상 지정/);
});

test("outcome evidence and membership", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", wsPath(`/outcomes/${OID}/evidence`), jsonResponse(200, OUTCOME));
  assert.equal(unfence(await call(client, "add_outcome_evidence", { outcome: OID, body: "관찰", meeting_id: MEETING }), "outcome"), "근거 추가: CORE-45 (근거 1개)");
  assert.deepEqual(fake.calls.at(-1)!.body, { body: "관찰", sourceMeetingId: MEETING });
  for (const bad of ["http://example.com/x", "javascript:alert(1)", "https://"]) {
    assert.match(await callError(client, "add_outcome_evidence", { outcome: OID, body: "b", url: bad }), /https:\/\//);
  }
  fake.on("GET", wsPath(`/outcomes/${OID}`), jsonResponse(200, OUTCOME));
  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, { ...TICKET, outcomeId: "o-old" }));
  fake.on("PUT", wsPath(`/outcomes/${OID}/tickets/t-12`), jsonResponse(200, { id: OID, revision: 4, move: null }));
  assert.equal(unfence(await call(client, "add_ticket_to_outcome", { outcome: OID, ticket_key: "core-12" }), "outcome"), "CORE-12: 아웃컴 CORE-45에 넣음 (revision 4)");
  assert.deepEqual(fake.calls.at(-1)!.body, { expectedRevision: 3 });
  fake.on("PUT", wsPath(`/outcomes/${OID}/tickets/t-12`), jsonResponse(200, { id: OID, revision: 4, move: { ticketId: "t-12", fromOutcomeId: "o-old" } }));
  const moved = unfence(await call(client, "add_ticket_to_outcome", { outcome: OID, ticket_key: "CORE-12", move: true }), "outcome");
  assert.deepEqual(fake.calls.at(-1)!.body, { expectedRevision: 3, expectedCurrentOutcomeId: "o-old" });
  assert.equal(moved, "CORE-12: 아웃컴 CORE-45에 넣음 (o-old에서 이동) (revision 4)");
  fake.on("DELETE", wsPath(`/outcomes/${OID}/tickets/t-12`), jsonResponse(200, { id: OID, revision: 5 }));
  assert.equal(unfence(await call(client, "remove_ticket_from_outcome", { outcome: OID, ticket_key: "CORE-12" }), "outcome"), "CORE-12: 아웃컴 CORE-45에서 뺌 (revision 5)");
  assert.deepEqual(fake.calls.at(-1)!.body, { expectedRevision: 3 });
});

// -- checklist ----------------------------------------------------------------------------------

const STORED = [
  { id: "h1", text: "사람 확인", owner: "human", done: false },
  { id: "a1", text: "테스트", owner: "agent", done: true, result: "ok" },
  { id: "a2", text: "문서", owner: "agent", done: false },
  { id: "u1", text: "주인 없음", done: false },
];

test("merge keeps people's rows and review results", () => {
  const merged = mergeChecklist(STORED, [{ id: "a1", text: "테스트", done: true }, { text: "새 항목", done: "yes" }]);
  assert.deepEqual(merged.slice(0, 2).map((r) => r.id), ["h1", "a1"]);
  assert.deepEqual(merged[1], { id: "a1", text: "테스트", done: true, owner: "agent", result: "ok" });
  assert.equal(merged[2].done, false); // only a real true counts
  assert.equal(merged[2].text, "새 항목");
  assert.equal(merged[2].owner, "agent");
  assert.equal(merged[3].id, "u1"); // unowned row kept
  assert.equal(merged.length, 4); // a2 dropped (agent row without a review result)
});

test("merge refuses touching people's rows or dropping judged rows; errors are sanitised", () => {
  assert.throws(() => mergeChecklist(STORED, [{ id: "h1", text: "덮어쓰기" }, { id: "a1", text: "x" }]), /에이전트 항목이 아니라/);
  assert.throws(() => mergeChecklist(STORED, [{ text: "a1 없음" }]), /리뷰 판정이 있어 사람만/);
  assert.throws(() => mergeChecklist(STORED, [{ id: "a1", text: "테스트 통과" }]), /text를 바꿀 수 없음/);
  assert.throws(() => mergeChecklist([{ text: "id 없음", owner: "agent" }], [{ text: "x" }]), /웹 앱/);
  const weird = "\x1b[31m" + "x".repeat(100);
  assert.throws(
    () => mergeChecklist([{ id: weird, text: "사람", owner: "human" }], [{ id: weird, text: "y" }]),
    (e: Error) => !e.message.includes("\x1b") && !e.message.includes("x".repeat(9)),
  );
});

test("replace_checklist rebuilds on the ETag retry", async (t) => {
  const { fake, client } = setup(t);
  const reads = [
    jsonResponse(200, { ...TICKET, checklist: STORED.slice(0, 3) }, { etag: '"v1"' }),
    jsonResponse(200, { ...TICKET, checklist: [...STORED.slice(0, 3), { id: "h2", text: "새 사람 항목", owner: "human" }] }, { etag: '"v2"' }),
  ];
  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), () => reads.shift()!);
  fake.on("PATCH", wsPath("/tickets/t-12/checklist"), (r: FakeRequest) =>
    r.headers.get("If-Match") === '"v1"'
      ? jsonResponse(409, null, { raw: { message: "version_conflict" } })
      : jsonResponse(200, { ...TICKET, checklist: [{ id: "x", text: "t", done: false, owner: "agent" }] }),
  );
  const text = unfence(await call(client, "replace_checklist", { key: "CORE-12", items: [{ id: "a1", text: "테스트" }] }), "checklist");
  assert.equal(text, "CORE-12 체크리스트: 1개\n- [ ] t (agent, id x)");
  assert.deepEqual(fake.callsTo("PATCH", ".*").at(-1)!.body.items.map((r: { id: string }) => r.id), ["h1", "a1", "h2"]); // the second read's people row survives
});

// -- evidence, notes, relations ---------------------------------------------------------------------

test("ticket evidence round trip; delete is limited to this session", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, TICKET));
  assert.match(await callError(client, "delete_evidence", { key: "CORE-12", evidence_id: "e9" }), /이번 세션에 추가한 근거만/);
  assert.equal(fake.calls.length, 0);
  fake.on("GET", wsPath("/tickets/t-12/evidence"), jsonResponse(200, [{ id: "e1", meetingTitle: "스크럼", startMs: 60000, endMs: 65000, excerpt: "원문", source: "user" }]));
  assert.equal(unfence(await call(client, "list_evidence", { key: "CORE-12" }), "evidence"), "- 스크럼 [01:00–01:05] 원문 (user, id e1)");
  fake.on("POST", wsPath("/tickets/t-12/evidence"), jsonResponse(201, { id: "e2" }));
  assert.equal(await call(client, "add_evidence", { key: "CORE-12", meeting_id: MEETING, excerpt: " 원문 ", start_ms: 60000 }), "근거 추가: e2 (CORE-12)");
  assert.deepEqual(fake.calls.at(-1)!.body, { meeting_id: MEETING, excerpt: "원문", start_ms: 60000 });
  fake.on("DELETE", wsPath("/tickets/t-12/evidence/e2"), new Response(null, { status: 204 }));
  assert.equal(await call(client, "delete_evidence", { key: "CORE-12", evidence_id: "e2" }), "근거 삭제: e2 (CORE-12)");
  assert.match(await callError(client, "delete_evidence", { key: "CORE-12", evidence_id: "../x" }), /잘못된 evidence_id/);
});

const NOTE = "00000000-0000-7000-8000-000000000050";
const OWN_ONLY = "이 에이전트가 이번 세션에 쓴 노트만 고치거나 지울 수 있음: 다른 노트는 웹 앱에서";

test("notes written in this session can be edited and deleted, others cannot", async (t) => {
  const { fake, client } = setup(t);
  for (const [tool, extra] of [
    ["update_note", { body: "x" }],
    ["delete_note", {}],
  ] as const) {
    assert.ok((await callError(client, tool, { key: "CORE-12", note_id: NOTE, ...extra })).includes(OWN_ONLY));
  }
  assert.match(await callError(client, "delete_note", { key: "CORE-12", note_id: "../x" }), /잘못된 note_id/);
  assert.equal(fake.calls.length, 0); // refused before any request

  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, TICKET, { etag: '"v1"' }));
  fake.on("POST", wsPath("/tickets/t-12/notes"), jsonResponse(201, { id: NOTE.toUpperCase() }));
  await call(client, "add_note", { key: "CORE-12", body: "원래" });
  fake.on("PATCH", wsPath(`/tickets/t-12/notes/${NOTE}`), jsonResponse(200, { id: NOTE }));
  // a hyphen-less spelling of our own id is normalised to the canonical id (and path)
  assert.equal(await call(client, "update_note", { key: "CORE-12", note_id: NOTE.replaceAll("-", ""), body: "고침" }), `노트 수정: ${NOTE} (CORE-12)`);
  assert.equal(fake.calls.at(-1)!.headers["if-match"], '"v1"');
  assert.deepEqual(fake.calls.at(-1)!.body, { body: "고침" });
  fake.on("DELETE", wsPath(`/tickets/t-12/notes/${NOTE}`), new Response(null, { status: 204 }));
  assert.equal(await call(client, "delete_note", { key: "CORE-12", note_id: `urn:uuid:${NOTE}` }), `노트 삭제: ${NOTE} (CORE-12)`);
  assert.equal(fake.calls.at(-1)!.method, "DELETE");
  assert.ok((await callError(client, "update_note", { key: "CORE-12", note_id: NOTE, body: "x" })).includes(OWN_ONLY)); // deleted → no longer ours
});

test("handoff and verification note bodies are not editable", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, TICKET, { etag: '"v1"' }));
  fake.on("POST", wsPath("/tickets/t-12/notes"), jsonResponse(201, { id: NOTE }));
  await call(client, "add_handoff", { key: "CORE-12", goal: "g" });
  assert.match(await callError(client, "update_note", { key: "CORE-12", note_id: NOTE, body: "x" }), /인계·검증 노트 본문은 고칠 수 없음/);
  assert.deepEqual(fake.callsTo("PATCH", ".*"), []);
  fake.on("DELETE", wsPath(`/tickets/t-12/notes/${NOTE}`), new Response(null, { status: 204 }));
  await call(client, "delete_note", { key: "CORE-12", note_id: NOTE }); // deleting stays possible
});

test("delete_relation finds the relation id, also from the other side", async (t) => {
  const { fake, client } = setup(t);
  const relations = { origins: [{ key: "CORE-3", id: "t-3", relationId: "r-1" }], blocking: [{ key: "CORE-3", id: "t-3", relationId: "r-2" }], followers: [], blockedBy: [] };
  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, { ...TICKET, relations }));
  assert.match(await callError(client, "delete_relation", { key: "CORE-12", target_key: "core-3" }), /kind를 지정/);
  fake.on("DELETE", wsPath("/tickets/t-12/relations/r-2"), new Response(null, { status: 204 }));
  assert.equal(await call(client, "delete_relation", { key: "CORE-12", target_key: "core-3", kind: "blocks" }), "관계 삭제: CORE-12 blocks CORE-3");
  fake.on("GET", wsPath("/tickets/by-key/CORE-9"), jsonResponse(200, { id: "t-9", relations: {} }));
  assert.match(await callError(client, "delete_relation", { key: "CORE-12", target_key: "CORE-9" }), /관계 없음/);

  fake.on("GET", wsPath("/tickets/by-key/CORE-12"), jsonResponse(200, { ...TICKET, relations: { followers: [] } }));
  fake.on("GET", wsPath("/tickets/by-key/CORE-3"), jsonResponse(200, { id: "t-3", relations: { origins: [{ key: "CORE-12", id: "t-12", relationId: "r-7" }] } }));
  fake.on("DELETE", wsPath("/tickets/t-12/relations/r-7"), new Response(null, { status: 204 }));
  assert.equal(await call(client, "delete_relation", { key: "CORE-12", target_key: "CORE-3" }), "관계 삭제: CORE-12 follows CORE-3");
});

// -- search --------------------------------------------------------------------------------------

test("search forwards filters", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, PROJECTS));
  fake.on(
    "GET",
    wsPath("/search"),
    jsonResponse(200, {
      results: [{ kind: "ticket", id: "t-12", title: "온보딩", ticketKey: "CORE-12", status: "todo", projectKey: "CORE", hits: [{ itemKind: "body", snippet: "첫날 녹음" }] }],
      contentReady: true,
    }),
  );
  const text = unfence(await call(client, "search", { query: "녹음", kinds: ["ticket", "doc"], project_key: "CORE", sort: "recent" }), "search");
  assert.deepEqual(lines(text), ["- [ticket] CORE-12 온보딩 · todo · CORE · - (id t-12)", "  - body: 첫날 녹음"]);
  const [request] = fake.callsTo("GET", wsPath("/search"));
  assert.equal(request.query.q, "녹음");
  assert.equal(request.query.project, "p");
  assert.equal(request.query.sort, "recent");
  assert.match(await callError(client, "search", { query: "x", kinds: ["user"] }), /알 수 없는 kind/);
});

test("search by person resolves a member name", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, [{ id: "u-hong", name: "홍길동" }]));
  fake.on("GET", wsPath("/search"), jsonResponse(200, { results: [], contentReady: false }));
  assert.equal(unfence(await call(client, "search", { query: "온보딩", person: "홍길동" }), "search"), "(검색 결과 없음) — 내용 색인 준비 전이라 제목만 찾았어요");
  assert.equal(fake.callsTo("GET", wsPath("/search"))[0].query.person, "u-hong");
  assert.match(await callError(client, "search", { query: "x", person: "없는사람" }), /맞는 활성 멤버 없음/);
});
