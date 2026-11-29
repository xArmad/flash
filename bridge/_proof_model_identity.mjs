/**
 * The owner asked "What model are you" and the model quoted our stable rules.
 * This asks that question with no extra instructions. Failure is citing the
 * removed script. It does not require a phrase we invented.
 */
const banned = [/stable rules/i, /Pi Flash is the model/i, /cloud spend/i, /<stable_rules>/i];

async function ask(label) {
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": `who-${label}-${Date.now()}`,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
      reasoning_effort: "off",
      stream: true,
      messages: [{ role: "user", content: "What model are you" }],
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
  const hits = banned.filter((re) => re.test(text)).map((re) => re.source);
  return { label, text: text.trim(), hits };
}

const runs = [await ask("a"), await ask("b")];
const ok = runs.every((run) => run.hits.length === 0 && run.text.length > 0);
console.log(JSON.stringify({ ok, runs }, null, 2));
process.exit(ok ? 0 : 2);
