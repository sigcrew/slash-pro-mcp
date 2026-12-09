/** `slash-pro-mcp`: run the SLASH MCP server over stdio, or `login`. */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { SlashApiError, SlashClient, withDeadline, type Fetch } from "./client.js";
import { ConfigError, loadConfig, type SlashConfig } from "./config.js";
import { TimeoutError, TransportError, ValueError } from "./errors.js";
import { INSTRUCTIONS, loadInstructions, scopeNote } from "./instructions.js";
import * as login from "./login.js";
import { isDict, pyStr, truthy, type Row } from "./render.js";
import { buildServer, VERSION } from "./server.js";
import { parseUuid } from "./uuid.js";

export const USAGE = `usage: slash-pro-mcp [--help | --version]
       slash-pro-mcp login [--label TEXT] [--scopes a,b,...] [--days 30|90|365] [--force]

Runs the SLASH MCP server over stdio. \`login\` gets a token by browser approval and saves it
to SLASH_PRO_TOKEN_FILE (default ~/.config/slash-pro/token); it needs a server with /device-codes.
Configure it with environment variables:
  SLASH_PRO_WORKSPACE_ID  workspace UUID (optional; default: the token's workspace)
  SLASH_PRO_TOKEN         personal API token, or
  SLASH_PRO_TOKEN_FILE    path to a chmod 600 file holding it (default ~/.config/slash-pro/token)
  SLASH_PRO_API_URL       API root (default https://echo-api.slash.pro)
  SLASH_PRO_AGENT, SLASH_PRO_AGENT_MODEL, SLASH_PRO_REQUESTED_BY  optional labels
  SLASH_PRO_TOOLS=tickets,documents  register only these tool groups (default: all)
  SLASH_PRO_WORKSPACE_RULES=0    keep the workspace rules page out of the instructions
  SLASH_PRO_ALLOW_CUSTOM_API=<host>  dev/self-host: allow exactly this API host besides
                                     echo-api.slash.pro, loopback included (literal SLASH_PRO_TOKEN only)
See https://github.com/sigcrew/slash-pro-mcp#configuration
`;

// Clients give a server about 10 s to answer `initialize` (Codex's default). One deadline covers the
// token lookup and the optional rules page, so a slow API never holds up the handshake.
export const startupLimits = { timeoutMs: 5_000 };
export const TOKEN_INFO_PATH = "/api-tokens/me";
/** Replaceable in tests. */
export const deps = { loadInstructions };

/**
 * `GET /api-tokens/me` (`{workspaceId, userId, name, scopes, …}`), or null when the workspace is
 * already configured and the server cannot answer (older server, network, other errors).
 */
async function tokenInfo(client: SlashClient): Promise<Row | null> {
  const configured = client.config.workspaceId;
  let reason: string;
  try {
    const data = await client.getData(TOKEN_INFO_PATH, { workspace: false });
    if (!isDict(data)) throw new ValueError("unexpected /api-tokens/me reply");
    const workspaceId = parseUuid(pyStr(data.workspaceId));
    if (!workspaceId) throw new ValueError("badly formed hexadecimal UUID string");
    return { ...data, workspaceId };
  } catch (error) {
    if (error instanceof SlashApiError) {
      if (error.status === 401) throw new ConfigError("the token is invalid, expired (90 days) or revoked: issue a new one in the web app");
      if (error.status === 403) throw new ConfigError("the token's workspace membership is inactive");
      if (!configured) {
        const hint = error.status === 404 ? "this SLASH server has no /api-tokens/me" : `HTTP ${error.status}`;
        throw new ConfigError(`could not read the token's workspace (${hint}): set SLASH_PRO_WORKSPACE_ID`);
      }
      reason = `HTTP ${error.status}`;
    } else if (error instanceof TimeoutError) {
      throw error;
    } else {
      const kind = error instanceof TransportError ? error.kind : error instanceof Error ? error.name : "Error";
      if (!configured) throw new ConfigError(`could not read the token's workspace (${kind}): set SLASH_PRO_WORKSPACE_ID`);
      reason = kind;
    }
  }
  // an older server without the route is expected; stay quiet
  if (reason !== "HTTP 404") console.error(`slash-pro-mcp: token info not read (${reason}); using SLASH_PRO_WORKSPACE_ID`);
  return null;
}

/**
 * Resolve the token's workspace, then read the workspace rules, all within `startupLimits.timeoutMs`.
 * Returns the config with its workspace id, the instructions and the token owner `{id, name}` (null if
 * unknown). Throws `ConfigError` when the workspace is unknown or the token is refused.
 */
export async function startup(config: SlashConfig, fetchImpl?: Fetch): Promise<[SlashConfig, string, Row | null]> {
  const client = new SlashClient(config, { fetch: fetchImpl });
  const state = { config, instructions: INSTRUCTIONS, owner: null as Row | null };
  try {
    await withDeadline(startupLimits.timeoutMs, async () => {
      const info = await tokenInfo(client);
      if (info !== null) {
        const workspace = info.workspaceId as string;
        if (config.workspaceId && config.workspaceId !== workspace) {
          throw new ConfigError(
            `the token belongs to workspace ${workspace}, not SLASH_PRO_WORKSPACE_ID ` +
              `${config.workspaceId}: fix the variable or use that workspace's token`,
          );
        }
        state.config = client.config = config.with({ workspaceId: workspace });
        if (truthy(info.userId)) state.owner = { id: pyStr(info.userId), name: info.name ?? null };
        state.instructions += scopeNote(info.scopes, config.tools);
      }
      const instructions = await deps.loadInstructions(client, state.instructions);
      state.instructions = instructions;
    });
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    if (!state.config.workspaceId) {
      throw new ConfigError(
        `the token's workspace was not read within ${startupLimits.timeoutMs / 1000}s: set SLASH_PRO_WORKSPACE_ID or retry`,
      );
    }
    console.error(`slash-pro-mcp: workspace rules not read within ${startupLimits.timeoutMs / 1000}s; starting without them`);
  }
  return [state.config, state.instructions, state.owner];
}

/** Returns an exit code, or null once the stdio server is running. */
export async function main(argv: string[]): Promise<number | null> {
  const [first] = argv;
  if (first === "-h" || first === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (first === "-V" || first === "--version") {
    console.log(`slash-pro-mcp ${VERSION}`);
    return 0;
  }
  if (first === "login") return login.main(argv.slice(1));
  if (argv.length) {
    process.stderr.write(USAGE);
    return 2;
  }
  let config: SlashConfig;
  let instructions: string;
  let owner: Row | null;
  try {
    [config, instructions, owner] = await startup(loadConfig());
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(`slash-pro-mcp: ${error.message}`);
    return 2;
  }
  const server = buildServer(new SlashClient(config, { me: owner }), { instructions, groups: config.tools });
  await server.connect(new StdioServerTransport());
  return null;
}
