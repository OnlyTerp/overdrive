// Fail-closed topology extractor for ADHD Apex outputs and research.md notebooks.
// Pure Node stdlib; zero external dependencies.
import { adhdDataDir, readAdhdSessionDetail } from "./adhd-bridge.mjs";
import { validateTopology } from "./partition.mjs";
import { extractPrivateHoldoutFields, stripPrivateRatchetFields } from "./ratchet.mjs";
import { SCHEMA_VERSION, validateRatchetSpec } from "./ui-contracts.mjs";

export const REQUIRED_TOPOLOGY_KEYS = Object.freeze([
  "sharedContracts",
  "lanes",
  "ownedRegions",
  "gates",
  "ratchet",
]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Scan markdown text for fenced JSON blocks and balanced top-level JSON objects.
 * Returns parsed plain objects in document order (callers inspect tail-first so final
 * Apex synthesis takes precedence over earlier exploratory drafts).
 */
function extractJsonObjectsFromText(text) {
  const src = String(text || "");
  if (!src.trim()) return [];
  const results = [];

  // 1. Direct JSON document fast path.
  const trimmed = src.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return [parsed];
    } catch {}
  }

  // 2. Fenced code blocks (```json ... ``` or ``` ... ```).
  const fenceRe = /```(?:json|jsonc)?\s*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(src)) !== null) {
    const body = m[1].trim();
    if (!body.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(body);
      if (isPlainObject(parsed)) results.push(parsed);
    } catch {}
  }
  if (results.length > 0) return results;

  // 3. Balanced top-level JSON object scanner fallback (ignores braces inside strings).
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const slice = src.slice(start, i + 1);
          if (slice.includes('"lanes"') || slice.includes('"sharedContracts"')) {
            try {
              const parsed = JSON.parse(slice);
              if (isPlainObject(parsed)) results.push(parsed);
            } catch {}
          }
          start = -1;
        }
      }
    }
  }
  return results;
}

function pickBestTopologyCandidate(objects) {
  if (!objects.length) return null;
  // Prefer the last object containing all required keys; otherwise the last object mentioning lanes or sharedContracts.
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i];
    if (REQUIRED_TOPOLOGY_KEYS.every((k) => Object.hasOwn(obj, k))) return obj;
  }
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i];
    if (Object.hasOwn(obj, "lanes") || Object.hasOwn(obj, "sharedContracts")) return obj;
  }
  return objects[objects.length - 1];
}

/**
 * Deterministically parse and fail-closed validate an Overdrive Swarm-Ready Topology from Apex text.
 * Requires all 5 `pass2Apex.requiredOutputKeys` (`sharedContracts`, `lanes`, `ownedRegions`, `gates`, `ratchet`),
 * enforces `validateTopology` + `validateRatchetSpec`, and strips private holdout fields from public output.
 */
export function extractTopologyFromText(text, { source = "document" } = {}) {
  const objects = extractJsonObjectsFromText(text);
  const raw = pickBestTopologyCandidate(objects);
  if (!raw) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors: ["No JSON topology block found in Apex synthesis output."],
      collisions: [],
      missingKeys: [...REQUIRED_TOPOLOGY_KEYS],
      topology: null,
      planPayload: null,
      source,
    };
  }

  const missingKeys = REQUIRED_TOPOLOGY_KEYS.filter((k) => !Object.hasOwn(raw, k));
  if (missingKeys.length > 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors: [`Extracted topology missing required Apex output key(s): ${missingKeys.join(", ")}.`],
      collisions: [],
      missingKeys,
      topology: null,
      planPayload: null,
      source,
    };
  }

  const errors = [];
  if (!Array.isArray(raw.sharedContracts)) errors.push("sharedContracts must be an array.");
  if (!Array.isArray(raw.lanes) || raw.lanes.length === 0) errors.push("lanes must be a non-empty array.");
  if (raw.ownedRegions !== null && !Array.isArray(raw.ownedRegions)) errors.push("ownedRegions must be an array or null.");
  if (!Array.isArray(raw.gates)) errors.push("gates must be an array.");
  if (raw.ratchet !== null && !isPlainObject(raw.ratchet)) errors.push("ratchet must be an object or null.");
  if (errors.length > 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors,
      collisions: [],
      missingKeys: [],
      topology: null,
      planPayload: null,
      source,
    };
  }

  // Merge any top-level ownedRegions entries (carrying laneId) into their declared lanes for unified validation.
  const laneClones = raw.lanes.map((lane) => (isPlainObject(lane) ? { ...lane } : lane));
  const laneById = new Map();
  for (const lane of laneClones) {
    if (isPlainObject(lane) && typeof lane.id === "string" && lane.id.trim()) {
      laneById.set(lane.id.trim(), lane);
    }
  }
  const topRegions = Array.isArray(raw.ownedRegions) ? raw.ownedRegions : [];
  for (let idx = 0; idx < topRegions.length; idx++) {
    const reg = topRegions[idx];
    if (!isPlainObject(reg)) {
      errors.push(`ownedRegions[${idx}] must be an object.`);
      continue;
    }
    const targetLaneId = typeof reg.laneId === "string" ? reg.laneId.trim() : "";
    if (!targetLaneId || !laneById.has(targetLaneId)) {
      errors.push(`ownedRegions[${idx}] must reference a valid laneId present in lanes.`);
      continue;
    }
    const lane = laneById.get(targetLaneId);
    const existingRegions = Array.isArray(lane.ownedRegions) ? [...lane.ownedRegions] : [];
    const { laneId: _discard, ...regionSpec } = reg;
    existingRegions.push(regionSpec);
    lane.ownedRegions = existingRegions;
  }

  if (errors.length > 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors,
      collisions: [],
      missingKeys: [],
      topology: null,
      planPayload: null,
      source,
    };
  }

  const topoCheck = validateTopology({
    sharedContracts: raw.sharedContracts,
    lanes: laneClones,
    gates: raw.gates,
  });

  const ratchetErrors = [];
  if (raw.ratchet !== null) {
    const chk = validateRatchetSpec(raw.ratchet, { allowHoldout: true });
    if (!chk.ok) ratchetErrors.push(`ratchet: ${chk.errors.join("; ")}`);
  }
  for (const lane of topoCheck.normalized?.lanes || []) {
    if (lane.ratchet !== undefined) {
      const chk = validateRatchetSpec(lane.ratchet, { allowHoldout: true });
      if (!chk.ok) ratchetErrors.push(`Lane "${lane.id}" ratchet: ${chk.errors.join("; ")}`);
    }
  }
  for (const gate of topoCheck.normalized?.gates || []) {
    if (gate.ratchet !== undefined) {
      const chk = validateRatchetSpec(gate.ratchet, { allowHoldout: true });
      if (!chk.ok) ratchetErrors.push(`Gate "${gate.id}" ratchet: ${chk.errors.join("; ")}`);
    }
  }

  const allErrors = [...topoCheck.errors, ...ratchetErrors];
  if (!topoCheck.ok || allErrors.length > 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors: allErrors,
      collisions: topoCheck.collisions,
      missingKeys: [],
      topology: null,
      planPayload: null,
      source,
    };
  }

  // Strip coordinator-private holdout fields before exposing public topology payloads.
  let hasPrivateHoldouts = Boolean(raw.ratchet && extractPrivateHoldoutFields(raw.ratchet));
  const publicRatchet = raw.ratchet ? stripPrivateRatchetFields(raw.ratchet) : null;
  const publicLanes = topoCheck.normalized.lanes.map((lane) => {
    if (lane.ratchet && extractPrivateHoldoutFields(lane.ratchet)) hasPrivateHoldouts = true;
    return {
      ...lane,
      ...(lane.ratchet ? { ratchet: stripPrivateRatchetFields(lane.ratchet) } : {}),
    };
  });
  const publicGates = topoCheck.normalized.gates.map((gate) => {
    if (gate.ratchet && extractPrivateHoldoutFields(gate.ratchet)) hasPrivateHoldouts = true;
    return {
      ...gate,
      ...(gate.ratchet ? { ratchet: stripPrivateRatchetFields(gate.ratchet) } : {}),
    };
  });

  const normalizedRegions = [];
  for (const lane of publicLanes) {
    for (const reg of lane.ownedRegions || []) {
      normalizedRegions.push({ laneId: lane.id, ...reg });
    }
  }

  const publicTopology = {
    sharedContracts: topoCheck.normalized.sharedContracts,
    lanes: publicLanes,
    ownedRegions: normalizedRegions,
    gates: publicGates,
    ratchet: publicRatchet,
  };

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    errors: [],
    collisions: [],
    missingKeys: [],
    hasPrivateHoldouts,
    topology: publicTopology,
    planPayload: {
      sharedContracts: publicTopology.sharedContracts,
      lanes: publicTopology.lanes,
      gates: publicTopology.gates,
      ...(publicRatchet ? { ratchet: publicRatchet } : {}),
    },
    source,
    extractedAt: new Date().toISOString(),
  };
}

/**
 * Read a completed ADHD session's full research.md and latest tracker revision (without 6,000-byte truncation)
 * and extract a fail-closed validated Overdrive topology payload.
 */
export function extractTopologyFromAdhdSession(sessionId, { dataDir = adhdDataDir() } = {}) {
  if (!sessionId || typeof sessionId !== "string" || !sessionId.trim()) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors: ["sessionId is required."],
      collisions: [],
      missingKeys: [...REQUIRED_TOPOLOGY_KEYS],
      topology: null,
      planPayload: null,
      source: "adhd_session",
    };
  }
  const detail = readAdhdSessionDetail(sessionId.trim(), { dataDir, includeFull: true });
  if (!detail) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      errors: [`ADHD session "${sessionId}" not found in "${dataDir}".`],
      collisions: [],
      missingKeys: [],
      topology: null,
      planPayload: null,
      source: "adhd_session",
    };
  }

  const fullDoc = detail.fullMarkdown || "";
  if (fullDoc.trim()) {
    const docOut = extractTopologyFromText(fullDoc, { source: detail.documentPath || "research.md" });
    if (docOut.ok || !detail.latestRevision?.markdown) {
      return {
        ...docOut,
        sessionId: detail.id,
        documentPath: detail.documentPath,
        markdownBytes: detail.markdownBytes,
      };
    }
  }

  if (detail.latestRevision?.markdown) {
    const revOut = extractTopologyFromText(detail.latestRevision.markdown, {
      source: `revision:${detail.latestRevision.sequence}`,
    });
    return {
      ...revOut,
      sessionId: detail.id,
      documentPath: detail.documentPath,
      markdownBytes: detail.markdownBytes,
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    errors: [`ADHD session "${sessionId}" has no research.md or tracker revision content.`],
    collisions: [],
    missingKeys: [...REQUIRED_TOPOLOGY_KEYS],
    topology: null,
    planPayload: null,
    sessionId: detail.id,
    documentPath: detail.documentPath,
    markdownBytes: detail.markdownBytes,
    source: "adhd_session",
  };
}
