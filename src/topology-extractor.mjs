// Fail-closed topology extractor for ADHD Apex outputs and research.md notebooks.
// Pure Node stdlib; zero external dependencies.
import { createHash } from "node:crypto";
import { adhdDataDir, readAdhdSessionDetail } from "./adhd-bridge.mjs";
import { validateTopology } from "./partition.mjs";
import {
  extractPrivateHoldoutFields,
  makeExtractedHoldoutRef,
  privateHoldoutPath,
  replacePrivateHoldouts,
  stripPrivateRatchetFields,
} from "./ratchet.mjs";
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
 * Line-oriented CommonMark fenced code block parser (` ``` ` / ` ~~~ `, 3+ chars).
 * Tracks exact character offsets and opening/closing fences across arbitrary non-JSON
 * code blocks so earlier `js`/`sh`/`text` fences never invert fence parity.
 */
function extractFencedCodeBlocks(src) {
  const blocks = [];
  const lineRe = /([^\r\n]*)(\r?\n|$)/g;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let info = "";
  let buf = [];
  let blockStartOffset = 0;
  let m;

  while ((m = lineRe.exec(src)) !== null) {
    if (m[0] === "" && lineRe.lastIndex >= src.length) break;
    const line = m[1];
    const lineStart = m.index;
    const lineEnd = m.index + m[0].length;
    if (!inFence) {
      const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (open) {
        const ch = open[1][0];
        const rawInfo = open[2] || "";
        // Per CommonMark, backtick fence info strings cannot contain backticks (prevents inline ```x``` false opens).
        if (ch === "`" && rawInfo.includes("`")) {
          if (m[2] === "") break;
          continue;
        }
        inFence = true;
        fenceChar = ch;
        fenceLen = open[1].length;
        info = rawInfo.trim().toLowerCase();
        buf = [];
        blockStartOffset = lineStart;
      }
      if (m[2] === "") break;
      continue;
    }

    const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
    if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
      blocks.push({ info, body: buf.join("\n"), startOffset: blockStartOffset, endOffset: lineEnd });
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      info = "";
      buf = [];
      if (m[2] === "") break;
      continue;
    }
    buf.push(line);
    if (m[2] === "") break;
  }
  return blocks;
}

/**
 * Try scanning one balanced JSON object starting at `src[start] === "{"`.
 * Tracks string/escape state ONLY inside the candidate object so unmatched double quotes
 * in earlier prose can never corrupt scanning.
 */
function tryScanBalancedJsonObjectAt(src, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      } else if (ch === "\n" || ch === "\r") {
        // Unescaped raw newline inside a JSON string is illegal JSON -> abort this candidate early.
        return null;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const slice = src.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (isPlainObject(parsed)) {
            return { obj: parsed, end: i };
          }
        } catch {}
        return null;
      }
    }
  }
  return null;
}

/**
 * Scan markdown text for ALL fenced JSON blocks AND balanced top-level JSON objects.
 * Never stops early at the first unrelated fenced JSON snippet, handles preceding
 * non-JSON code fences cleanly, and ignores unmatched double quotes in earlier prose.
 */
function extractJsonObjectsFromText(text) {
  const src = String(text || "");
  if (!src.trim()) return [];

  // 1. Direct JSON document fast path.
  const trimmed = src.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return [parsed];
    } catch {}
  }

  const foundEntries = [];

  // 2. Collect ALL valid JSON objects inside fenced code blocks (without stopping at the first block).
  const fencedBlocks = extractFencedCodeBlocks(src);
  const fencedRanges = [];
  for (const blk of fencedBlocks) {
    fencedRanges.push([blk.startOffset, blk.endOffset]);
    const body = blk.body.trim();
    if (!body.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(body);
      if (isPlainObject(parsed)) {
        foundEntries.push({ offset: blk.startOffset, obj: parsed });
        continue;
      }
    } catch {}
    // Also check if a fenced block contains prose/comments around an embedded JSON object.
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] !== "{") continue;
      const found = tryScanBalancedJsonObjectAt(body, i);
      if (found) {
        foundEntries.push({ offset: blk.startOffset + i, obj: found.obj });
        i = found.end;
      }
    }
  }

  // 3. Also scan unfenced text for balanced top-level JSON objects in true document order
  //    (entering string mode ONLY inside `{...}` so earlier unmatched quotes in prose never break parsing).
  let rangeIdx = 0;
  for (let i = 0; i < src.length; i += 1) {
    while (rangeIdx < fencedRanges.length && i >= fencedRanges[rangeIdx][1]) {
      rangeIdx += 1;
    }
    if (rangeIdx < fencedRanges.length && i >= fencedRanges[rangeIdx][0] && i < fencedRanges[rangeIdx][1]) {
      i = fencedRanges[rangeIdx][1] - 1;
      continue;
    }
    if (src[i] !== "{") continue;
    const found = tryScanBalancedJsonObjectAt(src, i);
    if (found) {
      foundEntries.push({ offset: i, obj: found.obj });
      i = found.end;
    }
  }

  foundEntries.sort((a, b) => a.offset - b.offset);
  return foundEntries.map((e) => e.obj);
}

/**
 * Persist coordinator-private holdout specs extracted from an Apex topology into
 * OVERDRIVE_PRIVATE_DIR (0600, strictly outside any git repository/worktree).
 */
export function persistExtractedHoldouts(targetId, privateHoldouts, { privateDir = null } = {}) {
  if (!targetId || typeof targetId !== "string" || !targetId.trim()) {
    throw new Error("persistExtractedHoldouts requires a non-empty targetId.");
  }
  if (!isPlainObject(privateHoldouts)) return { savedKeys: [], path: null };
  const cleanMap = {};
  const savedKeys = [];
  for (const [key, spec] of Object.entries(privateHoldouts)) {
    if (!isPlainObject(spec)) continue;
    cleanMap[key] = spec;
    savedKeys.push(key);
  }
  if (savedKeys.length === 0) return { savedKeys: [], path: null };
  const outPath = replacePrivateHoldouts(targetId.trim(), cleanMap, privateDir);
  return {
    savedKeys,
    path: outPath || privateHoldoutPath(targetId.trim(), privateDir),
  };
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
 * enforces `validateTopology` + `validateRatchetSpec`, strips private holdout fields from public output,
 * preserves private holdouts cleanly (optionally persisting under OVERDRIVE_PRIVATE_DIR), and emits a
 * schema-clean `planPayload` without unsupported top-level `ratchet` keys.
 */
export function extractTopologyFromText(
  text,
  {
    source = "document",
    missionId = null,
    privateHoldoutId = null,
    persistHoldouts = false,
    privateDir = null,
  } = {},
) {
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

  // Fail closed on malformed lane/gate ratchets directly from raw specs (never allow silent dropping of non-object ratchets).
  const ratchetErrors = [];
  if (raw.ratchet !== null) {
    const chk = validateRatchetSpec(raw.ratchet, { allowHoldout: true });
    if (!chk.ok) ratchetErrors.push(`ratchet: ${chk.errors.join("; ")}`);
  }
  for (let idx = 0; idx < laneClones.length; idx += 1) {
    const rawLane = laneClones[idx];
    if (!isPlainObject(rawLane) || rawLane.ratchet === undefined) continue;
    const label = typeof rawLane.id === "string" && rawLane.id.trim() ? rawLane.id.trim() : `#${idx}`;
    const chk = validateRatchetSpec(rawLane.ratchet, { allowHoldout: true });
    if (!chk.ok) ratchetErrors.push(`Lane "${label}" ratchet: ${chk.errors.join("; ")}`);
  }
  for (let idx = 0; idx < raw.gates.length; idx += 1) {
    const rawGate = raw.gates[idx];
    if (!isPlainObject(rawGate) || rawGate.ratchet === undefined) continue;
    const label = typeof rawGate.id === "string" && rawGate.id.trim() ? rawGate.id.trim() : `#${idx}`;
    const chk = validateRatchetSpec(rawGate.ratchet, { allowHoldout: true });
    if (!chk.ok) ratchetErrors.push(`Gate "${label}" ratchet: ${chk.errors.join("; ")}`);
  }

  const allErrors = Array.from(new Set([...topoCheck.errors, ...ratchetErrors]));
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

  // Collect coordinator-private holdouts cleanly before stripping them from public topology/plan payloads.
  const privateHoldouts = {};
  if (raw.ratchet) {
    const missionPriv = extractPrivateHoldoutFields(raw.ratchet);
    if (missionPriv) {
      privateHoldouts.mission = {
        ...missionPriv,
        ...(Array.isArray(raw.ratchet.metrics) && raw.ratchet.metrics.length > 0 && !missionPriv.holdoutMetrics && !missionPriv.holdoutMetricsSpec
          ? { metrics: raw.ratchet.metrics }
          : {}),
        ...(raw.ratchet.coverageFloor ? { coverageFloor: raw.ratchet.coverageFloor } : {}),
      };
    }
  }
  const publicRatchet = raw.ratchet ? stripPrivateRatchetFields(raw.ratchet) : null;
  const publicLanes = topoCheck.normalized.lanes.map((lane) => {
    if (lane.ratchet) {
      const priv = extractPrivateHoldoutFields(lane.ratchet);
      if (priv) privateHoldouts[`lane:${lane.id}`] = priv;
    }
    return {
      ...lane,
      ...(lane.ratchet ? { ratchet: stripPrivateRatchetFields(lane.ratchet) } : {}),
    };
  });
  const publicGates = topoCheck.normalized.gates.map((gate) => {
    if (gate.ratchet) {
      const priv = extractPrivateHoldoutFields(gate.ratchet);
      if (priv) privateHoldouts[`gate:${gate.id}`] = priv;
    }
    return {
      ...gate,
      ...(gate.ratchet ? { ratchet: stripPrivateRatchetFields(gate.ratchet) } : {}),
    };
  });

  const privateHoldoutKeys = Object.keys(privateHoldouts);
  const hasPrivateHoldouts = privateHoldoutKeys.length > 0;
  let privateHoldoutRef = null;
  let savedHoldoutPath = null;
  if (hasPrivateHoldouts && (missionId || privateHoldoutId || persistHoldouts)) {
    const rawTargetId =
      (typeof privateHoldoutId === "string" && privateHoldoutId.trim()) ||
      (typeof missionId === "string" && missionId.trim() ? `mission-${missionId.trim()}` : "") ||
      createHash("sha256").update(JSON.stringify(privateHoldouts)).digest("hex").slice(0, 12);
    const targetId = makeExtractedHoldoutRef(rawTargetId);
    const saved = persistExtractedHoldouts(targetId, privateHoldouts, { privateDir });
    privateHoldoutRef = targetId;
    savedHoldoutPath = saved.path;
  }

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

  // Emit ONLY keys accepted by overdrive_plan / store.planMission (never emit unsupported top-level `ratchet`).
  const planPayload = {
    sharedContracts: publicTopology.sharedContracts,
    lanes: publicTopology.lanes,
    gates: publicTopology.gates,
    ...(privateHoldoutRef ? { privateHoldoutRef } : {}),
  };

  const out = {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    errors: [],
    collisions: [],
    missingKeys: [],
    hasPrivateHoldouts,
    privateHoldoutKeys,
    privateHoldoutRef,
    ...(savedHoldoutPath ? { privateHoldoutPath: savedHoldoutPath } : {}),
    topology: publicTopology,
    planPayload,
    source,
    extractedAt: new Date().toISOString(),
  };

  // Expose raw coordinator-private holdouts via a non-enumerable property so JSON.stringify() / HTTP / MCP
  // responses can NEVER leak private holdout commands/envs while in-process coordinators can persist them directly.
  Object.defineProperty(out, "privateHoldouts", {
    value: hasPrivateHoldouts ? privateHoldouts : null,
    enumerable: false,
    configurable: true,
    writable: false,
  });

  return out;
}

/**
 * Read a completed ADHD session's full research.md and latest tracker revision (without 6,000-byte truncation)
 * and extract a fail-closed validated Overdrive topology payload.
 */
export function extractTopologyFromAdhdSession(
  sessionId,
  { dataDir = adhdDataDir(), missionId = null, privateDir = null, persistHoldouts = true } = {},
) {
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

  const extractOpts = {
    missionId,
    privateHoldoutId: makeExtractedHoldoutRef(missionId ? `mission-${missionId}` : `adhd-${detail.id}`),
    persistHoldouts,
    privateDir,
  };

  const fullDoc = detail.fullMarkdown || "";
  if (fullDoc.trim()) {
    const docOut = extractTopologyFromText(fullDoc, {
      ...extractOpts,
      source: detail.documentPath || "research.md",
    });
    if (docOut.ok || !detail.latestRevision?.markdown) {
      const wrapped = {
        ...docOut,
        sessionId: detail.id,
        documentPath: detail.documentPath,
        markdownBytes: detail.markdownBytes,
      };
      if (docOut.privateHoldouts) {
        Object.defineProperty(wrapped, "privateHoldouts", {
          value: docOut.privateHoldouts,
          enumerable: false,
          configurable: true,
          writable: false,
        });
      }
      return wrapped;
    }
  }

  if (detail.latestRevision?.markdown) {
    const revOut = extractTopologyFromText(detail.latestRevision.markdown, {
      ...extractOpts,
      source: `revision:${detail.latestRevision.sequence}`,
    });
    const wrapped = {
      ...revOut,
      sessionId: detail.id,
      documentPath: detail.documentPath,
      markdownBytes: detail.markdownBytes,
    };
    if (revOut.privateHoldouts) {
      Object.defineProperty(wrapped, "privateHoldouts", {
        value: revOut.privateHoldouts,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
    return wrapped;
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
