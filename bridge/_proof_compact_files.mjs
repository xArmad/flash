/** Prove files_compact + git_status_compact reach Pi. */
const session = `compact-files-${Date.now()}`;
const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify({
    model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
    reasoning_effort: "off",
    stream: true,
    messages: [
      {
        role: "user",
        content:
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
          '<file path="src/wave12.ts">\nexport const WAVE12_TOKEN = "alpha-bravo";\n</file>\n\n' +
          "<git_status>\nThis is the git status...\nGit repo: lab\n\n```\n M src/wave12.ts\n?? new.txt\n```\n</git_status>\n\n" +
          "Reply with exactly two tokens: the WAVE12_TOKEN string value and the word GIT_OK if you saw modified wave12.ts. No tools.",
      },
    ],
  }),
});
let text = "";
for await (const chunk of res.body) {
  const s = Buffer.from(chunk).toString("utf8");
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.content) text += d.content;
    } catch {}
  }
}
const ok = /alpha-bravo/i.test(text) && /GIT_OK/i.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok }, null, 2));
process.exit(ok ? 0 : 2);
