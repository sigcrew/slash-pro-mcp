/**
 * Thin HTTP client for the SLASH REST API.
 *
 * Every call carries `Authorization: Bearer <token>`; `X-Requested-By` only when an explicit
 * requester is configured (the server derives it from the token owner otherwise), and
 * `X-Agent-Model` when an agent model is configured. Ticket writes go through `ticketWrite`, which
 * fetches the ticket by key, sends its `ETag` as `If-Match`, and retries once on a 409 version
 * conflict. Non-2xx replies become `SlashApiError` whose text carries the server's `message` and
 * `errors[]` verbatim — never request headers.
 *
 * Safety: TLS verification is always on (`NODE_TLS_REJECT_UNAUTHORIZED=0` stops startup), redirects
 * are never followed, each request has an overall `limits.requestDeadlineMs`, response bodies are
 * capped at `limits.maxResponseBytes` (no compression), and every path segment goes through
 * `pathSegment`.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { SlashConfig } from "./config.js";
import { TimeoutError, TransportError, ValueError } from "./errors.js";
import { cut, isDict, pget, pyOr, pyRepr, pyStr, truthy, untrusted, wireField, type Row } from "./render.js";
import { parseUuid } from "./uuid.js";

/** Deadlines and caps; tests lower them. */
export const limits = {
  requestDeadlineMs: 60_000,
  maxResponseBytes: 10 * 1024 * 1024,
};
export const RULES_PATH = "/documents/agent-instructions";
export const RULES_PAGE_REFUSED = "이 페이지는 웹 앱에서 사람만 고칠 수 있음";
const RAW_BODY_PREVIEW = 300;
const MAX_ERROR_MESSAGE = 2000;
const MAX_SHOWN_ID = 40;
const MAX_ERROR_LINES = 20;
const MAX_ERROR_LINE = 500;
const ME = ["me", "나", "내"];
const MAX_CANDIDATES = 10;
// Ids, ticket keys and calendar event ids: no `/`, `?`, `#`, `%` or leading dot.
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,255}$/;

export type Fetch = typeof fetch;

// -- deadlines ---------------------------------------------------------------------------

const ambient = new AsyncLocalStorage<AbortSignal>();

/** The signal of the innermost `withDeadline` around the current call, if any. */
export function currentSignal(): AbortSignal | undefined {
  return ambient.getStore();
}

/**
 * Run `fn` with a deadline of `ms`: requests it makes are aborted when the deadline (or an outer
 * one) passes, and the returned promise rejects with `TimeoutError` at the deadline even if `fn`
 * is busy elsewhere.
 */
export async function withDeadline<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const parent = ambient.getStore();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  parent?.addEventListener("abort", onAbort);
  if (parent?.aborted) controller.abort();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError());
    }, Math.max(0, ms));
  });
  try {
    return await Promise.race([ambient.run(controller.signal, fn), expired]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onAbort);
  }
}

// -- ids -----------------------------------------------------------------------------------

/**
 * Validate one URL path segment and percent-encode it, so a model cannot inject path traversal
 * (`../x`) or a query string (`a?b=c`). `name` names a tool argument; without it the value came from
 * the server and is never repeated.
 */
export function pathSegment(value: unknown, name?: string): string {
  const text = pyStr(value).trim();
  if (!SEGMENT.test(text)) {
    if (name === undefined) throw new ValueError("서버가 잘못된 id를 돌려줌");
    throw new ValueError(`잘못된 ${name}: ${pyRepr(cut(text, 80))}`);
  }
  return encodeURIComponent(text);
}

/**
 * A server-returned id for a result line: the canonical UUID, or the id if it is a short plain path
 * segment (≤40 chars, no spaces or markup); anything else is fenced.
 */
export function shownId(value: unknown): string {
  const text = pyStr(value).trim();
  const uuid = parseUuid(text);
  if (uuid) return uuid;
  if (text.length <= MAX_SHOWN_ID && SEGMENT.test(text)) return text;
  return untrusted("server id", cut(text, 100));
}

/** One spelling per id: a UUID in any accepted form becomes its canonical string, anything else is stripped and lowercased. */
export function canonicalId(value: unknown): string {
  const text = pyStr(value).trim();
  return parseUuid(text) ?? text.toLowerCase();
}

// -- responses and errors ---------------------------------------------------------------------

export interface SlashResponse {
  status: number;
  data: any;
  text: string;
  etag: string | null;
  /** Server-side warnings from `X-Echo-Warnings` (percent-encoded JSON array); the request succeeded. */
  warnings: string[];
}

function headerWarnings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(decodeURIComponent(raw));
    return Array.isArray(value) ? value.map(pyStr) : [];
  } catch {
    return [];
  }
}

/** A non-2xx reply; `toString()` is the message the tool returns to the agent. */
export class SlashApiError extends Error {
  override name = "SlashApiError";
  constructor(
    readonly status: number,
    message: string,
    readonly errors: string[] = [],
    /** The server's string error code (e.g. `not_empty`), when it sends one. */
    readonly code: string | null = null,
    readonly candidates: string[] = [],
  ) {
    super(message);
  }

  override toString(): string {
    const lines = [`HTTP ${this.status}: ${this.message}`];
    if (this.code) lines.push(`code: ${this.code}`);
    lines.push(...this.errors);
    if (this.candidates.length) lines.push("후보: " + this.candidates.slice(0, MAX_CANDIDATES).join(", "));
    if (this.status === 401) lines.push("토큰이 만료(90일)됐거나 폐기됐을 수 있음: 웹 앱에서 새로 발급");
    return lines.join("\n");
  }
}

/** 409 on a ticket write: the ticket changed elsewhere since we read it. */
export class VersionConflict extends SlashApiError {
  override name = "VersionConflict";
  constructor(status: number, message: string, errors: string[], readonly etag: string | null) {
    super(status, message, errors);
  }
}

/** A lookup this server does client-side (project key, document) found nothing. */
export class NotFound extends SlashApiError {
  override name = "NotFound";
  constructor(message: string) {
    super(404, message);
  }
}

function errorLines(payload: Row): string[] {
  let errors = payload.errors;
  if ((errors === null || errors === undefined) && Array.isArray(payload.detail)) errors = payload.detail;
  if (!Array.isArray(errors)) return [];
  return errors.map((error) => {
    if (!isDict(error)) return pyStr(error);
    const loc = pyOr(error.loc, error.field, "request");
    const field = Array.isArray(loc) ? loc.map(pyStr).join(".") : pyStr(loc);
    return `${field}: ${pyStr(pyOr(error.msg, error.message, error.reason, "invalid"))}`;
  });
}

/** Build the error an agent sees from a failed response body. */
export function parseError(status: number, text: string, etag: string | null = null): SlashApiError {
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = null;
  }
  let message: string;
  let errors: string[] = [];
  let code: string | null = null;
  let candidates: string[] = [];
  if (!isDict(payload)) {
    message = cut(text || "요청 실패", RAW_BODY_PREVIEW);
  } else {
    if (typeof payload.code === "string") code = cut(payload.code, 100);
    if (Array.isArray(payload.candidates)) candidates = payload.candidates.slice(0, MAX_CANDIDATES).map((c) => cut(pyStr(c), 200));
    let raw = payload.message;
    if (!truthy(raw)) raw = typeof payload.detail === "string" ? payload.detail : "요청 실패";
    errors = errorLines(payload)
      .slice(0, MAX_ERROR_LINES)
      .map((line) => cut(line, MAX_ERROR_LINE));
    message = cut(pyStr(raw), MAX_ERROR_MESSAGE);
  }
  if (status === 409 && message === "version_conflict") return new VersionConflict(status, message, errors, etag);
  return new SlashApiError(status, message, errors, code, candidates);
}

async function readCapped(response: Response): Promise<Uint8Array> {
  const encoding = (response.headers.get("Content-Encoding") ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity") {
    // We ask for `identity`; a compressed body could inflate past the cap.
    throw new SlashApiError(response.status, `압축 응답 거부 (${cut(encoding, 20)})`);
  }
  const declared = response.headers.get("Content-Length") ?? "";
  if (/^\d+$/.test(declared) && Number(declared) > limits.maxResponseBytes) {
    throw new SlashApiError(response.status, "응답이 너무 큼");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  for (;;) {
    const { done, value } = reader ? await reader.read() : { done: true, value: undefined };
    if (done) break;
    total += value.byteLength;
    if (total > limits.maxResponseBytes) {
      reader!.cancel().catch(() => {}); // not awaited: a cancel can wait on other readers of the stream
      throw new SlashApiError(response.status, "응답이 너무 큼");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface RequestOptions {
  json?: unknown;
  params?: Record<string, string | number | string[]>;
  headers?: Record<string, string>;
  /** false: `path` is relative to the API root instead of `/workspaces/{ws}`. */
  workspace?: boolean;
}

export class SlashClient {
  config: SlashConfig;
  readonly fetch: Fetch;
  /** Notes (id → kind) and evidence this process created (`canonicalId`): the only ones it may edit or delete. */
  readonly ownNotes = new Map<string, string>();
  readonly ownEvidenceIds = new Set<string>();
  /** The token owner `{id, name}`; startup seeds it from `GET /api-tokens/me`. */
  #me: Row | null;

  constructor(config: SlashConfig, options: { fetch?: Fetch; me?: Row | null } = {}) {
    this.config = config;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.#me = options.me ?? null;
  }

  rememberNote(data: unknown, kind: string): void {
    if (isDict(data) && truthy(data.id)) this.ownNotes.set(canonicalId(data.id), kind);
  }

  // -- low level ----------------------------------------------------------------

  #headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/markdown;q=0.9, */*;q=0.1",
      // No compression: the size cap then bounds what the server can make us inflate.
      "Accept-Encoding": "identity",
    };
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`; // empty only for `login`
    // Header values travel as bytes; non-ASCII (e.g. 한글) is sent as UTF-8, like curl and the shell skill.
    if (this.config.requestedBy) headers["X-Requested-By"] = Buffer.from(this.config.requestedBy, "utf8").toString("latin1");
    if (this.config.modelId) headers["X-Agent-Model"] = this.config.modelId;
    return headers;
  }

  /** Send one request. `path` is relative to `/workspaces/{ws}` unless `workspace: false`. */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<SlashResponse> {
    const { json, params, headers, workspace = true } = options;
    if (workspace && !this.config.workspaceId) throw new Error("workspace id not resolved");
    let url = this.config.api + (workspace ? `/workspaces/${this.config.workspaceId}` : "") + path;
    if (params) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        for (const item of Array.isArray(value) ? value : [value]) query.append(key, String(item));
      }
      if (query.size) url += `?${query}`;
    }
    const init: RequestInit = { method, headers: { ...this.#headers(), ...headers }, redirect: "manual" };
    if (json !== undefined && json !== null) {
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    }

    const controller = new AbortController();
    const parent = ambient.getStore();
    const onAbort = () => controller.abort();
    parent?.addEventListener("abort", onAbort);
    if (parent?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), limits.requestDeadlineMs);
    let response: Response;
    let content: Uint8Array;
    try {
      // Raced against the abort too, so a deadline holds even if `fetch` ignores its signal.
      const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new TimeoutError()), { once: true }));
      aborted.catch(() => {});
      response = await Promise.race([this.fetch(url, { ...init, signal: controller.signal }), aborted]);
      content = await readCapped(response);
    } catch (error) {
      if (error instanceof SlashApiError) throw error;
      if (controller.signal.aborted) throw new TimeoutError();
      throw new TransportError(error);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    }

    const etag = response.headers.get("ETag");
    let text = new TextDecoder("utf-8").decode(content);
    // Defense in depth: never hand our own token back to the model, even if a server sends it back.
    const token = this.config.token;
    const redact = (s: string) => (token ? s.replaceAll(token, "[REDACTED]") : s);
    text = redact(text);
    if (!(200 <= response.status && response.status < 300)) {
      // 3xx included: redirects are not followed, so a moved API is an error.
      throw parseError(response.status, text, etag);
    }
    let data: unknown = null;
    if ((response.headers.get("Content-Type") ?? "").includes("json") && text) {
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        // The parser's message quotes part of the body: report a fixed text instead.
        throw new ValueError("서버 응답이 올바른 JSON이 아님");
      }
      data = isDict(payload) && Object.hasOwn(payload, "data") ? payload.data : payload;
    }
    return {
      status: response.status,
      data,
      text,
      etag,
      warnings: headerWarnings(response.headers.get("X-Echo-Warnings")).map(redact),
    };
  }

  async getData(path: string, options: Omit<RequestOptions, "json"> = {}): Promise<any> {
    return (await this.request("GET", path, options)).data;
  }

  async getText(path: string, options: Omit<RequestOptions, "json"> = {}): Promise<string> {
    return (await this.request("GET", path, options)).text;
  }

  /**
   * `GET /documents/agent-instructions`: `{pageId, title, body, truncated}`, or null when the
   * workspace has none. Throws on any failure, including a reply of another shape.
   */
  async fetchRules(): Promise<Row | null> {
    const data = await this.getData(RULES_PATH);
    if (data !== null && data !== undefined && !isDict(data)) throw new ValueError("unexpected workspace rules reply");
    return data ?? null;
  }

  /**
   * Canonical page id for a document write, never the workspace rules page. The rules page is looked
   * up again on every call (it can be designated or changed at any time); if that lookup fails, the
   * write is refused (fail closed).
   */
  async writablePage(pageId: unknown): Promise<string> {
    const canonical = parseUuid(pyStr(pageId).trim());
    if (!canonical) throw new ValueError(`잘못된 page_id: ${pyRepr(cut(pyStr(pageId), 80))}`);
    let rulesId: string | null;
    try {
      const rules = await this.fetchRules();
      if (rules !== null && !Object.hasOwn(rules, "pageId") && !Object.hasOwn(rules, "page_id")) {
        throw new ValueError("workspace rules reply has no page id"); // unknown shape: fail closed
      }
      const rulesPage = rules !== null ? wireField(rules, "page_id") : null;
      rulesId = null;
      if (truthy(rulesPage)) {
        rulesId = parseUuid(pyStr(rulesPage));
        if (!rulesId) throw new ValueError("badly formed hexadecimal UUID string");
      }
    } catch (error) {
      const kind = error instanceof Error ? error.name : "Error";
      throw new ValueError(`위키 쓰기 거부: 워크스페이스 규칙 페이지를 확인하지 못함(${kind}). 다시 시도`);
    }
    if (canonical === rulesId) throw new ValueError(RULES_PAGE_REFUSED);
    return canonical;
  }

  // -- lookups ------------------------------------------------------------------

  async listProjects(): Promise<Row[]> {
    return [...(pyOr(await this.getData("/projects"), []) as Row[])];
  }

  async resolveProject(projectKey: string): Promise<Row> {
    const wanted = projectKey.trim().toUpperCase();
    for (const project of await this.listProjects()) {
      if (pyStr(pget(project, "key", "")).toUpperCase() === wanted) return project;
    }
    throw new NotFound(`프로젝트 없음: ${projectKey}`);
  }

  async getTicketByKey(key: string, options: { includeNotes?: boolean } = {}): Promise<SlashResponse> {
    const segment = pathSegment(key.toUpperCase(), "ticket key");
    return this.request("GET", `/tickets/by-key/${segment}`, options.includeNotes ? { params: { include: "notes" } } : {});
  }

  // -- optimistic-locked writes ---------------------------------------------------

  /**
   * GET the ticket → `If-Match: <ETag>` → write; on 409 re-read and retry once. `body` may be a
   * function of the freshly read ticket, so a retry rebuilds it.
   */
  async ticketWrite(key: string, method: string, subpath: string, body: Row | null | ((ticket: Row) => unknown)): Promise<SlashResponse> {
    let current = await this.getTicketByKey(key);
    for (const attempt of [1, 2]) {
      try {
        return await this.request(method, `/tickets/${pathSegment(current.data.id)}${subpath}`, {
          json: typeof body === "function" ? (body as (t: Row) => unknown)(current.data) : body,
          headers: current.etag ? { "If-Match": current.etag } : {},
        });
      } catch (error) {
        if (!(error instanceof VersionConflict)) throw error;
        if (attempt === 2) {
          throw new VersionConflict(
            409,
            `${key.toUpperCase()}: 쓰는 동안 다른 곳에서 두 번 바뀜: get_ticket으로 다시 읽고 재시도`,
            [error.message, ...error.errors],
            error.etag,
          );
        }
        current = await this.getTicketByKey(key);
      }
    }
    throw new Error("unreachable");
  }

  // -- people ---------------------------------------------------------------------

  /**
   * A person (name, user id, or me/나/내 = the token owner) → `{id, name}`, chosen from active
   * members (`GET /assignees`). me → the startup token owner, else `GET /assignees/me`, cached per
   * process. Same id wins; otherwise an exact name match (ignoring spaces and case); otherwise a name
   * containing `value`, if exactly one. None or several → `ValueError` listing candidates.
   */
  async resolveAssignee(value: string): Promise<Row> {
    const wanted = value.trim();
    if (ME.includes(wanted.toLowerCase())) {
      if (this.#me === null) this.#me = await this.getData("/assignees/me");
      return this.#me!;
    }
    const members = [...(pyOr(await this.getData("/assignees"), []) as Row[])];
    for (const member of members) if (pyStr(member.id) === wanted) return member;

    const squeeze = (text: unknown) => pyStr(pyOr(text, "")).replace(/\s+/g, "").toLowerCase();
    const needle = squeeze(wanted);
    const exact = members.filter((m) => squeeze(m.name) === needle);
    const partial = exact.length ? exact : members.filter((m) => needle && squeeze(m.name).includes(needle));
    if (partial.length === 1) return partial[0];
    if (partial.length) {
      const names = partial.map((m) => `${pyStr(m.name)}(${pyStr(m.id)})`).join(", ");
      throw new ValueError(`'${wanted}'에 맞는 멤버가 여럿: user id로 지정\n${untrusted("members", names)}`);
    }
    const names = members.map((m) => pyStr(pyOr(m.name, m.id))).join(", ") || "(없음)";
    throw new ValueError(`'${wanted}'에 맞는 활성 멤버 없음. 멤버:\n${untrusted("members", names)}`);
  }
}
