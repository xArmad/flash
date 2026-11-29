/**
 * Windows user protection for a Flash-owned Claude sign-in.
 * The blob is only meaningful on this Windows account. It is not the
 * Desktop app's cookie database, and it is not written to a log.
 */
import { spawnSync } from "node:child_process";

const plainCache = new Map();

// A PowerShell unlock measured 311ms, and the same blob measured 296ms
// again. The process already holds the secret after the first unlock, so
// the second read stays in memory. The file on disk stays protected.

/**
 * Run one PowerShell snippet and return its last non-empty output line.
 *
 * This call is synchronous, so it blocks whichever process asks: the Claude
 * service, and the slot when a Go failover loads an account key. `spawnSync`
 * with no `timeout` waits for the child forever, and a PowerShell that waits
 * for a console, a profile, or the antivirus froze the whole process with its
 * listener still up. The bound turns that into one failed request; the sign-in
 * remains on disk and the next call retries. `-NonInteractive` removes the
 * prompt the hidden window can never answer.
 */
export function runPowerShell(script, input, { timeoutMs = 20_000 } = {}) {
  const result = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  if (result.error && result.error.code === "ETIMEDOUT") {
    throw new Error(
      `Windows did not answer the sign-in request within ${Math.round(timeoutMs / 1000)}s.`,
    );
  }
  if (result.status !== 0) {
    throw new Error("Windows could not protect the Claude sign-in.");
  }
  return String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
}

const PROTECT = `
Add-Type -AssemblyName System.Security
$bytes = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())
$prot = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
[Convert]::ToBase64String($prot)
`;

const UNPROTECT = `
Add-Type -AssemblyName System.Security
$prot = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($prot, $null, 'CurrentUser')
[Text.Encoding]::UTF8.GetString($bytes)
`;

export function protectText(text) {
  const out = runPowerShell(PROTECT, text);
  if (!out) throw new Error("Windows could not protect the Claude sign-in.");
  return out;
}

export function unprotectText(packed) {
  const cached = plainCache.get(packed);
  if (cached) return cached;
  const out = runPowerShell(UNPROTECT, packed);
  if (!out) throw new Error("The saved Claude sign-in could not be read.");
  plainCache.set(packed, out);
  return out;
}
