// Resolution Evidence Exchange — headless claim-desk core.
//
// Shared by the main page (app.js, which adds the UI and consent cards) and
// by site-actions.js (the peer-callable read actions, loaded inside the
// hidden action bridge). This module touches no DOM, so it loads safely in
// both contexts. The model proposes; rubric.js decides.
//
// Consent rule: peer evidence desks are contacted only from the main page,
// after the visitor approves a consent card naming the destination origin
// and the exact request text. Nothing in this core fetches a peer; the
// bridge-facing assess path returns a structured consent-required refusal
// instead (see consentRequiredResponse).
import { scoreEvidence, verdictFor, probabilityFor, brierScore, sealPacket } from "./rubric.js";

// Peer evidence desks at their deployed HTTPS origins
// (swapped from loopback at deploy time; see DEPLOY.md).
export const PEERS = [
  { alias: "statistics_desk", label: "Official Statistics Desk", origin: "https://ree-statistics-desk.pages.dev",
    evidenceUrl: "https://ree-statistics-desk.pages.dev/data/evidence.json" },
  { alias: "documents_desk", label: "Primary Documents Desk", origin: "https://ree-documents-desk.pages.dev",
    evidenceUrl: "https://ree-documents-desk.pages.dev/data/evidence.json" },
];

// Where this desk's own public data lives. In the browser this module is
// served from the site root, so ./data/ resolves correctly from both the
// main page and the bridge frame. Tests (Node, file:// module) override via
// globalThis.__REE_DATA_BASE__ before importing.
function dataUrl(file) {
  const override = globalThis.__REE_DATA_BASE__;
  if (override) return new URL("data/" + file, override).href;
  return new URL("./data/" + file, import.meta.url).href;
}

const state = { claims: null, calibration: null, lastPacket: null };
let loading = null;

export async function loadDeskData() {
  if (state.claims && state.calibration) return state;
  loading ??= (async () => {
    const [claims, calibration] = await Promise.all([
      fetch(dataUrl("claims.json")).then((r) => {
        if (!r.ok) throw new Error("claims.json HTTP " + r.status);
        return r.json();
      }),
      fetch(dataUrl("calibration.json")).then((r) => {
        if (!r.ok) throw new Error("calibration.json HTTP " + r.status);
        return r.json();
      }),
    ]);
    state.claims = claims.claims;
    state.calibration = calibration;
    return state;
  })();
  try {
    return await loading;
  } catch (err) {
    loading = null; // allow a later retry
    throw err;
  }
}

export function listDesks() {
  return PEERS.map(({ alias, label, origin, evidenceUrl }) => ({
    alias, label, origin,
    evidence_url: evidenceUrl,
    // What a peer receives if the visitor approves contact: only the
    // request text built by requestTextFor(). No chat, no BYOK key, no
    // sly_data fields (deny-by-default, zero allow-listed).
    receives: "exact request text only (claim + sub-questions), after visitor consent",
  }));
}

// Calibration with the sample size always attached: a Brier score without
// its n is marketing, not calibration.
export async function getCalibration() {
  const { calibration } = await loadDeskData();
  const { calls, abstentions, pending = [] } = calibration;
  return {
    brier_score: calls.length ? +brierScore(calls).toFixed(4) : null,
    resolved_calls: calls.length,
    abstentions,
    pending_calls: pending.length,
    note: "Brier score over resolved calls (lower is better; 0.25 is coin-flip). "
      + "Abstentions are excluded from the score and counted separately. "
      + "Pending calls are listed unscored until they resolve. " +
      "Illustrative seed data, not a verified track record — see data/calibration.json.",
    calls,
    pending,
  };
}

// Match free text to a registered claim (exact or normalized containment),
// else treat it as an unregistered custom claim with generic criteria.
export async function decompose(claimText) {
  const { claims } = await loadDeskData();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const wanted = norm(claimText);
  const registered = claims.find((c) => norm(c.text) === wanted)
    ?? claims.find((c) => wanted.length > 20 && (norm(c.text).includes(wanted) || wanted.includes(norm(c.text))));
  if (registered) return { ...registered, registered: true };
  return {
    id: "custom",
    text: claimText.trim(),
    resolution_criteria: "Not registered: no resolution criteria on file.",
    sub_questions: [{ id: "sq1", text: "What dated, attributable source settles this claim?" }],
    registered: false,
  };
}

export function requestTextFor(claim) {
  return "Evidence request: " + claim.text + " Sub-questions: "
    + claim.sub_questions.map((s) => s.text).join(" ");
}

// The bridge-facing assess_claim answer. A calling site loads our bridge in
// a hidden frame: there is no visitor there to approve consent cards, so
// peer desks must not be contacted and no packet is issued. Rather than
// silently bypassing consent (or sealing a packet over caller-supplied
// evidence we cannot provenance-check), return a structured refusal that
// tells the caller exactly what would happen with consent, and where the
// visitor can grant it. Refusal shape {ok:false, reason, field} follows the
// site-actions convention; status:"consent_required" makes it machine-
// readable for agent callers.
export async function consentRequiredResponse(claimText, callerOrigin, deskUrl) {
  const claim = await decompose(claimText);
  deskUrl ??= typeof location !== "undefined"
    ? new URL("/", location.href).href
    : null;
  return {
    ok: false,
    status: "consent_required",
    field: "claim",
    reason: "Peer evidence desks are contacted only after the visitor approves "
      + "a consent card on the claim desk naming each destination origin and "
      + "the exact request text. This bridge frame has no visitor, so no peer "
      + "was contacted and no evidence packet was issued.",
    claim: { id: claim.id, text: claim.text, registered: claim.registered,
      resolution_criteria: claim.resolution_criteria },
    sub_questions: claim.sub_questions,
    would_contact: PEERS.map((peer) => ({
      desk: peer.alias, label: peer.label, origin: peer.origin,
      request_text: requestTextFor(claim),
    })),
    caller_origin: callerOrigin ?? null,
    next_step: "Send the visitor to the claim desk to assess this claim with "
      + "consent cards, or read get_calibration / list_desks / "
      + "get_evidence_packet, which need no consent.",
    claim_desk_url: deskUrl,
  };
}

export function getLastPacket() {
  return state.lastPacket;
}

export function setLastPacket(packet) {
  state.lastPacket = packet;
}

// Build (and seal) an evidence packet from already-gathered items. The UI
// gathers items after consent; this function itself contacts nobody.
export async function buildPacket({ claim, items, deskResults, requestText }) {
  const scored = scoreEvidence(items);
  const { verdict, reason } = verdictFor(scored);
  const packet = {
    schema: "evidence-packet/v1",
    claim: { id: claim.id, text: claim.text, resolution_criteria: claim.resolution_criteria },
    sub_questions: claim.sub_questions,
    verdict, verdict_reason: reason,
    probability: verdict === "abstain" ? null : probabilityFor(scored),
    rubric: { support_weight: +scored.support.toFixed(3), counter_weight: +scored.counter.toFixed(3),
      independent_publishers: scored.publishers },
    evidence: scored.scored,
    desks: deskResults,
    privacy_receipt: { sly_data_policy: "deny-by-default", fields_sent_to_peers: [],
      // Honest receipt: if the visitor declined every desk, nothing was
      // sent, so do not claim the request text went anywhere.
      request_text_sent: deskResults.some((d) => d.status !== "declined by visitor")
        ? requestText : null,
      desks_declined_nothing_sent: deskResults
        .filter((d) => d.status === "declined by visitor").map((d) => d.desk),
      byok_key_sent_to_peers: false },
    generated_at: new Date().toISOString(),
  };
  await sealPacket(packet);
  state.lastPacket = packet;
  return packet;
}
