/**
 * Readiness questions: ask_questions / list_questions / readiness_refresh.
 * Answering is people-only (the ticket drawer) — there is no answer tool on purpose.
 */

import { pathSegment, type SlashClient } from "../client.js";
import { OBJ_LIST, OPT_STR, QUESTION_STATES, READ, STR, WRITE, checkChoice, defineTool, rubricKey, type ToolDef } from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { pget, pyOr, pyStr, wireField, type Row } from "../render.js";
import { parseUuid } from "../uuid.js";

const SKIP_REASONS: Record<string, string> = {
  open_questions: "열린 질문이 있음: 사람의 답을 기다리기",
  cache: "변경 없음: 이전 판정 유지",
  limit: "일일 한도 도달: 이전 판정 유지",
  stale: "판정 중 설명이 바뀜: 다시 실행",
};

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "ask_questions",
    WRITE,
    "Ask the ticket's owner about missing readiness items, 1-4 questions, multiple choice preferred:\n" +
      "[{rubric_key: goal|scope|acceptance|evidence|open_questions, question, options? (max 6), source_bullet?}].\n" +
      "handoff_id puts that handoff in input_required until answered. 409 when 4 are open.",
    { key: STR, questions: OBJ_LIST, handoff_id: OPT_STR },
    async (a) => {
      if (!(1 <= a.questions.length && a.questions.length <= 4)) throw new ValueError("questions는 1~4개");
      const drafts: Row[] = [];
      for (const raw of a.questions as Row[]) {
        const text = pyStr(pget(raw, "question", "")).trim();
        if (!text) throw new ValueError("question이 비어 있음");
        const options = ((pyOr(raw.options, []) as unknown[]) ?? []).map((o) => pyStr(o).trim()).filter(Boolean);
        drafts.push({
          rubric_key: rubricKey(pyStr(pget(raw, "rubric_key", ""))),
          question: text,
          options,
          source_bullet: pyOr(raw.source_bullet, null),
        });
      }
      const noteId = a.handoff_id && a.handoff_id.trim() ? a.handoff_id.trim() : null;
      const body = { questions: drafts, handoff_note_id: noteId };
      const ticket = (await client.getTicketByKey(a.key)).data;
      const response = await client.request("POST", `/tickets/${pathSegment(ticket.id)}/questions`, { json: body });
      const rows = [...((response.data || []) as Row[])];
      const tail = noteId ? ` · 인계 ${noteId} → input_required` : "";
      const lines = [`질문 ${rows.length}개 등록 (${a.key.trim().toUpperCase()})${tail}`, ...rows.map(render.questionBrief)];
      return render.untrusted("questions", lines.join("\n"));
    },
  );

  defineTool(
    tools,
    "list_questions",
    READ,
    "Readiness questions. key: that ticket's, state open (default)|answered|dismissed|waived|all.\n" +
      'Without key: open questions for to = "me" (default), a user id or a member name.',
    { key: OPT_STR, to: OPT_STR, state: OPT_STR },
    async (a) => {
      let rows: unknown;
      if (a.key) {
        if (a.to && a.to.trim()) throw new ValueError("key와 to 중 하나만 지정");
        let wanted = (a.state || "open").trim().toLowerCase();
        if (wanted !== "all") wanted = checkChoice("state", wanted, QUESTION_STATES);
        const ticket = (await client.getTicketByKey(a.key)).data;
        rows = await client.getData(`/tickets/${pathSegment(ticket.id)}/questions`, { params: { state: wanted } });
      } else {
        if (a.state && a.state.trim()) throw new ValueError("state는 key와 함께만 씀: 받은 질문함은 열린 질문만 보여 줌");
        let person = (a.to || "me").trim();
        if (person.toLowerCase() !== "me") person = parseUuid(person) ?? pyStr((await client.resolveAssignee(person)).id);
        rows = await client.getData("/questions/inbox", { params: { to: person } });
      }
      return render.untrusted("questions", render.renderQuestions([...((rows || []) as Row[])]));
    },
  );

  defineTool(
    tools,
    "readiness_refresh",
    WRITE,
    "Re-judge a ticket's readiness (remaining assumptions); with open questions, shows them\ninstead. Max 3 per ticket per day.",
    { key: STR },
    async (a) => {
      const ticket = (await client.getTicketByKey(a.key)).data;
      const response = await client.request("POST", `/tickets/${pathSegment(ticket.id)}/readiness/judge`);
      const data = response.data || {};
      const skipped = wireField(data, "skipped");
      const tail =
        skipped === null || skipped === undefined
          ? "판정함"
          : typeof skipped === "string" && Object.hasOwn(SKIP_REASONS, skipped)
            ? SKIP_REASONS[skipped]
            : pyStr(skipped);
      const lines = [`남은 가정: ${pyStr(wireField(data, "remaining"))} (${a.key.trim().toUpperCase()}) · ${tail}`];
      lines.push(...((pyOr(data.questions, []) as Row[]) ?? []).map(render.questionBrief));
      return render.untrusted("questions", lines.join("\n"));
    },
  );
}
