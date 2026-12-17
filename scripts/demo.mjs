import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/cases.json", ["cases.json", "application/json"]],
]);
const port = Number(process.env.DEMO_PORT ?? 4173);
const server = createServer(async (req, res) => {
  const file = files.get(req.url?.split("?")[0]);
  if (!file || !["GET", "HEAD"].includes(req.method)) return res.writeHead(404).end();
  try {
    const data = await readFile(new URL("../demo/" + file[0], import.meta.url));
    res.writeHead(200, { "Content-Type": file[1] + "; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    res.end(data);
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(port, "127.0.0.1", () => console.log("织旅 · 历史回放 http://127.0.0.1:" + server.address().port));
