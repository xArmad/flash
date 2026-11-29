// Live test for §48: hit production slot with a chat payload that advertises
// a tool and forces the model to CALL it. Watch for reasoning_content "."
// ticks arriving in the SSE stream during the tool-arg build phase.
//
// Previously (pre-§48): same payload would produce text/thinking deltas, then
// a long silence, then one big tool_calls delta at the end.
// Post-§48: should produce text/thinking deltas, then a stream of "."
// reasoning_content ticks (one per input_json_delta), then the tool_calls.
import http from "node:http";

const bodyJson = {
  model: "claude-opus-4-7",
  messages: [{
    role: "user",
    content: "Call the write_report tool with a 2000-character detailed report body about the number 42. Call it exactly once and return no text."
  }],
  tools: [{
    type: "function",
    function: {
      name: "write_report",
      description: "Write a detailed report to disk",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "report title" },
          body: { type: "string", description: "the full report text, must be at least 2000 characters" },
          tags: { type: "array", items: { type: "string" }, description: "array of 3-5 tag strings" },
        },
        required: ["title", "body", "tags"],
      },
    },
  }],
  tool_choice: { type: "function", function: { name: "write_report" } },
  stream: true,
};
const body = JSON.stringify(bodyJson);

const start = Date.now();
let reasoningTicks = 0;       // count of `.` reasoning_content deltas
let realReasoningDeltas = 0;  // count of non-`.` reasoning_content deltas (actual thinking)
let textDeltas = 0;
let toolCallsDeltas = 0;
let doneSeenAt = 0;
let buffer = "";

const req = http.request({
  host: "127.0.0.1",
  port: 8766,
  path: "/v1/chat/completions",
  method: "POST",
  headers: {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    authorization: "Bearer pi-slot-local",
    accept: "text/event-stream",
    "x-session-id": `_live_test_s48_${Date.now()}`,
  },
});

req.on("response", (res) => {
  console.log(`status: ${res.statusCode}`);
  res.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6);
      if (payload === "[DONE]") {
        doneSeenAt = Date.now() - start;
        continue;
      }
      try {
        const obj = JSON.parse(payload);
        const delta = obj?.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.reasoning_content === ".") reasoningTicks += 1;
        else if (delta.reasoning_content != null && delta.reasoning_content !== "") realReasoningDeltas += 1;
        if (delta.content) textDeltas += 1;
        if (delta.tool_calls) toolCallsDeltas += 1;
      } catch { /* non-JSON, skip */ }
    }
  });
  res.on("end", () => {
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`\n== stream ended at ${elapsed}s ==`);
    console.log(`reasoning TICKS (${JSON.stringify(".")}): ${reasoningTicks}`);
    console.log(`reasoning real content (thinking): ${realReasoningDeltas}`);
    console.log(`text deltas: ${textDeltas}`);
    console.log(`tool_calls deltas: ${toolCallsDeltas}`);
    console.log(`[DONE] at: ${(doneSeenAt / 1000).toFixed(1)}s`);
    if (reasoningTicks > 0) {
      console.log(`\nPASS: §48 is translating input_json_delta → reasoning_content "." ticks (${reasoningTicks} observed)`);
    } else if (toolCallsDeltas === 0) {
      console.log(`\nINCONCLUSIVE: no tool call fired — model took a different path, cannot test §48 this run`);
    } else {
      console.log(`\nFAIL or input_json_delta events not firing: tool call shipped (${toolCallsDeltas} delta) but 0 ticks`);
    }
    process.exit(0);
  });
});

req.on("error", (e) => { console.log(`err: ${e.message}`); process.exit(1); });
setTimeout(() => { console.log("\n60s cap"); req.destroy(); process.exit(0); }, 60_000);
req.end(body);
