// Swap loopback origins for deployed HTTPS origins across the three sites.
//
// Usage:
//   node tools/swap_origins.mjs <mainOrigin> <statisticsOrigin> <documentsOrigin> [--write]
//
// Example:
//   node tools/swap_origins.mjs https://ree-claim-desk.pages.dev \
//     https://ree-statistics-desk.pages.dev https://ree-documents-desk.pages.dev --write
//
// Dry-run by default: prints every file/line that would change. With
// --write, applies the replacements. Covers the URL-swap checklist in
// DEPLOY.md: network tools/link_labels, links.json, allowed_peers,
// desk-core PEERS, and manifest notes. Refuses non-HTTPS
// or loopback targets (check_partner requires HTTPS off loopback).
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [main, statistics, documents, ...flags] = process.argv.slice(2);
const write = flags.includes("--write");
if (!main || !statistics || !documents) {
  console.error("Usage: node tools/swap_origins.mjs <mainOrigin> <statisticsOrigin> <documentsOrigin> [--write]");
  process.exit(2);
}
const targets = [
  ["http://127.0.0.1:8080", main],
  ["http://127.0.0.1:8091", statistics],
  ["http://127.0.0.1:8092", documents],
];
for (const [, target] of targets) {
  const url = new URL(target);
  if (url.protocol !== "https:" || ["127.0.0.1", "localhost"].includes(url.hostname)
      || url.pathname !== "/" || url.search || url.hash) {
    console.error(`Refusing target "${target}": must be a bare https origin, e.g. https://ree-claim-desk.pages.dev`);
    process.exit(2);
  }
}
const replacements = targets.map(([from, to]) => [from, to.replace(/\/$/, "")]);

const root = fileURLToPath(new URL("../", import.meta.url));
// sites/ only: tests stay pointed at loopback for local runs;
// tests/caller.html BRIDGE_URL is edited by hand for live checks.
const scanDirs = ["sites"];
const textExt = /\.(json|js|mjs|html|md|toml)$/;
let filesChanged = 0;
let totalHits = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    if (!textExt.test(entry)) continue;
    const before = readFileSync(path, "utf8");
    let after = before;
    for (const [from, to] of replacements) after = after.split(from).join(to);
    if (after === before) continue;
    const hits = replacements.reduce(
      (n, [from]) => n + before.split(from).length - 1, 0);
    filesChanged++;
    totalHits += hits;
    console.log(`${write ? "WRITE" : "would change"} ${path.slice(root.length)} (${hits} occurrence(s))`);
    if (write) writeFileSync(path, after);
  }
}
for (const dir of scanDirs) walk(join(root, dir));

console.log(`\n${totalHits} occurrence(s) in ${filesChanged} file(s)${write ? " replaced" : " (dry run; add --write to apply)"}.`);
if (!write && totalHits) process.exit(0);
if (write) {
  console.log("Next: redeploy all three origins, then run check_partner + check_site");
  console.log("against the live network URLs (see DEPLOY.md verification step).");
}
