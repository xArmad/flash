/**
 * Prove Design Mode pin + browser tags reach Pi (compact + user text).
 * Echo xpath + browser url — no tools.
 */
const session = `design-browser-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "<selected_context>\n" +
        '<ui_element xpath="//button[@id=\'checkout\']" component="CheckoutButton" component_props="{}">\n' +
        "button.checkout\nPay now\nextra\n</ui_element>\n\n" +
        '<browser id="br-1" url="http://127.0.0.1:5173/cart" title="Cart"></browser>\n' +
        "</selected_context>\n\n" +
        "Reply with exactly three tokens separated by spaces: the xpath id attribute value " +
        "(checkout), the path from the browser url (/cart), and DESIGN_OK. No tools.",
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

const ok =
  /checkout/i.test(text) && /\/cart/i.test(text) && /DESIGN_OK/i.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok }, null, 2));
process.exit(ok ? 0 : 2);
