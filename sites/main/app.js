// Resolution Evidence Exchange — claim desk workbench (main page UI).
// Default mode needs no key: decomposition comes from the claim registry,
// peer evidence is fetched only after consent cards, and rubric.js decides.
// Optional BYOK mode sends the finished packet to a visitor-chosen
// OpenAI-compatible router for a narrative summary; the key never leaves
// this origin except to that router. Headless logic lives in desk-core.js,
// shared with the peer-callable read actions (site-actions.js).
import { PEERS, loadDeskData, requestTextFor, buildPacket, getLastPacket } from "./desk-core.js";
import { brierScore } from "./rubric.js";

const state = { claims: [], calibration: null, consentLog: [] };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function loadData() {
  const data = await loadDeskData();
  state.claims = data.claims;
  state.calibration = data.calibration;
  $("claim-select").innerHTML = state.claims
    .map((c) => `<option value="${c.id}">${esc(c.text)}</option>`).join("")
    + `<option value="custom">Custom claim (free text below)…</option>`;
  renderCalibration();
}

function renderCalibration() {
  const { calls, abstentions, pending = [] } = state.calibration;
  const brier = brierScore(calls);
  $("calibration").innerHTML = `
    <p><strong>Brier score ${brier.toFixed(3)}</strong> over ${calls.length} resolved calls
    (${abstentions} abstentions excluded, ${pending.length} pending calls unscored).
    Lower is better; 0.25 is coin-flip. Illustrative seed data, not a verified
    track record — see data/calibration.json.</p>
    <table><thead><tr><th>Claim</th><th>Stated p</th><th>Outcome</th></tr></thead>
    <tbody>${calls.map((c) => `<tr><td>${esc(c.claim)}</td><td>${c.probability.toFixed(2)}</td>
      <td>${c.outcome ? "true" : "false"}</td></tr>`).join("")}</tbody></table>
    ${pending.length ? `<h3>Pending calls (unscored)</h3>
    <table><thead><tr><th>Claim</th><th>Stated p</th><th>Status</th></tr></thead>
    <tbody>${pending.map((c) => `<tr><td>${esc(c.claim)}</td><td>${c.probability.toFixed(2)}</td>
      <td>pending</td></tr>`).join("")}</tbody></table>` : ""}`;
}

// Consent card: names the destination origin and the exact request text,
// per MVP spec section 5. Resolves true only on explicit approval.
function askConsent(peer, requestText) {
  return new Promise((resolve) => {
    const card = $("consent-card");
    card.hidden = false;
    card.innerHTML = `
      <h3>Contact a peer evidence desk?</h3>
      <p>Destination origin: <code>${esc(peer.origin)}</code> (${esc(peer.label)})</p>
      <p>Exact request text that will be sent:</p>
      <blockquote>${esc(requestText)}</blockquote>
      <p>The peer receives only this text. It does not receive this chat, your
      BYOK key, or any private context (<code>sly_data</code> is deny-by-default;
      no fields are allow-listed).</p>
      <button id="consent-approve">Approve contact</button>
      <button id="consent-deny">Deny</button>`;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    $("consent-approve").onclick = () => { card.hidden = true; resolve(true); };
    $("consent-deny").onclick = () => { card.hidden = true; resolve(false); };
  });
}

async function assess() {
  const selected = $("claim-select").value;
  const claim = selected === "custom"
    ? { id: "custom", text: $("claim-text").value.trim(),
        resolution_criteria: "Not registered: no resolution criteria on file.",
        sub_questions: [{ id: "sq1", text: "What dated, attributable source settles this claim?" }] }
    : state.claims.find((c) => c.id === selected);
  if (!claim.text) { $("packet").innerHTML = "<p>Enter a claim first.</p>"; return; }

  const requestText = requestTextFor(claim);
  const items = [];
  const deskResults = [];
  for (const peer of PEERS) {
    const approved = await askConsent(peer, requestText);
    state.consentLog.push({ peer: peer.alias, origin: peer.origin, approved, at: new Date().toISOString() });
    if (!approved) { deskResults.push({ desk: peer.alias, status: "declined by visitor" }); continue; }
    try {
      const data = await fetch(peer.evidenceUrl).then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
      const mine = data.items.filter((i) => i.claim_id === claim.id);
      items.push(...mine.map((i) => ({ ...i, desk: peer.alias })));
      deskResults.push({ desk: peer.alias, status: "answered", items: mine.length });
    } catch (err) {
      deskResults.push({ desk: peer.alias, status: "unavailable: " + err.message });
    }
  }

  const packet = await buildPacket({ claim, items, deskResults, requestText });
  renderPacket(packet);
}

function evidenceList(items, stance) {
  const mine = items.filter((i) => i.stance === stance);
  if (!mine.length) return "<p><em>None in packet.</em></p>";
  return mine.map((i) => `
    <article class="evidence">
      <p>“${esc(i.quote)}” <span class="tag">${esc(i.quote_type)}</span></p>
      <p class="meta">${esc(i.publisher)} — <a href="${esc(i.source_url)}">${esc(i.source_title)}</a>,
      ${esc(i.published_date)} · tier ${i.tier} · ${esc(i.directness)} · via ${esc(i.desk)}
      · weight ${i.weight.toFixed(2)}</p>
      <p class="seal">SHA-256 seal <code>${i.seal.slice(0, 16)}…</code></p>
    </article>`).join("");
}

function renderPacket(p) {
  $("packet").innerHTML = `
    <h3>Evidence packet — verdict: <span class="verdict-${p.verdict}">${p.verdict.toUpperCase()}</span></h3>
    <p><strong>Claim:</strong> ${esc(p.claim.text)}</p>
    <p><strong>Resolution criteria:</strong> ${esc(p.claim.resolution_criteria)}</p>
    <p><strong>Why:</strong> ${esc(p.verdict_reason)}
    ${p.probability !== null ? `· rubric probability <strong>${p.probability.toFixed(2)}</strong> (shrunk toward 0.5 by evidence mass)` : "· no probability issued on abstention"}</p>
    <p><strong>Rubric:</strong> support weight ${p.rubric.support_weight}, counter weight
    ${p.rubric.counter_weight}, ${p.rubric.independent_publishers} independent publisher(s).
    Desks: ${p.desks.map((d) => `${esc(d.desk)} (${esc(d.status)}${d.items !== undefined ? ", " + d.items + " item(s)" : ""})`).join("; ")}.</p>
    <h4>Supporting evidence</h4>${evidenceList(p.evidence, "supports")}
    <h4>Counter-evidence (adversarial)</h4>${evidenceList(p.evidence, "contradicts")}
    <p class="seal">Packet seal <code>${p.packet_seal.slice(0, 24)}…</code> ·
    privacy receipt: sly_data deny-by-default, no private fields sent, BYOK key not sent to peers.
    ${p.privacy_receipt.desks_declined_nothing_sent?.length
      ? `Nothing was sent to declined desk(s): ${p.privacy_receipt.desks_declined_nothing_sent.map(esc).join(", ")}.`
      : ""}</p>
    <button id="download-packet">Download packet JSON</button>`;
  $("download-packet").onclick = () => {
    const blob = new Blob([JSON.stringify(p, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "evidence-packet-" + p.claim.id + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  $("packet").scrollIntoView({ behavior: "smooth", block: "start" });
}

// Optional BYOK narrative: packet is decided by code first; the model only
// explains it. Key lives in this origin's localStorage, sent only to the
// visitor-chosen router.
async function byokNarrative() {
  const base = $("byok-base").value.trim().replace(/\/$/, "");
  const model = $("byok-model").value.trim();
  const key = $("byok-key").value.trim();
  if (!getLastPacket()) { $("byok-out").textContent = "Assess a claim first."; return; }
  if (!base || !model || !key) { $("byok-out").textContent = "Fill router base URL, model, and key — or stay in no-key mode."; return; }
  localStorage.setItem("ree-byok", JSON.stringify({ base, model }));
  $("byok-out").textContent = "Asking your router…";
  try {
    const res = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({ model, messages: [
        { role: "system", content: "Explain this evidence packet in 5 sentences. Cite publishers and dates. Present counter-evidence. Do not change the verdict or invent facts." },
        { role: "user", content: JSON.stringify(getLastPacket()) },
      ] }),
    });
    const data = await res.json();
    $("byok-out").textContent = data.choices?.[0]?.message?.content
      ?? ("Router error: " + JSON.stringify(data).slice(0, 300));
  } catch (err) {
    $("byok-out").textContent = "Router unreachable (CORS or network): " + err.message;
  }
}

$("assess").onclick = assess;
$("byok-ask").onclick = byokNarrative;
// Changing the claim invalidates any packet on screen — clear it so a stale
// verdict is never read as belonging to the newly selected claim.
const clearStalePacket = () => {
  if ($("packet").innerHTML) {
    $("packet").innerHTML = "<p><em>Claim changed — previous packet cleared. Assess again for a fresh packet.</em></p>";
    $("byok-out").textContent = "";
  }
};
$("claim-select").addEventListener("change", clearStalePacket);
$("claim-text").addEventListener("input", clearStalePacket);
const saved = JSON.parse(localStorage.getItem("ree-byok") ?? "null");
if (saved) { $("byok-base").value = saved.base; $("byok-model").value = saved.model; }
loadData().catch((err) => { $("packet").innerHTML = "<p>Failed to load local data: " + esc(err.message) + "</p>"; });
