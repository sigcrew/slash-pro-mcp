/** get_meeting / find_transcript_excerpts / list_meetings / add_todo / add_agenda_item. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { call, callError, callUntrusted, jsonResponse, lines, setup, textResponse, unfence, wsPath, type FakeSlash } from "./helpers.js";

const MEETING_ID = "00000000-0000-7000-8000-000000000001";
const MEETING = {
  id: MEETING_ID,
  title: "데일리 스크럼",
  scheduled_at: "2026-09-17T10:00:00+09:00",
  duration_minutes: 30,
  actual_duration_minutes: 42,
  description: null,
  attendees: [
    { id: "u1", name: "홍길동" },
    { id: "u2", name: null, email: "b@example.com" },
  ],
  transcription: { id: "tr", duration_seconds: 2520, word_count: 4100, script_full: [] },
};
const SESSIONS_PATH = wsPath(`/meetings/${MEETING_ID}/recording/sessions`);

function overview(fake: FakeSlash, meeting: object = MEETING, run: object | null = null, versions: object[] = []): void {
  fake.on("GET", `/api/meetings/${MEETING_ID}`, jsonResponse(200, meeting));
  fake.on("GET", wsPath(`/meetings/${MEETING_ID}/analysis/run`), jsonResponse(200, { run }));
  fake.on("GET", wsPath(`/meetings/${MEETING_ID}/analysis/versions`), jsonResponse(200, versions));
}

test("get_meeting combines meeting, run, versions and sessions", async (t) => {
  const { fake, client } = setup(t);
  overview(fake, MEETING, { status: "running", stage: "analyzing", finished_at: null, error: null }, [{ one_line_summary: "MCP 연결 결정" }, { one_line_summary: "이전" }]);
  fake.on("GET", SESSIONS_PATH, jsonResponse(200, { sessions: [] }));
  assert.deepEqual(lines(await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID })), [
    "# 데일리 스크럼",
    "",
    `- id: ${MEETING_ID}`,
    "- 일시: 2026-09-17T10:00:00+09:00 · 30분 예정 (실제 42분)",
    "- 참석자(2): 홍길동, b@example.com",
    "- 전사: 있음 (42분, 4100단어)",
    "- 최신 분석 run: running / analyzing",
    "- 최신 분석 버전 한 줄 요약: MCP 연결 결정",
    "- 녹음 세션: 없음",
  ]);
  assert.deepEqual(fake.callsTo("GET", wsPath(`/meetings/${MEETING_ID}/analysis/versions`))[0].query, { limit: "1" });
  assert.deepEqual(fake.calls.map((c) => c.path), [`/api/meetings/${MEETING_ID}`, wsPath(`/meetings/${MEETING_ID}/analysis/run`), wsPath(`/meetings/${MEETING_ID}/analysis/versions`), SESSIONS_PATH]);
});

test("get_meeting without transcript or runs", async (t) => {
  const { fake, client } = setup(t);
  overview(fake, { ...MEETING, transcription: null, attendees: [], actual_duration_minutes: null });
  fake.on("GET", SESSIONS_PATH, jsonResponse(200, { sessions: [] }));
  const text = await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID });
  for (const line of ["- 참석자(0): 없음", "- 전사: 없음", "- 최신 분석 run: 없음 (분석한 적 없음)", "- 분석 버전: 없음"]) assert.ok(text.includes(line), line);
});

test("get_meeting degrades when versions or sessions are refused or missing", async (t) => {
  const { fake, client } = setup(t);
  overview(fake);
  fake.on("GET", wsPath(`/meetings/${MEETING_ID}/analysis/versions`), jsonResponse(403, null, { raw: { detail: "API tokens cannot access this route" } }));
  fake.on("GET", SESSIONS_PATH, jsonResponse(200, { sessions: [] }));
  let out = lines(await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID }));
  assert.deepEqual(out.slice(-2), ["- 분석 버전: 조회 불가 (토큰에 허용되지 않은 경로)", "- 녹음 세션: 없음"]);
  overview(fake);
  fake.on("GET", SESSIONS_PATH, jsonResponse(404, null, { raw: { message: "older server" } }));
  out = lines(await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID }));
  assert.equal(out.at(-1), "- 녹음 세션: 조회 불가");
});

test("get_meeting summarises the last recording session", async (t) => {
  const { fake, client } = setup(t);
  overview(fake);
  fake.on(
    "GET",
    SESSIONS_PATH,
    jsonResponse(200, {
      sessions: [
        { sessionId: "s1", startedAt: "2026-09-18T09:00:00+00:00", endedAt: "2026-09-18T09:20:00+00:00", endReason: "stopped", events: [] },
        { sessionId: "s2", startedAt: "2026-09-18T09:30:00+00:00", endedAt: "2026-09-18T09:41:12+00:00", endReason: "producer_timeout", events: [{}, {}, {}] },
      ],
    }),
  );
  assert.equal(
    lines(await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID })).at(-1),
    "- 녹음 세션: 2개 · 마지막 종료 사유: producer_timeout (2026-09-18T09:30:00+00:00 → 2026-09-18T09:41:12+00:00, 이벤트 3)",
  );
  fake.on("GET", SESSIONS_PATH, jsonResponse(200, { sessions: [{ sessionId: "s1", startedAt: "2026-09-18T09:00:00+00:00", endedAt: null, endReason: null, events: [{}] }] }));
  assert.equal(
    lines(await callUntrusted(client, "get_meeting", { meeting_id: MEETING_ID })).at(-1),
    "- 녹음 세션: 1개 · 마지막 종료 사유: 종료 기록 없음(서버 중단 또는 진행 중) (2026-09-18T09:00:00+00:00 → ?, 이벤트 1)",
  );
});

test("get_meeting 404, minutes and summary", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", `/api/meetings/${MEETING_ID}`, jsonResponse(404, null, { raw: { message: "Meeting not found" } }));
  assert.match(await callError(client, "get_meeting", { meeting_id: MEETING_ID }), /HTTP 404: Meeting not found/);
  fake.on("GET", wsPath(`/meetings/${MEETING_ID}/minutes.md`), textResponse(200, "# 회의록\n- 결정 1"));
  assert.equal(unfence(await call(client, "get_meeting", { meeting_id: MEETING_ID, part: "minutes" }), "meeting minutes"), "# 회의록\n- 결정 1");
  fake.on("GET", `/api/meetings/${MEETING_ID}/summary`, jsonResponse(200, { executiveSummary: { text: "요약" }, checkPoints: ["a"], updatedAt: "2026-11-01" }));
  assert.equal(
    unfence(await call(client, "get_meeting", { meeting_id: MEETING_ID, part: "summary" }), "meeting summary"),
    '{\n "executiveSummary": {\n  "text": "요약"\n },\n "checkPoints": [\n  "a"\n ],\n "updatedAt": "2026-11-01"\n}',
  );
});

test("find_transcript_excerpts posts the title and renders timestamps", async (t) => {
  const { fake, client } = setup(t);
  fake.on(
    "POST",
    wsPath(`/meetings/${MEETING_ID}/transcript/find-excerpts`),
    jsonResponse(200, [
      { start_ms: 3437000, end_ms: 3452000, excerpt: "MCP 연결도 열어놔야겠다.", reason: "직접 언급" },
      { start_ms: 0, end_ms: 1500, excerpt: "시작", reason: "" },
    ]),
  );
  const text = await callUntrusted(client, "find_transcript_excerpts", { meeting_id: MEETING_ID, query: "MCP 서버", description: "읽기+쓰기" });
  assert.deepEqual(lines(text), ["- [57:17–57:32] MCP 연결도 열어놔야겠다.", "  - 이유: 직접 언급", "- [00:00–00:01] 시작"]);
  assert.deepEqual(fake.calls[0].body, { title: "MCP 서버", description: "읽기+쓰기" });
  fake.on("POST", wsPath(`/meetings/${MEETING_ID}/transcript/find-excerpts`), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "find_transcript_excerpts", { meeting_id: MEETING_ID, query: "x" }), "(근거 후보 없음)");
  assert.deepEqual(fake.calls.at(-1)!.body, { title: "x" });
});

const SEARCH_PATH = wsPath("/meetings/search");
const ROW = {
  id: MEETING_ID,
  title: "데일리 스크럼",
  scheduledAt: "2026-10-13T01:00:00+00:00",
  durationMinutes: 30,
  status: "ended",
  oneLineSummary: "MCP 빈칸 채우기 결정",
  attendees: [
    { id: "u-hong", name: "홍길동" },
    { id: "u-cs", name: "철수" },
  ],
  calendarSeriesId: "series-scrum",
};

test("list_meetings sends filters and renders KST lines", async (t) => {
  const { fake, client } = setup(t);
  const other = { ...ROW, id: "m2", scheduledAt: "2026-10-14T10:00:00+09:00", status: "scheduled", oneLineSummary: null, attendees: [] };
  fake.on("GET", SEARCH_PATH, jsonResponse(200, [other, ROW]));
  const text = await callUntrusted(client, "list_meetings", {
    date_from: "2026-10-13",
    date_to: " 2026-10-14 ",
    title: "데일리 스크럼",
    series: MEETING_ID,
    attendee: "철수",
    limit: 500,
  });
  assert.deepEqual(lines(text), [
    "- 2026-10-14 10:00 · 데일리 스크럼 · 예정 · 참석 0 (id m2)",
    `- 2026-10-13 10:00 · 데일리 스크럼 · 종료 · 참석 2 — MCP 빈칸 채우기 결정 (id ${MEETING_ID})`,
  ]);
  assert.deepEqual(fake.calls[0].query, { limit: "100", from: "2026-10-13", to: "2026-10-14", q: "데일리 스크럼", series: MEETING_ID, attendee: "철수" });
});

test("list_meetings without filters, empty, bad date", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", SEARCH_PATH, jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_meetings"), "(회의 없음)");
  assert.deepEqual(fake.calls[0].query, { limit: "20" });
  fake.on("GET", SEARCH_PATH, jsonResponse(400, null, { raw: { message: "날짜 형식이 아닙니다: 어제 (YYYY-MM-DD 또는 ISO 8601 일시)" } }));
  assert.match(await callError(client, "list_meetings", { date_from: "어제" }), /HTTP 400: 날짜 형식이 아닙니다: 어제/);
});

test("list_meetings upcoming", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/meetings/upcoming"), jsonResponse(200, []));
  assert.equal(await callUntrusted(client, "list_meetings", { upcoming: true, limit: 500 }), "(회의 없음)");
  assert.deepEqual(fake.calls.at(-1)!.query, { limit: "100" });
  const base = { scheduledAt: "2026-11-05T01:00:00+00:00", title: "스크럼", attendees: [], status: "scheduled" };
  fake.on(
    "GET",
    wsPath("/meetings/upcoming"),
    jsonResponse(200, [
      { ...base, id: "m1", hasStarted: false, hasEnded: false },
      { ...base, id: "m2", hasStarted: true, hasEnded: false },
      { ...base, id: "m3", hasStarted: true, hasEnded: true },
      { ...base, id: "m4", hasStarted: false, hasEnded: false, calendarCancelledAt: "2026-11-01T00:00:00Z" },
    ]),
  );
  assert.deepEqual(lines(await callUntrusted(client, "list_meetings", { upcoming: true })), [
    "- 2026-11-05 10:00 · 스크럼 · 예정 · 참석 0 (id m1)",
    "- 2026-11-05 10:00 · 스크럼 · 진행 중 · 참석 0 (id m2)",
    "- 2026-11-05 10:00 · 스크럼 · 종료 · 참석 0 (id m3)",
    "- 2026-11-05 10:00 · 스크럼 · 캘린더에서 취소됨 · 참석 0 (id m4)",
  ]);
  assert.match(await callError(client, "list_meetings", { upcoming: true, title: "x" }), /다른 필터를 줄 수 없음/);
});

const TODO_PATH = wsPath(`/meetings/${MEETING_ID}/action-proposals`);
const ASSIGNEES = [
  { id: "u-hong", name: "홍길동" },
  { id: "u-cs", name: "철수" },
  { id: "u-cs2", name: "철수 김" },
];

test("add_todo resolves the assignee and posts due and evidence", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, ASSIGNEES));
  fake.on("POST", TODO_PATH, jsonResponse(201, { id: "todo-1", title: "도구 설명 다듬기", suggestedDueDate: "2026-10-20", kind: "other_action", state: "approved" }));
  const text = await call(client, "add_todo", {
    meeting_id: MEETING_ID,
    title: " 도구 설명 다듬기 ",
    assignee: "철수", // "철수 김" also contains it, but the exact name wins
    due: "2026-10-20",
    evidence: "  철수가 금요일까지 정리해 줘 ",
  });
  assert.equal(unfence(text, "todo"), `할 일 추가: 도구 설명 다듬기 · 담당자 철수 · 마감일 2026-10-20 (id todo-1, 회의 ${MEETING_ID})`);
  assert.deepEqual(fake.callsTo("POST", ".*")[0].body, { title: "도구 설명 다듬기", suggestedAssigneeId: "u-cs", suggestedDueDate: "2026-10-20", sourceExcerpt: "철수가 금요일까지 정리해 줘" });
});

test("add_todo minimal and validation", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", TODO_PATH, jsonResponse(201, { id: "todo-2", title: "회고 잡기" }));
  assert.equal(unfence(await call(client, "add_todo", { meeting_id: MEETING_ID, title: "회고 잡기" }), "todo"), `할 일 추가: 회고 잡기 · 담당자 없음 · 마감일 없음 (id todo-2, 회의 ${MEETING_ID})`);
  assert.deepEqual(fake.calls.at(-1)!.body, { title: "회고 잡기" });
  assert.match(await callError(client, "add_todo", { meeting_id: MEETING_ID, title: "x", due: "금요일" }), /YYYY-MM-DD 형식이어야 함/);
  assert.match(await callError(client, "add_todo", { meeting_id: MEETING_ID, title: " " }), /title이 비어 있음/);
});

test("add_todo with an unknown or ambiguous assignee posts nothing", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, ASSIGNEES));
  const text = await callError(client, "add_todo", { meeting_id: MEETING_ID, title: "x", assignee: "민수" });
  assert.ok(text.includes("'민수'에 맞는 활성 멤버 없음. 멤버:") && text.includes("\n홍길동, 철수, 철수 김\n"));
  assert.match(await callError(client, "add_todo", { meeting_id: MEETING_ID, title: "x", assignee: "u-nope" }), /맞는 활성 멤버 없음/);
  fake.on("GET", wsPath("/assignees"), jsonResponse(200, [{ id: "a", name: "철수 김" }, { id: "b", name: "철수 박" }]));
  const many = await callError(client, "add_todo", { meeting_id: MEETING_ID, title: "x", assignee: "철수" });
  assert.ok(many.includes("맞는 멤버가 여럿") && many.includes("철수 김(a)") && many.includes("철수 박(b)"));
  assert.deepEqual(fake.callsTo("POST", ".*"), []);
});

// -- add_agenda_item -------------------------------------------------------------------------

const NEXT = { eventId: "scrum_20261015T010000Z", title: "데일리 스크럼", scheduledAt: "2026-10-15T10:00:00+09:00", recurringEventId: "scrum", meetingId: null };
const ADDED = {
  eventId: "scrum_20261015T010000Z",
  meetingId: "00000000-0000-7000-8000-000000000009",
  meetingCreated: true,
  questionId: "00000000-0000-7000-8000-00000000000a",
  agendaItemId: "00000000-0000-7000-8000-00000000000b",
  targetType: "product",
  targetId: "00000000-0000-7000-8000-00000000000c",
  duplicate: false,
};

test("add_agenda_item finds the next occurrence by series title", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/meeting-series/next-occurrence"), jsonResponse(200, NEXT));
  fake.on("POST", wsPath("/events/[^/]+/agenda-questions"), jsonResponse(201, ADDED));
  const text = await callUntrusted(client, "add_agenda_item", { series_title: "데일리 스크럼", text: "철수님 요청", project_key: "ABC", evidence: "10/12 회의" });
  assert.deepEqual(fake.callsTo("GET", wsPath("/meeting-series/next-occurrence"))[0].query, { seriesTitle: "데일리 스크럼" });
  const post = fake.callsTo("POST", wsPath("/events/[^/]+/agenda-questions"))[0];
  assert.equal(post.path, wsPath("/events/scrum_20261015T010000Z/agenda-questions"));
  assert.deepEqual(post.body, { text: "철수님 요청", evidence: "10/12 회의", projectKey: "ABC" });
  assert.equal(
    text,
    "안건 추가: 데일리 스크럼 2026-10-15T10:00:00+09:00 — 철수님 요청 (회의 00000000-0000-7000-8000-000000000009, 안건 00000000-0000-7000-8000-00000000000a, 대상 product · 예정 회의 생성)",
  );
});

test("add_agenda_item by event id reports duplicates; exactly one target; server errors", async (t) => {
  const { fake, client } = setup(t);
  fake.on("POST", wsPath("/events/[^/]+/agenda-questions"), jsonResponse(200, { ...ADDED, meetingCreated: false, duplicate: true }));
  const text = await callUntrusted(client, "add_agenda_item", { event_id: "evt_1", text: "같은 안건", ticket_key: "ABC-3" });
  assert.deepEqual(fake.callsTo("GET", wsPath("/meeting-series/next-occurrence")), []);
  assert.deepEqual(fake.callsTo("POST", wsPath("/events/evt_1/agenda-questions"))[0].body, { text: "같은 안건", ticketKey: "ABC-3" });
  assert.ok(text.startsWith("이미 안건에 있음: 이벤트 evt_1 — 같은 안건"));
  assert.match(await callError(client, "add_agenda_item", { text: "x" }), /하나만 지정/);
  assert.match(await callError(client, "add_agenda_item", { text: "x", event_id: "e", series_title: "t" }), /하나만 지정/);
  fake.on("POST", wsPath("/events/[^/]+/agenda-questions"), jsonResponse(409, null, { raw: { message: "이 회차 아젠다에 붙일 대상이 없습니다", code: "no_agenda_target" } }));
  const error = await callError(client, "add_agenda_item", { event_id: "e", text: "x" });
  assert.ok(error.includes("붙일 대상이 없습니다") && error.includes("code: no_agenda_target"));
});
