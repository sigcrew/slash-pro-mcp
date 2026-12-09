/** PRD tools: list_prds / get_prd / create_prd / assign_ticket_prd. */

import { pathSegment, withDeadline, type SlashClient } from "../client.js";
import {
  DESTRUCTIVE_IDEMPOTENT,
  MAX_LINKED_KEYS,
  OPT_STR,
  OPT_STR_LIST,
  READ,
  STR,
  WRITE,
  checkKeys,
  defineTool,
  followUpMs,
  isFollowUpError,
  type ToolDef,
} from "../common.js";
import { errorText, ValueError } from "../errors.js";
import * as render from "../render.js";
import { py, pyOr, pyStr, wireField, type Row } from "../render.js";

/** The server's current PRD skeleton headings, by argument. */
const PRD_HEADINGS: Record<string, string> = {
  problem: "문제",
  success: "성공 한 문장",
  scope: "투입 범위 · 식욕",
  approach: "접근과 핵심 흐름",
  risks: "토끼굴 · 주의할 점",
  out_of_scope: "범위 밖",
  verification: "결과 확인",
  open_questions: "미결 사항",
};

/** Skeleton heading → markdown body; only non-empty sections are sent. A list becomes bullets. */
export function buildSections(values: Record<string, string | string[] | null>): Record<string, string> {
  const sections: Record<string, string> = {};
  for (const [name, heading] of Object.entries(PRD_HEADINGS)) {
    let value = values[name];
    if (Array.isArray(value)) value = value.filter((i) => i.trim()).map((i) => `- ${i.trim()}`).join("\n");
    if (value && value.trim()) sections[heading] = value.trim();
  }
  return sections;
}

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "list_prds",
    READ,
    "A project's PRDs; the id is for get_prd, create_ticket and assign_ticket_prd.",
    { project_key: STR },
    async (a) => {
      const project = await client.resolveProject(a.project_key);
      const rows = await client.getData(`/projects/${pathSegment(project.id)}/prds`);
      return render.untrusted("prd list", render.renderPrdList([...(rows || [])]));
    },
  );

  defineTool(
    tools,
    "get_prd",
    READ,
    "Full PRD as markdown plus its member tickets (get_ticket shows only a 4,000-char summary).",
    { prd_page_id: STR },
    async (a) => {
      const text = await client.getText(`/prds/${pathSegment(a.prd_page_id, "prd_page_id")}`, { params: { format: "markdown" } });
      return render.untrusted("prd", text);
    },
  );

  defineTool(
    tools,
    "create_prd",
    WRITE,
    "Create a PRD under the product strategy page. Section arguments fill the skeleton: problem, success\n" +
      "(one sentence), scope (appetite), approach, risks, out_of_scope, verification, open_questions; lists become bullets.\n" +
      "markdown instead replaces the whole body (not with sections). ticket_keys (max 20) are attached after creation.",
    {
      project_key: STR,
      title: STR,
      problem: OPT_STR,
      success: OPT_STR,
      scope: OPT_STR_LIST,
      approach: OPT_STR,
      risks: OPT_STR_LIST,
      out_of_scope: OPT_STR_LIST,
      verification: OPT_STR,
      open_questions: OPT_STR_LIST,
      ticket_keys: OPT_STR_LIST,
      markdown: OPT_STR,
    },
    async (a) => {
      if (!a.title.trim()) throw new ValueError("title이 비어 있음");
      const started = Date.now();
      const keys = checkKeys(a.ticket_keys, MAX_LINKED_KEYS);
      const sections = buildSections(a);
      if (a.markdown !== null && !a.markdown.trim()) throw new ValueError("markdown이 비어 있음");
      if (a.markdown && Object.keys(sections).length) throw new ValueError("markdown은 섹션 인자와 함께 쓸 수 없음");
      const project = await client.resolveProject(a.project_key);
      const body: Row = { title: a.title.trim() };
      if (Object.keys(sections).length) body.sections = sections;
      const created = (await client.request("POST", `/projects/${pathSegment(project.id)}/prds`, { json: body })).data;
      const pageId = wireField(created, "pageId");
      const lines = [py`PRD 생성: ${wireField(created, "title")} (id ${pageId})`];
      const assigned: string[] = [];
      const steps = [...(a.markdown ? ["markdown 본문 쓰기"] : []), ...keys.map((key) => `${key} 연결`)];
      let done = 0;
      try {
        await withDeadline(followUpMs(started), async () => {
          if (a.markdown) {
            await client.request("PUT", `/documents/pages/${await client.writablePage(pageId)}/content`, {
              json: { format: "markdown", content: a.markdown, mode: "replace" },
            });
            done += 1;
          }
          for (const key of keys) {
            await client.ticketWrite(key, "PATCH", "", { prd_page_id: pageId });
            assigned.push(key);
            done += 1;
          }
        });
      } catch (error) {
        if (!isFollowUpError(error)) throw error;
        const rest = steps.slice(done + 1);
        const skipped = rest.length ? `\n건너뜀: ${rest.join(", ")}` : "";
        lines.push(py`PRD ${pageId} 생성됨, 그러나 ${steps[done]} 실패:\n${errorText(error)}${skipped}`);
      }
      if (assigned.length) lines.splice(1, 0, `연결: ${assigned.join(", ")}`);
      return render.untrusted("prd write", lines.join("\n"));
    },
  );

  defineTool(
    tools,
    "assign_ticket_prd",
    DESTRUCTIVE_IDEMPOTENT,
    "Attach a ticket to a PRD of the same project; omit prd_page_id to detach.",
    { key: STR, prd_page_id: OPT_STR },
    async (a) => {
      const value = a.prd_page_id && a.prd_page_id.trim() ? a.prd_page_id.trim() : null;
      const response = await client.ticketWrite(a.key, "PATCH", "", { prd_page_id: value });
      const prd = (pyOr(response.data, {}) as Row).prd;
      const label = prd ? pyStr(wireField(prd, "title")) : "없음";
      return render.untrusted("prd write", `${a.key.trim().toUpperCase()} → PRD ${label}`);
    },
  );
}
