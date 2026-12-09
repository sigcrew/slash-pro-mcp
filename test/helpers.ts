/**
 * Fake REST API (a `fetch` replacement) and tool-call helpers for the tests. Nothing here touches the
 * network. Importing this module points `HOME` at an empty directory and clears `SLASH_PRO_*`, so no
 * test can read a real token file (each test file runs in its own process).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { SlashClient } from "../src/client.js";
import { SlashConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

export const HOME = mkdtempSync(join(tmpdir(), "slash-pro-home-"));
process.env.HOME = HOME;
for (const name of Object.keys(process.env)) if (name.startsWith("SLASH_PRO_")) delete process.env[name];

export const API = "https://api.test/api";
const API_ROOT_PATH = "/api";
export const WS = "00000000-0000-7000-8000-000000000010";
export const TOKEN = "et_test_token_value";
export const AGENT = "Test Agent";

// A subset of the server's API-token scope table (see fixtures/README.md): "METHOD /path/{param}" →
// scope (null = no token access). Every request the fake serves must match a route with a scope.
export const ROUTE_SCOPES: Record<string, string | null> = JSON.parse(
  readFileSync(new URL("../../test/fixtures/route_scopes.json", import.meta.url), "utf8"),
);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ROUTE_PATTERNS = Object.keys(ROUTE_SCOPES).map((route) => {
  const [method, path] = route.split(" ");
  const pattern = new RegExp("^" + path.split("/").map((p) => (p.startsWith("{") ? "[^/]+" : escape(p))).join("/") + "$");
  return { method, pattern, route };
});

/** The server route a wire path (without the API root) maps to; literal segments win. */
export function routeTemplate(method: string, path: string): string | null {
  const matches = ROUTE_PATTERNS.filter((r) => r.method === method && r.pattern.test(path)).map((r) => r.route);
  if (!matches.length) return null;
  return matches.reduce((best, r) => (r.split("{").length < best.split("{").length ? r : best));
}

export function jsonResponse(
  status: number,
  data: unknown = null,
  options: { etag?: string; raw?: unknown; headers?: Record<string, string> } = {},
): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...options.headers };
  if (options.etag) headers.ETag = options.etag;
  return new Response(JSON.stringify(options.raw !== undefined ? options.raw : { data }), { status, headers });
}

export function textResponse(status: number, text: string, options: { etag?: string } = {}): Response {
  const headers: Record<string, string> = { "Content-Type": "text/markdown; charset=utf-8" };
  if (options.etag) headers.ETag = options.etag;
  return new Response(text, { status, headers });
}

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
}

export interface FakeRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
}

export type Handler = (request: FakeRequest) => Response | Promise<Response>;

/** Route table keyed by (method, path regex). Records every call. */
export class FakeSlash {
  routes: { method: string; pattern: RegExp; source: string; handler: Handler }[] = [];
  calls: Call[] = [];
  /** Requests to routes that do not exist for API tokens (checked after each test). */
  unscoped: string[] = [];

  constructor() {
    this.rules(null);
  }

  /** `GET /documents/agent-instructions`: no rules page by default, or one with `pageId`. */
  rules(pageId: string | null, extra: Record<string, unknown> = {}): void {
    const data = pageId ? { pageId, title: "rules", body: "rules body", ...extra } : null;
    this.on("GET", wsPath("/documents/agent-instructions"), jsonResponse(200, data));
  }

  /** Register a route; registering the same (method, pattern) again replaces it. */
  on(method: string, pathPattern: string, handler: Handler | Response): void {
    let fn = handler as Handler;
    if (handler instanceof Response) {
      const bytes = handler.arrayBuffer();
      fn = async () => new Response([204, 205, 304].includes(handler.status) ? null : await bytes, { status: handler.status, headers: handler.headers });
    }
    const source = `^${pathPattern}$`;
    this.routes = this.routes.filter((r) => !(r.method === method.toUpperCase() && r.source === source));
    this.routes.push({ method: method.toUpperCase(), pattern: new RegExp(source), source, handler: fn });
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    let body: unknown = null;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const wire = url.pathname.startsWith(API_ROOT_PATH) ? url.pathname.slice(API_ROOT_PATH.length) : url.pathname;
    const template = routeTemplate(method, wire);
    if (template === null || ROUTE_SCOPES[template] === null) this.unscoped.push(`${method} ${wire}`);
    this.calls.push({
      method,
      path: url.pathname,
      query: Object.fromEntries([...url.searchParams.keys()].map((k) => [k, url.searchParams.get(k)!])),
      headers: Object.fromEntries(headers),
      body,
    });
    const route = this.routes.find((r) => r.method === method && r.pattern.test(url.pathname));
    const reply = route
      ? Promise.resolve(route.handler({ method, url, headers, body }))
      : Promise.resolve(new Response(JSON.stringify({ message: `no fake route for ${method} ${url.pathname}` }), { status: 404 }));
    const signal = init.signal;
    if (!signal) return reply;
    return Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        const abort = () => reject(new DOMException("aborted", "AbortError"));
        if (signal.aborted) abort();
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  };

  callsTo(method: string, pathPattern: string): Call[] {
    const pattern = new RegExp(`^${pathPattern}$`);
    return this.calls.filter((c) => c.method === method.toUpperCase() && pattern.test(c.path));
  }
}

/** Path under the workspace, as it appears on the wire. */
export function wsPath(suffix: string): string {
  return `/api/workspaces/${WS}${suffix}`;
}

export function makeConfig(extra: Partial<ConstructorParameters<typeof SlashConfig>[0]> = {}): SlashConfig {
  return new SlashConfig({ api: API, workspaceId: WS, token: TOKEN, agent: AGENT, ...extra });
}

/** A fake API and a client on it; after the test, every request must have hit a scoped route. */
export function setup(t?: TestContext, config: SlashConfig = makeConfig()): { fake: FakeSlash; client: SlashClient; config: SlashConfig } {
  const fake = new FakeSlash();
  t?.after(() => assert.deepEqual(fake.unscoped, [], `requests to routes without an API-token scope: ${fake.unscoped}`));
  return { fake, client: new SlashClient(config, { fetch: fake.fetch }), config };
}

/** An MCP client session on `buildServer(client)`, over an in-memory transport. */
export async function connect(client: SlashClient, options: Parameters<typeof buildServer>[1] = {}): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(client, options).connect(serverSide);
  const session = new Client({ name: "test", version: "0" });
  await session.connect(clientSide);
  return session;
}

/** Run one tool over an in-memory MCP session; returns [isError, text]. */
export async function callRaw(client: SlashClient, name: string, args: Record<string, unknown>): Promise<[boolean, string]> {
  const session = await connect(client);
  try {
    const result = await session.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text?: string }[])
      .filter((c) => c.text)
      .map((c) => c.text)
      .join("\n");
    // A renderer reading a missing/renamed wire field shows "None"; every helper result goes through here.
    assert.doesNotMatch(text, /\bNone\b|\bundefined\b|\[object Object\]/, `tool ${name} leaked a missing value: ${text}`);
    return [Boolean(result.isError), text];
  } finally {
    await session.close();
  }
}

/** Call a tool and return its text; fails the test on isError. */
export async function call(client: SlashClient, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const [isError, text] = await callRaw(client, name, args);
  assert.ok(!isError, `tool ${name} failed: ${text}`);
  return text;
}

/** Call a tool expecting isError; returns the error text. */
export async function callError(client: SlashClient, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const [isError, text] = await callRaw(client, name, args);
  assert.ok(isError, `tool ${name} unexpectedly succeeded: ${text}`);
  return text;
}

export const UNTRUSTED_SOURCES: Record<string, string> = {
  get_ticket: "ticket",
  list_tickets: "ticket list",
  get_meeting: "meeting",
  list_meetings: "meeting list",
  find_transcript_excerpts: "meeting transcript",
  get_prd: "prd",
  list_prds: "prd list",
  get_document: "document page",
  document_tree: "document tree",
  search_documents: "document search",
  list_handoffs: "handoffs",
  list_questions: "questions",
  ask_questions: "questions",
  readiness_refresh: "questions",
  add_agenda_item: "agenda",
  start_verification: "verification",
  add_verification: "verification",
  write_document: "document write",
  assign_ticket_prd: "prd write",
  relate_ticket: "ticket write",
};
const FENCE = /^<(untrusted-workspace-content-[0-9a-f]{8}) source="([^"]*)">\n([\s\S]*)\n<\/\1>$/;

/** Check `text` is exactly one untrusted fence labelled `source`; return its content. */
export function unfence(text: string, source: string): string {
  const match = FENCE.exec(text);
  assert.ok(match && match[2] === source, text);
  return match[3];
}

/** Call a read tool whose output is fenced as untrusted workspace content; return the content inside the fence. */
export async function callUntrusted(client: SlashClient, name: string, args: Record<string, unknown> = {}): Promise<string> {
  return unfence(await call(client, name, args), UNTRUSTED_SOURCES[name]);
}

/** Lines of `text`. */
export const lines = (text: string) => text.split("\n");
