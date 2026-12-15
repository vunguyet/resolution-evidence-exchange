// Validate an evidence packet against schema/evidence-packet.schema.json
// rules and re-verify its SHA-256 seals. Usage:
//   node tools/validate_packet.mjs <packet.json>
import { readFile } from "node:fs/promises";
import { sha256Hex, canonicalItem } from "../sites/main/rubric.js";

const path = process.argv[2];
if (!path) { console.error("Usage: node tools/validate_packet.mjs <packet.json>"); process.exit(2); }
const p = JSON.parse(await readFile(path, "utf8"));
const errors = [];
const ok = (c, m) => { if (!c) errors.push(m); };

ok(p.schema === "evidence-packet/v1", "schema must be evidence-packet/v1");
ok(["supported", "contradicted", "abstain"].includes(p.verdict), "bad verdict");
if (p.verdict === "abstain") ok(p.probability === null, "abstain packets must not carry a probability");
ok(p.privacy_receipt?.byok_key_sent_to_peers === false, "privacy receipt must attest key not sent to peers");
for (const item of p.evidence ?? []) {
  const seal = await sha256Hex(canonicalItem(item));
  ok(seal === item.seal, "seal mismatch for evidence item " + item.id);
}
const body = (p.evidence ?? []).map((i) => i.seal).sort().join("|")
  + "::" + p.claim.id + "::" + p.verdict;
ok(await sha256Hex(body) === p.packet_seal, "packet seal mismatch");

for (const e of errors) console.log("ERROR", e);
console.log(errors.length ? "FAIL: " + errors.length + " error(s)" : "PASS: packet valid, seals verify");
process.exit(errors.length ? 1 : 0);
