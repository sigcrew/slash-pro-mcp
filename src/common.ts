/** Shared helpers for the tool modules: tool definitions, argument checks, annotations, constants. */

import type { SlashClient } from "./client.js";
import { SlashApiError } from "./client.js";
import { TimeoutError, TransportError, ValueError } from "./errors.js";
import { cut } from "./render.js";

export type Args = Record<string, any>;
export type Schema = Record<string, unknown>;

export interface Annotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: Annotations;
  handler: (args: Args) => Promise<string>;
}

export type Register = (tools: ToolDef[], client: SlashClient) => void;

// MCP hints (https://modelcontextprotocol.io/specification/server/tools). A write without an
// explicit destructiveHint=false would be read as destructive.
// openWorldHint=false: every tool talks only to the configured SLASH workspace.
export const READ: Annotations = { readOnlyHint: true, openWorldHint: false };
export const WRITE: Annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const WRITE_IDEMPOTENT: Annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const DESTRUCTIVE: Annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
export const DESTRUCTIVE_IDEMPOTENT: Annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// -- argument schemas (the JSON Schema the 0.2.x Python server published, key order included) -----

export const STR: Schema = { type: "string" };
export const OPT_STR: Schema = { anyOf: [{ type: "string" }, { type: "null" }], default: null };
export const OPT_INT: Schema = { anyOf: [{ type: "integer" }, { type: "null" }], default: null };
export const OPT_BOOL: Schema = { anyOf: [{ type: "boolean" }, { type: "null" }], default: null };
export const STR_LIST: Schema = { items: { type: "string" }, type: "array" };
export const OPT_STR_LIST: Schema = { anyOf: [STR_LIST, { type: "null" }], default: null };
export const OBJ_LIST: Schema = { items: { additionalProperties: true, type: "object" }, type: "array" };
export const strDefault = (value: string): Schema => ({ default: value, type: "string" });
export const intDefault = (value: number): Schema => ({ default: value, type: "integer" });
export const boolDefault = (value: boolean): Schema => ({ default: value, type: "boolean" });
export const choice = (values: string[], fallback?: string): Schema =>
  fallback === undefined ? { enum: values, type: "string" } : { default: fallback, enum: values, type: "string" };

/** Add a tool; parameters without a `default` are required. */
export function defineTool(
  tools: ToolDef[],
  name: string,
  annotations: Annotations,
  description: string,
  properties: Record<string, Schema>,
  handler: (args: Args) => Promise<string>,
): void {
  const required = Object.keys(properties).filter((key) => !("default" in properties[key]));
  const inputSchema = required.length ? { properties, required, type: "object" } : { properties, type: "object" };
  tools.push({ name, description, inputSchema, annotations, handler });
}

// -- limits and constants ---------------------------------------------------------------------

/** Deadlines; tests lower them. */
export const toolLimits = {
  /** A tool may make several requests, each with its own 60 s deadline. */
  toolDeadlineMs: 120_000,
  followUpMarginMs: 5_000,
};
export const MAX_RESULT_CHARS = 200_000; // one tool result; a longer one is cut (`render.truncate`)
export const MAX_KEYS = 50; // ticket keys per mark_deployed call
export const MAX_LINKED_KEYS = 20; // follows origins (create_ticket) and ticket_keys (create_prd)

/** Failures of a follow-up step after a create; caught so the result still names what was created. */
export function isFollowUpError(error: unknown): boolean {
  return (
    error instanceof SlashApiError ||
    error instanceof TransportError ||
    error instanceof TimeoutError ||
    error instanceof ValueError ||
    error instanceof SyntaxError
  );
}

/** Milliseconds left for the steps after a create: they end before the tool's own deadline. */
export function followUpMs(startedMs: number): number {
  return startedMs + toolLimits.toolDeadlineMs - toolLimits.followUpMarginMs - Date.now();
}

export const DEFAULT_LIST_STATUSES = ["todo", "in_progress"];
// list filters
export const TICKET_STATUSES = ["backlog", "todo", "in_progress", "review", "done", "canceled"];
// what a write may set; canceling needs a reason, chosen in the web app's cancel dialog
export const WRITABLE_TICKET_STATUSES = ["backlog", "todo", "in_progress", "review", "done"];
export const CANCELED_WRITE_ERROR = "canceled는 여기서 설정할 수 없음: 취소 사유는 웹 앱에서 선택";
export const TICKET_PRIORITIES = ["low", "medium", "high", "urgent"];
export const RELATION_KINDS = ["follows", "blocks"];
export const HANDOFF_ROLES = ["builder", "verifier", "planner"];
export const HANDOFF_TRIGGERS = ["human", "agent"];
export const HANDOFF_STATES = ["open", "claimed", "input_required", "completed", "blocked", "expired", "canceled"];
// readiness questions
export const RUBRIC_KEYS = ["goal", "scope", "acceptance", "evidence", "open_questions"];
const RUBRIC_KEY_ALIASES: Record<string, string> = {
  목표: "goal",
  왜: "goal",
  범위: "scope",
  완료조건: "acceptance",
  "완료 조건": "acceptance",
  근거: "evidence",
  열린질문: "open_questions",
  "열린 질문": "open_questions",
};
export const QUESTION_STATES = ["open", "answered", "dismissed", "waived"];
// words that clear the assignee / due date in update_ticket
export const CLEAR_WORDS = ["없음", "none", "null", "-"];

/** Document section (fixed root) → server page_type. `product` maps to the project's single strategy page. */
export const DOCUMENT_SECTIONS: Record<string, string> = {
  product: "product",
  "feature-specs": "feature_spec",
  "technical-docs": "technical",
  decisions: "decision",
  notes: "note",
  meetings: "meeting",
  perspectives: "perspective",
};

/** Accept the English key or its Korean label; anything else is a ValueError. */
export function rubricKey(value: string): string {
  const raw = value.trim();
  const key = Object.hasOwn(RUBRIC_KEY_ALIASES, raw) ? RUBRIC_KEY_ALIASES[raw] : raw.toLowerCase();
  if (!RUBRIC_KEYS.includes(key)) throw new ValueError(`알 수 없는 rubric_key: ${value} (허용: ${RUBRIC_KEYS.join(", ")})`);
  return key;
}

/** `"todo|review"` / `"todo,review"` → list; `"all"` → null; null → default. */
export function splitStatuses(status: string | null): string[] | null {
  if (status === null || !status.trim()) return [...DEFAULT_LIST_STATUSES];
  if (status.trim().toLowerCase() === "all") return null;
  const parts = status
    .replaceAll("|", ",")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const unknown = parts.filter((p) => !TICKET_STATUSES.includes(p));
  if (unknown.length) throw new ValueError(`알 수 없는 status: ${unknown.join(", ")} (허용: ${TICKET_STATUSES.join(", ")})`);
  return parts;
}

export function checkChoice(name: string, value: string, allowed: string[]): string {
  value = value.trim().toLowerCase();
  if (!allowed.includes(value)) throw new ValueError(`알 수 없는 ${name}: ${cut(value, 40)} (허용: ${allowed.join(", ")})`);
  return value;
}

/** Status a write tool may set; `canceled` gets a pointer to the web app. */
export function checkWritableStatus(value: string): string {
  if (value.trim().toLowerCase() === "canceled") throw new ValueError(CANCELED_WRITE_ERROR);
  return checkChoice("status", value, WRITABLE_TICKET_STATUSES);
}

/** A `YYYY-MM-DD` date (or `YYYYMMDD`), as sent to the server. */
export function checkDueDate(value: string): string {
  const raw = value.trim();
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(raw);
  if (m && (raw.length === 8 || raw.length === 10)) {
    const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (+m[1] >= 1 && date.getUTCMonth() === +m[2] - 1 && date.getUTCDate() === +m[3]) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  throw new ValueError(`날짜는 YYYY-MM-DD 형식이어야 함: ${cut(raw, 40)}`);
}

/** Ticket keys, stripped and upper-cased, empty ones dropped, at most `limit`. */
export function checkKeys(keys: string[] | null, limit = MAX_KEYS): string[] {
  const cleaned = (keys ?? []).filter((k) => k.trim()).map((k) => k.trim().toUpperCase());
  if (cleaned.length > limit) throw new ValueError(`티켓 키는 한 번에 최대 ${limit}개`);
  return cleaned;
}
