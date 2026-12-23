/**
 * @proof-kind offline
 * Proof for google-accounts.mjs: the OAuth pieces, project discovery and the
 * token cache behave as the Antigravity gateway requires, and no token can
 * reach a log line.
 */
import "./_proof_google_client_env.mjs";
import assert from "node:assert/strict";
import {
  authorizeUrl,
  newAuthAttempt,
  exchangeCode,
  refreshAccessToken,
  discoverProject,
  extractProject,
  defaultTier,
  createTokenCache,
  redactSecrets,
  gatewayHeaders,
  listAccounts,
  saveAccount,
  removeAccount,
  BASE_URL,
  DEFAULT_CALLBACK_PORT,
} from "./google-accounts.mjs";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};
const checkAsync = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};

const fakeFetch = (handler) => async (url, init = {}) => {
  const result = handler(String(url), init);
  return {
    ok: result.status === undefined || (result.status >= 200 && result.status < 300),
    status: result.status ?? 200,
    json: async () => result.body,
    text: async () => JSON.stringify(result.body ?? ""),
  };
};

check("the authorize URL carries PKCE, offline access and every scope", () => {
  const attempt = newAuthAttempt();
  const url = new URL(
    authorizeUrl({ challenge: attempt.challenge, state: attempt.state, redirectUri: `http://localhost:${DEFAULT_CALLBACK_PORT}/oauth-callback` }),
  );
  assert.equal(url.host, "accounts.google.com");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("state"), attempt.state);
  const scopes = url.searchParams.get("scope").split(" ");
  assert.deepEqual(scopes.sort(), [
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ]);
  assert.ok(url.searchParams.get("client_id").endsWith(".apps.googleusercontent.com"));
  assert.equal(attempt.verifier.length > 40, true);
});

check("two sign-in attempts never share a verifier or a state", () => {
  const a = newAuthAttempt();
  const b = newAuthAttempt();
  assert.notEqual(a.verifier, b.verifier);
  assert.notEqual(a.state, b.state);
});

await checkAsync("a token response without a refresh token is refused", async () => {
  await assert.rejects(
    () => exchangeCode({ code: "c", verifier: "v", redirectUri: "http://localhost/oauth-callback", fetchImpl: fakeFetch(() => ({ body: { access_token: "ya29.x", expires_in: 3600 } })) }),
    /no refresh token/i,
  );
});

await checkAsync("the token exchange sends the client secret and the verifier", async () => {
  let sent = "";
  const tokens = await exchangeCode({
    code: "the-code",
    verifier: "the-verifier",
    redirectUri: "http://localhost:51121/oauth-callback",
    fetchImpl: fakeFetch((url, init) => {
      sent = String(init.body);
      return { body: { access_token: "ya29.a", refresh_token: "1//r", expires_in: 3600 } };
    }),
  });
  assert.match(sent, /code_verifier=the-verifier/);
  assert.match(sent, new RegExp(`client_secret=${encodeURIComponent(process.env.FLASH_GOOGLE_CLIENT_SECRET)}(&|$)`));
  assert.match(sent, /grant_type=authorization_code/);
  assert.equal(tokens.refreshToken, "1//r");
});

await checkAsync("an expired access token is refreshed once for concurrent callers", async () => {
  let calls = 0;
  const cache = createTokenCache({
    fetchImpl: fakeFetch(() => {
      calls += 1;
      return { body: { access_token: `ya29.token${calls}`, expires_in: 3600 } };
    }),
    now: () => 1_000_000,
  });
  const [a, b, c] = await Promise.all([cache.accessToken("1//r"), cache.accessToken("1//r"), cache.accessToken("1//r")]);
  assert.equal(calls, 1, `refreshed ${calls} times`);
  assert.equal(a, b);
  assert.equal(b, c);
});

await checkAsync("two accounts refreshing at the same time each get their own token", async () => {
  const cache = createTokenCache({
    fetchImpl: fakeFetch((url, init) => ({
      body: { access_token: `ya29.for-${new URLSearchParams(init.body).get("refresh_token")}`, expires_in: 3600 },
    })),
    now: () => 1_000_000,
  });
  const tokens = await Promise.all([cache.accessToken("accountA"), cache.accessToken("accountB")]);
  assert.deepEqual(tokens, ["ya29.for-accountA", "ya29.for-accountB"]);
});

await checkAsync("a cached token is reused until five minutes before expiry", async () => {
  let calls = 0;
  let now = 0;
  const cache = createTokenCache({
    fetchImpl: fakeFetch(() => {
      calls += 1;
      return { body: { access_token: `ya29.t${calls}`, expires_in: 3600 } };
    }),
    now: () => now,
  });
  await cache.accessToken("1//r");
  now = 3600_000 - 6 * 60_000;
  await cache.accessToken("1//r");
  assert.equal(calls, 1);
  now = 3600_000 - 4 * 60_000;
  await cache.accessToken("1//r");
  assert.equal(calls, 2, "a token inside the five-minute window must be refreshed");
});

await checkAsync("the project comes from loadCodeAssist when it names one", async () => {
  const seen = [];
  const project = await discoverProject("ya29.x", {
    fetchImpl: fakeFetch((url) => {
      seen.push(url);
      return { body: { cloudaicompanionProject: { id: "my-project" } } };
    }),
  });
  assert.equal(project, "my-project");
  assert.equal(seen[0], `${BASE_URL}:loadCodeAssist`);
});

await checkAsync("an account the gateway never set up is onboarded, then falls back to the consumer project", async () => {
  const seen = [];
  let onboardCalls = 0;
  const project = await discoverProject("ya29.x", {
    fetchImpl: fakeFetch((url) => {
      seen.push(url);
      if (url.endsWith(":loadCodeAssist")) return { body: { allowedTiers: [{ id: "free-tier", isDefault: true }] } };
      onboardCalls += 1;
      return { body: { done: false } };
    }),
  });
  assert.equal(project, "aicode-consumers");
  assert.ok(onboardCalls > 0);
});

check("the project id is read from every name the gateway uses", () => {
  assert.equal(extractProject({ cloudaicompanionProject: "p1" }), "p1");
  assert.equal(extractProject({ cloudaicompanionProject: { id: "p2" } }), "p2");
  assert.equal(extractProject({ projectId: "p3" }), "p3");
  assert.equal(extractProject({}), "");
});

check("the default tier is the marked one", () => {
  assert.equal(defaultTier({ allowedTiers: [{ id: "a" }, { id: "b", isDefault: true }] }), "b");
  assert.equal(defaultTier({}), "free-tier");
});

check("a token never reaches a log line", () => {
  const text = redactSecrets('access_token":"ya29.SECRETSECRET" refresh 1//REFRESHSECRET {"access_token":"ya29.X"}');
  assert.ok(!text.includes("SECRET"), text);
});

check("gateway headers carry the bearer and the client metadata", () => {
  const headers = gatewayHeaders("ya29.abc");
  assert.equal(headers.authorization, "Bearer ya29.abc");
  assert.match(headers["client-metadata"], /ANTIGRAVITY/);
  assert.equal(headers.accept, "text/event-stream");
});

check("accounts are stored one folder each and can be removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "flash-google-accounts-"));
  process.env.FLASH_GOOGLE_ACCOUNTS = dir;
  try {
    const one = saveAccount({ refreshToken: "1//one", email: "a@example.com", project: "p1" });
    const two = saveAccount({ refreshToken: "1//two", email: "b@example.com" });
    const accounts = listAccounts();
    assert.equal(accounts.length, 2);
    assert.deepEqual(accounts.map((a) => a.email).sort(), ["a@example.com", "b@example.com"]);
    const stored = readFileSync(join(dir, one.id, "auth.json"), "utf8");
    assert.match(stored, /1\/\/one/);
    assert.equal(removeAccount(two.id), true);
    assert.equal(listAccounts().length, 1);
    assert.equal(readdirSync(dir).filter((e) => e === two.id).length, 0);
  } finally {
    delete process.env.FLASH_GOOGLE_ACCOUNTS;
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(failures ? `\n${failures} FAILED` : "\nALL GREEN");
process.exitCode = failures ? 1 : 0;
