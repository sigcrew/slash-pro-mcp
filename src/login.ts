/**
 * `slash-pro-mcp login`: device-flow token issuance (`POST /device-codes`, then poll `/device-codes/token`).
 *
 * Needs no token or workspace. Exit codes: 0 saved, 1 denied, 2 usage/config/network error,
 * 3 expired or timed out, 130 Ctrl-C. The token is only ever written to the token file, never printed.
 */

import { randomBytes } from "node:crypto";
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { SlashApiError, SlashClient, type Fetch } from "./client.js";
import { ConfigError, DEFAULT_TOKEN_FILE, SlashConfig, checkToken, expandUser, loadApiUrl, readTokenFile, type Env } from "./config.js";
import { errorText, TimeoutError, TransportError, ValueError } from "./errors.js";
import { cpLen, cut, isDict, isPrintable, pyOr, pyStr } from "./render.js";
import { VERSION } from "./server.js";

// A write scope never implies its read scope on the server.
export const DEFAULT_SCOPES = "tickets:read,tickets:write,document:read,document:write,meetings:read";
const SLOW_DOWN_SECONDS = 5;
const SCOPE = /^[a-z_]+:[a-z_]+$/;
const DAYS = [30, 90, 365];

const USAGE = `usage: slash-pro-mcp login [-h] [--label LABEL] [--scopes SCOPES]
                           [--days {30,90,365}] [--force]
`;
const HELP = `${USAGE}
Get a token by browser approval and save it.

options:
  -h, --help          show this help message and exit
  --label LABEL       token label
  --scopes SCOPES     comma-separated (default tickets:read,tickets:write,docu
                      ment:read,document:write,meetings:read)
  --days {30,90,365}  token lifetime
  --force             overwrite an existing token file
`;

/** Replaceable in tests so nothing waits. */
export const deps = {
  sleep: (seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000)),
};

export interface LoginArgs {
  label: string;
  scopes: string[];
  days: number;
  force: boolean;
}

/** A server string for the terminal: printable characters only, so a reply cannot move the cursor. */
function show(value: unknown, limit = 200): string {
  return cut(Array.from(pyStr(value)).filter(isPrintable).join(""), limit);
}

/** Temp token files being written; removed on Ctrl-C so no copy of the token is left behind. */
export const pendingTemp = new Set<string>();

/** Ctrl-C: remove temp token files, then "cancelled". (Writes are synchronous today, so this guards future changes.) */
export function cleanupOnInterrupt(): void {
  for (const tmp of pendingTemp) rmSync(tmp, { force: true });
  pendingTemp.clear();
  console.error("cancelled");
}

/** Write `token` to `path` (0600, in a 0700 directory) via a temp file, then read it back. */
function save(path: string, token: string, force: boolean): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.token-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  pendingTemp.add(tmp);
  let open = true;
  try {
    writeSync(fd, token);
    closeSync(fd);
    open = false;
    if (force) renameSync(tmp, path);
    else {
      linkSync(tmp, path); // fails if the file appeared meanwhile
      unlinkSync(tmp);
    }
  } catch (error) {
    if (open) closeSync(fd);
    rmSync(tmp, { force: true });
    throw error;
  } finally {
    pendingTemp.delete(tmp);
  }
  if (readTokenFile(path) !== token) throw new ConfigError(`token file ${path} did not read back correctly`);
}

export async function run(args: LoginArgs, config: SlashConfig, path: string, fetchImpl?: Fetch): Promise<number> {
  const client = new SlashClient(config, { fetch: fetchImpl });
  const start = await client.request("POST", "/device-codes", {
    workspace: false,
    json: {
      label: args.label,
      scopes: args.scopes,
      expiresInDays: args.days,
      clientName: cut(`slash-pro-mcp ${VERSION} on ${hostname()}`, 100),
    },
  });
  const grant = isDict(start.data) ? start.data : {};
  const deviceCode = grant.deviceCode;
  if (!(typeof deviceCode === "string" && deviceCode && grant.userCode)) {
    throw new ConfigError("unexpected reply from the server (is /device-codes deployed?)");
  }
  console.log(`Open: ${show(pyOr(grant.verificationUriComplete, grant.verificationUri))}`);
  console.log(`Code: ${show(grant.userCode)}`);
  const limit = Math.trunc(Number(pyOr(grant.expiresIn, 600)));
  let interval = Math.max(1, Math.trunc(Number(pyOr(grant.interval, 5))));
  if (!Number.isFinite(limit) || !Number.isFinite(interval)) throw new ValueError("unexpected reply from the server");
  console.log(`waiting up to ${Math.floor(limit / 60)} min (Ctrl-C to cancel)`);
  let waited = 0;
  while (waited < limit) {
    await deps.sleep(interval);
    waited += interval;
    let data: Record<string, unknown>;
    try {
      const reply = await client.request("POST", "/device-codes/token", { workspace: false, json: { deviceCode } });
      data = isDict(reply.data) ? reply.data : {};
    } catch (error) {
      // A blip must not throw away an approval the human may be giving right now.
      if (error instanceof TransportError) {
        console.error(`retrying (${error.kind})`);
        continue;
      }
      if (error instanceof TimeoutError) {
        console.error("retrying (TimeoutError)");
        continue;
      }
      if (error instanceof SlashApiError && (error.status === 429 || error.status >= 500)) {
        console.error(`retrying (HTTP ${error.status})`);
        continue;
      }
      throw error;
    }
    const status = data.status;
    if (status === "pending") continue;
    if (status === "slow_down") interval += SLOW_DOWN_SECONDS;
    else if (status === "denied") {
      console.error("denied in the browser");
      return 1;
    } else if (status === "expired") break;
    else if (status === "approved") {
      const token = data.token;
      if (typeof token !== "string") throw new ConfigError("approved reply has no token");
      save(path, checkToken(token, "the server reply"), args.force);
      const scopes = ((pyOr(data.scopes, []) as unknown[]) ?? []).map((s) => show(s, 50)).join(",");
      console.log(`saved ${path} — workspace ${show(data.workspaceId, 40)}, label ${show(data.label, 50)}, scopes ${scopes}`);
      return 0;
    } else throw new ConfigError("unexpected reply from the server");
  }
  console.error("the code expired; run login again");
  return 3;
}

function usageError(message: string): number {
  process.stderr.write(`${USAGE}slash-pro-mcp login: error: ${message}\n`);
  return 2;
}

export async function main(argv: string[], env: Env = process.env, fetchImpl?: Fetch): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        label: { type: "string" },
        scopes: { type: "string" },
        days: { type: "string" },
        force: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return usageError(errorText(error));
  }
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const daysText = values.days ?? "90";
  if (!/^\s*[+-]?\d+\s*$/.test(daysText)) return usageError(`argument --days: invalid int value: '${daysText}'`);
  const days = Number(daysText);
  if (!DAYS.includes(days)) return usageError(`argument --days: invalid choice: '${days}' (choose from 30, 90, 365)`);
  const label = values.label ?? cut((env.SLASH_PRO_AGENT || "MCP").trim(), 50);
  const scopes = (values.scopes ?? DEFAULT_SCOPES)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!scopes.length || !scopes.every((s) => SCOPE.test(s)) || !(1 <= cpLen(label) && cpLen(label) <= 50)) {
    console.error("slash-pro-mcp login: invalid --scopes or --label");
    return 2;
  }
  const onInterrupt = () => {
    cleanupOnInterrupt();
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
  try {
    const [api, custom] = loadApiUrl(env);
    const named = (env.SLASH_PRO_TOKEN_FILE ?? "").trim();
    const path = expandUser(named || DEFAULT_TOKEN_FILE);
    if (custom) throw new ConfigError("a custom API host never reads a token file: give its token as SLASH_PRO_TOKEN instead");
    if (exists(path) && !values.force) throw new ConfigError(`${path} already exists: use --force to replace it`);
    const config = new SlashConfig({ api, workspaceId: null, token: "" });
    return await run({ label, scopes, days, force: Boolean(values.force) }, config, path, fetchImpl);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof SlashApiError) console.error(`slash-pro-mcp login: ${errorText(error)}`);
    else if (error instanceof TransportError) console.error(`slash-pro-mcp login: ${error.kind}`);
    else console.error(`slash-pro-mcp login: ${(error as { code?: string })?.code ?? (error as Error)?.name ?? "Error"}`);
    return 2;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

/** Python `os.path.lexists`: true for a broken symlink too. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
