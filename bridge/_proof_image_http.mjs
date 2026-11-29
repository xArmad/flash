/**
 * Prove resolveImages fetches http(s) image URLs into Pi multimodal parts.
 */
const session = `imghttp-${Date.now()}`;
const pngUrl =
  "https://upload.wikimedia.org/wikipedia/commons/c/ce/Transparent.gif";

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
        content: [
          {
            type: "text",
            text:
              "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
              "An image URL was attached. Reply IMAGE_HTTP_OK if you received an image. No tools.",
          },
          { type: "image_url", image_url: { url: pngUrl } },
        ],
      },
    ],
  }),
});

let text = "";
let err = "";
if (!res.ok) err = await res.text();
else {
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
}
const ok = /IMAGE_HTTP_OK/i.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok, err: err.slice(0, 200) }, null, 2));
process.exit(ok ? 0 : 2);
