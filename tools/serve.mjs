// Local dev server for the three desk origins, with the CORS headers the
// MVP spec requires for public agent artifacts. Usage: node tools/serve.mjs
// Main claim desk :8080, statistics desk :8091, documents desk :8092.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../sites/", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml" };
const CORS_PATHS = /(agent-manifest\.json|\.network\.json|links\.json|agent-mcp\.json|\/data\/)/;

function serve(folder, port) {
  createServer(async (req, res) => {
    let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path.endsWith("/")) path += "index.html";
    const file = normalize(join(root, folder, path));
    if (!file.startsWith(join(root, folder))) { res.writeHead(403).end(); return; }
    try {
      const body = await readFile(file);
      const headers = { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" };
      if (CORS_PATHS.test(path)) headers["Access-Control-Allow-Origin"] = "*";
      res.writeHead(200, headers).end(body);
    } catch { res.writeHead(404).end("not found"); }
  }).listen(port, "127.0.0.1", () => console.log(folder, "http://127.0.0.1:" + port));
}

serve("main", 8080);
serve("statistics-desk", 8091);
serve("documents-desk", 8092);
