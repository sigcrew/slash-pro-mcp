/**
 * Ticket tools: list/get (read), create/status/assignee·due/note/handoff/deployed (write),
 * relate_ticket, verification, and handoff delivery: list_handoffs / update_handoff.
 */

import { pathSegment, shownId, SlashApiError, withDeadline, type SlashClient } from "../client.js";
import {
  CLEAR_WORDS,
  DESTRUCTIVE,
  DESTRUCTIVE_IDEMPOTENT,
  HANDOFF_ROLES,
  HANDOFF_STATES,
  HANDOFF_TRIGGERS,
  MAX_LINKED_KEYS,
  OPT_BOOL,
  OPT_STR,
  OPT_STR_LIST,
  READ,
  RELATION_KINDS,
  STR,
  STR_LIST,
  TICKET_PRIORITIES,
  WRITE,
  WRITE_IDEMPOTENT,
  boolDefault,
  checkChoice,
  checkDueDate,
  checkKeys,
  checkWritableStatus,
  choice,
  defineTool,
  followUpMs,
  intDefault,
  isFollowUpError,
  splitStatuses,
  strDefault,
  type Args,
  type Schema,
  type ToolDef,
} from "../common.js";
import { errorText, ValueError } from "../errors.js";
import * as render from "../render.js";
import { parseIso, pyDumps, pyStr, py, truthy, wireField, type Row } from "../render.js";
import { parseUuid } from "../uuid.js";

const MAX_LIST_LIMIT = 200;

// Mirrors the server's `InVerification` (extra fields are rejected there too).
const VERIFICATION_REPORT: Schema = {
  additionalProperties: false,
  properties: {
    run_id: { anyOf: [{ format: "uuid", type: "string" }, { type: "null" }], default: null, description: "id returned by start_verification" },
    verdict: { enum: ["passed", "failed", "blocked"], type: "string" },
    stage: { enum: ["self", "review", "fix", "re_review", "smoke"], type: "string" },
    commits: { items: { type: "string" }, maxItems: 50, type: "array" },
    prs: { items: { type: "string" }, maxItems: 50, type: "array" },
    tests: {
      items: {
        additionalProperties: false,
        properties: {
          command: { maxLength: 2000, minLength: 1, type: "string" },
          result: { enum: ["passed", "failed"], type: "string" },
          summary: { default: "", maxLength: 2000, type: "string" },
        },
        required: ["command", "result"],
        type: "object",
      },
      maxItems: 20,
      type: "array",
    },
    issues_found: {
      items: {
        additionalProperties: false,
        properties: {
          text: { maxLength: 2000, minLength: 1, type: "string" },
          severity: { enum: ["important", "minor"], type: "string" },
          resolved: { default: false, type: "boolean" },
        },
        required: ["text", "severity"],
        type: "object",
      },
      maxItems: 100,
      type: "array",
    },
    human_todo: { description: "things only a person can do", items: { type: "string" }, maxItems: 100, type: "array" },
    checklist_passed: { description: "checklist row ids", items: { type: "string" }, maxItems: 200, type: "array" },
    answers_acknowledged: {
      description: "all new_answer_question_ids from start_verification",
      items: { type: "string" },
      maxItems: 200,
      type: "array",
    },
  },
  required: ["verdict", "stage"],
  type: "object",
};

/** One line for the relation, plus copied / copyable rejected (✗) rows and server warnings. */
export function relationSummary(status: number, data: Row): string {
  const verb = status === 200 ? "이미 있음" : "관계 추가";
  const lines = [py`${verb}: ${data.from.key} ${data.kind} ${data.to.key}`];
  const taken = data.rejectedTaken;
  const available = data.rejectedAvailable;
  if (truthy(taken)) lines.push(py`${data.to.key}에서 ✗ 항목 ${taken}개 복사`);
  if (truthy(available)) lines.push(py`✗ 항목 ${available}개 복사 가능: take_rejected=True로 다시 호출`);
  lines.push(...((data.warnings || []) as unknown[]).map((w) => py`경고: ${w}`));
  return lines.join("\n");
}

/** Newest-created first, ties by id; server order when a created time is unreadable or naive and aware times mix. */
function sortByCreated(rows: [string, Row][]): void {
  const keys = rows.map(([, ticket]) => parseIso(pyStr(wireField(ticket, "created_at")).replaceAll("Z", "+00:00")));
  if (keys.some((k) => k === null) || new Set(keys.map((k) => k!.offset === null)).size > 1) return;
  const decorated = rows.map((row, i) => ({ row, at: keys[i]!.micros - (keys[i]!.offset ?? 0) * 60_000_000, id: pyStr(row[1].id) }));
  decorated.sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
  decorated.forEach((d, i) => (rows[i] = d.row));
}

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "list_tickets",
    READ,
    "List tickets, newest first; the whole workspace unless project_key. status: `todo,in_progress` (default),\n" +
      "any comma list (canceled included) or `all`. prd: PRD page id or `none`. assignee: member name, user id or 'me'.\n" +
      "blocked: true = blocked only, false = unblocked only. limit: max 200.",
    { project_key: OPT_STR, status: OPT_STR, prd: OPT_STR, assignee: OPT_STR, blocked: OPT_BOOL, limit: intDefault(50) },
    async (a: Args) => {
      const wanted = splitStatuses(a.status);
      const limit = Math.max(1, Math.min(a.limit, MAX_LIST_LIMIT));
      const params: Record<string, string> = {};
      if (a.prd && a.prd.trim()) params.prd_page_id = a.prd.trim();
      if (a.assignee && a.assignee.trim()) params.assignee_id = pyStr((await client.resolveAssignee(a.assignee)).id);
      if (a.blocked !== null) params.is_blocked = a.blocked ? "true" : "false";
      const projects = await client.listProjects();
      const keys = new Map(projects.map((p) => [pyStr(p.id), p.key]));
      let onlyKey: unknown = null;
      let path: string;
      if (a.project_key) {
        const matched = projects.filter((p) => pyStr(p.key).toUpperCase() === a.project_key.trim().toUpperCase());
        if (!matched.length) throw new ValueError(`프로젝트 없음: ${a.project_key}`);
        path = `/projects/${pathSegment(matched[0].id)}/tickets`;
        onlyKey = matched[0].key; // project endpoint: every row is this project
      } else {
        path = "/tickets"; // one workspace-wide call instead of one per project
      }
      // The server filters one status at a time: one call per wanted status, merged by id.
      const tickets = new Map<string, Row>();
      for (const statusValue of wanted ?? [null]) {
        const query = statusValue ? { ...params, status: statusValue } : params;
        for (const t of ((await client.getData(path, { params: query })) || []) as Row[]) {
          const id = pyStr(t.id);
          if (!tickets.has(id)) tickets.set(id, t);
        }
      }
      const projectLabel = (ticket: Row): string => {
        const pid = pyStr(wireField(ticket, "project_id"));
        return pyStr(render.pyOr(onlyKey, keys.get(pid), `?${pid.slice(0, 8)}`));
      };
      const rows: [string, Row][] = [...tickets.values()]
        .filter((t) => !wanted || wanted.includes(t.status))
        .map((t) => [projectLabel(t), t]);
      // The server orders by per-project number, meaningless across projects.
      sortByCreated(rows);
      let text = render.renderTicketList(rows.slice(0, limit));
      if (rows.length > limit) {
        text += `\n… 외 ${rows.length - limit}개 — status/assignee/prd로 좁히거나 limit을 올리기 (최대 ${MAX_LIST_LIMIT})`;
      }
      return render.untrusted("ticket list", text);
    },
  );

  defineTool(
    tools,
    "get_ticket",
    READ,
    "Full working context of one ticket (description, checklist, evidence, relations, handoffs, activity).\nkey: e.g. CORE-23.",
    { key: STR },
    async (a) => {
      const text = await client.getText(`/tickets/by-key/${pathSegment(a.key.toUpperCase(), "ticket key")}/context`, {
        params: { format: "markdown" },
      });
      return render.untrusted("ticket", text);
    },
  );

  defineTool(
    tools,
    "start_verification",
    WRITE,
    "Call before verifying: pins the current answers and the commits under test (immutable ids such as\n" +
      "repo@full-SHA, exactly as in the report). Pass the returned id as report.run_id to add_verification. List every\n" +
      "verification_basis.new_answer_question_ids in report.answers_acknowledged, or the server returns 422.",
    { key: STR, commits: STR_LIST },
    async (a) => {
      const result = await client.ticketWrite(a.key, "POST", "/verification-runs", { commits: a.commits });
      return render.untrusted("verification", pyDumps(result.data));
    },
  );

  defineTool(
    tools,
    "add_verification",
    WRITE,
    "Record a verification report. A report whose run is stale or missing is kept but does not count\nas the latest pass.",
    { key: STR, report: VERIFICATION_REPORT },
    async (a) => {
      const payload = { ...a.report };
      if (typeof payload.run_id === "string") payload.run_id = parseUuid(payload.run_id);
      const result = await client.ticketWrite(a.key, "POST", "/notes", { kind: "verification", verification: payload });
      client.rememberNote(result.data, "verification");
      return render.untrusted("verification", pyDumps(result.data));
    },
  );

  defineTool(
    tools,
    "create_ticket",
    DESTRUCTIVE,
    "Create a ticket; returns its key. title or follows is required. priority: low|medium|high|urgent.\n" +
      "status: backlog|todo|in_progress|review|done, set after creation (canceled: web app only).\n" +
      "prd_page_id: a PRD of the same project. parent: a regular ticket in the same project (sub-ticket, no nesting).\n" +
      "follows: origin key(s), comma-separated (max 20), making this a follow-up: the first origin's ✗ checklist rows move\n" +
      "over and an empty title/description is drafted from it; take_rejected=True also copies the other origins' ✗ rows.\n" +
      "request_builder=True hands it to the first origin's builder; to (+ model: undated alias) hands it to that agent.\n" +
      "Ordering: relate_ticket(kind=blocks). If a later step fails, the result still names the new key: don't retry.",
    {
      project_key: STR,
      title: OPT_STR,
      description: OPT_STR,
      priority: strDefault("medium"),
      status: OPT_STR,
      follows: OPT_STR,
      request_builder: boolDefault(false),
      to: OPT_STR,
      model: OPT_STR,
      prd_page_id: OPT_STR,
      take_rejected: boolDefault(false),
      parent: OPT_STR,
    },
    async (a) => {
      const priority = checkChoice("priority", a.priority, TICKET_PRIORITIES);
      const targetStatus = a.status ? checkWritableStatus(a.status) : null;
      const started = Date.now();
      const originKeys = checkKeys((a.follows || "").replaceAll(" ", ",").split(","), MAX_LINKED_KEYS);
      if (!(a.title && a.title.trim()) && !originKeys.length) throw new ValueError("title이나 follows가 필요함");
      if (a.model && a.model.trim() && !(a.to && a.to.trim())) throw new ValueError("model에는 to(인계받을 에이전트)가 필요함");
      const project = await client.resolveProject(a.project_key);
      const body: Row = { priority };
      if (a.title && a.title.trim()) body.title = a.title;
      if (a.description) body.description = a.description;
      if (a.parent && a.parent.trim()) {
        const parentTicket = (await client.getTicketByKey(a.parent.trim().toUpperCase())).data;
        body.parentId = parentTicket.id;
      }
      if (originKeys.length) {
        const origin = (await client.getTicketByKey(originKeys[0])).data;
        body.followsTicketId = origin.id;
        if (a.to && a.to.trim()) body.requestTarget = { toAgent: a.to.trim(), toModel: (a.model || "").trim() || null };
        else if (a.request_builder) body.requestBuilder = true;
      }
      const created = await client.request("POST", `/projects/${pathSegment(project.id)}/tickets`, { json: body });
      const key = render.ticketKey(pyStr(project.key), created.data);
      const lines: string[] = [];
      let ticket: Row = created.data;
      const steps = [...originKeys.slice(1).map((k) => `follows ${k} 연결`), "티켓 다시 읽기"];
      if (a.prd_page_id && a.prd_page_id.trim()) steps.push("PRD 연결");
      if (targetStatus) steps.push(`상태 ${targetStatus}로 변경`);
      let done = 0;
      try {
        await withDeadline(followUpMs(started), async () => {
          for (const extra of originKeys.slice(1)) {
            const attach: Row = { kind: "follows", targetKey: extra };
            if (a.take_rejected) attach.takeRejected = true;
            const res = await client.request("POST", `/tickets/${pathSegment(created.data.id)}/relations`, { json: attach });
            lines.push(relationSummary(res.status, res.data));
            done += 1;
          }
          ticket = (await client.getTicketByKey(key)).data;
          done += 1;
          if (a.prd_page_id && a.prd_page_id.trim()) {
            ticket = (await client.ticketWrite(key, "PATCH", "", { prd_page_id: a.prd_page_id.trim() })).data;
            done += 1;
          }
          if (targetStatus && ticket.status !== targetStatus) {
            ticket = (await client.ticketWrite(key, "PATCH", "", { status: targetStatus })).data;
          }
        });
      } catch (error) {
        if (!isFollowUpError(error)) throw error;
        const rest = steps.slice(done + 1);
        const skipped = rest.length ? `\n건너뜀: ${rest.join(", ")}` : "";
        lines.push(`${key} 생성됨, 그러나 ${steps[done]} 실패:\n${errorText(error)}${skipped}`);
      }
      lines.unshift(`티켓 생성: ${render.renderTicketBrief(key, ticket)}${render.hierarchySuffix(ticket)}`);
      lines.push(...created.warnings.map((w) => `경고: ${w}`));
      return render.untrusted("ticket write", lines.join("\n"));
    },
  );

  defineTool(
    tools,
    "relate_ticket",
    WRITE_IDEMPOTENT,
    "Add relation `key kind target_key` (reverse=True: `target_key kind key`). kind=follows: key is a\n" +
      "follow-up of target (several allowed); take_rejected=True copies the target's uncopied ✗ checklist rows, otherwise\n" +
      "only their count is reported. kind=blocks: key must finish before target can start.",
    { key: STR, kind: STR, target_key: STR, reverse: boolDefault(false), take_rejected: boolDefault(false) },
    async (a) => {
      const kind = checkChoice("kind", a.kind, RELATION_KINDS);
      const ticket = (await client.getTicketByKey(a.key)).data;
      const body: Row = { kind, targetKey: a.target_key.trim().toUpperCase(), reverse: a.reverse };
      if (a.take_rejected) body.takeRejected = true;
      const res = await client.request("POST", `/tickets/${pathSegment(ticket.id)}/relations`, { json: body });
      return render.untrusted("ticket write", relationSummary(res.status, res.data));
    },
  );

  defineTool(
    tools,
    "update_ticket",
    DESTRUCTIVE_IDEMPOTENT,
    "Change status, assignee and/or due; omitted ones stay. status: backlog|todo|in_progress|review|done\n" +
      "(canceled: web app; follow the workspace rules on who sets done). assignee: member name or user id. due: YYYY-MM-DD.\n" +
      '"none" clears assignee or due.',
    { key: STR, status: OPT_STR, assignee: OPT_STR, due: OPT_STR },
    async (a) => {
      const body: Row = {};
      const changes: string[] = [];
      if (a.status !== null && a.status.trim()) {
        body.status = checkWritableStatus(a.status);
        changes.push(`→ ${body.status}`);
      }
      if (a.assignee !== null && a.assignee.trim()) {
        if (CLEAR_WORDS.includes(a.assignee.trim().toLowerCase())) {
          body.assignee_id = null;
          changes.push("담당자 → 없음");
        } else {
          const who = await client.resolveAssignee(a.assignee);
          body.assignee_id = who.id;
          changes.push(py`담당자 → ${render.pyOr(who.name, who.id)}`);
        }
      }
      if (a.due !== null && a.due.trim()) {
        if (CLEAR_WORDS.includes(a.due.trim().toLowerCase())) {
          body.due_date = null;
          changes.push("마감일 → 없음");
        } else {
          body.due_date = checkDueDate(a.due);
          changes.push(`마감일 → ${body.due_date}`);
        }
      }
      if (!Object.keys(body).length) throw new ValueError("status, assignee, due 중 하나가 필요함");
      await client.ticketWrite(a.key, "PATCH", "", body);
      return render.untrusted("ticket write", `${a.key.trim().toUpperCase()} ` + changes.join(" · "));
    },
  );

  defineTool(
    tools,
    "add_note",
    WRITE,
    "Add a markdown note to a ticket's timeline. Verification: add_verification; handing work on:\nadd_handoff.",
    { key: STR, body: STR },
    async (a) => {
      if (!a.body.trim()) throw new ValueError("body가 비어 있음");
      const response = await client.ticketWrite(a.key, "POST", "/notes", { body: a.body });
      client.rememberNote(response.data, "manual");
      return `노트 추가: ${shownId(response.data.id)} (${a.key.trim().toUpperCase()})`;
    },
  );

  defineTool(
    tools,
    "add_handoff",
    WRITE,
    "Add a handoff note. goal is required. verification: how to verify. to: receiving agent label; model:\n" +
      "undated model alias (usually empty). role: builder|verifier|planner. trigger: human|agent (default agent; a token's\n" +
      "human is stored as agent). pr_urls / head_shas: the version to verify.",
    {
      key: STR,
      goal: STR,
      done: strDefault(""),
      remaining: OPT_STR_LIST,
      acceptance: OPT_STR_LIST,
      verification: strDefault(""),
      to: OPT_STR,
      model: OPT_STR,
      role: OPT_STR,
      trigger: OPT_STR,
      pr_urls: OPT_STR_LIST,
      head_shas: OPT_STR_LIST,
    },
    async (a) => {
      if (!a.goal.trim()) throw new ValueError("goal이 비어 있음");
      const handoff: Row = {
        to_agent: a.to && a.to.trim() ? a.to.trim() : null,
        goal: a.goal,
        done: a.done,
        remaining: ((a.remaining ?? []) as string[]).filter((r) => r.trim()),
        acceptance: ((a.acceptance ?? []) as string[]).filter((r) => r.trim()),
        verification: a.verification,
      };
      if (a.model && a.model.trim()) handoff.to_model = a.model.trim();
      if (a.role) handoff.requested_role = checkChoice("role", a.role, HANDOFF_ROLES);
      if (a.trigger) handoff.trigger = checkChoice("trigger", a.trigger, HANDOFF_TRIGGERS);
      const prs = ((a.pr_urls ?? []) as string[]).map((u) => u.trim()).filter(Boolean);
      const shas = ((a.head_shas ?? []) as string[]).map((s) => s.trim()).filter(Boolean);
      if (prs.length || shas.length) handoff.anchor = { pr_urls: prs, head_shas: shas };
      const response = await client.ticketWrite(a.key, "POST", "/notes", { kind: "handoff", handoff });
      client.rememberNote(response.data, "handoff");
      return `인계 노트 추가: ${shownId(response.data.id)} (${a.key.trim().toUpperCase()})`;
    },
  );

  // -- handoff delivery -----------------------------------------------
  // The server records the token's own label as the agent (`agent: null` in the body).

  defineTool(
    tools,
    "list_handoffs",
    READ,
    "Handoff inbox, newest first. to: recipient label (aliases match); default SLASH_PRO_AGENT, else every\n" +
      "recipient. state: `open,claimed` (default), any comma list or `all`. Lapsed claims reopen on read.",
    { to: OPT_STR, state: OPT_STR },
    async (a) => {
      const params: Record<string, string | number> = { limit: 50 };
      const recipient = (a.to || client.config.agent || "").trim();
      if (recipient) params.to = recipient;
      if (a.state && a.state.trim()) {
        let wanted: string = a.state.trim().toLowerCase();
        if (wanted !== "all") {
          const parts = wanted
            .replaceAll("|", ",")
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean);
          const unknown = parts.filter((p) => !HANDOFF_STATES.includes(p));
          if (unknown.length) throw new ValueError(`알 수 없는 state: ${unknown.join(", ")} (허용: ${HANDOFF_STATES.join(", ")})`);
          wanted = parts.join(",");
        }
        params.state = wanted;
      }
      const rows = await client.getData("/handoffs", { params });
      return render.untrusted("handoffs", render.renderHandoffs([...(rows || [])]));
    },
  );

  defineTool(
    tools,
    "update_handoff",
    WRITE,
    "claim: take an open handoff (2-hour lease; the error names a current holder), then get_ticket.\n" +
      "heartbeat: extend your lease by 2 hours. complete: finish yours; note_id: the result note, optional.\n" +
      "block: give yours up with a reason (required); a person reopens it.",
    { handoff_id: STR, action: choice(["claim", "heartbeat", "complete", "block"]), note_id: OPT_STR, reason: OPT_STR },
    async (a) => {
      if (a.note_id && a.note_id.trim() && a.action !== "complete") throw new ValueError("note_id는 action=complete에서만 받음");
      if (a.action === "block" && !(a.reason && a.reason.trim())) throw new ValueError("reason이 비어 있음");
      if (a.reason && a.reason.trim() && a.action !== "block") throw new ValueError("reason은 action=block에서만 받음");
      const body: Row = {};
      if (a.action === "complete") body.note_id = a.note_id && a.note_id.trim() ? a.note_id.trim() : null;
      else if (a.action === "block") body.reason = a.reason;
      const path = `/handoffs/${pathSegment(a.handoff_id, "handoff_id")}/${a.action}`;
      const response = await client.request("POST", path, { json: { agent: null, ...body } });
      return render.untrusted("handoff", `${a.action}: ` + render.renderHandoffBrief(response.data));
    },
  );

  defineTool(
    tools,
    "mark_deployed",
    WRITE_IDEMPOTENT,
    "Add a `<version>으로 배포됨` system note to each ticket (max 50); tickets that have it are\nskipped.",
    { version: STR, keys: STR_LIST },
    async (a) => {
      const version = a.version.trim();
      if (!version) throw new ValueError("version이 비어 있음");
      const marker = `${version}으로 배포됨`;
      const lines: string[] = [];
      for (const key of checkKeys(a.keys)) {
        let ticket: Row;
        try {
          ticket = (await client.getTicketByKey(key, { includeNotes: true })).data;
        } catch (error) {
          if (error instanceof SlashApiError && error.status === 404) {
            lines.push(`${key}: 없음 (건너뜀)`);
            continue;
          }
          throw error;
        }
        const notes = (ticket.notes || []) as Row[];
        if (notes.some((n) => n.kind === "system" && n.body === marker)) {
          lines.push(`${key}: 이미 기록됨`);
          continue;
        }
        await client.ticketWrite(key, "POST", "/notes", { kind: "system", body: marker });
        lines.push(`${key}: 기록함`);
      }
      return lines.length ? lines.join("\n") : "(티켓 없음)";
    },
  );
}
