/** Configuration: env vars, token file safety, URL and id validation. */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { test } from "node:test";

import { ConfigError, DEFAULT_API_URL, SlashConfig, loadConfig, type Env } from "../src/config.js";
import { HOME } from "./helpers.js";

const WS = "00000000-0000-7000-8000-000000000010";
const TOKEN = "et_test_token_value";

const tmp = () => mkdtempSync(join(tmpdir(), "slash-pro-cfg-"));

function tokenFile(directory: string, content = `${TOKEN}\n`, mode = 0o600): string {
  const path = join(directory, "token");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

function defaultTokenFile(): void {
  const dir = join(HOME, ".config", "slash-pro");
  mkdirSync(dir, { recursive: true });
  tokenFile(dir);
}

const base = (extra: Env = {}): Env => ({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN: TOKEN, ...extra });

const refused = (env: Env, pattern: RegExp) =>
  assert.throws(
    () => loadConfig(env),
    (e: unknown) => e instanceof ConfigError && pattern.test(e.message),
  );

test("defaults", () => {
  const config = loadConfig({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN: ` ${TOKEN} ` });
  assert.equal(config.api, DEFAULT_API_URL);
  assert.equal(config.workspaceId, WS);
  assert.equal(config.token, TOKEN);
  assert.equal(config.requestedBy, null);
  assert.equal(config.modelId, null);
  assert.equal(config.agent, null);
});

test("optional labels and trailing slash", () => {
  const config = loadConfig({
    SLASH_PRO_API_URL: "https://echo-api.slash.pro/api/",
    SLASH_PRO_WORKSPACE_ID: WS.toUpperCase(),
    SLASH_PRO_TOKEN: TOKEN,
    SLASH_PRO_REQUESTED_BY: "봇",
    SLASH_PRO_AGENT: "Codex",
    SLASH_PRO_AGENT_MODEL: "gpt-6-astra",
  });
  assert.equal(config.api, "https://echo-api.slash.pro/api");
  assert.equal(config.workspaceId, WS); // normalised
  assert.equal(config.requestedBy, "봇");
  assert.equal(config.modelId, "gpt-6-astra");
  assert.equal(config.agent, "Codex");
});

test("token never in inspect, JSON or String", () => {
  const config = new SlashConfig({ api: DEFAULT_API_URL, workspaceId: WS, token: TOKEN });
  assert.ok(!inspect(config, { showHidden: true, depth: 5 }).includes(TOKEN));
  assert.ok(!JSON.stringify(config).includes(TOKEN));
  assert.ok(!String(config).includes(TOKEN));
  assert.equal(config.with({ agent: "x" }).token, TOKEN);
});

test("default token file", () => {
  defaultTokenFile();
  assert.equal(loadConfig({ SLASH_PRO_WORKSPACE_ID: WS }).token, TOKEN);
});

test("missing workspace is resolved later; missing token raises", () => {
  assert.equal(loadConfig({ SLASH_PRO_TOKEN: TOKEN }).workspaceId, null); // startup reads the token's
  refused({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN_FILE: join(tmp(), "missing") }, /token file not found/);
});

test("missing token raises when no default file", () => {
  const home = process.env.HOME;
  process.env.HOME = tmp();
  try {
    refused({ SLASH_PRO_WORKSPACE_ID: WS }, /token is required/);
  } finally {
    process.env.HOME = home;
  }
});

for (const workspace of ["ws", "../x", "00000000-0000-7000-8000-00000000001g"]) {
  test(`workspace must be a UUID: ${workspace}`, () => {
    assert.throws(
      () => loadConfig({ SLASH_PRO_WORKSPACE_ID: workspace, SLASH_PRO_TOKEN: TOKEN }),
      (e: unknown) => e instanceof ConfigError && /UUID/.test(e.message) && !e.message.includes(workspace),
    );
  });
}

for (const url of [
  "http://api.example.com",
  "ftp://api.example.com",
  "api.example.com",
  "https://",
  "https://user:pass@api.example.com",
  "https://api.example.com/?x=1",
  "https://api.example.com/#frag",
  "https://api.example.com:notaport",
]) {
  test(`unsafe API URL is refused: ${url}`, () => refused(base({ SLASH_PRO_API_URL: url }), /API/));
}

for (const url of ["http://localhost:8000", "http://127.0.0.1:8000/api", "http://[::1]:8000"]) {
  test(`loopback is a custom host and allows plain http: ${url}`, () => {
    const env = base({ SLASH_PRO_API_URL: url });
    refused(env, /SLASH_PRO_ALLOW_CUSTOM_API/);
    const host = url.split("//")[1].slice(0, url.split("//")[1].lastIndexOf(":"));
    assert.equal(loadConfig({ ...env, SLASH_PRO_ALLOW_CUSTOM_API: host }).api, url);
    // Like any custom host, loopback never gets a token file.
    defaultTokenFile();
    delete env.SLASH_PRO_TOKEN;
    refused({ ...env, SLASH_PRO_ALLOW_CUSTOM_API: host }, /literal SLASH_PRO_TOKEN/);
  });
}

for (const mode of [0o640, 0o604, 0o644, 0o660]) {
  test(`group or world accessible token file is refused: ${mode.toString(8)}`, () => {
    const path = tokenFile(tmp(), undefined, mode);
    assert.throws(
      () => loadConfig({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN_FILE: path }),
      (e: unknown) => e instanceof ConfigError && /chmod 600/.test(e.message) && !e.message.includes(TOKEN),
    );
  });
}

for (const bad of ["et_a\net_b", "et_a b", "et_\x00x", "et_\x1bx", "토큰"]) {
  test(`token with whitespace or control chars is refused: ${JSON.stringify(bad)}`, () => {
    assert.throws(
      () => loadConfig({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN: bad }),
      (e: unknown) => e instanceof ConfigError && /whitespace or control/.test(e.message) && !e.message.includes(bad),
    );
    const path = tokenFile(tmp(), bad);
    refused({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN_FILE: path }, /whitespace or control/);
  });
}

for (const url of [
  "https://slash.pro.evil.example.com", // evil suffix
  "https://evilslash.pro",
  "https://echo-api.slash.pro\\@evil.example.com", // backslash
  "https://echo-api.slash.pro;evil.example.com",
  "https://echo-api.slаsh.pro", // Cyrillic а — IDN homograph
  "https://xn--echo-api-slsh-xyz.pro",
  "https://echo-api.slash.pro @evil.example.com",
  "https://EVIL.example.com",
]) {
  test(`hosts outside slash.pro are refused: ${url}`, () => {
    assert.throws(
      () => loadConfig(base({ SLASH_PRO_API_URL: url })),
      (e: unknown) => e instanceof ConfigError && !e.message.includes("@") && !e.message.includes(";"),
    );
  });
}

test("error shows only scheme and host", () => {
  assert.throws(
    () => loadConfig(base({ SLASH_PRO_API_URL: "https://api.example.com/x?token=et_leak#frag" })),
    (e: unknown) => e instanceof ConfigError && !e.message.includes("et_leak") && e.message.includes("https://api.example.com"),
  );
});

test("only the official API host is allowed without opt-in", () => {
  assert.equal(loadConfig(base({ SLASH_PRO_API_URL: "https://echo-api.slash.pro/v1" })).api, "https://echo-api.slash.pro/v1");
  for (const url of ["https://slash.pro", "https://app.slash.pro", "https://a.b.slash.pro/api"]) {
    refused(base({ SLASH_PRO_API_URL: url }), /not the SLASH API/);
  }
});

test("custom host needs an opt-in naming it", () => {
  refused(base({ SLASH_PRO_API_URL: "https://api.example.com" }), /SLASH_PRO_ALLOW_CUSTOM_API/);
  refused(base({ SLASH_PRO_API_URL: "https://api.example.com", SLASH_PRO_ALLOW_CUSTOM_API: "1" }), /must name the host/);
  refused(base({ SLASH_PRO_API_URL: "https://api.example.com", SLASH_PRO_ALLOW_CUSTOM_API: "other.example.com" }), /exactly/);
  const config = loadConfig(base({ SLASH_PRO_API_URL: "https://api.example.com", SLASH_PRO_ALLOW_CUSTOM_API: "api.example.com" }));
  assert.equal(config.api, "https://api.example.com");
});

test("custom host accepts only a literal token", () => {
  defaultTokenFile();
  const env: Env = {
    SLASH_PRO_WORKSPACE_ID: WS,
    SLASH_PRO_API_URL: "https://api.example.com",
    SLASH_PRO_ALLOW_CUSTOM_API: "api.example.com",
  };
  const explicit = tokenFile(tmp(), "et_explicit\n");
  for (const extra of [{}, { SLASH_PRO_TOKEN_FILE: explicit }]) refused({ ...env, ...extra }, /literal SLASH_PRO_TOKEN/);
  assert.equal(loadConfig({ ...env, SLASH_PRO_TOKEN: "et_literal" }).token, "et_literal");
});

test("TLS verification cannot be turned off", () => {
  refused(base({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), /NODE_TLS_REJECT_UNAUTHORIZED/);
  assert.ok(loadConfig(base({ NODE_TLS_REJECT_UNAUTHORIZED: "1" })));
});

test("workspace rules opt-out", () => {
  assert.equal(loadConfig(base()).workspaceRules, true);
  assert.equal(loadConfig(base({ SLASH_PRO_WORKSPACE_RULES: "0" })).workspaceRules, false);
});

test("tool groups", () => {
  assert.equal(loadConfig(base()).tools, null);
  assert.equal(loadConfig(base({ SLASH_PRO_TOOLS: "all" })).tools, null);
  assert.equal(loadConfig(base({ SLASH_PRO_TOOLS: "all,tickets" })).tools, null);
  assert.deepEqual(loadConfig(base({ SLASH_PRO_TOOLS: " Tickets, documents ," })).tools, new Set(["tickets", "documents"]));
  refused(base({ SLASH_PRO_TOOLS: "tickets,nope" }), /unknown SLASH_PRO_TOOLS group: nope/);
});

test("oversized token file is refused", () => {
  const path = tokenFile(tmp(), "et_" + "a".repeat(9000));
  refused({ SLASH_PRO_WORKSPACE_ID: WS, SLASH_PRO_TOKEN_FILE: path }, /too large/);
});
