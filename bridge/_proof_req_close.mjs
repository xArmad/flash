import http from "node:http";

const events = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  req.on("close", () => events.push("req-close-after-listen"));
  res.on("close", () => {
    events.push(res.writableFinished ? "res-close-finished" : "res-close-aborted");
  });
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write("data: started\n\n");
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (!res.writableEnded) {
    res.write("data: still-going\n\n");
    res.end();
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  server.close();
  console.log(JSON.stringify({ events, wroteAfterAbort: !res.writableEnded }));
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, method: "POST" }, (res) => {
    res.on("data", () => {
      req.destroy();
    });
    res.on("error", () => resolve());
    res.on("close", () => resolve());
  });
  req.on("error", () => resolve());
  req.end(JSON.stringify({ hello: "order" }));
  setTimeout(() => reject(new Error("hung")), 2000);
});
