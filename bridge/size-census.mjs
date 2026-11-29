/**
 * Size census of an outgoing Claude request: where the bytes are, never what
 * they say. Used to decide what can be made smaller without the model losing
 * anything it still needs (owner, 2026-11-21: fast huge chats, no lost context).
 *
 * Returns counts and byte totals per block kind, plus how many image bytes sit
 * in the oldest half of the history versus the newest 20 messages.
 */
function bytesOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

export function sizeCensus(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const kinds = {};
  const add = (kind, bytes) => {
    const k = (kinds[kind] ||= { count: 0, bytes: 0 });
    k.count += 1;
    k.bytes += bytes;
  };
  const recentFrom = Math.max(0, messages.length - 20);
  let imageBytesRecent = 0;
  let imageBytesOlder = 0;
  let imagesRecent = 0;
  let imagesOlder = 0;
  const notes = (m, bytes) => {
    if (m >= recentFrom) {
      imageBytesRecent += bytes;
      imagesRecent += 1;
    } else {
      imageBytesOlder += bytes;
      imagesOlder += 1;
    }
  };
  messages.forEach((msg, m) => {
    const content = Array.isArray(msg?.content) ? msg.content : [{ type: "text", text: String(msg?.content ?? "") }];
    for (const block of content) {
      const type = block?.type || "unknown";
      if (type === "tool_result") {
        const inner = Array.isArray(block.content) ? block.content : [{ type: "text", text: String(block.content ?? "") }];
        for (const part of inner) {
          const b = bytesOf(part);
          add(`tool_result.${part?.type || "unknown"}`, b);
          if (part?.type === "image") notes(m, b);
        }
      } else if (type === "thinking") {
        add("thinking.text", Buffer.byteLength(String(block.thinking || ""), "utf8"));
        add("thinking.signature", Buffer.byteLength(String(block.signature || ""), "utf8"));
      } else {
        const b = bytesOf(block);
        add(type, b);
        if (type === "image") notes(m, b);
      }
    }
  });
  return {
    messages: messages.length,
    totalBytes: bytesOf(body),
    systemBytes: bytesOf(body?.system ?? ""),
    toolsBytes: bytesOf(body?.tools ?? []),
    kinds,
    images: { recent: imagesRecent, older: imagesOlder, recentBytes: imageBytesRecent, olderBytes: imageBytesOlder },
  };
}
