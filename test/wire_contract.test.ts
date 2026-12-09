/** Exercise real camelCase HTTP envelopes through MCP, not only renderer fixtures. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ticketLine, wireField } from "../src/render.js";
import { call, callUntrusted, jsonResponse, setup, wsPath } from "./helpers.js";

const PAGE = {
  id: "page",
  title: "규칙",
  plainText: "출처: 팀장\n본문 검색어",
  pageType: "general",
  parentId: "root",
  sortOrder: 0,
  meetingId: "meeting",
  updatedAt: "2026-09-19T00:00:00Z",
};

test("document body and body-only search from camelCase", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/documents/pages/page"), jsonResponse(200, PAGE));
  const text = await callUntrusted(client, "get_document", { page_id: "page" });
  assert.ok(text.includes("출처: 팀장\n본문 검색어"));
  assert.ok(text.includes("유형: general · 회의: meeting · 수정: 2026-09-19"));
  assert.ok((await call(client, "search_documents", { page_id: "page", text: "검색어" })).includes("L2: 본문 검색어"));
});

test("document tree preserves parent and order", async (t) => {
  const { fake, client } = setup(t);
  fake.on("GET", wsPath("/projects"), jsonResponse(200, [{ id: "p", key: "ABC" }]));
  fake.on(
    "GET",
    wsPath("/projects/p/documents/tree"),
    jsonResponse(200, [PAGE, { id: "root", title: "부모", pageType: "root", sortOrder: 1, parentId: null }]),
  );
  const text = await callUntrusted(client, "document_tree", { project_key: "ABC" });
  assert.deepEqual(text.split("\n"), ["- 부모 (root) `root`", "  - 규칙 (general) `page`"]);
});

test("meeting and excerpts from camelCase", async (t) => {
  const { fake, client } = setup(t);
  fake.on(
    "GET",
    "/api/meetings/m",
    jsonResponse(200, {
      id: "m",
      title: "QA",
      scheduledAt: "2026-09-19T10:00:00Z",
      durationMinutes: 30,
      actualDurationMinutes: 0,
      transcription: { durationSeconds: 0, wordCount: 0 },
    }),
  );
  fake.on("GET", wsPath("/meetings/m/analysis/run"), jsonResponse(200, { run: { status: "done", finishedAt: "2026-09-19T11:00:00Z" } }));
  fake.on("GET", wsPath("/meetings/m/analysis/versions"), jsonResponse(200, [{ oneLineSummary: "회의 결론" }]));
  const text = await callUntrusted(client, "get_meeting", { meeting_id: "m" });
  for (const expected of ["2026-09-19T10:00:00Z", "30분 예정 (실제 0분)", "0분, 0단어", "완료 2026-09-19T11:00:00Z", "회의 결론"]) {
    assert.ok(text.includes(expected), expected);
  }
  fake.on("POST", wsPath("/meetings/m/transcript/find-excerpts"), jsonResponse(200, [{ startMs: 60000, endMs: 65000, excerpt: "원문", reason: "근거" }]));
  assert.ok((await call(client, "find_transcript_excerpts", { meeting_id: "m", query: "QA" })).includes("[01:00–01:05] 원문"));
});

test("wire values do not fall back on false or zero", () => {
  assert.equal(wireField({ sortOrder: 0, sort_order: 9 }, "sort_order"), 0);
  assert.equal(wireField({ isBlocked: false, is_blocked: true }, "is_blocked"), false);
  assert.ok(ticketLine("ABC", { number: 1, isBlocked: true }).includes("⛔"));
});
