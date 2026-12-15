// End-to-end bridge protocol test (Node, no browser needed).
//
// Serves the three desk origins with tools/serve.mjs, loads the real
// bridge/bridge.js with a fake window whose parent is a test caller on a
// fourth origin (http://127.0.0.1:8093), and drives the nsdeploy-actions-v1
// protocol exactly as a calling site's runtime would: ready -> connect
// (MessageChannel port) -> catalog -> execute each action -> error cases.
// Manifest and data fetches are real HTTP against the local servers; peer
// evidence fetches are counted to prove assess_claim contacts nobody.
//
// Run: node tests/bridge.test.mjs   (exit 0 = all assertions passed)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MAIN = "http://127.0.0.1:8080";
const CALLER_ORIGIN = "http://127.0.0.1:8093";
const PROTOCOL = "nsdeploy-actions-v1";

// Count fetches to the peer desks: assess_claim must cause none.
let peerFetches = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const href = String(url);
  if (href.includes(":8091") || href.includes(":8092")) peerFetches++;
  return realFetch(url, init);
};
// desk-core data lives on the main origin (module is file:// under Node).
globalThis.__REE_DATA_BASE__ = MAIN + "/";

// --- servers ---------------------------------------------------------------
const serve = spawn("node", ["tools/serve.mjs"], { cwd: ROOT, stdio: "pipe" });
const callerServer = createServer(async (req, res) => {
  try {
    const body = await readFile(new URL("./caller.html", import.meta.url));
    res.writeHead(200, { "Content-Type": "text/html" }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => callerServer.listen(8093, "127.0.0.1", r));
for (let i = 0; ; i++) {
  try { if ((await realFetch(MAIN + "/agent-manifest.json")).ok) break; } catch {}
  if (i > 50) throw new Error("local servers did not start");
  await new Promise((r) => setTimeout(r, 100));
}

let passed = 0;
let succeeded = false;
const check = (name, fn) => { fn(); passed++; console.log("ok -", name); };

try {
  // --- fake bridge window + caller peer ------------------------------------
  const readyMessages = [];
  const peer = { postMessage: (msg) => readyMessages.push(msg) };
  const handlers = [];
  const fakeWindow = {
    parent: peer, opener: null, top: peer,
    document: { body: { append() {}, textContent: "" } },
    addEventListener: (type, fn) => { if (type === "message") handlers.push(fn); },
  };
  const { serveBridge } = await import("../sites/main/bridge/bridge.js");
  const bridge = await serveBridge({
    window: fakeWindow,
    location: { href: MAIN + "/bridge/action-bridge.html" },
    fetch: globalThis.fetch,
    importModule: (url) => {
      assert.equal(url, MAIN + "/site-actions.js");
      return import("../sites/main/site-actions.js");
    },
  });
  check("bridge registered 4 actions", () => assert.equal(bridge.definitions.length, 4));
  check("bridge announced ready", () => {
    assert.ok(readyMessages.length >= 1);
    assert.deepEqual(readyMessages[0], { protocol: PROTOCOL, type: "ready" });
  });

  const dispatch = (event) => handlers.forEach((fn) => fn(event));

  // A connect with the wrong protocol must be ignored (no connection).
  const stray = new MessageChannel();
  dispatch({ source: peer, origin: CALLER_ORIGIN,
    data: { protocol: "wrong", type: "connect" }, ports: [stray.port2] });
  check("wrong-protocol connect ignored", () => assert.equal(bridge.connected(), false));

  // Real connect from the caller origin.
  const channel = new MessageChannel();
  const pending = new Map();
  let seq = 0;
  channel.port1.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (p) { pending.delete(data.id); p(data); }
  };
  dispatch({ source: peer, origin: CALLER_ORIGIN,
    data: { protocol: PROTOCOL, type: "connect" }, ports: [channel.port2] });
  check("connect accepted", () => assert.equal(bridge.connected(), true));

  const request = (type, payload = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error("timeout: " + type)), 5000);
    pending.set(id, (data) => { clearTimeout(timer); resolve(data); });
    channel.port1.postMessage({ ...payload, id, type });
  });
  let reqSeq = 0;
  const execute = (name, args = {}, requestId = "test-" + (++reqSeq)) =>
    request("execute", { name, args, requestId, slyData: {} });

  // --- catalog --------------------------------------------------------------
  const catalog = await request("catalog");
  check("catalog ok with 4 bridge reads", () => {
    assert.equal(catalog.ok, true);
    assert.deepEqual(catalog.value.map((a) => a.name).sort(),
      ["assess_claim", "get_calibration", "get_evidence_packet", "list_desks"]);
    for (const a of catalog.value) {
      assert.equal(a.effect, "read");
      assert.equal(a.availability, "bridge");
      assert.deepEqual(a.slyData, { reads: [], writes: [] });
      assert.ok(a.inputSchema && a.description.length > 20);
    }
  });

  // --- consent-free reads -----------------------------------------------------
  const desks = await execute("list_desks");
  check("list_desks returns both peer desks", () => {
    assert.equal(desks.ok, true);
    assert.deepEqual(desks.value.map((d) => d.alias), ["statistics_desk", "documents_desk"]);
    assert.ok(desks.value.every((d) => d.origin && d.receives.includes("consent")));
  });

  const calibration = await execute("get_calibration");
  check("get_calibration returns Brier with sample size", () => {
    assert.equal(calibration.ok, true);
    assert.equal(typeof calibration.value.brier_score, "number");
    assert.ok(calibration.value.resolved_calls >= 1);
    assert.equal(calibration.value.calls.length, calibration.value.resolved_calls);
  });

  const packet = await execute("get_evidence_packet");
  check("get_evidence_packet honestly reports none in bridge session", () => {
    assert.equal(packet.ok, true);
    assert.equal(packet.value.packet, null);
  });

  // --- assess_claim: consent-required, nobody contacted -----------------------
  const before = peerFetches;
  const assessed = await execute("assess_claim", {
    claim: "Global average temperature in 2024 exceeded 1.5 degrees Celsius above pre-industrial levels.",
  });
  check("assess_claim returns consent_required refusal", () => {
    assert.equal(assessed.ok, true); // refusal is a value, not a throw
    assert.equal(assessed.value.ok, false);
    assert.equal(assessed.value.status, "consent_required");
    assert.equal(assessed.value.claim.id, "temp-2024");
    assert.equal(assessed.value.would_contact.length, 2);
    assert.ok(assessed.value.would_contact.every((d) =>
      d.origin && d.request_text.includes("Evidence request:")));
    assert.equal(assessed.value.caller_origin, CALLER_ORIGIN);
    assert.ok(assessed.value.claim_desk_url.startsWith(MAIN));
  });
  check("assess_claim contacted no peer desk", () => assert.equal(peerFetches, before));

  const custom = await execute("assess_claim", { claim: "The moon is made of cheese." });
  check("assess_claim on unregistered claim still consent-gated", () => {
    assert.equal(custom.value.status, "consent_required");
    assert.equal(custom.value.claim.registered, false);
  });

  // --- error cases ------------------------------------------------------------
  const unknown = await execute("delete_everything");
  check("unknown action refused", () => {
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /not exposed/);
  });

  const missing = await execute("assess_claim", {});
  check("missing required arg refused", () => {
    assert.equal(missing.ok, false);
    assert.match(missing.error, /claim is required/);
  });

  const extra = await execute("list_desks", { sneaky: true });
  check("extra arg refused", () => {
    assert.equal(extra.ok, false);
    assert.match(extra.error, /not an allowed argument/);
  });

  const empty = await execute("assess_claim", { claim: "" });
  check("empty claim refused by schema", () => {
    assert.equal(empty.ok, false);
    assert.match(empty.error, /at least 1 characters/);
  });

  const dupId = "dup-" + Date.now();
  const first = await execute("list_desks", {}, dupId);
  const replay = await execute("list_desks", {}, dupId);
  check("replayed requestId refused", () => {
    assert.equal(first.ok, true);
    assert.equal(replay.ok, false);
    assert.match(replay.error, /repeated request ID/);
  });

  const badType = await request("execute", { name: "list_desks", args: {}, requestId: 42 });
  check("non-string requestId refused", () => {
    assert.equal(badType.ok, false);
    assert.match(badType.error, /request ID/);
  });

  const nonsense = await request("teleport");
  check("unknown request type refused", () => {
    assert.equal(nonsense.ok, false);
    assert.match(nonsense.error, /Invalid action request/);
  });

  // Concurrent executes: the second must be refused while the first runs.
  // (The desk's own reads finish too fast to overlap, so use a stub module
  // with a deliberately slow read on a second bridge instance.)
  const stubHandlers = [];
  const stubPeer = { postMessage() {} };
  await serveBridge({
    window: { parent: stubPeer, opener: null, top: stubPeer,
      document: { body: { append() {} } },
      addEventListener: (type, fn) => { if (type === "message") stubHandlers.push(fn); } },
    location: { href: MAIN + "/bridge/action-bridge.html" },
    fetch: globalThis.fetch,
    importModule: async () => ({ registerActions: (actions) => {
      actions.register({ name: "slow_read", description: "slow", effect: "read",
        availability: "bridge", callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => { await new Promise((r) => setTimeout(r, 200)); return { slow: true }; } });
      actions.register({ name: "fast_read", description: "fast", effect: "read",
        availability: "bridge", callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ fast: true }) });
    } }),
  });
  const stubChannel = new MessageChannel();
  const stubPending = new Map();
  let stubSeq = 0;
  stubChannel.port1.onmessage = ({ data }) => {
    const p = stubPending.get(data.id);
    if (p) { stubPending.delete(data.id); p(data); }
  };
  stubHandlers.forEach((fn) => fn({ source: stubPeer, origin: CALLER_ORIGIN,
    data: { protocol: PROTOCOL, type: "connect" }, ports: [stubChannel.port2] }));
  const stubExecute = (name) => new Promise((resolve) => {
    const id = ++stubSeq;
    stubPending.set(id, resolve);
    stubChannel.port1.postMessage({ id, type: "execute", name, args: {},
      requestId: "stub-" + id, slyData: {} });
  });
  const slow = stubExecute("slow_read");
  const concurrent = await stubExecute("fast_read");
  const slowResult = await slow;
  check("concurrent execute refused, first completes", () => {
    assert.equal(concurrent.ok, false);
    assert.match(concurrent.error, /concurrent/);
    assert.deepEqual(slowResult.value, { slow: true });
  });

  console.log(`\nAll ${passed} bridge checks passed. Peer fetches total: ${peerFetches} (expected 0).`);
  assert.equal(peerFetches, 0);
  succeeded = true;
} finally {
  serve.kill();
  callerServer.close();
  // Open MessagePorts would otherwise keep Node alive after the checks.
  process.exit(succeeded ? 0 : 1);
}
