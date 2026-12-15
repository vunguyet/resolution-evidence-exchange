# Resolution Evidence Exchange

Independent evidence desks that other agents can call. A claim is decomposed
into checkable sub-questions with explicit resolution criteria; peer evidence
desks on separate origins are queried **only after the visitor approves a
consent card** naming the destination origin and the exact request text; the
result is a provenance-sealed evidence packet with adversarial
counter-evidence, a deterministic rubric verdict
(**supported / contradicted / abstain**), a calibration record, and a privacy
receipt. The model proposes; code decides.

Built for the Open Agentic Web Challenge (Cognizant / MIT NANDA / Mozilla),
conforming to the agentic-web MVP spec, Profile 0.3.

## Live demo

- Claim desk: https://ree-claim-desk.pages.dev/
  (network: https://ree-claim-desk.pages.dev/resolution_evidence_exchange)
- Statistics desk: https://ree-statistics-desk.pages.dev/
  (network: https://ree-statistics-desk.pages.dev/statistics_desk)
- Documents desk: https://ree-documents-desk.pages.dev/
  (network: https://ree-documents-desk.pages.dev/documents_desk)

The demo carries 6 real claims (including one the desk **contradicts**:
"renewables alone supplied more than 40% of global electricity in 2024" —
renewables alone were ~32%; the 40.9% figure is clean power including
nuclear) plus 1 clearly-labelled fictional claim that demonstrates honest
abstention. No API key is needed for the default deterministic workbench;
an optional BYOK (bring-your-own-key) OpenAI-compatible model can explain a
packet after code has decided it.

## How it works

Three static origins, no server-side runtime:

| Folder | Role | Network |
|---|---|---|
| `sites/main` | Claim desk — decomposition, consent, rubric, packet UI | `resolution_evidence_exchange` |
| `sites/statistics-desk` | Peer desk — official statistics | `statistics_desk` |
| `sites/documents-desk` | Peer desk — primary documents | `documents_desk` |

Each site publishes the spec's minimum public files (`agent-manifest.json`,
`<network>.network.json`, `links.json`, `agent-mcp.json`, CORS `_headers`).
Headless logic lives in `sites/main/desk-core.js`, shared by the page UI and
the peer-callable actions module, so both run identical code.

Design commitments:

- **Consent before contact.** A card names the destination origin and the
  exact request text before each peer fetch. Declining a desk sends nothing,
  and the packet records the decline honestly.
- **`sly_data` deny-by-default.** Zero allow-listed private fields; every
  packet carries a privacy receipt attesting no private fields and no BYOK
  key were sent to peers. A BYOK key stays on the claim-desk origin and is
  sent only to the router the visitor chose.
- **Deterministic rubric.** Evidence weight = source tier × directness ×
  recency, with discounting for repeat publishers. A verdict requires enough
  independent evidence; thin or conflicting evidence produces **abstain**,
  with no probability issued.
- **Counter-evidence included.** Supporting and counter-evidence sit side by
  side in every packet; each item is sealed with SHA-256, and the packet
  itself is sealed over its items, claim, and verdict.
- **Calibration honesty.** The Brier score is computed over resolved calls
  only, always shown with its sample size; abstentions are counted
  separately and pending calls are listed unscored. The current log is
  illustrative seed data, labelled as such in the UI and in
  `sites/main/data/calibration.json` — not a verified track record.
- **Quote honesty.** Evidence quotes are marked verbatim or paraphrase in
  the data files; paraphrases are never presented as verbatim spans.

## Calling the desks from another agent

The claim desk registers four peer-callable read actions
(`callerOrigins: ["*"]`) over the `nsdeploy-actions-v1` bridge
(`sites/main/bridge/`):

- `list_desks` — the peer desks and their origins.
- `get_calibration` — Brier score, sample size, pending calls.
- `get_evidence_packet` — the current session's packet, or an honest
  `packet: null`.
- `assess_claim` — through the bridge this returns a structured
  **consent-required refusal** (decomposition, exact request text that
  *would* be sent, and a path back to the claim desk) and contacts nobody:
  a hidden bridge frame has no visitor to consent, and silently fetching
  peers would break the consent promise. Full assessment happens on the
  claim desk page, where the consent cards live.

`tests/caller.html` is a minimal fourth-origin caller for trying the bridge
from a real browser.

## Community tools

- `schema/evidence-packet.schema.json` — the evidence-packet format.
- `tools/validate_packet.mjs <packet.json>` — validates a downloaded packet
  and re-verifies every SHA-256 seal.
- `tools/check_site.mjs <network URL>` — spec-conformance checker for an
  agentic website, written from the MVP spec.

## Run locally

Requires Node.js (no dependencies to install).

```sh
node tools/serve.mjs        # claim :8080, statistics :8091, documents :8092
node tests/bridge.test.mjs  # bridge protocol end-to-end (19 checks)
node tools/check_site.mjs http://127.0.0.1:8080/resolution_evidence_exchange
node tools/validate_packet.mjs <downloaded-packet.json>
```

Note: the committed site files reference the live HTTPS origins. For a fully
local three-origin run, point them at loopback with
`tools/swap_origins.mjs` (dry-run by default; `--write` applies), and swap
back to your deployed origins before publishing:

```sh
node tools/swap_origins.mjs https://your-claim-desk.example \
  https://your-statistics-desk.example https://your-documents-desk.example
```

Deployment is plain static hosting per origin (the live demo uses
Cloudflare Pages; example `deploy/wrangler.*.toml` configs are included).
Any static host that serves the files with the CORS headers in `_headers`
works.

## License

MIT — see [LICENSE](LICENSE).
