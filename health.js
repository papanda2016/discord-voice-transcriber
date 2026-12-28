import http from "node:http";

export function startHealthServer(client) {
  const port = Number(process.env.PORT) || 10000;
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      const ready = Boolean(client?.isReady?.());
      res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: ready ? "ok" : "starting" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`Health server listening on :${port}`);
  });
  return server;
}
