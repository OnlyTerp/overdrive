import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultAdhdDataDir } from "./paths.mjs";
import { assertModelPolicy, detectFleet, modelFamilyOf } from "./routing.mjs";

export function adhdDataDir() {
  return defaultAdhdDataDir();
}

function openAdhdReadOnly(dataDir) {
  const dbPath = path.join(dataDir, "studio.sqlite");
  if (!existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

/** List recent sessions from the local ADHD studio SQLite store. */
export function listAdhdSessions({ dataDir = adhdDataDir(), limit = 20 } = {}) {
  const db = openAdhdReadOnly(dataDir);
  if (!db) return { available: false, dataDir, sessions: [] };
  try {
    const rows = db
      .prepare(`
        SELECT w.id, w.request_id, w.goal, w.created_at,
               r.state, r.config, r.detail,
               e.source_head, e.revision_head, e.path AS doc_path, e.updated_at AS export_at,
               (SELECT COUNT(*) FROM sources s WHERE s.session_id = w.id) AS source_count,
               (SELECT COUNT(*) FROM revisions rv WHERE rv.session_id = w.id) AS revision_count
        FROM workspaces w
        LEFT JOIN runs r ON r.session_id = w.id
        LEFT JOIN exports e ON e.session_id = w.id
        ORDER BY w.created_at DESC
        LIMIT ?
      `)
      .all(Math.max(1, Math.min(50, limit)));

    const sessions = rows.map((row) => {
      let config = {};
      try {
        config = row.config ? JSON.parse(row.config) : {};
      } catch {}
      const thinkers = Array.isArray(config.thinkers) ? config.thinkers : [];
      const docPath = row.doc_path || path.join(dataDir, row.id, "research.md");
      return {
        id: row.id,
        requestId: row.request_id,
        goal: row.goal,
        state: row.state || "ready",
        createdAt: row.created_at,
        sourceCount: row.source_count || 0,
        revisionCount: row.revision_count || 0,
        thinkers: thinkers.map((t) => `${t.backend || "?"}/${t.modelId || "?"} (${t.reasoning || "default"})`),
        tracker: config.tracker ? `${config.tracker.backend}/${config.tracker.modelId} (${config.tracker.reasoning})` : "default",
        documentPath: existsSync(docPath) ? docPath.replaceAll("\\", "/") : null,
      };
    });
    return { available: true, dataDir, sessions };
  } finally {
    db.close();
  }
}

/** Read the latest tracker synthesis, open feedback questions, and head+tail of research.md for one session. */
export function readAdhdSessionDetail(
  sessionId,
  { dataDir = adhdDataDir(), includeFull = false, headChars = 4000, tailChars = 8000 } = {},
) {
  const db = openAdhdReadOnly(dataDir);
  if (!db) return null;
  try {
    const w = db.prepare("SELECT * FROM workspaces WHERE id=?").get(sessionId);
    if (!w) return null;
    const rev = db.prepare("SELECT * FROM revisions WHERE session_id=? ORDER BY sequence DESC LIMIT 1").get(sessionId);
    const evCount = db.prepare("SELECT COUNT(*) n FROM evidence WHERE session_id=?").get(sessionId)?.n || 0;
    const srcCount = db.prepare("SELECT COUNT(*) n FROM sources WHERE session_id=?").get(sessionId)?.n || 0;
    const docPath = path.join(dataDir, sessionId, "research.md");
    let feedback = null;
    try {
      feedback = rev?.feedback ? JSON.parse(rev.feedback) : null;
    } catch {}
    const docExists = existsSync(docPath);
    const full = docExists ? readFileSync(docPath, "utf8") : String(rev?.markdown || "");
    const markdownBytes = Buffer.byteLength(full, "utf8");
    const safeHead = Math.max(256, Math.trunc(Number(headChars) || 4000));
    const safeTail = Math.max(256, Math.trunc(Number(tailChars) || 8000));
    const truncated = full.length > 6000;
    const markdownHead = full.slice(0, safeHead);
    const markdownTail = full.length > safeTail ? full.slice(-safeTail) : full;
    const markdownExcerpt = truncated
      ? `${full.slice(0, 3000)}\n\n... [omitted ${full.length - 6000} chars; tail synthesis preserved below] ...\n\n${full.slice(-3000)}`
      : full;
    return {
      id: w.id,
      goal: w.goal,
      sourceCount: srcCount,
      evidenceCount: evCount,
      latestRevision: rev ? { sequence: rev.sequence, throughSource: rev.through_source, markdown: rev.markdown } : null,
      openQuestions: (feedback?.questions || []).filter((q) => q.status === "open"),
      documentPath: docExists ? docPath.replaceAll("\\", "/") : null,
      markdownBytes,
      truncated,
      markdownHead,
      markdownTail,
      markdownExcerpt,
      ...(includeFull ? { fullMarkdown: full } : {}),
    };
  } finally {
    db.close();
  }
}

/** Build a structured observed evidence packet ready to post to `goal_loop_evidence`. */
export function buildEscalationPacket(mission, { laneId = null, gateId = null, note = "" } = {}) {
  const lane = laneId ? mission.lanes.find((l) => l.id === laneId) : null;
  const gate = gateId ? mission.gates.find((g) => g.id === gateId) : null;

  const lines = [
    `Overdrive Execution Escalation for Mission "${mission.title}" (\`${mission.id}\`)`,
    `- **Freeze Commit**: \`${mission.freezeCommit || "unfrozen"}\``,
    `- **Routing Mode**: \`${mission.routingMode}\``,
  ];

  if (lane) {
    lines.push(
      `- **Failed Lane**: \`${lane.id}\` (${lane.title}) · status=\`${lane.status}\` · scopeOk=${lane.scopeOk}`,
      `- **Owned Globs**: ${lane.ownedGlobs.join(", ")}`,
      `- **Verify Cmd**: \`${lane.verifyCmd}\``,
    );
    if (lane.lastVerify) {
      lines.push(
        `- **Violation / Exit**: ${lane.lastVerify.violation || `exit=${lane.lastVerify.exitCode}`}`,
        `- **Out-of-Scope Files**: ${(lane.lastVerify.outOfScopeFiles || []).join(", ") || "none"}`,
        `- **Tampered Contracts**: ${(lane.lastVerify.tamperedContracts || []).map((c) => c.path).join(", ") || "none"}`,
        "",
        "### Verification Output Tail",
        "```text",
        (lane.lastVerify.stderrTail || lane.lastVerify.stdoutTail || "(no output)").slice(-2500),
        "```",
      );
    }
  }

  if (gate) {
    lines.push(
      `- **Failed Gate**: \`${gate.id}\` (${gate.title}) · cmd=\`${gate.cmd}\``,
      `- **Exit / Machine**: exit=${gate.lastRun?.exitCode ?? "?"} · machine=${gate.lastRun?.machine ?? "?"}`,
      "",
      "### Gate Output Tail",
      "```text",
      (gate.lastRun?.stderrTail || gate.lastRun?.stdoutTail || "(no output)").slice(-2500),
      "```",
    );
  }

  if (note) {
    lines.push("", "### Coordinator Diagnosis / Request", note);
  }

  lines.push(
    "",
    "Please diagnose why the frozen contract or partition failed and propose exact minimal contract/topology updates (`sharedContracts`, `lanes`, `gates`) for the next wave.",
  );

  const suffix = gateId ? `gate-${gateId}` : laneId ? `lane-${laneId}` : "mission";
  return {
    requestId: `overdrive-esc-${mission.slug}-${suffix}-${Date.now()}`,
    text: lines.join("\n"),
    provenance: `overdrive.verify/gate @ ${mission.repoRoot}`,
    sourceRevision: mission.freezeCommit || "HEAD",
    observedAt: new Date().toISOString(),
    status: "observed",
  };
}

/** Validate that an ADHD origin URL targets strict local loopback (127.0.0.1, localhost, or ::1). */
export function assertLoopbackAdhdOrigin(adhdOrigin) {
  let u;
  try {
    u = new URL(String(adhdOrigin || ""));
  } catch {
    throw new Error(`adhdOrigin must be a valid http(s) loopback URL (127.0.0.1, localhost, or ::1); got "${adhdOrigin}".`);
  }
  const host = String(u.hostname || "").toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !isLoopback) {
    throw new Error(`adhdOrigin must be an http(s) loopback URL (127.0.0.1, localhost, or ::1); got "${adhdOrigin}".`);
  }
  return u;
}

/** Post escalation packet to a running ADHD loopback HTTP server if adhdOrigin is supplied. */
export async function submitToAdhdLoopback(adhdOrigin, sessionId, packet) {
  const u = assertLoopbackAdhdOrigin(adhdOrigin);
  const headers = { Host: u.host, Origin: u.origin, "Content-Type": "application/json" };
  const stRes = await fetch(`${u.origin}/api/tools`, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({ name: "session_status", arguments: { sessionId } }),
  });
  const st = await stRes.json();
  if (!stRes.ok) throw new Error(`ADHD session_status error: ${JSON.stringify(st)}`);

  const evRes = await fetch(`${u.origin}/api/runtime/evidence`, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({
      sessionId,
      evidence: {
        ...packet,
        expectedInputRevision: st.inputRevision,
      },
    }),
  });
  const posted = await evRes.json();
  if (!evRes.ok) throw new Error(`ADHD evidence post failed: ${JSON.stringify(posted)}`);
  return posted;
}

const POD_LENSES = [
  "contracts-and-schemas",
  "concurrency-and-state-machines",
  "failure-modes-and-security",
  "performance-and-cloud-offload",
  "testing-ratchets-and-verification",
  "ergonomics-migration-and-compat",
  "data-integrity-and-replay",
  "adversarial-red-team",
];

const SUB_LENSES = [
  "invariants",
  "interfaces",
  "edge-cases",
  "failure-recovery",
  "performance",
  "attacker-merger",
];

const SUPPORTED_ADHD_BACKENDS = new Set(["codex", "claude", "devin"]);

export function isSupportedAdhdBackend(backend) {
  const b = String(backend || "").trim().toLowerCase();
  if (!b) return false;
  if (SUPPORTED_ADHD_BACKENDS.has(b)) return true;
  return b.startsWith("openai:") && b.length > "openai:".length;
}

function makeAdhdSelection({ backend, modelId, speedId, reasoning, family }) {
  if (!isSupportedAdhdBackend(backend)) {
    throw new Error(`Unsupported ADHD backend "${String(backend || "")}". Expected codex, claude, devin, or openai:*.`);
  }
  const sel = {
    backend: String(backend).trim(),
    modelId: String(modelId || "default").trim() || "default",
    ...(speedId ? { speedId: String(speedId).trim() } : {}),
    ...(reasoning ? { reasoning: String(reasoning).trim() } : {}),
  };
  const resolvedFamily = family || modelFamilyOf({ harness: sel.backend, model: sel.modelId });
  Object.defineProperty(sel, "family", {
    value: resolvedFamily,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return sel;
}

export function sanitizeAdhdSelection(sel) {
  if (!sel || typeof sel !== "object" || Array.isArray(sel)) {
    throw new Error("ADHD selection must be a plain object.");
  }
  return makeAdhdSelection({
    backend: sel.backend,
    modelId: sel.modelId,
    speedId: sel.speedId,
    reasoning: sel.reasoning,
    family: sel.family,
  });
}

export function sanitizeAdhdConfiguration(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error("ADHD configuration must be a plain object.");
  }
  if (!Array.isArray(cfg.thinkers) || cfg.thinkers.length < 1 || cfg.thinkers.length > 4) {
    throw new Error(`Choose 1-4 thinkers per ADHD pod; got ${Array.isArray(cfg.thinkers) ? cfg.thinkers.length : 0}.`);
  }
  const thinkers = cfg.thinkers.map((t) => sanitizeAdhdSelection(t));
  const tracker = cfg.tracker ? sanitizeAdhdSelection(cfg.tracker) : undefined;
  const maxConcurrentThinkers = Math.min(
    4,
    Math.max(1, Math.trunc(Number(cfg.maxConcurrentThinkers || thinkers.length))),
  );
  const backendConcurrency = computeBackendConcurrency(thinkers);
  if (cfg.backendConcurrency && typeof cfg.backendConcurrency === "object" && !Array.isArray(cfg.backendConcurrency)) {
    for (const [b, n] of Object.entries(cfg.backendConcurrency)) {
      if (isSupportedAdhdBackend(b) && Number.isFinite(Number(n)) && Number(n) >= 1) {
        backendConcurrency[b] = Math.min(4, Math.trunc(Number(n)));
      }
    }
  }
  return {
    thinkers,
    ...(tracker ? { tracker } : {}),
    maxConcurrentThinkers,
    backendConcurrency,
    ...(Number.isFinite(Number(cfg.maxRounds)) ? { maxRounds: Math.max(1, Math.trunc(Number(cfg.maxRounds))) } : {}),
    ...(Number.isFinite(Number(cfg.maxMinutes)) ? { maxMinutes: Math.max(1, Math.trunc(Number(cfg.maxMinutes))) } : {}),
  };
}

function configuredOpenAiEndpoints(fleet) {
  const raw =
    fleet?.adhdCatalog?.openaiEndpoints ||
    fleet?.openaiEndpoints ||
    fleet?.infra?.adhd?.openaiEndpoints ||
    [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const backend = String(item?.backend || "").trim();
    if (!isSupportedAdhdBackend(backend) || !backend.toLowerCase().startsWith("openai:")) continue;
    const modelId = String(item?.modelId || item?.model || "").trim();
    if (!modelId) continue;
    const family = String(item?.family || modelFamilyOf({ harness: backend, model: modelId }) || "openai");
    out.push({
      backend,
      harness: backend,
      modelId,
      speedId: String(item?.speedId || "standard"),
      reasoning: String(item?.reasoning || "high"),
      family,
      costTier: String(item?.costTier || "included"),
    });
  }
  return out;
}

function buildThinkerCatalog(fleet, activeHarness) {
  const h = fleet?.harnesses || {};
  const normHarness = String(activeHarness || "antigravity").toLowerCase();
  const hasAnyFlag = Object.keys(h).length > 0;
  const isOn = (id, fallback = true) => (hasAnyFlag && h[id] ? Boolean(h[id].installed) : fallback);

  const pool = [];
  if (isOn("devin", true)) {
    pool.push({
      backend: "devin",
      harness: "devin",
      modelId: "swe-2-flash",
      speedId: "standard",
      reasoning: "default",
      family: "devin",
      costTier: "free",
    });
  }
  if (isOn("codex", true)) {
    pool.push({
      backend: "codex",
      harness: "codex",
      modelId: "gpt-6.1-terra",
      speedId: "priority",
      reasoning: "max",
      family: "openai",
      costTier: "included",
    });
  }
  if (isOn("claude", true)) {
    pool.push({
      backend: "claude",
      harness: "claude",
      modelId: "claude-opus-5-5",
      speedId: "standard",
      reasoning: "high",
      family: "anthropic",
      costTier: "included",
    });
  }
  for (const ep of configuredOpenAiEndpoints(fleet)) {
    pool.push(ep);
  }

  if (pool.length === 0) {
    const fb =
      normHarness === "claude"
        ? { backend: "claude", harness: "claude", modelId: "claude-opus-5-5", speedId: "standard", reasoning: "high", family: "anthropic", costTier: "included" }
        : normHarness === "codex"
          ? { backend: "codex", harness: "codex", modelId: "gpt-6.1-terra", speedId: "priority", reasoning: "max", family: "openai", costTier: "included" }
          : { backend: "devin", harness: "devin", modelId: "swe-2-flash", speedId: "standard", reasoning: "default", family: "devin", costTier: "free" };
    pool.push(fb);
  }

  for (const t of pool) {
    assertModelPolicy({ harness: t.harness, model: t.modelId }, normHarness);
  }
  return pool;
}

function pickFastTracker(fleet, activeHarness, podIdx = 0) {
  const h = fleet?.harnesses || {};
  const normHarness = String(activeHarness || "antigravity").toLowerCase();
  const hasAnyFlag = Object.keys(h).length > 0;
  const isOn = (id, fallback = true) => (hasAnyFlag && h[id] ? Boolean(h[id].installed) : fallback);

  const trackers = [];
  if (isOn("claude", true)) {
    trackers.push({ backend: "claude", harness: "claude", modelId: "claude-sonnet-5-5", speedId: "standard", reasoning: "medium", family: "anthropic" });
  }
  if (isOn("codex", true)) {
    trackers.push({ backend: "codex", harness: "codex", modelId: "gpt-6.1-sol", speedId: "priority", reasoning: "medium", family: "openai" });
  }
  if (isOn("devin", true)) {
    trackers.push({ backend: "devin", harness: "devin", modelId: "swe-2-flash", speedId: "standard", reasoning: "default", family: "devin" });
  }
  for (const ep of configuredOpenAiEndpoints(fleet)) {
    trackers.push({ backend: ep.backend, harness: ep.backend, modelId: ep.modelId, speedId: ep.speedId, reasoning: "medium", family: ep.family });
  }

  const chosen = trackers.length > 0
    ? trackers[podIdx % trackers.length]
    : normHarness === "codex"
      ? { backend: "codex", harness: "codex", modelId: "gpt-6.1-sol", speedId: "priority", reasoning: "medium", family: "openai" }
      : normHarness === "devin"
        ? { backend: "devin", harness: "devin", modelId: "swe-2-flash", speedId: "standard", reasoning: "default", family: "devin" }
        : { backend: "claude", harness: "claude", modelId: "claude-sonnet-5-5", speedId: "standard", reasoning: "medium", family: "anthropic" };
  assertModelPolicy({ harness: chosen.harness, model: chosen.modelId }, normHarness);
  return makeAdhdSelection(chosen);
}

function partitionPodSizes(totalThinkers, podSize) {
  if (totalThinkers <= 4) return [totalThinkers];
  const preferred = Math.min(4, Math.max(1, Math.round(podSize || 4)));
  const podCount = Math.ceil(totalThinkers / preferred);
  const base = Math.floor(totalThinkers / podCount);
  const rem = totalThinkers % podCount;
  return Array.from({ length: podCount }, (_, i) => (i < rem ? base + 1 : base));
}

function computeBackendConcurrency(thinkers) {
  const counts = {};
  for (const t of thinkers) {
    counts[t.backend] = Math.min(4, (counts[t.backend] || 0) + 1);
  }
  return counts;
}

/**
 * Plan a 1-40 thinker ADHD tournament aligned with ADHD's runtime contract:
 * - <= 4 thinkers: single bounded pod (1-4 thinkers).
 * - >= 5 thinkers: Pass 1 pods of 1..4 thinkers each with a dedicated fast tracker + disjoint lens
 *   embedded in seed guidance, plus a Pass 2 4-judge cross-family Apex tournament.
 */
export function planPodTournament({
  goal = "Architecture & Swarm Topology Design",
  contextSummary = "",
  totalThinkers = 12,
  podSize = 4,
  fleet = null,
  activeHarness = "antigravity",
  seedDir = null,
} = {}) {
  if (!Number.isInteger(totalThinkers) || totalThinkers < 1 || totalThinkers > 40) {
    throw new Error(`totalThinkers must be an integer within [1, 40]; got ${String(totalThinkers)}.`);
  }

  const resolvedFleet = fleet || detectFleet();
  const catalog = buildThinkerCatalog(resolvedFleet, activeHarness);
  const sizes = partitionPodSizes(totalThinkers, podSize);

  let thinkerOffset = 0;
  const pass1Pods = sizes.map((count, podIdx) => {
    const podId = `pod-${podIdx + 1}`;
    const baseLens = POD_LENSES[podIdx % POD_LENSES.length];
    const podFocus = podIdx < POD_LENSES.length ? baseLens : `${baseLens}-${Math.floor(podIdx / POD_LENSES.length) + 1}`;
    const thinkers = [];
    const thinkerRoles = [];
    for (let i = 0; i < count; i++) {
      const base = catalog[(thinkerOffset + i) % catalog.length];
      const subLens = i === count - 1 && count >= 3 ? "attacker-merger" : SUB_LENSES[i % (SUB_LENSES.length - 1)];
      const role = `${podFocus}:${subLens}`;
      thinkerRoles.push({ slot: i + 1, backend: base.backend, modelId: base.modelId, family: base.family, role });
      thinkers.push(
        makeAdhdSelection({
          backend: base.backend,
          modelId: base.modelId,
          speedId: base.speedId,
          reasoning: base.reasoning,
          family: base.family,
        }),
      );
    }
    thinkerOffset += count;

    const tracker = pickFastTracker(resolvedFleet, activeHarness, podIdx);
    const backendConcurrency = computeBackendConcurrency(thinkers);
    const roleSummary = [
      `Pod ${podId} Focus Lens: ${podFocus}`,
      "Thinker Role Guidance:",
      ...thinkerRoles.map((r) => `- Thinker ${r.slot} (${r.backend}/${r.modelId}): focus on ${r.role}`),
    ].join("\n");
    const podGoal = `${goal} [Pod ${podId} · Lens: ${podFocus}]`;
    const seedContext = [String(contextSummary || "").trim(), roleSummary].filter(Boolean).join("\n\n");

    return {
      podId,
      focus: podFocus,
      thinkerCount: count,
      outputPath: `${podId}/research.md`,
      goal: podGoal,
      roleSummary,
      thinkerRoles,
      seedContext,
      configuration: {
        thinkers,
        tracker,
        maxConcurrentThinkers: Math.min(count, 4),
        backendConcurrency,
        maxRounds: totalThinkers <= 4 ? 4 : 3,
        maxMinutes: 30,
      },
    };
  });

  if (totalThinkers <= 4) {
    return {
      mode: "single-pod",
      goal,
      contextSummary,
      totalThinkers,
      podCount: 1,
      pass1Pods,
      pass2Apex: null,
    };
  }

  // Build 4 cross-family Apex judges strictly on ADHD-supported backends, falling back whenever < 2 distinct families.
  const normHarness = String(activeHarness || "antigravity").toLowerCase();
  const harnesses = resolvedFleet?.harnesses || {};
  const hasAnyFlag = Object.keys(harnesses).length > 0;
  const isOn = (id, fallback = true) => (hasAnyFlag && harnesses[id] ? Boolean(harnesses[id].installed) : fallback);
  const apexPool = [];
  if (isOn("claude", true)) {
    apexPool.push({ backend: "claude", modelId: "claude-opus-5-5", speedId: "standard", reasoning: "high", family: "anthropic" });
  }
  if (isOn("codex", true)) {
    apexPool.push({ backend: "codex", modelId: "gpt-6-astra", speedId: "priority", reasoning: "high", family: "openai" });
  }
  if (isOn("devin", true)) {
    apexPool.push({ backend: "devin", modelId: "swe-2", speedId: "standard", reasoning: "default", family: "devin" });
  }
  for (const ep of configuredOpenAiEndpoints(resolvedFleet)) {
    apexPool.push({ backend: ep.backend, modelId: ep.modelId, speedId: ep.speedId, reasoning: ep.reasoning, family: ep.family });
  }

  const distinctFamilies = () => new Set(apexPool.map((p) => p.family));
  if (distinctFamilies().size < 2) {
    const fallbackApex = [
      { backend: "claude", modelId: "claude-opus-5-5", speedId: "standard", reasoning: "high", family: "anthropic" },
      { backend: "codex", modelId: "gpt-6-astra", speedId: "priority", reasoning: "high", family: "openai" },
      { backend: "devin", modelId: "swe-2", speedId: "standard", reasoning: "default", family: "devin" },
    ];
    for (const cand of fallbackApex) {
      if (!distinctFamilies().has(cand.family)) {
        apexPool.push(cand);
      }
    }
  }
  const baseSource = apexPool.length > 0 ? apexPool : catalog;

  const apexRoles = [
    "apex-cross-examiner-contracts",
    "apex-adversarial-concurrency-audit",
    "apex-offload-ratchet-verifier",
    "apex-topology-consolidator",
  ];
  const judgeRoles = [];
  const apexJudges = Array.from({ length: 4 }, (_, i) => {
    const picked = baseSource[i % baseSource.length];
    assertModelPolicy({ harness: picked.backend, model: picked.modelId }, normHarness);
    judgeRoles.push({ slot: i + 1, backend: picked.backend, modelId: picked.modelId, family: picked.family, role: apexRoles[i] });
    return makeAdhdSelection({
      backend: picked.backend,
      modelId: picked.modelId,
      speedId: picked.speedId,
      reasoning: picked.reasoning,
      family: picked.family,
    });
  });

  const requiredOutputKeys = ["sharedContracts", "lanes", "ownedRegions", "gates", "ratchet"];
  const podResearchFiles = pass1Pods.map((p) => p.outputPath);
  const roleSummary = [
    "Pass 2 Apex Judge Role Guidance:",
    ...judgeRoles.map((r) => `- Judge ${r.slot} (${r.backend}/${r.modelId}): ${r.role}`),
    `Required Swarm-Ready Topology JSON keys: ${requiredOutputKeys.join(", ")}.`,
  ].join("\n");
  const apexGoal = `${goal} [Pass 2 Apex Cross-Examination & Swarm-Ready Topology Synthesis]`;
  const resolvedContextFile = seedDir ? path.resolve(seedDir, "pass2-apex-seed.md") : null;

  const pass2Apex = {
    podId: "apex",
    judgeCount: 4,
    seedMode: "contextFile",
    contextFile: resolvedContextFile,
    contextFiles: podResearchFiles,
    goal: apexGoal,
    roleSummary,
    judgeRoles,
    task: "Cross-examine all Pass 1 pod research.md artifacts, resolve contradictions, and emit one Swarm-Ready Topology.",
    requiredOutputKeys,
    outputSchema: {
      sharedContracts: "Frozen concrete file paths to lock SHA-256 at HEAD before swarm execution.",
      lanes: "Disjoint worker lanes with { id, title, complexity, ownedGlobs, verifyCmd, offload }.",
      ownedRegions: "Optional exclusive anchor ranges for shared monolith edits.",
      gates: "End-to-end verification commands with offload settings.",
      ratchet: "Numeric baseline/target metric gates with holdout separation.",
    },
    configuration: {
      thinkers: apexJudges,
      tracker: pickFastTracker(resolvedFleet, activeHarness, pass1Pods.length),
      maxConcurrentThinkers: 4,
      backendConcurrency: computeBackendConcurrency(apexJudges),
      maxRounds: 2,
      maxMinutes: 25,
    },
  };

  return {
    mode: "two-pass-tournament",
    goal,
    contextSummary,
    totalThinkers,
    podCount: pass1Pods.length,
    pass1Pods,
    pass2Apex,
  };
}
