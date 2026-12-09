/** `slash-pro-mcp login`: device flow against the fake API; the sleep is replaced so nothing waits. */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { SlashApiError } from "../src/client.js";
import { ConfigError, SlashConfig } from "../src/config.js";
import { scopeNote } from "../src/instructions.js";
import * as login from "../src/login.js";
import { FakeSlash, jsonResponse } from "./helpers.js";

const NEW_TOKEN = "et_brand_new_token_value";
const START = {
  deviceCode: "dev-secret",
  userCode: "BCDF-GHJK",
  verificationUri: "https://app.test/connect",
  verificationUriComplete: "https://app.test/connect?code=BCDF-GHJK",
  expiresIn: 600,
  interval: 5,
};
const APPROVED = { status: "approved", token: NEW_TOKEN, workspaceId: "ws-1", label: "MCP", scopes: ["tickets:write"] };

const tmp = () => mkdtempSync(join(tmpdir(), "slash-pro-login-"));

/** Record sleeps instead of waiting, and capture stdout/stderr. */
function harness(t: TestContext): { sleeps: number[]; out: () => string } {
  const sleeps: number[] = [];
  const saved = login.deps.sleep;
  login.deps.sleep = async (seconds) => void sleeps.push(seconds);
  let text = "";
  const log = t.mock.method(console, "log", (...a: unknown[]) => void (text += a.join(" ") + "\n"));
  const err = t.mock.method(console, "error", (...a: unknown[]) => void (text += a.join(" ") + "\n"));
  t.after(() => {
    login.deps.sleep = saved;
    log.mock.restore();
    err.mock.restore();
  });
  return { sleeps, out: () => text };
}

function run(fake: FakeSlash, path: string, force = false): Promise<number> {
  const config = new SlashConfig({ api: "https://api.test/api", workspaceId: null, token: "" });
  return login.run({ label: "MCP", scopes: ["tickets:write"], days: 90, force }, config, path, fake.fetch);
}

function serve(fake: FakeSlash, ...polls: Record<string, unknown>[]): void {
  fake.on("POST", "/api/device-codes", jsonResponse(200, START));
  fake.on("POST", "/api/device-codes/token", () => jsonResponse(200, polls.shift()));
}

test("approved writes a private file and hides the token", async (t) => {
  const { out } = harness(t);
  const fake = new FakeSlash();
  serve(fake, APPROVED);
  const path = join(tmp(), "cfg", "token");
  assert.equal(await run(fake, path), 0);
  assert.equal(readFileSync(path, "utf8"), NEW_TOKEN);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.ok(!out().includes(NEW_TOKEN));
  assert.ok(out().includes("BCDF-GHJK") && out().includes("saved"));
  assert.ok(fake.calls.every((c) => !("authorization" in c.headers)));
  assert.deepEqual(fake.calls[0].body.scopes, ["tickets:write"]);
  assert.equal(fake.calls[0].body.expiresInDays, 90);
  assert.deepEqual(readdirSync(dirname(path)), ["token"]); // no temp file left
  assert.deepEqual(fake.unscoped, []);
});

test("pending, then slow_down, then approved", async (t) => {
  const { sleeps } = harness(t);
  const fake = new FakeSlash();
  serve(fake, { status: "pending" }, { status: "slow_down" }, APPROVED);
  assert.equal(await run(fake, join(tmp(), "token")), 0);
  assert.deepEqual(sleeps, [5, 5, 10]);
});

test("denied", async (t) => {
  harness(t);
  const fake = new FakeSlash();
  serve(fake, { status: "denied" });
  const path = join(tmp(), "token");
  assert.equal(await run(fake, path), 1);
  assert.ok(!existsSync(path));
});

test("expired reply and timeout", async (t) => {
  harness(t);
  const fake = new FakeSlash();
  serve(fake, { status: "expired" });
  const path = join(tmp(), "token");
  assert.equal(await run(fake, path), 3);
  fake.on("POST", "/api/device-codes/token", jsonResponse(200, { status: "pending" }));
  assert.equal(await run(fake, path), 3); // gave up after expiresIn
  assert.ok(!existsSync(path));
});

test("existing file refused without --force", async (t) => {
  const { out } = harness(t);
  const path = join(tmp(), "token");
  writeFileSync(path, "old");
  assert.equal(await login.main([], { SLASH_PRO_TOKEN_FILE: path }), 2);
  assert.equal(readFileSync(path, "utf8"), "old");
  assert.ok(out().includes("--force"));
});

test("--force overwrites", async (t) => {
  harness(t);
  const path = join(tmp(), "token");
  writeFileSync(path, "old");
  chmodSync(path, 0o600);
  const fake = new FakeSlash();
  serve(fake, APPROVED);
  assert.equal(await run(fake, path, true), 0);
  assert.equal(readFileSync(path, "utf8"), NEW_TOKEN);
});

test("an invalid token is not saved", async (t) => {
  harness(t);
  const fake = new FakeSlash();
  serve(fake, { ...APPROVED, token: "bad token" });
  const path = join(tmp(), "token");
  await assert.rejects(run(fake, path), ConfigError);
  assert.ok(!existsSync(path));
});

test("custom host refused", async (t) => {
  harness(t);
  const env = { SLASH_PRO_API_URL: "https://api.test/api", SLASH_PRO_ALLOW_CUSTOM_API: "api.test", SLASH_PRO_TOKEN_FILE: join(tmp(), "token") };
  assert.equal(await login.main([], env), 2);
});

test("transient poll errors keep waiting", async (t) => {
  harness(t);
  const fake = new FakeSlash();
  fake.on("POST", "/api/device-codes", jsonResponse(200, START));
  const replies = [jsonResponse(503, { detail: "busy" }), jsonResponse(429, { detail: "slow" }), jsonResponse(200, APPROVED)];
  fake.on("POST", "/api/device-codes/token", () => replies.shift()!);
  const path = join(tmp(), "token");
  assert.equal(await run(fake, path), 0);
  assert.equal(readFileSync(path, "utf8"), NEW_TOKEN);
});

test("network blips while polling keep waiting", async (t) => {
  const { out } = harness(t);
  const fake = new FakeSlash();
  fake.on("POST", "/api/device-codes", jsonResponse(200, START));
  let first = true;
  fake.on("POST", "/api/device-codes/token", () => {
    if (first) {
      first = false;
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("down"), { code: "ECONNRESET" }) });
    }
    return jsonResponse(200, APPROVED);
  });
  assert.equal(await run(fake, join(tmp(), "token")), 0);
  assert.ok(out().includes("retrying (ECONNRESET)"));
});

test("a client error while polling stops", async (t) => {
  harness(t);
  const fake = new FakeSlash();
  fake.on("POST", "/api/device-codes", jsonResponse(200, START));
  fake.on("POST", "/api/device-codes/token", jsonResponse(400, { detail: "bad" }));
  await assert.rejects(run(fake, join(tmp(), "token")), SlashApiError);
});

test("usage errors exit 2, --help exits 0", async (t) => {
  harness(t);
  const write = t.mock.method(process.stderr, "write", () => true);
  const stdout = t.mock.method(process.stdout, "write", () => true);
  assert.equal(await login.main(["--days", "7"], {}), 2);
  assert.equal(await login.main(["--nope"], {}), 2);
  assert.equal(await login.main(["--days", "abc"], {}), 2);
  assert.equal(await login.main(["--scopes", "BAD"], {}), 2);
  assert.equal(await login.main(["--help"], {}), 0);
  assert.match(String(stdout.mock.calls[0].arguments[0]), /Get a token by browser approval/);
  assert.match(String(write.mock.calls[0].arguments[0]), /invalid choice: '7'/);
});

test("default scopes cover the core tools", () => {
  // The server never lets a write scope stand in for a read scope (document:write aside).
  assert.equal(scopeNote(login.DEFAULT_SCOPES.split(","), new Set(["tickets", "documents", "meetings"])), "");
});

test("Ctrl-C removes a temp token file being written", (t) => {
  const { out } = harness(t);
  const file = join(tmp(), ".token-abc");
  writeFileSync(file, NEW_TOKEN);
  login.pendingTemp.add(file);
  login.cleanupOnInterrupt();
  assert.ok(!existsSync(file));
  assert.equal(login.pendingTemp.size, 0);
  assert.ok(out().includes("cancelled"));
});
