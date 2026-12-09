/**
 * add_agenda_item: one agenda line for a meeting occurrence that has not started yet.
 *
 * The server creates or finds that occurrence's scheduled meeting row (one per event id, as the app
 * does) and adds the line to the meeting's agenda; once the meeting starts it is that meeting's agenda.
 */

import { pathSegment, type SlashClient } from "../client.js";
import { OPT_STR, STR, WRITE_IDEMPOTENT, defineTool, type ToolDef } from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { py, pyOr, pyStr, truthy, type Row } from "../render.js";

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "add_agenda_item",
    WRITE_IDEMPOTENT,
    "Add an agenda line to the next occurrence of a recurring meeting (series_title: calendar title) or\n" +
      "to a calendar instance (event_id); exactly one. Optional target: ticket_key, or project_key (its strategy page).\n" +
      "The same text again is not duplicated. 409 ambiguous_series lists candidate titles.",
    { text: STR, series_title: OPT_STR, event_id: OPT_STR, evidence: OPT_STR, project_key: OPT_STR, ticket_key: OPT_STR },
    async (a) => {
      if (Boolean(a.series_title) === Boolean(a.event_id)) throw new ValueError("series_title과 event_id 중 하나만 지정");
      let eventId = a.event_id;
      let title = "";
      let when = "";
      if (a.series_title) {
        const next = await client.getData("/meeting-series/next-occurrence", { params: { seriesTitle: a.series_title } });
        eventId = pyStr(next.eventId);
        title = pyStr(pyOr(next.title, a.series_title));
        when = pyStr(pyOr(next.scheduledAt, ""));
      }
      const body: Row = { text: a.text };
      if (a.evidence) body.evidence = a.evidence;
      if (a.project_key) body.projectKey = a.project_key;
      if (a.ticket_key) body.ticketKey = a.ticket_key;
      const response = await client.request("POST", `/events/${pathSegment(eventId, "event_id")}/agenda-questions`, { json: body });
      const out = response.data || {};
      const where = `${title} ${when}`.trim() || `이벤트 ${eventId}`;
      const verb = truthy(out.duplicate) ? "이미 안건에 있음" : "안건 추가";
      const made = truthy(out.meetingCreated) ? " · 예정 회의 생성" : "";
      return render.untrusted(
        "agenda",
        py`${verb}: ${where} — ${a.text} (회의 ${out.meetingId}, 안건 ${out.questionId}, 대상 ${out.targetType}${made})`,
      );
    },
  );
}
