// Action bridge for the Resolution Evidence Exchange claim desk.
//
// Other agent sites load action-bridge.html in a hidden frame (or a popup
// for non-read actions) and invoke this desk's peer-shared read actions over
// the nsdeploy-actions-v1 postMessage protocol. This is our own
// implementation of that wire protocol, written from the spec and the
// protocol's observable message shapes — not the organizers' reference
// runtime.
//
// Wire protocol (nsdeploy-actions-v1):
//   bridge -> caller : {protocol, type:"ready"} announced to the parent /
//                      opener every 250 ms until connected (no data).
//   caller -> bridge : {protocol, type:"connect"} with one MessageChannel
//                      port transferred; targetOrigin is this origin.
//   caller -> bridge (port): {id, type:"catalog"}
//                      -> {id, ok:true, value:[action definitions]}
//   caller -> bridge (port): {id, type:"execute", name, args, requestId,
//                             slyData}
//                      -> {id, ok:true, value} | {id, ok:false, error}
//
// Safety rules enforced here, independent of the caller's catalog:
//   - only actions whose availability is not "local-only" and whose
//     callerOrigins include the caller's origin (or "*") are exposed;
//   - non-read or "top-level" actions require this page to be a top-level
//     window with an opener (the visitor authorizes on this origin) — all
//     of this desk's actions are reads, so the hidden frame suffices;
//   - requestId must be a fresh string (<= 200 chars); replays are refused;
//   - arguments are validated against the action's inputSchema before
//     execute runs; one execute at a time;
//   - sly_data is deny-by-default: only fields the action declares in
//     slyData.reads are passed in, only slyData.writes are returned. This
//     desk declares none, so no private fields cross in either direction;
//   - results must be plain JSON data, at most 64 KB.
//
// Peer-desk contact still requires the visitor's consent cards on the main
// desk page; assess_claim through this bridge returns a consent-required
// refusal and contacts nobody (see ../site-actions.js).

const PROTOCOL = "nsdeploy-actions-v1";
const MAX_RESULT_BYTES = 64 * 1024;

// --- small helpers ---------------------------------------------------------

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON round-trip: rejects functions, undefined, cycles, class instances —
// only plain data crosses the bridge.
function cloneJson(value, what) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new Error(`${what} is not plain JSON data.`);
  }
  if (text === undefined) throw new Error(`${what} is not plain JSON data.`);
  return JSON.parse(text);
}

function pickFields(source, fields) {
  const out = {};
  if (!isPlainObject(source)) return out;
  for (const field of fields ?? []) {
    if (Object.hasOwn(source, field) && source[field] !== null) {
      out[field] = cloneJson(source[field], `sly_data.${field}`);
    }
  }
  return out;
}

// Minimal validator for the inputSchema subset this desk publishes (object
// schemas with required/properties/additionalProperties:false, string and
// number bounds, enum, arrays). Unknown keywords fail closed.
function validateArgs(schema, value, path = "args") {
  if (!isPlainObject(schema)) throw new Error(`Invalid schema at ${path}.`);
  const allowed = new Set(["type", "properties", "required", "additionalProperties",
    "items", "enum", "minimum", "maximum", "minLength", "maxLength",
    "minItems", "maxItems", "format", "title", "description", "default"]);
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key) && !key.startsWith("x-")) {
      throw new Error(`Unsupported schema keyword "${key}" at ${path}.`);
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new Error(`${path} must be one of ${JSON.stringify(schema.enum)}.`);
  }
  switch (schema.type) {
    case "object": {
      if (!isPlainObject(value)) throw new Error(`${path} must be an object.`);
      const properties = schema.properties ?? {};
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required.`);
      }
      for (const [key, item] of Object.entries(value)) {
        if (!Object.hasOwn(properties, key)) {
          if (schema.additionalProperties === false) {
            throw new Error(`${path}.${key} is not an allowed argument.`);
          }
          continue;
        }
        validateArgs(properties[key], item, `${path}.${key}`);
      }
      break;
    }
    case "string": {
      if (typeof value !== "string") throw new Error(`${path} must be a string.`);
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        throw new Error(`${path} must be at least ${schema.minLength} characters.`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        throw new Error(`${path} must be at most ${schema.maxLength} characters.`);
      }
      break;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)
          || (schema.type === "integer" && !Number.isInteger(value))) {
        throw new Error(`${path} must be a ${schema.type}.`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new Error(`${path} must be at least ${schema.minimum}.`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new Error(`${path} must be at most ${schema.maximum}.`);
      }
      break;
    }
    case "boolean":
      if (typeof value !== "boolean") throw new Error(`${path} must be a boolean.`);
      break;
    case "array": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array.`);
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        throw new Error(`${path} must have at least ${schema.minItems} items.`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw new Error(`${path} must have at most ${schema.maxItems} items.`);
      }
      if (schema.items) value.forEach((item, i) => validateArgs(schema.items, item, `${path}[${i}]`));
      break;
    }
    case undefined:
      break;
    default:
      throw new Error(`Unsupported schema type "${schema.type}" at ${path}.`);
  }
}

function validateDefinition(def) {
  if (!isPlainObject(def)) throw new Error("Action definition must be an object.");
  if (typeof def.name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(def.name)) {
    throw new Error(`Invalid action name "${def.name}".`);
  }
  if (!["read", "write", "irreversible"].includes(def.effect)) {
    throw new Error(`Action ${def.name}: effect must be read, write or irreversible.`);
  }
  if (typeof def.execute !== "function") {
    throw new Error(`Action ${def.name}: execute must be a function.`);
  }
  return {
    name: def.name,
    description: String(def.description ?? ""),
    inputSchema: def.inputSchema ?? { type: "object", properties: {}, additionalProperties: false },
    outputSchema: def.outputSchema,
    effect: def.effect,
    availability: def.availability ?? "local-only",
    callerOrigins: Array.isArray(def.callerOrigins) ? def.callerOrigins : [],
    slyData: {
      reads: def.slyData?.reads ?? [],
      writes: def.slyData?.writes ?? [],
    },
    execute: def.execute,
  };
}

// --- bridge server ---------------------------------------------------------
//
// Environment is injectable for tests; in the browser it defaults to the
// real window/location/fetch and dynamic import.
export async function serveBridge(env = {}) {
  const win = env.window ?? window;
  const loc = env.location ?? location;
  const fetchFn = env.fetch ?? fetch;
  const importModule = env.importModule ?? ((url) => import(url));
  const setTimer = env.setInterval ?? setInterval;
  const clearTimer = env.clearInterval ?? clearInterval;

  const base = new URL("./", loc.href).href.replace(/\/$/, "");
  const manifestResponse = await fetchFn(`${base}/agent-manifest.json`);
  if (!manifestResponse.ok) throw new Error("Cannot load action manifest.");
  const manifest = await manifestResponse.json();
  if (manifest.actions?.version !== 1) throw new Error("Unsupported action protocol.");
  if (!manifest.actions.module) throw new Error("Bridge manifest names no actions module.");

  // The actions module must live on this origin: executable adapters never
  // run from a foreign origin.
  const moduleUrl = new URL(manifest.actions.module, `${base}/`);
  if (!["http:", "https:"].includes(moduleUrl.protocol)
      || moduleUrl.origin !== new URL(base).origin
      || moduleUrl.username || moduleUrl.password) {
    throw new Error("Action assets must belong to their publishing origin.");
  }
  const module = await importModule(moduleUrl.href);
  const register = module.registerActions ?? module.SiteActions?.registerActions;
  if (typeof register !== "function") {
    throw new Error("Action modules must export registerActions.");
  }
  const definitions = [];
  register({ register: (def) => definitions.push(validateDefinition(def)) });
  const names = new Set();
  for (const def of definitions) {
    if (names.has(def.name)) throw new Error(`Duplicate action name "${def.name}".`);
    names.add(def.name);
  }

  const peer = win.opener || (win.parent !== win ? win.parent : null);
  if (!peer) {
    win.document?.body?.append("Open this page through an agent action.");
    return { connected: () => false, definitions };
  }

  let connected = false;
  const announceReady = () => {
    if (!connected) peer.postMessage({ protocol: PROTOCOL, type: "ready" }, "*");
  };
  const timer = setTimer(announceReady, 250);
  announceReady();
  win.addEventListener?.("pagehide", () => clearTimer(timer), { once: true });

  win.addEventListener("message", (event) => {
    if (connected || event.source !== peer || event.origin === "null"
        || event.data?.protocol !== PROTOCOL || event.data?.type !== "connect"
        || event.ports?.length !== 1) {
      return;
    }
    connected = true;
    clearTimer(timer);
    const callerOrigin = event.origin;
    const exposed = definitions.filter((def) => def.availability !== "local-only"
      && (def.callerOrigins.includes(callerOrigin) || def.callerOrigins.includes("*")));
    const port = event.ports[0];
    const seenRequestIds = new Set();
    let busy = false;

    port.onmessage = async ({ data }) => {
      const id = data?.id;
      if (!Number.isSafeInteger(id)) return;
      try {
        const request = cloneJson(data, "request");
        if (request.type === "catalog") {
          const value = exposed.map(({ name, description, inputSchema, outputSchema,
            effect, availability, slyData }) => ({
            name, description, inputSchema, outputSchema, effect, availability, slyData,
          }));
          port.postMessage({ id, ok: true, value: cloneJson(value, "catalog") });
          return;
        }
        if (request.type !== "execute") throw new Error("Invalid action request.");
        if (busy) throw new Error("Invalid or concurrent action request.");
        const entry = exposed.find((def) => def.name === request.name);
        if (!entry) throw new Error("Action is not exposed to this caller.");
        if ((entry.effect !== "read" || entry.availability === "top-level")
            && (win.top !== win || !win.opener)) {
          throw new Error("This action requires its own confirmation window.");
        }
        if (typeof request.requestId !== "string" || request.requestId.length === 0
            || request.requestId.length > 200 || seenRequestIds.has(request.requestId)) {
          throw new Error("Invalid or repeated request ID.");
        }
        validateArgs(entry.inputSchema, request.args ?? {});
        busy = true;
        try {
          seenRequestIds.add(request.requestId);
          const slyData = pickFields(request.slyData, entry.slyData.reads);
          const raw = await entry.execute(request.args ?? {}, {
            requestId: request.requestId, callerOrigin, slyData,
            bridgeOrigin: new URL(base).origin,
          });
          const value = cloneJson(raw, "result");
          if (isPlainObject(value) && Object.hasOwn(value, "sly_data")) {
            value.sly_data = pickFields(value.sly_data, entry.slyData.writes);
          }
          if (JSON.stringify(value).length > MAX_RESULT_BYTES) {
            throw new Error("Action result exceeds 64 KB.");
          }
          port.postMessage({ id, ok: true, value });
        } finally {
          busy = false;
        }
      } catch (error) {
        port.postMessage({ id, ok: false, error: String(error?.message || error) });
      }
    };
    port.start?.();
  });

  return { connected: () => connected, definitions };
}

// Auto-run in the browser; tests import serveBridge with a fake environment.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  serveBridge().catch((error) => {
    document.body.textContent = `Action bridge error: ${error.message}`;
  });
}
