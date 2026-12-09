/** Ticket extras: checklist, evidence thread, own-note edits and relation removal. */

import { randomUUID } from "node:crypto";

import { canonicalId, pathSegment, shownId, type SlashClient } from "../client.js";
import {
  DESTRUCTIVE,
  DESTRUCTIVE_IDEMPOTENT,
  OBJ_LIST,
  OPT_INT,
  OPT_STR,
  READ,
  RELATION_KINDS,
  STR,
  WRITE,
  checkChoice,
  defineTool,
  type ToolDef,
} from "../common.js";
import { ValueError } from "../errors.js";
import * as render from "../render.js";
import { isPrintable, pget, py, pyOr, pyRepr, pyStr, truthy, wireField, type Row } from "../render.js";

// Fields a client may send back for a stored row (checked_by/at are server stamps).
const ROW_FIELDS = ["id", "text", "done", "source_key", "owner", "result", "feedback"];
const RELATION_LISTS: Record<string, [string, string]> = { follows: ["origins", "followers"], blocks: ["blocked_by", "blocking"] };

export const OWN_NOTES_ONLY = "이 에이전트가 이번 세션에 쓴 노트만 고치거나 지울 수 있음: 다른 노트는 웹 앱에서";
export const OWN_EVIDENCE_ONLY = "이 에이전트가 이번 세션에 추가한 근거만 지울 수 있음: 다른 근거는 웹 앱에서";
export const BODY_NOT_EDITABLE = "인계·검증 노트 본문은 고칠 수 없음(서버가 거부): 노트를 지우고 새로 추가";

/** A stored row id for an error message: its first 8 printable chars (stored ids are workspace data). */
function shownRowId(value: unknown): string {
  const text = Array.from(pyStr(value)).filter(isPrintable);
  return pyRepr(text.slice(0, 8).join("") + (text.length > 8 ? "…" : ""));
}

function stored(row: Row): Row {
  const out: Row = {};
  for (const name of ROW_FIELDS) {
    const value = wireField(row, name);
    if (value !== null && value !== undefined) out[name] = value;
  }
  if (!pyStr(pyOr(out.id, "")).trim()) throw new ValueError("체크리스트에 id 없는 항목이 있음: 웹 앱에서 체크리스트를 고치기");
  return out;
}

/**
 * Agent rows replace the agent-owned part of the checklist; people's rows stay untouched.
 *
 * - only rows with `owner: agent` are the agent's (any agent's: other agents' unjudged rows are
 *   replaced too); every other row (owner human or unset — hand-typed rows may carry no owner) is
 *   kept as it is, where it is
 * - review results (`result`/`feedback`) are people's judgements: carried over by id and never set
 *   here; dropping a row that has one, or changing its text, is refused
 * - the agent block takes the place of the first stored agent row (or the end)
 */
export function mergeChecklist(storedRows: unknown[], items: Row[]): Row[] {
  const rows = storedRows.filter(render.isDict).map(stored);
  const keptIds = new Set(rows.filter((r) => r.owner !== "agent").map((r) => r.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const agentRows: Row[] = [];
  for (const raw of items) {
    const text = pyStr(pyOr(raw.text, "")).trim();
    if (!text) throw new ValueError("체크리스트 항목 text가 비어 있음");
    const rowId = pyStr(pyOr(raw.id, "")).trim() || randomUUID().replaceAll("-", "").slice(0, 12);
    if (keptIds.has(rowId)) throw new ValueError(`항목 ${shownRowId(rowId)}: 에이전트 항목이 아니라 바꿀 수 없음`);
    const previous = byId.get(rowId) ?? {};
    if (truthy(previous.result) && previous.text !== text) {
      throw new ValueError(`항목 ${shownRowId(rowId)}: 리뷰 판정이 있어 text를 바꿀 수 없음`);
    }
    const row: Row = { id: rowId, text, done: raw.done === true, owner: "agent" };
    for (const kept of ["source_key", "result", "feedback"]) {
      if (previous[kept] !== null && previous[kept] !== undefined) row[kept] = previous[kept];
    }
    agentRows.push(row);
  }
  const sent = new Set(agentRows.map((r) => r.id));
  for (const r of rows) {
    if (r.owner === "agent" && truthy(r.result) && !sent.has(r.id)) {
      throw new ValueError(`항목 ${shownRowId(r.id)}: 리뷰 판정이 있어 사람만 지울 수 있음`);
    }
  }
  if (sent.size !== agentRows.length) throw new ValueError("체크리스트 항목 id 중복");
  const merged: Row[] = [];
  let placed = false;
  for (const r of rows) {
    if (r.owner !== "agent") merged.push(r);
    else if (!placed) {
      merged.push(...agentRows);
      placed = true;
    }
  }
  if (!placed) merged.push(...agentRows);
  return merged;
}

export function register(tools: ToolDef[], client: SlashClient): void {
  defineTool(
    tools,
    "replace_checklist",
    DESTRUCTIVE_IDEMPOTENT,
    "Replace the agent-owned rows (`owner: agent`, any agent) of a ticket's checklist.\n" +
      "items: [{text, done?, id?}]; an id updates that row, no id adds one. People's rows and review results (✓/✗, feedback)\n" +
      "stay; removing or rewording a reviewed row is refused.",
    { key: STR, items: OBJ_LIST },
    async (a) => {
      if (a.items.length > 200) throw new ValueError("체크리스트 항목은 최대 200개");
      const response = await client.ticketWrite(a.key, "PATCH", "/checklist", (ticket) => ({
        items: mergeChecklist((pyOr(ticket.checklist, []) as unknown[]) ?? [], a.items),
      }));
      const rows = (pyOr(pget(response.data, "checklist"), []) as Row[]) ?? [];
      const lines = [`${a.key.trim().toUpperCase()} 체크리스트: ${rows.length}개`];
      lines.push(...rows.map((r) => py`- [${truthy(r.done) ? "x" : " "}] ${r.text} (${pyOr(r.owner, "-")}, id ${r.id})`));
      return render.untrusted("checklist", lines.join("\n"));
    },
  );

  defineTool(
    tools,
    "list_evidence",
    READ,
    "A ticket's evidence thread (pinned meeting transcript excerpts), oldest first.",
    { key: STR },
    async (a) => {
      const ticket = (await client.getTicketByKey(a.key)).data;
      const rows = (await client.getData(`/tickets/${pathSegment(ticket.id)}/evidence`)) || [];
      return render.untrusted("evidence", render.renderTicketEvidence([...rows]));
    },
  );

  defineTool(
    tools,
    "add_evidence",
    WRITE,
    "Pin a meeting transcript excerpt (max 2000 chars) as ticket evidence; start_ms / end_ms from\nfind_transcript_excerpts.",
    { key: STR, meeting_id: STR, excerpt: STR, start_ms: OPT_INT, end_ms: OPT_INT, speaker: OPT_STR },
    async (a) => {
      if (!a.excerpt.trim()) throw new ValueError("excerpt가 비어 있음");
      const body: Row = { meeting_id: pathSegment(a.meeting_id, "meeting_id"), excerpt: a.excerpt.trim() };
      for (const name of ["start_ms", "end_ms"]) if (a[name] !== null) body[name] = Math.max(0, a[name]);
      if (a.speaker && a.speaker.trim()) body.speaker = a.speaker.trim();
      const ticket = (await client.getTicketByKey(a.key)).data;
      const out = (await client.request("POST", `/tickets/${pathSegment(ticket.id)}/evidence`, { json: body })).data || {};
      if (truthy(out.id)) client.ownEvidenceIds.add(canonicalId(out.id));
      return `근거 추가: ${shownId(out.id)} (${a.key.trim().toUpperCase()})`;
    },
  );

  defineTool(
    tools,
    "delete_evidence",
    DESTRUCTIVE,
    "Delete evidence this agent added in this session.",
    { key: STR, evidence_id: STR },
    async (a) => {
      pathSegment(a.evidence_id, "evidence_id");
      const segment = canonicalId(a.evidence_id);
      if (!client.ownEvidenceIds.has(segment)) throw new ValueError(OWN_EVIDENCE_ONLY);
      const ticket = (await client.getTicketByKey(a.key)).data;
      await client.request("DELETE", `/tickets/${pathSegment(ticket.id)}/evidence/${segment}`);
      client.ownEvidenceIds.delete(segment);
      return `근거 삭제: ${segment} (${a.key.trim().toUpperCase()})`;
    },
  );

  /**
   * [path segment, kind] for a note this MCP process wrote; anything else is refused (the server
   * would let an owner-role token change anyone's notes).
   */
  const ownNote = (noteId: string): [string, string] => {
    pathSegment(noteId, "note_id");
    const canonical = canonicalId(noteId);
    if (!client.ownNotes.has(canonical)) throw new ValueError(OWN_NOTES_ONLY);
    return [pathSegment(canonical, "note_id"), client.ownNotes.get(canonical)!];
  };

  defineTool(
    tools,
    "update_note",
    DESTRUCTIVE_IDEMPOTENT,
    "Edit a plain note (add_note) this agent wrote in this session, within 10 minutes of writing.\n" +
      "Handoff and verification notes can only be deleted.",
    { key: STR, note_id: STR, body: STR },
    async (a) => {
      if (!a.body.trim()) throw new ValueError("body가 비어 있음");
      const [segment, kind] = ownNote(a.note_id);
      if (kind !== "manual") throw new ValueError(BODY_NOT_EDITABLE);
      const out = (await client.ticketWrite(a.key, "PATCH", `/notes/${segment}`, { body: a.body })).data || {};
      return `노트 수정: ${shownId(pget(out, "id", segment))} (${a.key.trim().toUpperCase()})`;
    },
  );

  defineTool(
    tools,
    "delete_note",
    DESTRUCTIVE,
    "Delete a note this agent wrote in this session (same 10-minute window); the timeline keeps a\nmarker.",
    { key: STR, note_id: STR },
    async (a) => {
      const [segment] = ownNote(a.note_id);
      await client.ticketWrite(a.key, "DELETE", `/notes/${segment}`, null);
      client.ownNotes.delete(canonicalId(segment));
      return `노트 삭제: ${segment} (${a.key.trim().toUpperCase()})`;
    },
  );

  const relationEnds = (ticket: Row, kinds: string[], other: string): [string, Row][] => {
    const relations = pyOr(ticket.relations, {}) as Row;
    const found: [string, Row][] = [];
    for (const kind of kinds) {
      for (const bucket of RELATION_LISTS[kind]) {
        for (const end of (pyOr(wireField(relations, bucket), []) as Row[]) ?? []) {
          if (pyStr(pget(end, "key", "")).toUpperCase() === other && truthy(wireField(end, "relation_id"))) found.push([kind, end]);
        }
      }
    }
    return found;
  };

  defineTool(
    tools,
    "delete_relation",
    DESTRUCTIVE,
    "Remove the follows|blocks relation between two tickets; pass kind when both exist.",
    { key: STR, target_key: STR, kind: OPT_STR },
    async (a) => {
      const kinds = a.kind ? [checkChoice("kind", a.kind, RELATION_KINDS)] : RELATION_KINDS;
      const source = a.key.trim().toUpperCase();
      const target = a.target_key.trim().toUpperCase();
      const ticket = (await client.getTicketByKey(source)).data;
      let found = relationEnds(ticket, kinds, target);
      // Relation lists on a ticket are capped; the other side may still list it.
      if (!found.length) found = relationEnds((await client.getTicketByKey(target)).data, kinds, source);
      if (!found.length) throw new ValueError(`관계 없음: ${source} ↔ ${target}`);
      if (new Set(found.map(([k]) => k)).size > 1) throw new ValueError("follows와 blocks가 둘 다 있음: kind를 지정");
      const [relKind, end] = found[0];
      const relationId = pathSegment(wireField(end, "relation_id"));
      await client.request("DELETE", `/tickets/${pathSegment(ticket.id)}/relations/${relationId}`);
      return `관계 삭제: ${source} ${relKind} ${target}`;
    },
  );
}
