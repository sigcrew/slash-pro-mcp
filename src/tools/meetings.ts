/**
 * Meeting tools: overview/minutes/summary (get_meeting), transcript excerpt search, meeting search
 * (list_meetings, incl. upcoming) and adding a to-do to a meeting (add_todo).
 */

import { pathSegment, SlashApiError, type SlashClient } from "../client.js";
import { OPT_STR, READ, STR, WRITE, boolDefault, checkDueDate, choice, defineTool, intDefault, type ToolDef } from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { cut, isDict, py, pyOr, wireField, type Row } from "../render.js";

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "get_meeting",
    READ,
    "part=overview: title, time, attendees, transcript, latest analysis run and summary, recording\n" +
      "sessions. minutes: the latest minutes as markdown. summary: executive summary and check points as JSON.",
    { meeting_id: STR, part: choice(["overview", "minutes", "summary"], "overview") },
    async (a) => {
      const meetingId = pathSegment(a.meeting_id, "meeting_id");
      if (a.part === "minutes") return render.untrusted("meeting minutes", await client.getText(`/meetings/${meetingId}/minutes.md`));
      if (a.part === "summary") {
        const data = (await client.getData(`/meetings/${meetingId}/summary`, { workspace: false })) || {};
        const body = {
          executiveSummary: wireField(data, "executive_summary") ?? null,
          checkPoints: wireField(data, "check_points") ?? null,
          updatedAt: wireField(data, "updated_at") ?? null,
        };
        return render.untrusted("meeting summary", JSON.stringify(body, null, 1));
      }
      const meeting = await client.getData(`/meetings/${meetingId}`, { workspace: false });
      const runEnvelope = await client.getData(`/meetings/${meetingId}/analysis/run`);
      const run = isDict(runEnvelope) ? (pyOr(runEnvelope, {}) as Row).run ?? null : null;
      let versions: Row[] | null;
      try {
        versions = [...(((await client.getData(`/meetings/${meetingId}/analysis/versions`, { params: { limit: 1 } })) || []) as Row[])];
      } catch (error) {
        // Older servers gave API tokens 403 here while the meeting itself was readable: degrade instead of failing.
        if (!(error instanceof SlashApiError) || error.status !== 403) throw error;
        versions = null;
      }
      let sessions: Row[] | null;
      try {
        const envelope = await client.getData(`/meetings/${meetingId}/recording/sessions`);
        sessions = isDict(envelope) ? [...((pyOr(envelope.sessions, []) as Row[]) ?? [])] : [];
      } catch (error) {
        // Older server (404) or a token without the scope (403): the summary still stands, only the session line degrades.
        if (!(error instanceof SlashApiError) || (error.status !== 403 && error.status !== 404)) throw error;
        sessions = null;
      }
      return render.untrusted("meeting", render.renderMeeting(meeting, run, versions, sessions));
    },
  );

  defineTool(
    tools,
    "find_transcript_excerpts",
    READ,
    "Up to 3 transcript passages supporting query (a one-line statement, max 500 chars),\nfound by a server LLM: `[mm:ss–mm:ss] excerpt` plus a reason.",
    { meeting_id: STR, query: STR, description: OPT_STR },
    async (a) => {
      if (!a.query.trim()) throw new ValueError("query가 비어 있음");
      const body: Row = { title: cut(a.query.trim(), 500) };
      if (a.description) body.description = a.description;
      const response = await client.request("POST", `/meetings/${pathSegment(a.meeting_id, "meeting_id")}/transcript/find-excerpts`, {
        json: body,
      });
      return render.untrusted("meeting transcript", render.renderExcerpts([...(response.data || [])]));
    },
  );

  defineTool(
    tools,
    "list_meetings",
    READ,
    "Find meetings, most recent first. date_from / date_to: YYYY-MM-DD (whole day, KST, inclusive) or ISO\n" +
      "datetime. title: words in the title. series: a meeting id of a recurring series or a calendar series id. attendee:\n" +
      "part of a name or a user id. limit: max 100. upcoming=True: scheduled meetings, soonest first, no other filters.",
    {
      date_from: OPT_STR,
      date_to: OPT_STR,
      title: OPT_STR,
      series: OPT_STR,
      attendee: OPT_STR,
      upcoming: boolDefault(false),
      limit: intDefault(20),
    },
    async (a) => {
      const params: Record<string, string | number> = { limit: Math.max(1, Math.min(a.limit, 100)) };
      if (a.upcoming) {
        if ([a.date_from, a.date_to, a.title, a.series, a.attendee].some((v) => v && v.trim())) {
          throw new ValueError("upcoming=True에는 다른 필터를 줄 수 없음");
        }
        const rows = await client.getData("/meetings/upcoming", { params });
        return render.untrusted("meeting list", render.renderMeetingList([...(rows || [])]));
      }
      for (const [name, value] of [
        ["from", a.date_from],
        ["to", a.date_to],
        ["q", cut(a.title || "", 200)],
        ["series", a.series],
        ["attendee", a.attendee],
      ] as [string, string | null][]) {
        if (value && value.trim()) params[name] = value.trim();
      }
      const rows = await client.getData("/meetings/search", { params });
      return render.untrusted("meeting list", render.renderMeetingList([...(rows || [])]));
    },
  );

  defineTool(
    tools,
    "add_todo",
    WRITE,
    "Add an approved to-do to a meeting (it takes the meeting's project).\n" +
      "assignee: member name or user id. due: YYYY-MM-DD. evidence: the supporting utterance, verbatim.\n" +
      "Development work: create_ticket.",
    { meeting_id: STR, title: STR, assignee: OPT_STR, due: OPT_STR, evidence: OPT_STR, description: OPT_STR },
    async (a) => {
      if (!a.title.trim()) throw new ValueError("title이 비어 있음");
      const meetingId = pathSegment(a.meeting_id, "meeting_id");
      const body: Row = { title: a.title.trim() };
      let who: Row | null = null;
      if (a.assignee && a.assignee.trim()) {
        who = await client.resolveAssignee(a.assignee);
        body.suggestedAssigneeId = who.id;
      }
      if (a.due && a.due.trim()) body.suggestedDueDate = checkDueDate(a.due);
      if (a.evidence && a.evidence.trim()) body.sourceExcerpt = a.evidence.trim();
      if (a.description && a.description.trim()) body.description = a.description;
      const response = await client.request("POST", `/meetings/${meetingId}/action-proposals`, { json: body });
      const todo = response.data || {};
      const dueText = pyOr(wireField(todo, "suggested_due_date"), body.suggestedDueDate ?? null);
      const parts = [
        py`할 일 추가: ${pyOr(todo.title, a.title.trim())}`,
        who ? py`담당자 ${pyOr(who.name, who.id)}` : "담당자 없음",
        py`마감일 ${pyOr(dueText, "없음")}`,
      ];
      return render.untrusted("todo", parts.join(" · ") + py` (id ${todo.id}, 회의 ${meetingId})`);
    },
  );
}
