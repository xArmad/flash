#!/usr/bin/env node
/**
 * Sign a Google AI Pro account in for the Antigravity gateway.
 *
 *   node bridge/google-login.mjs            sign in (opens the browser)
 *   node bridge/google-login.mjs --list     show signed-in accounts
 *   node bridge/google-login.mjs --remove <id|email>
 *   node bridge/google-login.mjs --use <id|email>
 *
 * Antigravity's desktop OAuth client is used, the loopback callback listens on
 * 51121 (falling back to a free port), and what is stored is the refresh token
 * only: access tokens are minted per request and never written down.
 */
import http from "node:http";
import { execFile } from "node:child_process";
import {
  DEFAULT_CALLBACK_PORT,
  authorizeUrl,
  discoverProject,
  exchangeCode,
  extractProject,
  listAccounts,
  newAuthAttempt,
  removeAccount,
  saveAccount,
  userinfo,
  accountsDir,
  GOOGLE_CLIENT_MISSING,
  googleClientReady,
} from "./google-accounts.mjs";
import { activeAccountId } from "./google-transport.mjs";
import { writeJsonFile } from "./atomic-json.mjs";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : "";
};

/** An email to prefill: `--email a@b` or a bare first argument that is one. */
const loginHint =
  flag("--email") ||
  args.find((arg) => !arg.startsWith("-") && arg.includes("@")) ||
  "";
/** `--authuser 2`: work as that numbered Google session in the browser. */
const loginHintIndex = flag("--authuser") || "";

function openBrowser(url) {
  const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const commandArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(command, commandArgs, () => {
    /* the URL is printed below either way */
  });
}

if (args.includes("--list")) {
  const accounts = listAccounts();
  if (!accounts.length) {
    console.log("No Google accounts signed in.");
  } else {
    const active = activeAccountId();
    for (const account of accounts) {
      const mark = account.id === active ? "*" : " ";
      console.log(`${mark} ${account.id}  ${account.email || "(no email)"}  project=${account.project || "(discovered at first call)"}`);
    }
  }
  process.exit(0);
}

if (args.includes("--remove")) {
  const target = flag("--remove");
  const account = listAccounts().find((a) => a.id === target || a.email === target);
  if (!account) {
    console.error(`No account matches "${target}".`);
    process.exit(1);
  }
  removeAccount(account.id);
  console.log(`Removed ${account.email || account.id}.`);
  process.exit(0);
}

if (args.includes("--use")) {
  const target = flag("--use");
  const account = listAccounts().find((a) => a.id === target || a.email === target);
  if (!account) {
    console.error(`No account matches "${target}".`);
    process.exit(1);
  }
  mkdirSync(accountsDir(), { recursive: true });
  writeJsonFile(join(accountsDir(), "active.json"), { id: account.id });
  console.log(`Active Google account: ${account.email || account.id}`);
  process.exit(0);
}

if (!googleClientReady()) {
  console.log(GOOGLE_CLIENT_MISSING);
  process.exit(2);
}

const attempt = newAuthAttempt();
const server = http.createServer();
let redirectUri = "";

const waitForCode = () =>
  new Promise((resolve, reject) => {
    server.on("request", (req, res) => {
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname !== "/oauth-callback") {
        res.writeHead(404).end();
        return;
      }
      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      res.writeHead(200, { "content-type": "text/plain" });
      if (error) {
        res.end(`Google refused the sign-in: ${error}. You can close this tab.`);
        reject(new Error(`Google refused the sign-in: ${error}`));
      } else if (!code || state !== attempt.state) {
        res.end("This callback does not belong to the sign-in that is running. You can close this tab.");
        reject(new Error("callback state mismatch"));
      } else {
        res.end("Signed in. You can close this tab and return to Flash.");
        resolve(code);
      }
    });
    server.on("error", reject);
    const tryListen = (port) =>
      server.listen(port, "127.0.0.1", () => {
        const bound = server.address().port;
        redirectUri = `http://localhost:${bound}/oauth-callback`;
        const url = authorizeUrl({ challenge: attempt.challenge, state: attempt.state, redirectUri, loginHint, loginHintIndex });
        console.log("");
        console.log("Open this page and pick the Google account whose AI Pro plan you want to use:");
        console.log("");
        console.log(url);
        console.log("");
        openBrowser(url);
      });
    server.once("error", (error) => {
      if (error?.code === "EADDRINUSE") {
        server.removeAllListeners("error");
        tryListen(0);
      } else {
        reject(error);
      }
    });
    tryListen(DEFAULT_CALLBACK_PORT);
  });

try {
  const code = await waitForCode();
  const tokens = await exchangeCode({ code, verifier: attempt.verifier, redirectUri });
  const who = await userinfo(tokens.accessToken);
  let project = "";
  try {
    project = await discoverProject(tokens.accessToken);
  } catch (error) {
    console.log(`Project discovery failed (${error.message}); it will be retried at the first call.`);
  }
  const account = saveAccount({
    refreshToken: tokens.refreshToken,
    email: who.email,
    name: who.name,
    project,
    scopes: tokens.scopes,
  });
  mkdirSync(accountsDir(), { recursive: true });
  writeJsonFile(join(accountsDir(), "active.json"), { id: account.id });
  console.log("");
  console.log(`Signed in: ${who.email || account.id}`);
  console.log(`Project:  ${extractProject({ cloudaicompanionProject: project }) || project || "(none named; the first call discovers it)"}`);
  console.log(`Stored:   ${join(accountsDir(), account.id)}`);
  console.log("Active for new turns. Signed-in accounts:");
  for (const saved of listAccounts()) console.log(`  ${saved.id === account.id ? "*" : " "} ${saved.email || saved.id}`);
  console.log("");
  console.log("To use another Google account too, run this again and pick it in the browser; --use switches which one new turns take.");
} catch (error) {
  console.error(`Sign-in failed: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  server.close();
}
