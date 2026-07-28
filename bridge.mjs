/**
 * Static file server + Claude selection bridge (no dependencies).
 * Same static serving as test/serve.mjs, plus:
 *   POST /claude-selection  — body is JSON from the viewer's "Share with
 *   Claude" button; written pretty-printed to claude_selection.json in this
 *   folder, where a Claude Code session can read it.
 *
 * Usage: node bridge.mjs [port]   (default 8000)
 */
import http from "node:http";
import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] ?? 8000);
const SELECTION_FILE = path.join(ROOT, "claude_selection.json");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".ifc": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }

  if (req.method === "POST" && urlPath === "/claude-selection") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        writeFileSync(SELECTION_FILE, JSON.stringify(body, null, 2));
        console.log(`[bridge] ${new Date().toLocaleTimeString()} selection saved: ${body.selectedVisible} bar(s) from ${body.file}`);
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }

  let filePath = path.join(ROOT, urlPath === "/" ? "index.html" : urlPath);
  if (filePath !== path.join(ROOT, "index.html") && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream" });
  createReadStream(filePath).pipe(res);
}).listen(PORT, () => {
  console.log(`Serving ${ROOT} at http://localhost:${PORT} (Claude bridge: POST /claude-selection)`);
});
