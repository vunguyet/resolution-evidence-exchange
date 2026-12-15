// Deterministic evidence rubric for the Resolution Evidence Exchange.
// The model proposes; this code decides. No LLM is involved in scoring,
// verdicts, abstention, seals, or calibration — same input, same packet.

export const TIER_WEIGHT = { 1: 1.0, 2: 0.7, 3: 0.4, 4: 0.2 };
export const DIRECTNESS_WEIGHT = { direct: 1.0, indirect: 0.6 };

export function recencyFactor(publishedDate, asOf = new Date()) {
  const ageYears = (asOf - new Date(publishedDate)) / (365.25 * 24 * 3600 * 1000);
  if (ageYears <= 1) return 1.0;
  if (ageYears <= 3) return 0.85;
  if (ageYears <= 10) return 0.7;
  return 0.55;
}

export function itemWeight(item, asOf = new Date()) {
  return (TIER_WEIGHT[item.tier] ?? 0.2)
    * (DIRECTNESS_WEIGHT[item.directness] ?? 0.6)
    * recencyFactor(item.published_date, asOf);
}

// Independence: repeated items from the same publisher are discounted
// geometrically so one loud source cannot outvote independent ones.
export function scoreEvidence(items, asOf = new Date()) {
  const seenByPublisher = new Map();
  const scored = items.map((item) => {
    const key = item.publisher.toLowerCase();
    const nth = seenByPublisher.get(key) ?? 0;
    seenByPublisher.set(key, nth + 1);
    const independence = Math.pow(0.5, nth);
    return { ...item, weight: itemWeight(item, asOf) * independence, independence };
  });
  const sum = (stance) => scored.filter((i) => i.stance === stance)
    .reduce((acc, i) => acc + i.weight, 0);
  const support = sum("supports");
  const counter = sum("contradicts");
  const publishers = new Set(scored.map((i) => i.publisher.toLowerCase())).size;
  return { scored, support, counter, publishers };
}

export function verdictFor({ support, counter, publishers }) {
  const total = support + counter;
  if (total < 0.8 || publishers < 2) {
    return { verdict: "abstain", reason: "insufficient independent evidence (total weight "
      + total.toFixed(2) + ", " + publishers + " publisher(s); need weight >= 0.80 from >= 2 publishers)" };
  }
  const share = support / total;
  if (share >= 0.65 && support >= 1.2) return { verdict: "supported", reason: "support share " + share.toFixed(2) };
  if (share <= 0.35 && counter >= 1.2) return { verdict: "contradicted", reason: "support share " + share.toFixed(2) };
  if (support >= 0.8 && counter >= 0.8) {
    return { verdict: "abstain", reason: "materially conflicting evidence (support "
      + support.toFixed(2) + " vs counter " + counter.toFixed(2) + ")" };
  }
  return { verdict: "abstain", reason: "evidence mass too thin for a directional call (support "
    + support.toFixed(2) + ", counter " + counter.toFixed(2) + ")" };
}

// Probability is shrunk toward 0.5 by evidence mass: thin packets
// cannot produce confident numbers.
export function probabilityFor({ support, counter }) {
  const total = support + counter;
  if (total === 0) return null;
  const share = support / total;
  const mass = Math.min(total / 3, 1);
  return 0.5 + (share - 0.5) * mass;
}

export function brierScore(calls) {
  if (!calls.length) return null;
  return calls.reduce((acc, c) => acc + Math.pow(c.probability - c.outcome, 2), 0) / calls.length;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function canonicalItem(item) {
  const fields = ["id", "claim_id", "sub_question", "stance", "publisher", "source_title",
    "source_url", "published_date", "quote", "quote_type", "tier", "directness"];
  const out = {};
  for (const f of fields) out[f] = item[f];
  return JSON.stringify(out);
}

export async function sealPacket(packet) {
  for (const item of packet.evidence) item.seal = await sha256Hex(canonicalItem(item));
  const body = packet.evidence.map((i) => i.seal).sort().join("|")
    + "::" + packet.claim.id + "::" + packet.verdict;
  packet.packet_seal = await sha256Hex(body);
  return packet;
}
