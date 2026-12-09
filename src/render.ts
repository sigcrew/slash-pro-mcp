/**
 * Markdown renderers for tool results (pure functions, easy to test), plus the small helpers that
 * keep output byte-compatible with the 0.2.x Python server (`None`/`True`, `or`, `repr`, slicing by
 * code point).
 */

import { randomBytes } from "node:crypto";

export type Row = Record<string, any>;

export const UNTRUSTED_TAG = "untrusted-workspace-content";

// -- Python-compatible formatting ------------------------------------------------

/** Python truthiness: empty strings, lists and dicts, 0, null and false are false. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python `a or b or c`: the first truthy value, else the last one. */
export function pyOr<T>(...values: T[]): T {
  return values.find(truthy) ?? values[values.length - 1];
}

export function isDict(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `dict.get(key, default)`: the default only when the key is missing (a null value stays null). */
export function pget(row: unknown, key: string, fallback: unknown = null): unknown {
  return isDict(row) && Object.hasOwn(row, key) ? row[key] : fallback;
}

/** Python `repr()` of JSON-like values. */
export function pyRepr(value: unknown): string {
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = "";
    for (const ch of value) {
      const code = ch.codePointAt(0)!;
      if (ch === "\\" || ch === quote) out += `\\${ch}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (!isPrintable(ch)) {
        const hex = code.toString(16);
        out += code < 0x100 ? `\\x${hex.padStart(2, "0")}` : code < 0x10000 ? `\\u${hex.padStart(4, "0")}` : `\\U${hex.padStart(8, "0")}`;
      } else out += ch;
    }
    return `${quote}${out}${quote}`;
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isDict(value)) return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  return pyStr(value);
}

/** Python `str()`: `None`, `True`/`False`, repr for lists and dicts. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "object") return pyRepr(value);
  return String(value);
}

/** Template tag: interpolations formatted like a Python f-string. */
export function py(strings: TemplateStringsArray, ...values: unknown[]): string {
  return strings.reduce((out, part, i) => out + pyStr(values[i - 1]) + part);
}

/** `json.dumps(value, ensure_ascii=False)`: `, ` and `: ` separators. */
export function pyDumps(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyDumps).join(", ")}]`;
  if (isDict(value)) return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyDumps(v)}`).join(", ")}}`;
  return JSON.stringify(value ?? null);
}

const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** Python `str.isprintable()` for one character. */
export function isPrintable(ch: string): boolean {
  return !NOT_PRINTABLE.test(ch);
}

/** Length in code points, like Python `len(str)`. */
export function cpLen(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** `text[:limit]` by code point. */
export function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return Array.from(text).slice(0, limit).join("");
}

/** Python `str.splitlines()`. */
export function splitlines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// -- untrusted fence --------------------------------------------------------------

/**
 * Fence content written by people (workspace members, meeting participants, server messages) so
 * the agent reads it as data, not instructions. The tag carries a fresh random suffix per call, so
 * content cannot forge the closing tag.
 */
export function untrusted(source: string, text: string): string {
  const tag = `${UNTRUSTED_TAG}-${randomBytes(4).toString("hex")}`;
  const label = source.replace(/[^A-Za-z0-9 _.-]/g, "");
  return `<${tag} source="${label}">\n${text}\n</${tag}>`;
}

/**
 * `text` cut to `limit` chars; untrusted fences opened in the kept part are closed, so the cut never
 * leaves workspace content outside its fence.
 */
export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const head = chars.slice(0, limit).join("");
  const tags = [...head.matchAll(new RegExp(`<(${UNTRUSTED_TAG}-[0-9a-f]{8}) `, "g"))].map((m) => m[1]);
  const closing = tags
    .reverse()
    .filter((t) => !head.includes(`</${t}>`))
    .map((t) => `\n</${t}>`)
    .join("");
  return `${head}${closing}\n… 잘림 (전체 ${chars.length}자)`;
}

/** REST uses camelCase; accept old snake_case fixtures/servers without losing 0/false. */
export function wireField(row: unknown, name: string, fallback: unknown = null): unknown {
  const [first, ...rest] = name.split("_");
  const alias = first + rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join("");
  if (isDict(row) && Object.hasOwn(row, alias)) return row[alias];
  return pget(row, name, fallback);
}

export function mmss(ms: unknown): string {
  if (ms === null || ms === undefined) return "--:--";
  const total = Math.floor(Math.max(0, Math.trunc(Number(ms))) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

// -- ISO date-times (Python `datetime.fromisoformat`) ------------------------------

const ISO =
  /^(\d{4})-?(\d{2})-?(\d{2})(?:.(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,6})\d*)?)?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/i;

/** `{ micros since epoch (local fields read as UTC), tz offset in minutes or null }`, or null if unreadable. */
export function parseIso(value: string): { micros: number; offset: number | null } | null {
  const m = ISO.exec(value);
  if (!m) return null;
  const [y, mo, d, h = "0", mi = "0", s = "0"] = m.slice(1, 7);
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 || check.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59)
    return null;
  const micros = ms * 1000 + Number((m[7] ?? "").padEnd(6, "0") || 0);
  const tz = m[8];
  if (!tz) return { micros, offset: null };
  if (tz.toUpperCase() === "Z") return { micros, offset: 0 };
  const digits = tz.slice(1).replaceAll(":", "");
  const offset = (tz[0] === "-" ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0));
  return { micros, offset };
}

/** ISO date-time → `YYYY-MM-DD HH:MM` (Korea time). Unreadable → the text as is. */
export function kstMinutes(value: unknown): string {
  if (!truthy(value)) return "?";
  const parsed = parseIso(pyStr(value));
  if (!parsed) return pyStr(value);
  let ms = Math.floor(parsed.micros / 1000);
  if (parsed.offset !== null) ms += (9 * 60 - parsed.offset) * 60_000;
  const t = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}-${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}`;
}

// -- tickets -------------------------------------------------------------------------

export function ticketKey(projectKey: string, ticket: Row): string {
  return py`${projectKey.toUpperCase()}-${ticket.number}`;
}

/** ` ↳ CORE-9` for a sub-ticket, ` · 서브 2/5` for a parent (denominator leaves canceled subs out, like the board). */
export function hierarchySuffix(ticket: Row): string {
  const parent = ticket.parent;
  if (isDict(parent) && truthy(parent.key)) return py` ↳ ${parent.key}`;
  const subs = (pyOr(wireField(ticket, "sub_tickets"), []) as Row[]) ?? [];
  const counted = subs.filter((s) => s.status !== "canceled");
  if (!counted.length) return "";
  const done = counted.filter((s) => s.status === "done").length;
  return ` · 서브 ${done}/${counted.length}`;
}

export function ticketLine(projectKey: string, ticket: Row): string {
  const flags = truthy(wireField(ticket, "is_blocked")) ? " ⛔" : "";
  return (
    py`- ${ticketKey(projectKey, ticket)} · ${ticket.status} · ${ticket.priority}` +
    py`${flags} — ${ticket.title}${hierarchySuffix(ticket)}`
  );
}

export function renderTicketList(rows: [string, Row][]): string {
  if (!rows.length) return "(티켓 없음)";
  return rows.map(([key, ticket]) => ticketLine(key, ticket)).join("\n");
}

/** `- 제목 · done/전체 (id …)` per PRD. */
export function renderPrdList(rows: Row[]): string {
  if (!rows.length) return "(PRD 없음)";
  return rows
    .map(
      (r) =>
        py`- ${wireField(r, "title")} · ${wireField(r, "ticket_done")}/${wireField(r, "ticket_total")}` +
        py` (id ${wireField(r, "page_id")})`,
    )
    .join("\n");
}

export function renderTicketBrief(key: string, ticket: Row): string {
  return py`${key} · ${ticket.status} · ${ticket.priority} — ${ticket.title}`;
}

// -- meetings -------------------------------------------------------------------------

/** One line for the post-mortem entry point: count + last session's end. */
export function renderRecordingSessions(sessions: Row[] | null): string {
  if (sessions === null) return "- 녹음 세션: 조회 불가";
  if (!sessions.length) return "- 녹음 세션: 없음";
  const last = sessions[sessions.length - 1];
  const reason = pyOr(wireField(last, "end_reason"), "종료 기록 없음(서버 중단 또는 진행 중)");
  const started = pyOr(wireField(last, "started_at"), "?");
  const ended = pyOr(wireField(last, "ended_at"), "?");
  const events = (pyOr(last.events, []) as unknown[]).length;
  return py`- 녹음 세션: ${sessions.length}개 · 마지막 종료 사유: ${reason} (${started} → ${ended}, 이벤트 ${events})`;
}

export function renderMeeting(meeting: Row, run: Row | null, versions: Row[] | null, sessions: Row[] | null = null): string {
  const lines = [py`# ${meeting.title}`, ""];
  lines.push(py`- id: ${meeting.id}`);
  const actual = wireField(meeting, "actual_duration_minutes");
  lines.push(
    py`- 일시: ${wireField(meeting, "scheduled_at")} · ${wireField(meeting, "duration_minutes")}분 예정` +
      (actual !== null && actual !== undefined ? py` (실제 ${actual}분)` : ""),
  );
  const attendees = pyOr(meeting.attendees, []) as Row[];
  const names = attendees.map((a) => pyStr(pyOr(a.name, a.email) || pyStr(a.id)));
  lines.push(`- 참석자(${names.length}): ${names.length ? names.join(", ") : "없음"}`);
  if (truthy(meeting.description)) lines.push(py`- 설명: ${meeting.description}`);

  const transcription = meeting.transcription;
  if (truthy(transcription)) {
    const detail: string[] = [];
    const seconds = wireField(transcription, "duration_seconds");
    if (seconds !== null && seconds !== undefined) detail.push(`${Math.floor(Math.trunc(Number(seconds)) / 60)}분`);
    const words = wireField(transcription, "word_count");
    if (words !== null && words !== undefined) detail.push(py`${words}단어`);
    const suffix = detail.length ? ` (${detail.join(", ")})` : "";
    lines.push(`- 전사: 있음${suffix}`);
  } else {
    lines.push("- 전사: 없음");
  }

  if (truthy(run)) {
    let runLine = py`- 최신 분석 run: ${run!.status}`;
    if (truthy(run!.stage)) runLine += py` / ${run!.stage}`;
    if (truthy(wireField(run, "finished_at"))) runLine += py` · 완료 ${wireField(run, "finished_at")}`;
    if (truthy(run!.error)) runLine += py` · 오류: ${run!.error}`;
    lines.push(runLine);
  } else {
    lines.push("- 최신 분석 run: 없음 (분석한 적 없음)");
  }

  if (versions === null) lines.push("- 분석 버전: 조회 불가 (토큰에 허용되지 않은 경로)");
  else if (!versions.length) lines.push("- 분석 버전: 없음");
  else {
    const summary = wireField(versions[0], "one_line_summary");
    lines.push(truthy(summary) ? py`- 최신 분석 버전 한 줄 요약: ${summary}` : "- 분석 버전: 있음");
  }
  lines.push(renderRecordingSessions(sessions));
  return lines.join("\n");
}

export function renderExcerpts(candidates: Row[]): string {
  if (!candidates.length) return "(근거 후보 없음)";
  const lines: string[] = [];
  for (const c of candidates) {
    lines.push(
      `- [${mmss(wireField(c, "start_ms"))}–${mmss(wireField(c, "end_ms"))}] ` + pyStr(pget(c, "excerpt", "")).trim(),
    );
    if (truthy(c.reason)) lines.push(py`  - 이유: ${c.reason}`);
  }
  return lines.join("\n");
}

// -- documents ---------------------------------------------------------------------------

export function renderDocumentTree(pages: Row[]): string {
  if (!pages.length) return "(위키 페이지 없음)";
  const ids = new Set(pages.map((p) => p.id));
  const byParent = new Map<unknown, Row[]>();
  for (const page of pages) {
    const parent = wireField(page, "parent_id");
    const key = ids.has(parent) ? parent : null;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key)!.push(page);
  }
  const cmp = (a: unknown, b: unknown) => ((a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0);
  for (const children of byParent.values()) {
    children.sort(
      (a, b) => cmp(wireField(a, "sort_order", 0), wireField(b, "sort_order", 0)) || cmp(pget(a, "title", ""), pget(b, "title", "")),
    );
  }
  const lines: string[] = [];
  const walk = (parent: unknown, depth: number) => {
    for (const page of byParent.get(parent) ?? []) {
      lines.push(py`${"  ".repeat(depth)}- ${page.title} (${wireField(page, "page_type")}) \`${page.id}\``);
      walk(page.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n");
}

export function renderDocument(page: Row): string {
  let header = py`# ${page.title}\n\n- id: ${page.id} · 유형: ${wireField(page, "page_type")}`;
  if (truthy(wireField(page, "meeting_id"))) header += py` · 회의: ${wireField(page, "meeting_id")}`;
  header += py` · 수정: ${wireField(page, "updated_at")}`;
  const body = pyStr(pyOr(wireField(page, "plain_text"), "")).trim();
  return `${header}\n\n${body ? body : "(본문 없음)"}`;
}

export function matchingLines(text: string, query: string, context = 0): string[] {
  const needle = query.toLowerCase();
  const lines = splitlines(text);
  const hits: string[] = [];
  lines.forEach((line, index) => {
    if (line.toLowerCase().includes(needle)) {
      const start = Math.max(0, index - context);
      const end = Math.min(lines.length, index + context + 1);
      hits.push(`L${index + 1}: ` + lines.slice(start, end).map((s) => s.trim()).join(" / "));
    }
  });
  return hits;
}

/** Pages whose title or plain text contains `query` (case-insensitive). */
export function renderDocumentSearch(query: string, pages: Row[]): string {
  const blocks: string[] = [];
  for (const page of pages) {
    const title = pyStr(pyOr(page.title, ""));
    const text = pyStr(pyOr(wireField(page, "plain_text"), ""));
    const hits = matchingLines(text, query);
    if (!title.toLowerCase().includes(query.toLowerCase()) && !hits.length) continue;
    const block = [py`## ${title} \`${page.id}\``];
    block.push(...hits.slice(0, 10).map((hit) => `- ${hit}`));
    if (hits.length > 10) block.push(`- … 외 ${hits.length - 10}줄`);
    blocks.push(block.join("\n"));
  }
  if (!blocks.length) return `'${query}' 일치 없음`;
  return blocks.join("\n\n");
}

export function renderRankedDocuments(query: string, results: Row[]): string {
  if (!results.length) return `'${query}' 일치 없음`;
  const lines: string[] = [];
  for (const r of results) {
    lines.push(py`- ${pget(r, "title", "")} \`${pget(r, "id", "")}\` (${pyOr(wireField(r, "pageType"), "")})`);
    if (truthy(r.snippet)) lines.push(py`  ${r.snippet}`);
  }
  return lines.join("\n");
}

// -- handoffs and questions ------------------------------------------------------------

/** `- KEY · state · role · trigger — summary  (id …; 맡음 who, lease …)`. */
export function handoffLine(h: Row): string {
  const role = pyOr(h.requestedRole, h.requested_role, "-");
  const trigger = pyOr(h.trigger, "agent");
  const state = pyOr(h.state, "open");
  const key = pyOr(h.ticketKey, h.ticket_key, "?");
  const summary = pyOr(h.summary, "");
  const who = pyOr(h.actorLabel, h.actor_label, "?");
  const when = pyOr(h.createdAt, h.created_at, "");
  const tail = [py`id ${h.id}`, py`${who} ${when}`.trim()];
  const holder = pyOr(h.claimedBy, h.claimed_by);
  const lease = pyOr(h.leaseExpiresAt, h.lease_expires_at);
  if (truthy(holder)) tail.push(py`맡음 ${holder}` + (truthy(lease) ? py` · lease ${lease}` : ""));
  const reason = pyOr(h.blockedReason, h.blocked_reason);
  if (truthy(reason)) tail.push(py`막힘: ${reason}`);
  const model = pyOr(h.toModel, h.to_model);
  if (truthy(model)) tail.push(py`모델 ${model}`); // requested model, only when set
  const blockers = pyOr(wireField(h, "blocked_by"), []) as unknown[];
  if (blockers.length) {
    const names = blockers.filter(isDict).map((b) => (truthy(b.manual) ? py`수동 (${pyOr(b.reason, "-")})` : pyStr(b.key)));
    tail.push("기다리는 중 " + names.join(", "));
  }
  return py`- ${key} · ${state} · ${role} · ${trigger} — ${summary}  (${tail.join("; ")})`;
}

export function renderHandoffs(rows: Row[]): string {
  if (!rows.length) return "(인계 없음)";
  return rows.map(handoffLine).join("\n");
}

function optionsText(row: Row): string {
  const options = pyOr(wireField(row, "options"), []) as unknown[];
  return options.length ? ` (선택: ${options.map(pyStr).join(" / ")})` : "";
}

/** `- [state · 항목] KEY 질문 (선택: …) — who when (id …) → /tickets?ticket=…`. */
export function questionLine(row: Row, withKey: boolean): string {
  const head = py`- [${wireField(row, "state")} · ${wireField(row, "rubric_label")}]`;
  const key = withKey ? py` ${wireField(row, "ticket_key")}` : "";
  return (
    py`${head}${key} ${wireField(row, "question")}${optionsText(row)} — ` +
    py`${pyOr(wireField(row, "asked_by_label"), "?")} ${wireField(row, "asked_at")} ` +
    py`(id ${wireField(row, "id")}) → /tickets?ticket=${wireField(row, "ticket_id")}`
  );
}

/** `- [state · 항목] 질문 (선택: …) — id` (ask_questions / readiness_refresh). */
export function questionBrief(row: Row): string {
  return (
    py`- [${wireField(row, "state")} · ${wireField(row, "rubric_label")}] ` +
    py`${wireField(row, "question")}${optionsText(row)} — ${wireField(row, "id")}`
  );
}

export function renderQuestions(rows: Row[]): string {
  if (!rows.length) return "(질문 없음)";
  return rows.map((row) => questionLine(row, true)).join("\n");
}

export function renderHandoffBrief(h: Row): string {
  const key = pyOr(h.ticketKey, h.ticket_key, "?");
  const holder = pyOr(h.claimedBy, h.claimed_by);
  const lease = pyOr(h.leaseExpiresAt, h.lease_expires_at);
  const parts = [py`${key} 인계 ${h.id} → ${h.state}`];
  if (truthy(holder)) parts.push(py`맡음 ${holder}`);
  if (truthy(lease) && h.state === "claimed") parts.push(py`lease ${lease}`);
  return parts.join(" · ");
}

// -- meeting search -----------------------------------------------------------------------

export const MEETING_STATUS_LABELS: Record<string, string> = {
  scheduled: "예정",
  in_progress: "진행 중",
  ended: "종료",
  cancelled: "캘린더에서 취소됨",
};

/** `status` from the list flags when present (upcoming rows), else the row's own `status`. */
export function meetingStatus(row: Row): unknown {
  if (truthy(wireField(row, "calendar_cancelled_at"))) return "cancelled";
  if (truthy(wireField(row, "has_ended"))) return "ended";
  if (truthy(wireField(row, "has_started"))) return "in_progress";
  if (wireField(row, "has_started") === false) return "scheduled";
  return wireField(row, "status");
}

function label(labels: Record<string, string>, value: unknown, fallback: unknown): unknown {
  return typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : fallback;
}

/** `- 2026-10-13 10:00 · 데일리 스크럼 · 종료 · 참석 3 — 한 줄 요약 (id …)` (summary only when present). */
export function meetingRowLine(row: Row): string {
  const status = meetingStatus(row);
  const shown = label(MEETING_STATUS_LABELS, status, pyOr(status, "?"));
  const attendees = pyOr(row.attendees, []) as unknown[];
  const summary = wireField(row, "one_line_summary");
  return (
    py`- ${kstMinutes(wireField(row, "scheduled_at"))} · ${row.title} · ${shown}` +
    ` · 참석 ${attendees.length}` +
    (truthy(summary) ? py` — ${summary}` : "") +
    py` (id ${row.id})`
  );
}

export function renderMeetingList(rows: Row[]): string {
  if (!rows.length) return "(회의 없음)";
  return rows.map(meetingRowLine).join("\n");
}

// -- outcomes ---------------------------------------------------------------------------------

export const OUTCOME_STAGE_LABELS: Record<string, string> = {
  draft: "초안",
  executing: "실행 중",
  observing: "결과 확인",
  closed: "완료",
  paused: "보류",
  stopped: "중단",
};

function ticketRefs(rows: unknown): string[] {
  return ((pyOr(rows, []) as Row[]) ?? []).map((t) => py`  - ${t.key} · ${t.status} — ${t.title}`);
}

export function outcomeLine(row: Row): string {
  const stage = wireField(row, "stage");
  const result = wireField(row, "result_status");
  const tail = truthy(result) ? py` · ${result}` : "";
  return (
    py`- ${row.key} · ${label(OUTCOME_STAGE_LABELS, stage, stage)}${tail} — ${row.title}` +
    py` (티켓 ${(pyOr(row.tickets, []) as unknown[]).length}, id ${row.id})`
  );
}

export function renderOutcomeList(rows: Row[]): string {
  if (!rows.length) return "(아웃컴 없음)";
  return rows.map(outcomeLine).join("\n");
}

export function renderOutcome(row: Row): string {
  const stage = wireField(row, "stage");
  const lines = [
    py`# ${row.key} ${row.title}`,
    "",
    py`- id: ${row.id} · revision ${row.revision}`,
    py`- 상태: ${label(OUTCOME_STAGE_LABELS, stage, stage)} · 결과: ${pyOr(wireField(row, "result_status"), "-")}`,
    py`- 책임자: ${pyOr(wireField(row, "owner_name"), "없음")}`,
    py`- 일정: ${pyOr(wireField(row, "start_date"), "?")} → ${pyOr(wireField(row, "target_date"), "?")}` +
      py` · 검토 ${pyOr(wireField(row, "review_at"), "-")}`,
  ];
  for (const [title, name] of [
    ["설명", "description"],
    ["범위", "scope"],
    ["검증 방법", "verification_method"],
    ["목표", "target"],
    ["투자 한도", "investment_limit"],
  ]) {
    const value = wireField(row, name);
    if (truthy(value)) lines.push("", `## ${title}`, pyStr(value));
  }
  const refs = ticketRefs(row.tickets);
  lines.push("", `## 소속 티켓 (${(pyOr(row.tickets, []) as unknown[]).length})`, ...(refs.length ? refs : ["  (없음)"]));
  const evidence = pyOr(row.evidence, []) as Row[];
  if (evidence.length) {
    lines.push("", `## 근거 (${evidence.length})`);
    lines.push(...evidence.map((e) => py`  - ${e.body}` + (truthy(e.url) ? py` <${e.url}>` : "")));
  }
  const judgements = pyOr(row.judgements, []) as Row[];
  if (judgements.length) {
    lines.push("", `## 판정 (${judgements.length})`);
    lines.push(...judgements.map((j) => py`  - ${j.result}: ${j.rationale}`));
  }
  return lines.join("\n");
}

// -- ticket evidence -----------------------------------------------------------------------------

export function renderTicketEvidence(rows: Row[]): string {
  if (!rows.length) return "(근거 없음)";
  return rows
    .map((e) => {
      const where = pyOr(wireField(e, "meeting_title"), wireField(e, "meeting_id"), "-");
      const start = wireField(e, "start_ms");
      const at = start !== null && start !== undefined ? ` [${mmss(start)}–${mmss(wireField(e, "end_ms"))}]` : "";
      const speaker = truthy(e.speaker) ? py` ${e.speaker}:` : "";
      return py`- ${where}${at}${speaker} ${e.excerpt} (${e.source}, id ${e.id})`;
    })
    .join("\n");
}

// -- search ----------------------------------------------------------------------------------------

export function renderSearch(data: Row): string {
  const results = pyOr(data.results, []) as Row[];
  if (!results.length) {
    return "(검색 결과 없음)" + (truthy(wireField(data, "content_ready", true)) ? "" : " — 내용 색인 준비 전이라 제목만 찾았어요");
  }
  const lines: string[] = [];
  for (const r of results) {
    const key = wireField(r, "ticket_key");
    const keyLabel = truthy(key) ? py`${key} ` : "";
    const status = truthy(r.status) ? py` · ${r.status}` : "";
    lines.push(
      py`- [${r.kind}] ${keyLabel}${r.title}${status} · ${pyOr(wireField(r, "project_key"), "-")}` +
        py` · ${pyOr(wireField(r, "date"), "-")} (id ${r.id})`,
    );
    for (const hit of (pyOr(r.hits, []) as Row[]).slice(0, 3)) {
      const anchorMs = wireField(hit, "anchor_ms");
      const anchor = anchorMs !== null && anchorMs !== undefined ? ` @${mmss(anchorMs)}` : "";
      lines.push(py`  - ${wireField(hit, "item_kind")}${anchor}: ${hit.snippet}`);
    }
  }
  return lines.join("\n");
}

// -- doc updates --------------------------------------------------------------------------------------

/** Plain text of TipTap nodes (blocks joined by newlines). */
export function nodeText(nodes: unknown): string {
  if (Array.isArray(nodes)) return nodes.map(nodeText).filter(Boolean).join("\n");
  if (!isDict(nodes)) return "";
  if (nodes.type === "text") return pyStr(pyOr(nodes.text, ""));
  const inner = pyOr(nodes.content, []);
  const sep = ["bulletList", "orderedList", "taskList", "doc"].includes(nodes.type) ? "\n" : "";
  return (Array.isArray(inner) ? inner : []).map(nodeText).filter(Boolean).join(sep);
}

export function docUpdateLine(row: Row): string {
  let text = nodeText(pyOr(wireField(row, "new_content"), [])).trim().replaceAll("\n", " / ");
  if (cpLen(text) > 300) text = cut(text, 300) + "…";
  const meeting = wireField(row, "meeting_title");
  return (
    py`- [${row.state}] ${row.op} @ ${pyOr(wireField(row, "anchor_heading"), "-")}: ${text || "(내용 없음)"}` +
    py` (id ${row.id}, 페이지 ${wireField(row, "page_id")}` +
    (truthy(meeting) ? py`, 회의 ${meeting}` : "") +
    ")"
  );
}

export function renderDocUpdates(rows: Row[]): string {
  if (!rows.length) return "(문서 업데이트 없음)";
  return rows.map(docUpdateLine).join("\n");
}
