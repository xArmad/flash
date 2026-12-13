/**
 * @proof-kind offline
 * @proof-timeout 45000
 * §77b 2026-11-08 — `flash.ps1 restart-slot` refuses to cut a chat mid-turn.
 *
 * Offline: flash.ps1 is pointed at a FAKE slot on a free port
 * (FLASH_SLOT_PORT) with its own mutex (FLASH_MUTEX_NAME). The fake answers
 * `/health` only; the port's owner is this node process, which flash.ps1
 * refuses to kill (not provider-host.mjs, exit 1). So every case ends without a
 * kill, and the exit code says which gate decided.
 *
 *   G1 busy non-empty            -> exit 76, JSON state=mid-turn naming the chat and the port
 *   G2 busy empty                -> guard passes, exit 1 (not-slot), nothing killed
 *   G3 busy non-empty + -Force   -> guard skipped, exit 1 (not-slot)
 *   G4 old slot (no busy field)  -> unknown, guard passes, exit 1
 *   G5 nothing listening         -> exit 3 (unchanged §74d contract)
 *   O1 restartOutcome maps 0/76/75/1/3 to killed / retry / retry / abort / abort
 *
 * Red: against the pre-§77b flash.ps1 (`git show 0678ecd:bridge/flash.ps1`),
 * G1 exits 1 instead of 76 (S77B_FLASH_PS1=<that file> node this-proof).
 */
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { restartOutcome } from "./reload-idle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const flashPs1 = process.env.S77B_FLASH_PS1 || path.join(here, "flash.ps1");
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

let health = { ok: true, busy: [] };
const fake = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(health));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const port = fake.address().port;
const mutex = `Local\\s77b-restart-guard-${process.pid}-${Date.now()}`;

function runFlash(args, slotPort = port) {
  return new Promise((resolve) => {
    const c = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", flashPs1, ...args], {
      windowsHide: true,
      env: { ...process.env, FLASH_SLOT_PORT: String(slotPort), FLASH_MUTEX_NAME: mutex },
    });
    let out = "";
    c.stdout.on("data", (b) => { out += String(b); });
    c.stderr.on("data", (b) => { out += String(b); });
    const timer = setTimeout(() => { try { c.kill(); } catch {} resolve({ code: -1, out: `${out}\n(timeout)` }); }, 60_000);
    c.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }); });
    c.on("error", (e) => { clearTimeout(timer); resolve({ code: -2, out: String(e?.message || e) }); });
  });
}
const lastJson = (out) => {
  for (const line of String(out).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse()) {
    try { return JSON.parse(line); } catch { /* next */ }
  }
  return null;
};
const busyRow = { session: "bb57397e-29df-4e9b-a259-fd6476947f1b--anthropic-86b835f0", provider: "anthropic", reasons: ["turn-open", "live-turn"] };

try {
  health = { ok: true, busy: [busyRow] };
  const g1 = await runFlash(["restart-slot"]);
  const j1 = lastJson(g1.out);
  check("G1 busy non-empty -> exit 76 with a mid-turn JSON naming the chat and the fake port",
    g1.code === 76 && j1?.state === "mid-turn" && Number(j1?.port) === port && j1?.busy?.[0]?.session === busyRow.session && (j1?.busy?.[0]?.reasons || []).join("+") === "turn-open+live-turn",
    `exit=${g1.code} json=${JSON.stringify(j1).slice(0, 220)}`);

  health = { ok: true, busy: [] };
  const g2 = await runFlash(["restart-slot"]);
  const j2 = lastJson(g2.out);
  check("G2 busy empty -> guard passes, exit 1 (port holder is not provider-host), nothing killed",
    g2.code === 1 && j2?.state === "not-slot" && Number(j2?.port) === port && fake.listening,
    `exit=${g2.code} json=${JSON.stringify(j2).slice(0, 160)}`);

  health = { ok: true, busy: [busyRow] };
  const g3 = await runFlash(["restart-slot", "-Force"]);
  const j3 = lastJson(g3.out);
  check("G3 busy + -Force -> guard skipped, exit 1 (not-slot)", g3.code === 1 && j3?.state === "not-slot" && fake.listening, `exit=${g3.code} json=${JSON.stringify(j3).slice(0, 160)}`);

  health = { ok: true, revision: "old" };
  const g4 = await runFlash(["restart-slot"]);
  check("G4 slot without a busy field -> unknown, guard passes, exit 1", g4.code === 1 && lastJson(g4.out)?.state === "not-slot", `exit=${g4.code}`);

  const dead = await new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const g5 = await runFlash(["restart-slot"], dead);
  check("G5 nothing listening -> exit 3 (unchanged)", g5.code === 3, `exit=${g5.code} ${g5.out.trim().slice(0, 120)}`);

  const o = [0, 76, 75, 1, 3, 9].map((c) => restartOutcome(c));
  check("O1 restartOutcome: 0 killed, 76/75 retry, 1/3/other no retry",
    o[0].kind === "killed" && !o[0].retry && o[1].kind === "mid-turn" && o[1].retry && o[2].kind === "mutex-busy" && o[2].retry && o[3].kind === "not-slot" && !o[3].retry && o[4].kind === "nothing-listening" && !o[4].retry && o[5].kind === "unknown" && !o[5].retry,
    o.map((x) => `${x.kind}:${x.retry}`).join(" "));
} finally {
  fake.close();
}
const passed = results.filter(Boolean).length;
console.log(`§77b restart guard: ${passed}/${results.length} passed`);
process.exitCode = passed === results.length ? 0 : 1;
