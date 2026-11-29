const session = "wave1-abort2";
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "Count slowly from 1 to 200 in words, one number per line. Do not stop early.",
    },
  ],
};

const controller = new AbortController();
const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify(body),
  signal: controller.signal,
});

let chars = 0;
let aborted = false;
try {
  for await (const chunk of res.body) {
    const s = Buffer.from(chunk).toString("utf8");
    for (const line of s.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const c = j.choices?.[0]?.delta?.content;
        if (c) {
          chars += c.length;
          process.stdout.write(c);
          if (!aborted && chars > 40) {
            aborted = true;
            controller.abort();
            process.stdout.write(`\n--- abort after ${chars} chars\n`);
          }
        }
      } catch {}
    }
  }
} catch (e) {
  process.stdout.write(`\n--- catch ${e.name}\n`);
}
process.stdout.write(`\n--- done chars=${chars} aborted=${aborted}\n`);
