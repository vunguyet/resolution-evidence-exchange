// Spec-conformance checker for an agentic website, written from the MVP
// spec (Profile 0.3) sections 2, 3.3, 5 and 6. This is our own community
// tool; it does not replace the organizers' check_partner.
//
// Usage: node tools/check_site.mjs <network URL> [--origin <caller origin>]
// Example: node tools/check_site.mjs http://127.0.0.1:8080/resolution_evidence_exchange
// Exit code 1 on any error.

const url = process.argv[2];
const originFlag = process.argv.indexOf("--origin");
const callerOrigin = originFlag > -1 ? process.argv[originFlag + 1] : "https://caller.example";
if (!url) { console.error("Usage: node tools/check_site.mjs <network URL> [--origin <caller origin>]"); process.exit(2); }

const errors = [], warnings = [];
const ok = (cond, msg) => { if (!cond) errors.push(msg); };
const warn = (cond, msg) => { if (!cond) warnings.push(msg); };

async function fetchJson(u, label) {
  const res = await fetch(u, { headers: { Origin: callerOrigin } });
  ok(res.ok, label + ": HTTP " + res.status + " for " + u);
  const cors = res.headers.get("access-control-allow-origin");
  ok(cors === "*" || cors === callerOrigin,
    label + ": missing CORS Access-Control-Allow-Origin for caller " + callerOrigin + " (got " + cors + ")");
  return res.ok ? res.json() : null;
}

const parsed = new URL(url);
const networkName = parsed.pathname.split("/").filter(Boolean).pop();
const base = url.slice(0, url.length - networkName.length);
ok(parsed.protocol === "https:" || ["127.0.0.1", "localhost"].includes(parsed.hostname),
  "network URL must be HTTPS except loopback");

const manifest = await fetchJson(base + "agent-manifest.json", "manifest");
let network = null;
if (manifest) {
  ok(Array.isArray(manifest.networks) && manifest.networks.length > 0, "manifest.networks missing/empty");
  const entry = manifest.networks?.find((n) => n.name === networkName);
  ok(entry, "manifest has no network exactly named " + networkName + " (spec 3.2: fail, never substitute)");
  if (entry) {
    ok(entry.front_man, "manifest entry missing front_man");
    ok(entry.hocon, "manifest entry missing hocon location");
    network = await fetchJson(new URL(entry.hocon, base).href, "network definition");
    if (network) {
      const tools = network.tools ?? [];
      const names = tools.map((t) => t.name);
      ok(new Set(names).size === names.length, "duplicate agent names in network");
      ok(names.includes(entry.front_man), "front_man " + entry.front_man + " not defined in network tools");
      for (const agent of tools) {
        if (agent.toolbox) continue;
        ok(agent.function?.description, "agent " + agent.name + " missing function.description");
        for (const ref of agent.tools ?? []) {
          const isUrl = /^https?:\/\//.test(ref);
          const isToolbox = names.includes("website_" + ref) || names.includes(ref);
          const isSymbolicPeer = !isUrl && !names.includes(ref);
          ok(isUrl || isToolbox || isSymbolicPeer, "unresolvable tool ref " + ref + " on " + agent.name);
          if (isSymbolicPeer) {
            const links = await fetchJson(base + "links.json", "links.json").catch(() => null);
            ok(links?.networks?.[networkName]?.[ref],
              "symbolic peer " + ref + " has no binding in links.json");
          }
        }
      }
      const sly = network.sly_data ?? manifest.privacy;
      warn(sly?.policy === "deny-by-default" || sly?.sly_data === "deny-by-default",
        "sly_data deny-by-default not declared in network or manifest");
    }
  }
  warn(manifest.llm_router?.base_url, "manifest.llm_router.base_url missing");
  warn(manifest.peer_policy?.mode, "manifest.peer_policy.mode missing");
  if (manifest.actions?.module) {
    const res = await fetch(new URL(manifest.actions.module, base).href);
    ok(res.ok, "actions.module HTTP " + res.status);
    for (const t of manifest.actions.agentTools ?? []) {
      ok(network?.tools?.some((x) => x.name === "website_" + t),
        "agentTool " + t + " has no website_" + t + " toolbox entry in network");
    }
  }
}

for (const w of warnings) console.log("WARN ", w);
for (const e of errors) console.log("ERROR", e);
console.log(errors.length ? `FAIL: ${errors.length} error(s), ${warnings.length} warning(s)`
  : `PASS: ${networkName} conforms to checked Profile 0.3 requirements (${warnings.length} warning(s))`);
process.exit(errors.length ? 1 : 0);
