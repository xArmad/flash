/**
 * Prove multimodal image parts reach Pi (1x1 PNG data-URL).
 * Model should acknowledge an image was attached — reply IMAGE_OK.
 */
const session = `images-${Date.now()}`;
// 1x1 red PNG
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const body = {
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
            "You received an attached image. Reply with exactly IMAGE_OK if you can see " +
            "that an image was provided (even if it is tiny). No tools. No other words.",
        },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${png}` },
        },
      ],
    },
  ],
};

const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify(body),
});

let text = "";
let err = "";
if (!res.ok) {
  err = await res.text();
} else {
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

const ok = /IMAGE_OK/i.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok, err: err.slice(0, 300) }, null, 2));
process.exit(ok ? 0 : 2);
