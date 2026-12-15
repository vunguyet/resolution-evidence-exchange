// Registers the claim desk's read actions with the agent runtime.
// agent-manifest.json loads this module through "actions.module"; the bridge
// manifest (bridge/agent-manifest.json) loads it inside the hidden action
// bridge frame, where bridge/bridge.js serves it to calling sites over the
// nsdeploy-actions-v1 postMessage protocol.
//
// All four actions are read-only and peer-callable (callerOrigins ["*"],
// availability "bridge"). Three need no consent: get_calibration, list_desks,
// get_evidence_packet. assess_claim is different: contacting peer evidence
// desks requires the visitor's consent cards on the main desk page, and a
// hidden bridge frame has no visitor. Through the bridge it therefore
// returns a structured consent-required refusal (desk-core.js
// consentRequiredResponse) and contacts nobody. Only when this module runs
// on the main desk page itself — where the consent UI exists — does
// assess_claim drive the page's own assess flow, consent cards included.
// A calling agent can never bypass consent.
import {
  listDesks, getCalibration, getLastPacket, consentRequiredResponse,
} from "./desk-core.js";

function consentUiPresent() {
  return typeof document !== "undefined"
    && document.getElementById("consent-card") !== null
    && document.getElementById("claim-text") !== null;
}

class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "assess_claim",
      description: "Assess a claim: decompose it, query peer evidence desks, and return a provenance-sealed evidence packet with counter-evidence, deterministic rubric verdict (supported/contradicted/abstain), and privacy receipt. Peer desks are contacted only after the visitor approves consent cards on the claim desk; called through the action bridge (no visitor present) it returns a consent_required refusal naming the desks and exact request text that would be sent, and contacts nobody.",
      effect: "read", availability: "bridge", callerOrigins: ["*"],
      inputSchema: {
        type: "object", additionalProperties: false, required: ["claim"],
        properties: { claim: { type: "string", minLength: 1, maxLength: 2000,
          description: "The claim text to assess." } },
      },
      execute: async (args, context) => {
        if (!consentUiPresent()) {
          return consentRequiredResponse(args.claim, context?.callerOrigin,
          context?.bridgeOrigin ? context.bridgeOrigin + "/" : undefined);
        }
        // Main desk page: run the page's own flow so consent cards show.
        document.getElementById("claim-select").value = "custom";
        document.getElementById("claim-text").value = args.claim;
        document.getElementById("assess").click();
        // assess() is async and consent-gated; wait for the packet or a
        // generous bound, then return whatever the page produced.
        const before = getLastPacket();
        for (let i = 0; i < 600; i++) {
          await new Promise((r) => setTimeout(r, 500));
          const packet = getLastPacket();
          if (packet && packet !== before) return packet;
        }
        return { ok: false, status: "consent_pending", field: "claim",
          reason: "Assessment is waiting on the visitor's consent cards on the claim desk." };
      },
    });
    actions.register({
      name: "get_evidence_packet",
      description: "Return the most recent evidence packet produced on this desk, or a note that none exists yet. Packets are produced on the main desk page after visitor consent; a fresh bridge session has none.",
      effect: "read", availability: "bridge", callerOrigins: ["*"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => {
        const packet = getLastPacket();
        return packet ?? { ok: true, packet: null,
          note: "No evidence packet has been produced in this session. "
            + "Packets are produced on the claim desk after the visitor "
            + "approves consent cards; see assess_claim." };
      },
    });
    actions.register({
      name: "get_calibration",
      description: "Return the desk's calibration record: Brier score with resolved-call sample size, abstention count, and the underlying calls. Always report the sample size with any score.",
      effect: "read", availability: "bridge", callerOrigins: ["*"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => getCalibration(),
    });
    actions.register({
      name: "list_desks",
      description: "List the peer evidence desks this claim desk may call, with origins, evidence URLs, and exactly what each would receive (request text only, after visitor consent).",
      effect: "read", availability: "bridge", callerOrigins: ["*"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => listDesks(),
    });
  }
}

export { SiteActions };
export function registerActions(actions) {
  SiteActions.registerActions(actions);
}
