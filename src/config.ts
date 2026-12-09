/**
 * Server configuration from environment variables (set them in the agent's MCP config).
 *
 * | Setting      | Variable                                                         |
 * |--------------|------------------------------------------------------------------|
 * | API root     | `SLASH_PRO_API_URL`, default `DEFAULT_API_URL`                   |
 * | Workspace id | `SLASH_PRO_WORKSPACE_ID`, optional UUID; default: the token's    |
 * |              | workspace (`GET /api-tokens/me` at startup)                      |
 * | Token        | `SLASH_PRO_TOKEN`, else a token file: `SLASH_PRO_TOKEN_FILE`,    |
 * |              | else `~/.config/slash-pro/token`                                 |
 * | Agent label  | `SLASH_PRO_AGENT`                                                |
 * | Agent model  | `SLASH_PRO_AGENT_MODEL`                                          |
 * | Requested by | `SLASH_PRO_REQUESTED_BY`                                         |
 * | Rules        | `SLASH_PRO_WORKSPACE_RULES=0` skips the workspace rules page     |
 * | Custom host  | `SLASH_PRO_ALLOW_CUSTOM_API=<host>` allows exactly that API      |
 * |              | host besides `echo-api.slash.pro`, loopback included             |
 * | Tool groups  | `SLASH_PRO_TOOLS=tickets,documents` registers only those groups  |
 *
 * The token is never logged, printed or shown by `util.inspect` (it is a private field). A custom
 * API host (development / self-hosting only, loopback included) accepts only a literal
 * `SLASH_PRO_TOKEN`; no token file is ever read for it, so a config change alone cannot send a
 * saved token to another host.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { cpLen, cut } from "./render.js";
import { parseUuid } from "./uuid.js";

export const DEFAULT_API_URL = "https://echo-api.slash.pro";
export const DEFAULT_TOKEN_FILE = "~/.config/slash-pro/token";
export const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];
export const OFFICIAL_API_HOSTS = ["echo-api.slash.pro"];
export const MAX_TOKEN_FILE_BYTES = 8192;
/** `SLASH_PRO_TOOLS` names; server.GROUPS maps each to its register function. */
export const TOOL_GROUPS = [
  "projects",
  "tickets",
  "ticket_extras",
  "questions",
  "meetings",
  "meeting_agenda",
  "documents",
  "doc_updates",
  "prds",
  "outcomes",
  "search",
];
// scheme://host[:port][/path] — lowercase ASCII host or bracketed IPv6, plain path, nothing else
// (no userinfo, query, fragment, backslash, `;`, spaces or non-ASCII/IDN).
const API_URL = /^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::([0-9]{1,5}))?(\/[A-Za-z0-9._~/-]*)?$/;

/** A setting is missing or unsafe. The message never contains the token. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

export type Env = Record<string, string | undefined>;

export interface ConfigFields {
  api: string;
  /** null until startup fills it from the token's workspace. */
  workspaceId: string | null;
  /** Explicit override only; by default the server derives the requester from the token owner. */
  requestedBy?: string | null;
  /** The model actually serving this process, sent as `X-Agent-Model` on every request. */
  modelId?: string | null;
  /** Explicit inbox label for `list_handoffs` (SLASH_PRO_AGENT); null = no default recipient. */
  agent?: string | null;
  /** Load the workspace's agent-instructions page into the server instructions. */
  workspaceRules?: boolean;
  /** Tool groups to register (`TOOL_GROUPS` names); null = all. */
  tools?: Set<string> | null;
}

export class SlashConfig {
  readonly #token: string;
  readonly api: string;
  readonly workspaceId: string | null;
  readonly requestedBy: string | null;
  readonly modelId: string | null;
  readonly agent: string | null;
  readonly workspaceRules: boolean;
  readonly tools: Set<string> | null;

  constructor(fields: ConfigFields & { token: string }) {
    this.#token = fields.token;
    this.api = fields.api;
    this.workspaceId = fields.workspaceId;
    this.requestedBy = fields.requestedBy ?? null;
    this.modelId = fields.modelId ?? null;
    this.agent = fields.agent ?? null;
    this.workspaceRules = fields.workspaceRules ?? true;
    this.tools = fields.tools ?? null;
  }

  get token(): string {
    return this.#token;
  }

  /** A copy with `changes` applied (the token kept unless given). */
  with(changes: Partial<ConfigFields> & { token?: string }): SlashConfig {
    return new SlashConfig({ ...this, token: this.#token, ...changes });
  }
}

/** Python `urllib.parse.urlsplit`, enough for error messages and URL checks. */
export function urlsplit(url: string): { scheme: string; netloc: string; hostname: string } {
  let rest = url;
  let scheme = "";
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (m) {
    scheme = m[1].toLowerCase();
    rest = rest.slice(m[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const end = rest.slice(2).search(/[/?#]/);
    netloc = end === -1 ? rest.slice(2) : rest.slice(2, 2 + end);
  }
  let host = netloc.slice(netloc.lastIndexOf("@") + 1);
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    if (close === -1) throw new Error("Invalid IPv6 URL");
    host = host.slice(1, close);
  } else {
    host = host.split(":")[0];
  }
  return { scheme, netloc, hostname: host.toLowerCase() };
}

/** `scheme://host` only, for error messages: never include paths, queries or credentials. */
function shown(url: string): string {
  let text: string;
  try {
    const parts = urlsplit(url);
    text = `${parts.scheme}://${parts.hostname}`;
  } catch {
    return "(unparseable)";
  }
  return text.replace(/[^A-Za-z0-9.:/[\]-]/g, "?");
}

/**
 * Validate the API root; returns `[url, isCustomHost]`.
 *
 * https only (http only for loopback), strict host charset, host limited to `OFFICIAL_API_HOSTS`
 * unless `allowCustom` names exactly this host (loopback counts as custom: development only).
 */
export function checkApiUrl(raw: string, allowCustom = ""): [string, boolean] {
  const url = raw.trim().replace(/\/+$/, "");
  const match = API_URL.exec(url);
  if (!match) {
    throw new ConfigError(
      `API URL must look like https://host[/path] with a lowercase ASCII host and no ` +
        `credentials, query or fragment: ${shown(url)}`,
    );
  }
  const [, scheme, rawHost, port] = match;
  const host = rawHost.replace(/^[[\]]+|[[\]]+$/g, "");
  if (port && !(0 < Number(port) && Number(port) < 65536)) throw new ConfigError(`API URL has an invalid port: ${shown(url)}`);
  const local = LOCAL_HOSTS.includes(host);
  if (scheme === "http" && !local) {
    throw new ConfigError(`API URL must use https (http is allowed only for localhost): ${shown(url)}`);
  }
  const custom = !OFFICIAL_API_HOSTS.includes(host);
  if (custom) {
    const optIn = allowCustom.trim().toLowerCase();
    if (optIn === "1") {
      throw new ConfigError(
        "SLASH_PRO_ALLOW_CUSTOM_API must name the host it allows (e.g. SLASH_PRO_ALLOW_CUSTOM_API=localhost), not 1",
      );
    }
    if (optIn.replace(/^[[\]]+|[[\]]+$/g, "") !== host) {
      throw new ConfigError(
        `API host is not the SLASH API: ${shown(url)} — set SLASH_PRO_ALLOW_CUSTOM_API to exactly ` +
          "this host (and give the token as a literal SLASH_PRO_TOKEN) if you really mean it",
      );
    }
  }
  return [url, custom];
}

/** `"tickets, documents"` → those groups; empty or `all` → null (every group). */
export function checkToolGroups(raw: string): Set<string> | null {
  const names = new Set(
    raw
      .split(",")
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!names.size || names.has("all")) return null;
  const unknown = [...names].filter((n) => !TOOL_GROUPS.includes(n)).sort();
  if (unknown.length) {
    throw new ConfigError(
      `unknown SLASH_PRO_TOOLS group: ${cut(unknown.join(", "), 200)} (allowed: ${TOOL_GROUPS.join(", ")})`,
    );
  }
  return names;
}

export function checkWorkspaceId(raw: string): string {
  const id = parseUuid(raw.trim());
  if (!id) throw new ConfigError(`workspace id must be a UUID (got ${cpLen(raw.trim())} characters)`);
  return id;
}

export function checkToken(token: string, source: string): string {
  token = token.trim();
  if (!token) throw new ConfigError(`token from ${source} is empty`);
  // Printable ASCII without spaces: anything else is a paste error or header injection.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new ConfigError(`token from ${source} contains whitespace or control characters`);
  return token;
}

/** Read a secrets file only if it is private to the user (POSIX) and small. */
export function readPrivateFile(path: string, what: string, maxBytes: number): string {
  const st = statSync(path);
  if (process.platform !== "win32" && st.mode & 0o077) {
    throw new ConfigError(`${what} ${path} is accessible by group/others — run: chmod 600 ${path}`);
  }
  if (st.size > maxBytes) throw new ConfigError(`${what} ${path} is too large`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    throw new ConfigError(`${what} ${path} is not UTF-8 text`);
  }
}

export function readTokenFile(path: string): string {
  return checkToken(readPrivateFile(path, "token file", MAX_TOKEN_FILE_BYTES), `file ${path}`);
}

/** `~` and `~/…` → the home directory (Python `Path.expanduser`). */
export function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** `[api root, isCustomHost]` from `SLASH_PRO_API_URL` / `SLASH_PRO_ALLOW_CUSTOM_API`. */
export function loadApiUrl(env: Env): [string, boolean] {
  // Node-wide switch that turns TLS verification off for every request: never send a token with it.
  if ((env.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") {
    throw new ConfigError("NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS certificate checks: unset it");
  }
  return checkApiUrl((env.SLASH_PRO_API_URL ?? "").trim() || DEFAULT_API_URL, env.SLASH_PRO_ALLOW_CUSTOM_API ?? "");
}

export function loadConfig(env: Env = process.env): SlashConfig {
  const get = (name: string) => (env[name] ?? "").trim();

  const [api, custom] = loadApiUrl(env);
  const workspaceRaw = get("SLASH_PRO_WORKSPACE_ID");
  const workspaceId = workspaceRaw ? checkWorkspaceId(workspaceRaw) : null;

  let token: string;
  const literal = get("SLASH_PRO_TOKEN");
  const named = get("SLASH_PRO_TOKEN_FILE");
  if (custom) {
    // Development / self-hosting only: a literal token, never any token file.
    if (!literal) {
      throw new ConfigError(
        "a custom API host needs the token as a literal SLASH_PRO_TOKEN (token files are never sent to a custom host)",
      );
    }
    token = checkToken(literal, "SLASH_PRO_TOKEN");
  } else if (literal) {
    token = checkToken(literal, "SLASH_PRO_TOKEN");
  } else if (named) {
    const path = expandUser(named);
    if (!isFile(path)) throw new ConfigError(`token file not found: ${path}`);
    token = readTokenFile(path);
  } else {
    const path = expandUser(DEFAULT_TOKEN_FILE);
    if (!isFile(path)) {
      throw new ConfigError(
        `a token is required: set SLASH_PRO_TOKEN or SLASH_PRO_TOKEN_FILE, or save it to ${DEFAULT_TOKEN_FILE} (chmod 600)`,
      );
    }
    token = readTokenFile(path);
  }

  return new SlashConfig({
    api,
    workspaceId,
    token,
    requestedBy: get("SLASH_PRO_REQUESTED_BY") || null,
    modelId: get("SLASH_PRO_AGENT_MODEL") || null,
    agent: get("SLASH_PRO_AGENT") || null,
    tools: checkToolGroups(get("SLASH_PRO_TOOLS")),
    workspaceRules: !["0", "false", "no", "off"].includes(get("SLASH_PRO_WORKSPACE_RULES").toLowerCase()),
  });
}
