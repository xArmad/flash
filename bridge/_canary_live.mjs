/**
 * Post-restart canary: prove the live slot serves a chat, or the deploy rolls back.
 *
 * The staging smoke runs the same code on 8899 before the live slot is touched.
 * This is the last check: after `flash.ps1 restart-slot`, the live endpoint must
 * answer a real order. If it does not, `_deploy_flash_20261026.ps1` restores the
 * previous `pi-slot.mjs` and restarts again.
 *
 * Run: node _canary_live.mjs
 * Exit: 0 on a real reply, 1 otherwise.
 */
const port = 8766;
const mark = "CANARY-20261026";
const order =
  `Cursor mode: Agent.\n\n` +
  `<user_info>\nWorkspace Path: C:\\Users\\armad\\Documents\\reversecursor\n</user_info>\n\n` +
  `<user_query>Reply with exactly ${mark}. Do not call any tools.</user_query>`;

try {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer pi-slot-local",
      "x-reversecursor-session": `deploy-canary-${Date.now()}`,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1000000,reasoning=off]",
      stream: true,
      messages: [{ role: "user", content: order }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  const content = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6))
    .filter((data) => data !== "[DONE]")
    .map((data) => {
      try {
        return JSON.parse(data)?.choices?.[0]?.delta?.content || "";
      } catch {
        return "";
      }
    })
    .join("");
  if (response.status !== 200 || !content.includes(mark)) {
    console.error(
      `live canary failed: HTTP ${response.status}, content=${JSON.stringify(content.slice(-200))}`,
    );
    process.exit(1);
  }
  console.log(`live canary ok: ${content.trim()}`);
} catch (error) {
  console.error(`live canary failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
