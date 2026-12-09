/**
 * MCP server: one tool per SLASH REST call.
 *
 * `buildServer(client)` registers the tools as closures over a `SlashClient` so tests can inject a
 * fake `fetch`. Tools return markdown; text that comes from the workspace is fenced
 * (`render.untrusted`). API failures surface as tool errors carrying the server's `message`, `code`
 * and `errors[]`, also fenced.
 *
 * The low-level SDK `Server` is used (not `McpServer`) so `tools/list` publishes exactly the JSON
 * Schemas the 0.2.x Python server did; arguments are checked against them with the SDK's own
 * validator.
 */

import { readFileSync } from "node:fs";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

import { SlashApiError, withDeadline, type SlashClient } from "./client.js";
import { MAX_RESULT_CHARS, toolLimits, type Args, type Register, type Schema, type ToolDef } from "./common.js";
import { ConfigError } from "./config.js";
import { TimeoutError, TransportError, ValueError } from "./errors.js";
import { INSTRUCTIONS } from "./instructions.js";
import { cut, truncate, untrusted } from "./render.js";
import * as documents from "./tools/documents.js";
import * as meetingAgenda from "./tools/meeting_agenda.js";
import * as meetings from "./tools/meetings.js";
import * as outcomes from "./tools/outcomes.js";
import * as prds from "./tools/prds.js";
import * as projects from "./tools/projects.js";
import * as questions from "./tools/questions.js";
import * as search from "./tools/search.js";
import * as ticketExtras from "./tools/ticket_extras.js";
import * as tickets from "./tools/tickets.js";

export const SERVER_NAME = "slash-pro";

/** The package version (package.json is the single source). */
export const VERSION: string = (() => {
  for (const rel of ["../package.json", "../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
      if (pkg.name === "@sigcrew/slash-pro-mcp") return pkg.version;
    } catch {
      // try the next location (dist/ vs the test build)
    }
  }
  return "0.0.0";
})();

/** Keys are `TOOL_GROUPS`, in registration order. */
export const GROUPS: Record<string, Register> = {
  projects: projects.register,
  tickets: tickets.register,
  meetings: meetings.register,
  documents: documents.register,
  prds: prds.register,
  questions: questions.register,
  meeting_agenda: meetingAgenda.register,
  outcomes: outcomes.register,
  ticket_extras: ticketExtras.register,
  search: search.register,
  doc_updates: documents.registerDocUpdates,
};

/** The tools of the groups in `groups` (null = all), in `tools/list` order. */
export function toolDefs(client: SlashClient, groups: Set<string> | null = null): ToolDef[] {
  const tools: ToolDef[] = [];
  for (const [name, register] of Object.entries(GROUPS)) if (groups === null || groups.has(name)) register(tools, client);
  return tools;
}

const validator = new AjvJsonSchemaValidator();
const compiled = new WeakMap<ToolDef, ReturnType<typeof validator.getValidator>>();

function accepts(schema: Schema, type: string): boolean {
  const options = (schema.anyOf as Schema[] | undefined) ?? [schema];
  return options.some((s) => s.type === type);
}

const BOOL_WORDS: Record<string, boolean> = { true: true, t: true, yes: true, y: true, on: true, "1": true, false: false, f: false, no: false, n: false, off: false, "0": false };

/**
 * Coerce like the Python server did (FastMCP + pydantic lax mode): JSON text for list/object
 * parameters (some clients send `"[\"a\"]"`), numeric strings for integers, `"true"`/`1` for
 * booleans; then fill defaults.
 */
function prepareArgs(tool: ToolDef, raw: Args): Args {
  const properties = tool.inputSchema.properties as Record<string, Schema>;
  const args: Args = { ...raw };
  for (const [key, schema] of Object.entries(properties)) {
    const value = args[key];
    if (typeof value === "string" && !accepts(schema, "string")) {
      const text = value.trim().toLowerCase();
      if (accepts(schema, "integer") && /^[+-]?\d+$/.test(text)) args[key] = Number(text);
      else if (accepts(schema, "boolean") && Object.hasOwn(BOOL_WORDS, text)) args[key] = BOOL_WORDS[text];
      else {
        try {
          const parsed = JSON.parse(value);
          if (typeof parsed === "object") args[key] = parsed;
        } catch {
          // leave it for the validator to reject
        }
      }
    } else if ((value === 0 || value === 1) && accepts(schema, "boolean") && !accepts(schema, "integer")) {
      args[key] = value === 1;
    }
  }
  if (!compiled.has(tool)) compiled.set(tool, validator.getValidator(tool.inputSchema));
  const result = compiled.get(tool)!(args);
  if (!result.valid) throw new ValueError(`validation error for ${tool.name}Arguments: ${result.errorMessage}`);
  for (const [key, schema] of Object.entries(properties)) if (args[key] === undefined && "default" in schema) args[key] = schema.default;
  return args;
}

/** The text an agent sees for a failed tool call. */
function errorMessage(error: unknown): string {
  if (error instanceof SlashApiError) {
    // The server's message can quote user-written text: fence it like any other content.
    return `SLASH API 오류:\n${untrusted("api error", error.toString())}`;
  }
  if (error instanceof TimeoutError) return "SLASH API 요청 시간 초과";
  if (error instanceof TransportError) {
    // Transport failures (DNS, TLS, connection). Never carries request headers.
    return `SLASH API 연결 실패: ${error.kind}\n${untrusted("transport error", cut(error.message, 300))}`;
  }
  if (error instanceof ValueError || error instanceof ConfigError || error instanceof SyntaxError) return error.message;
  return error instanceof Error ? error.message || error.name : String(error);
}

const text = (body: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: body }], isError });

/** Run one tool call: argument checks, the overall deadline, result truncation, error translation. */
export async function callTool(tools: ToolDef[], name: string, raw: Args): Promise<CallToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return text(`Unknown tool: ${name}`, true);
  try {
    const args = prepareArgs(tool, raw);
    const result = await withDeadline(toolLimits.toolDeadlineMs, () => tool.handler(args));
    return text(truncate(result, MAX_RESULT_CHARS));
  } catch (error) {
    return text(`Error executing tool ${name}: ${errorMessage(error)}`, true);
  }
}

/**
 * Create the MCP server with the tool groups in `groups` registered (null = all). `instructions` is
 * the fixed text by default; startup passes the composed text with the workspace's rules.
 */
export function buildServer(client: SlashClient, options: { instructions?: string; groups?: Set<string> | null } = {}): Server {
  const tools = toolDefs(client, options.groups ?? null);
  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    { capabilities: { tools: { listChanged: false } }, instructions: options.instructions ?? INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
  }));
  server.setRequestHandler(CallToolRequestSchema, (request) => callTool(tools, request.params.name, request.params.arguments ?? {}));
  return server;
}
