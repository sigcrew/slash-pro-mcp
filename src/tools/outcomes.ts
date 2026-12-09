/**
 * Outcome tools: list / get / create / update, evidence, ticket membership.
 *
 * Stage transitions, stop reasons, judgements, related tickets, documents and promotion are
 * human-only on the server (API tokens get 403), so there are no tools for them.
 */

import { pathSegment, type SlashClient } from "../client.js";
import { urlsplit } from "../config.js";
import {
  DESTRUCTIVE_IDEMPOTENT,
  OPT_STR,
  READ,
  STR,
  WRITE,
  WRITE_IDEMPOTENT,
  boolDefault,
  checkDueDate,
  defineTool,
  strDefault,
  type ToolDef,
} from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { cut, isDict, py, pyOr, wireField, type Row } from "../render.js";
import { parseUuid } from "../uuid.js";

const CREATE_STAGES = ["draft", "executing", "paused"];

/** Outcome id from a UUID or an outcome key like `CORE-45` (tickets and outcomes share numbers). */
async function resolveOutcome(client: SlashClient, ref: string): Promise<string> {
  const raw = ref.trim();
  const uuid = parseUuid(raw);
  if (uuid) return uuid;
  const found = await client.getData(`/keys/${pathSegment(raw.toUpperCase(), "outcome key")}`);
  if (!isDict(found) || found.kind !== "outcome") throw new ValueError(`${cut(raw.toUpperCase(), 40)}: 아웃컴 키가 아님`);
  return pathSegment(found.id);
}

async function fetchOutcome(client: SlashClient, ref: string): Promise<Row> {
  return (await client.getData(`/outcomes/${await resolveOutcome(client, ref)}`)) || {};
}

function dates(body: Row, startDate: string | null, targetDate: string | null): void {
  if (startDate && startDate.trim()) body.startDate = checkDueDate(startDate);
  if (targetDate && targetDate.trim()) body.targetDate = checkDueDate(targetDate);
}

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "list_outcomes",
    READ,
    "A project's outcomes (desired user changes), recently updated first.",
    { project_key: STR },
    async (a) => {
      const project = await client.resolveProject(a.project_key);
      const rows = (await client.getData(`/projects/${pathSegment(project.id)}/outcomes`)) || [];
      return render.untrusted("outcome list", render.renderOutcomeList([...rows]));
    },
  );

  defineTool(
    tools,
    "get_outcome",
    READ,
    "One outcome with its tickets, evidence and judgements. outcome: key (e.g. CORE-45) or id.",
    { outcome: STR },
    async (a) => render.untrusted("outcome", render.renderOutcome(await fetchOutcome(client, a.outcome))),
  );

  defineTool(
    tools,
    "create_outcome",
    WRITE,
    "Create an outcome; title: the desired user change. stage: draft|executing|paused.\nDates: YYYY-MM-DD. Stage changes and judgements: web app.",
    {
      project_key: STR,
      title: STR,
      description: OPT_STR,
      stage: strDefault("draft"),
      scope: OPT_STR,
      verification_method: OPT_STR,
      start_date: OPT_STR,
      target_date: OPT_STR,
    },
    async (a) => {
      if (!a.title.trim()) throw new ValueError("title이 비어 있음");
      const stage = a.stage.trim().toLowerCase();
      if (!CREATE_STAGES.includes(stage)) throw new ValueError(`알 수 없는 stage: ${cut(stage, 40)} (허용: ${CREATE_STAGES.join(", ")})`);
      const project = await client.resolveProject(a.project_key);
      const body: Row = { title: a.title.trim(), stage };
      for (const [name, value] of [
        ["description", a.description],
        ["scope", a.scope],
        ["verificationMethod", a.verification_method],
      ] as [string, string | null][]) {
        if (value && value.trim()) body[name] = value;
      }
      dates(body, a.start_date, a.target_date);
      const created = (await client.request("POST", `/projects/${pathSegment(project.id)}/outcomes`, { json: body })).data || {};
      return render.untrusted("outcome", py`아웃컴 생성: ${created.key} — ${created.title} (id ${created.id})`);
    },
  );

  defineTool(
    tools,
    "update_outcome",
    DESTRUCTIVE_IDEMPOTENT,
    'Change the given outcome fields; "" clears a text field (dates cannot be cleared). 409 if it\n' +
      "changed meanwhile: re-read with get_outcome and retry. Stage: web app.",
    {
      outcome: STR,
      title: OPT_STR,
      description: OPT_STR,
      scope: OPT_STR,
      verification_method: OPT_STR,
      target: OPT_STR,
      investment_limit: OPT_STR,
      start_date: OPT_STR,
      target_date: OPT_STR,
    },
    async (a) => {
      const current = await fetchOutcome(client, a.outcome);
      const body: Row = { expectedRevision: current.revision };
      if (a.title !== null) {
        if (!a.title.trim()) throw new ValueError("title이 비어 있음");
        body.title = a.title.trim();
      }
      for (const [name, value] of [
        ["description", a.description],
        ["scope", a.scope],
        ["verificationMethod", a.verification_method],
        ["target", a.target],
        ["investmentLimit", a.investment_limit],
      ] as [string, string | null][]) {
        if (value !== null) body[name] = value;
      }
      dates(body, a.start_date, a.target_date);
      if (Object.keys(body).length === 1) throw new ValueError("바꿀 필드를 하나 이상 지정");
      const updated = (await client.request("PATCH", `/outcomes/${pathSegment(current.id)}`, { json: body })).data || {};
      return render.untrusted("outcome", py`아웃컴 수정: ${updated.key} — ${updated.title} (revision ${updated.revision})`);
    },
  );

  defineTool(
    tools,
    "add_outcome_evidence",
    WRITE,
    "Add evidence (observation, metric, user reaction) to an outcome. url: https only.\nmeeting_id: the source meeting.",
    { outcome: STR, body: STR, url: OPT_STR, meeting_id: OPT_STR },
    async (a) => {
      if (!a.body.trim()) throw new ValueError("body가 비어 있음");
      const payload: Row = { body: a.body };
      if (a.url && a.url.trim()) {
        let ok = false;
        try {
          const parts = urlsplit(a.url.trim());
          ok = parts.scheme === "https" && Boolean(parts.netloc);
        } catch {
          ok = false;
        }
        if (!ok) throw new ValueError("url은 https:// URL이어야 함");
        payload.url = a.url.trim();
      }
      if (a.meeting_id && a.meeting_id.trim()) payload.sourceMeetingId = pathSegment(a.meeting_id, "meeting_id");
      const oid = await resolveOutcome(client, a.outcome);
      const out = (await client.request("POST", `/outcomes/${oid}/evidence`, { json: payload })).data || {};
      return render.untrusted("outcome", py`근거 추가: ${out.key} (근거 ${((pyOr(out.evidence, []) as unknown[]) ?? []).length}개)`);
    },
  );

  const membership = async (outcome: string, ticketKey: string, remove: boolean, move: boolean, confirmPrd: boolean) => {
    const current = await fetchOutcome(client, outcome);
    const ticket = (await client.getTicketByKey(ticketKey)).data;
    const body: Row = { expectedRevision: current.revision };
    if (!remove) {
      // The ticket's current outcome as we just read it; the server 409s if it moved since.
      if (move) body.expectedCurrentOutcomeId = wireField(ticket, "outcome_id");
      if (confirmPrd) body.confirmLeavesLegacyPrd = true;
    }
    const res = await client.request(remove ? "DELETE" : "PUT", `/outcomes/${pathSegment(current.id)}/tickets/${pathSegment(ticket.id)}`, {
      json: body,
    });
    const out = res.data || {};
    const verb = remove ? "에서 뺌" : "에 넣음";
    const moved = isDict(out.move) ? py` (${out.move.fromOutcomeId}에서 이동)` : "";
    return render.untrusted(
      "outcome",
      py`${ticketKey.trim().toUpperCase()}: 아웃컴 ${current.key}${verb}${moved} (revision ${out.revision})`,
    );
  };

  defineTool(
    tools,
    "add_ticket_to_outcome",
    WRITE_IDEMPOTENT,
    "Add a ticket to an outcome (same project; needs tickets:read, tickets:write, document:read).\n" +
      "A ticket in another outcome gives 409 ticket_in_other_outcome unless move=True. Leaving a PRD-inherited outcome\n" +
      "needs confirm_leaves_legacy_prd=True.",
    { outcome: STR, ticket_key: STR, move: boolDefault(false), confirm_leaves_legacy_prd: boolDefault(false) },
    async (a) => membership(a.outcome, a.ticket_key, false, a.move, a.confirm_leaves_legacy_prd),
  );

  defineTool(
    tools,
    "remove_ticket_from_outcome",
    DESTRUCTIVE_IDEMPOTENT,
    "Remove a ticket from an outcome (same scopes as add_ticket_to_outcome).",
    { outcome: STR, ticket_key: STR },
    async (a) => membership(a.outcome, a.ticket_key, true, false, false),
  );
}
