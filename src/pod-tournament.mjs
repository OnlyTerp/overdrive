// SQLite-backed loopback HTTP Pod-Tournament orchestrator for Overdrive <-> ADHD.
// Pure Node stdlib; zero external dependencies.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  adhdDataDir,
  assertLoopbackAdhdOrigin,
  planPodTournament,
  readAdhdSessionDetail,
  sanitizeAdhdConfiguration,
} from "./adhd-bridge.mjs";
import { extractTopologyFromText } from "./topology-extractor.mjs";
import { SCHEMA_VERSION } from "./ui-contracts.mjs";

export const SEED_CONTEXT_MAX_BYTES = 500_000;
const DEFAULT_SEED_TARGET_BYTES = 480_000;
export const TERMINAL_STATES = new Set([
  "completed",
  "limited",
  "stopped",
  "restored",
  "failed",
  "interrupted",
  "blocked",
  "recording_failed",
]);
export const FAILED_STATES = new Set(["failed", "interrupted", "blocked", "recording_failed"]);

export const POD_TOURNAMENT_DDL = `
  CREATE TABLE IF NOT EXISTS pod_tournaments (
    id TEXT PRIMARY KEY,
    goal TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    adhd_origin TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    pass1_sessions_json TEXT NOT NULL DEFAULT '[]',
    pass2_session_id TEXT,
    merged_seed_path TEXT,
    divergence_summary_json TEXT,
    topology_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

function iso() {
  return new Date().toISOString();
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sliceUtf8Start(str, maxBytes) {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8End(str, maxBytes) {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function extractHeadings(markdown) {
  const headings = [];
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) headings.push(m[2].trim());
  }
  return Array.from(new Set(headings)).slice(0, 40);
}

/**
 * Compute a compact cross-pod divergence summary and merge Pass 1 research.md documents
 * strictly under SEED_LIMITS.context (500,000 bytes) while preserving each pod's headings
 * and final synthesis tail.
 */
export function compactPass1Outputs(podDocs = [], { goal = "", maxBytes = DEFAULT_SEED_TARGET_BYTES } = {}) {
  const hardLimit = Math.max(4096, Math.min(SEED_CONTEXT_MAX_BYTES, Math.trunc(Number(maxBytes) || DEFAULT_SEED_TARGET_BYTES)));
  const docs = (Array.isArray(podDocs) ? podDocs : []).map((d, idx) => ({
    podId: String(d?.podId || `pod-${idx + 1}`),
    sessionId: d?.sessionId ? String(d.sessionId) : null,
    focus: String(d?.focus || "general"),
    markdown: String(d?.markdown || ""),
  }));

  const headingFreq = new Map();
  const perPodMeta = docs.map((d) => {
    const headings = extractHeadings(d.markdown);
    for (const h of headings) headingFreq.set(h, (headingFreq.get(h) || 0) + 1);
    return {
      podId: d.podId,
      sessionId: d.sessionId,
      focus: d.focus,
      bytes: Buffer.byteLength(d.markdown, "utf8"),
      headings,
    };
  });

  const divergenceSummary = {
    podCount: docs.length,
    totalRawBytes: perPodMeta.reduce((acc, p) => acc + p.bytes, 0),
    sharedHeadings: [...headingFreq.entries()].filter(([, n]) => n > 1).map(([h]) => h).slice(0, 20),
    pods: perPodMeta.map((p) => ({
      podId: p.podId,
      sessionId: p.sessionId,
      focus: p.focus,
      bytes: p.bytes,
      uniqueHeadings: p.headings.filter((h) => (headingFreq.get(h) || 0) === 1).slice(0, 12),
    })),
  };

  const summaryLines = [
    `# Pass 2 Apex Seed — Cross-Pod Divergence Summary`,
    goal ? `- **Goal**: ${goal}` : null,
    `- **Pass 1 Pods**: ${docs.length} (${divergenceSummary.totalRawBytes} raw bytes)`,
    divergenceSummary.sharedHeadings.length
      ? `- **Shared Sections**: ${divergenceSummary.sharedHeadings.join(" | ")}`
      : null,
    ...divergenceSummary.pods.map(
      (p) =>
        `- **${p.podId}** (${p.focus}, ${p.bytes}B): ${p.uniqueHeadings.length ? `unique=[${p.uniqueHeadings.slice(0, 6).join("; ")}]` : "aligned headings"}`,
    ),
    "",
  ].filter(Boolean);
  const headerBlock = `${summaryLines.join("\n")}\n`;
  const headerBytes = Buffer.byteLength(headerBlock, "utf8");

  const remainingForPods = Math.max(2048, hardLimit - headerBytes - 256);
  const perPodBudget = Math.max(1024, Math.floor(remainingForPods / Math.max(1, docs.length)));
  let compacted = false;

  const sections = docs.map((d) => {
    const sectionHead = `## ${d.podId} (${d.focus})${d.sessionId ? ` [${d.sessionId}]` : ""}\n\n`;
    const overhead = Buffer.byteLength(sectionHead, "utf8") + 16;
    const bodyBudget = Math.max(512, perPodBudget - overhead);
    const bodyBytes = Buffer.byteLength(d.markdown, "utf8");
    if (bodyBytes <= bodyBudget) {
      return `${sectionHead}${d.markdown}\n\n`;
    }
    compacted = true;
    const marker = "\n\n... [middle compacted to respect 500,000-byte seed limit; final synthesis tail preserved below] ...\n\n";
    const markerBytes = Buffer.byteLength(marker, "utf8");
    const usable = Math.max(256, bodyBudget - markerBytes);
    const headBudget = Math.floor(usable * 0.28);
    const tailBudget = usable - headBudget;
    const headPart = sliceUtf8Start(d.markdown, headBudget);
    const tailPart = sliceUtf8End(d.markdown, tailBudget);
    return `${sectionHead}${headPart}${marker}${tailPart}\n\n`;
  });

  let merged = headerBlock + sections.join("");
  if (Buffer.byteLength(merged, "utf8") > hardLimit) {
    compacted = true;
    // Last-resort tail-preserving hard clamp.
    const prefix = sliceUtf8Start(headerBlock, Math.min(headerBytes, Math.floor(hardLimit * 0.15)));
    const tail = sliceUtf8End(merged, hardLimit - Buffer.byteLength(prefix, "utf8") - 64);
    merged = `${prefix}\n... [hard-clamped under seed limit] ...\n${tail}`;
    if (Buffer.byteLength(merged, "utf8") > hardLimit) {
      merged = sliceUtf8End(merged, hardLimit);
    }
  }

  return {
    markdown: merged,
    byteLength: Buffer.byteLength(merged, "utf8"),
    compacted,
    divergenceSummary,
  };
}

async function adhdJsonFetch(originUrl, pathname, { method = "POST", body = undefined, fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const target = `${originUrl.origin}${pathname}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(500, timeoutMs));
  timer.unref?.();
  try {
    const res = await fetchImpl(target, {
      method,
      redirect: "error",
      signal: ctrl.signal,
      headers: {
        Host: originUrl.host,
        Origin: originUrl.origin,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw httpError(res.status >= 400 && res.status < 600 ? res.status : 502, `ADHD ${method} ${pathname} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return { status: res.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function buildAdhdStartBody({ requestId, goal, context, contextFile, configuration }) {
  const normReqId = String(requestId || "").trim();
  const normGoal = String(goal || "").trim();
  if (!normReqId) throw httpError(400, "ADHD runtime start requires a deterministic requestId.");
  if (!normGoal) throw httpError(400, "ADHD runtime start requires a non-empty goal.");
  const hasContext = context !== undefined && context !== null;
  const hasContextFile = contextFile !== undefined && contextFile !== null && String(contextFile).trim() !== "";
  if (hasContext && hasContextFile) {
    throw httpError(400, "ADHD runtime start forbids passing both context and contextFile simultaneously.");
  }
  if (hasContextFile && !path.isAbsolute(String(contextFile))) {
    throw httpError(400, `ADHD runtime start requires an absolute contextFile path; got "${String(contextFile)}".`);
  }
  let cleanConfig;
  try {
    cleanConfig = sanitizeAdhdConfiguration(configuration);
  } catch (err) {
    throw httpError(400, err.message);
  }
  return {
    requestId: normReqId,
    goal: normGoal,
    ...(hasContext ? { context: String(context) } : {}),
    ...(hasContextFile ? { contextFile: String(contextFile) } : {}),
    configuration: cleanConfig,
  };
}

async function startAdhdSession(originUrl, payload, { fetchImpl, timeoutMs }) {
  const body = buildAdhdStartBody(payload);
  const { json } = await adhdJsonFetch(originUrl, "/api/runtime/start", {
    method: "POST",
    body,
    fetchImpl,
    timeoutMs,
  });
  const sessionId =
    json?.sessionId ||
    json?.id ||
    json?.session?.id ||
    json?.run?.sessionId ||
    json?.workspace?.id ||
    json?.result?.sessionId;
  if (!sessionId || typeof sessionId !== "string") {
    throw httpError(502, `ADHD POST /api/runtime/start did not return a sessionId: ${JSON.stringify(json).slice(0, 240)}`);
  }
  return sessionId;
}

async function pollAdhdSessionUntilDone(originUrl, sessionId, { fetchImpl, pollIntervalMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() <= deadline) {
    const { json } = await adhdJsonFetch(originUrl, "/api/tools", {
      method: "POST",
      body: { name: "session_status", arguments: { sessionId } },
      fetchImpl,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });
    lastStatus = json;
    const state = String(json?.run?.state || json?.state || json?.status || "").trim().toLowerCase();
    if (TERMINAL_STATES.has(state)) {
      if (FAILED_STATES.has(state)) {
        throw httpError(
          502,
          `ADHD session "${sessionId}" ended with state "${state}": ${String(json?.run?.detail || json?.error || json?.detail || "")}`,
        );
      }
      return json;
    }
    await sleep(pollIntervalMs);
  }
  throw httpError(
    504,
    `Timed out waiting for ADHD session "${sessionId}" (last state: ${String(lastStatus?.run?.state || lastStatus?.state || "unknown")}).`,
  );
}

async function fetchAdhdFullDocument(originUrl, sessionId, { fetchImpl, timeoutMs, dataDir }) {
  try {
    const { json, text } = await adhdJsonFetch(originUrl, "/api/runtime/document", {
      method: "POST",
      body: { sessionId },
      fetchImpl,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });
    if (typeof json?.markdown === "string") return json.markdown;
    if (typeof json?.document === "string") return json.document;
    if (typeof json?.content === "string") return json.content;
    if (typeof json?.text === "string") return json.text;
    if (typeof json?.raw === "string" && json.raw.length > 0) return json.raw;
    if (text) return text;
  } catch (err) {
    // Fall back to direct read-only SQLite/file read if local ADHD data directory has the session.
    const local = readAdhdSessionDetail(sessionId, { dataDir, includeFull: true });
    if (local?.fullMarkdown) return local.fullMarkdown;
    if (local?.latestRevision?.markdown) return local.latestRevision.markdown;
    throw err;
  }
  const local = readAdhdSessionDetail(sessionId, { dataDir, includeFull: true });
  return local?.fullMarkdown || local?.latestRevision?.markdown || "";
}

/**
 * Run (or crash-resume) a 1-pass or 2-pass ADHD Pod Tournament over strict 127.0.0.1 loopback HTTP,
 * compact Pass 1 documents under 500,000 bytes, execute Pass 2 Apex, extract and validate the
 * resulting topology fail-closed via `validateTopology` + `validateRatchetSpec`, and persist state in SQLite.
 */
export async function runPodTournament(
  store,
  {
    tournamentId = null,
    adhdOrigin,
    goal = "Architecture & Swarm Topology Design",
    contextSummary = "",
    totalThinkers = 12,
    podSize = 4,
    activeHarness = "antigravity",
    fleet = null,
    adhdDataDirOverride = null,
    pollIntervalMs = 500,
    timeoutMs = 120_000,
    maxSeedBytes = DEFAULT_SEED_TARGET_BYTES,
    fetchImpl = fetch,
  } = {},
) {
  let originUrl;
  try {
    originUrl = assertLoopbackAdhdOrigin(adhdOrigin);
  } catch (err) {
    throw httpError(400, err.message);
  }

  const existing = tournamentId ? store.getPodTournament(tournamentId) : null;
  const id = existing?.id || tournamentId || `pod-run-${randomUUID().slice(0, 12)}`;
  const plan =
    existing?.plan ||
    planPodTournament({
      goal,
      contextSummary,
      totalThinkers,
      podSize,
      activeHarness,
      fleet,
    });

  const now = iso();
  const state = existing
    ? { ...existing }
    : {
        id,
        goal: plan.goal,
        mode: plan.mode,
        status: "running_pass1",
        adhdOrigin: originUrl.origin,
        plan,
        pass1Sessions: [],
        pass2SessionId: null,
        mergedSeedPath: null,
        divergenceSummary: null,
        topology: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };

  const persist = (patch = {}) => {
    Object.assign(state, patch, { updatedAt: iso() });
    store.upsertPodTournament(state);
    return store.getPodTournament(id);
  };

  persist();

  const resolvedAdhdDir = adhdDataDirOverride || adhdDataDir();
  const safePoll = Math.max(5, Math.trunc(Number(pollIntervalMs) || 500));
  const safeTimeout = Math.max(1000, Math.trunc(Number(timeoutMs) || 120_000));

  try {
    // Pass 1: launch any unstarted pods, resuming existing sessionIds on restart.
    const pass1ByPodId = new Map((state.pass1Sessions || []).map((s) => [s.podId, s]));
    for (const pod of plan.pass1Pods) {
      if (!pass1ByPodId.has(pod.podId)) {
        const podGoal = pod.goal || `${plan.goal} [Pod ${pod.podId}: ${pod.focus}]`;
        const podContext =
          pod.seedContext ||
          [String(contextSummary || "").trim(), pod.roleSummary || `Pod ${pod.podId} Focus Lens: ${pod.focus}`]
            .filter(Boolean)
            .join("\n\n");
        const sessionId = await startAdhdSession(
          originUrl,
          {
            requestId: `${id}:${pod.podId}`,
            goal: podGoal,
            context: podContext,
            configuration: pod.configuration,
          },
          { fetchImpl, timeoutMs: safeTimeout },
        );
        pass1ByPodId.set(pod.podId, { podId: pod.podId, focus: pod.focus, sessionId, status: "running" });
        persist({ pass1Sessions: [...pass1ByPodId.values()], status: "running_pass1" });
      }
    }

    // Poll Pass 1 sessions to completion and fetch full documents.
    const pass1Docs = [];
    for (const pod of plan.pass1Pods) {
      const rec = pass1ByPodId.get(pod.podId);
      await pollAdhdSessionUntilDone(originUrl, rec.sessionId, {
        fetchImpl,
        pollIntervalMs: safePoll,
        timeoutMs: safeTimeout,
      });
      const markdown = await fetchAdhdFullDocument(originUrl, rec.sessionId, {
        fetchImpl,
        timeoutMs: safeTimeout,
        dataDir: resolvedAdhdDir,
      });
      rec.status = "completed";
      rec.bytes = Buffer.byteLength(markdown, "utf8");
      pass1Docs.push({ podId: pod.podId, sessionId: rec.sessionId, focus: pod.focus, markdown });
      persist({ pass1Sessions: [...pass1ByPodId.values()] });
    }

    let finalDoc = pass1Docs[0]?.markdown || "";
    let finalSource = pass1Docs[0]?.podId || "pod-1";

    if (plan.mode === "two-pass-tournament" && plan.pass2Apex) {
      const apexGuidanceBlock = [
        plan.pass2Apex.roleSummary || "",
        plan.pass2Apex.task ? `Task: ${plan.pass2Apex.task}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const guidanceBytes = apexGuidanceBlock ? Buffer.byteLength(`${apexGuidanceBlock}\n\n`, "utf8") : 0;
      const effectiveMaxBytes = Math.max(4096, Math.min(SEED_CONTEXT_MAX_BYTES, Math.trunc(Number(maxSeedBytes) || DEFAULT_SEED_TARGET_BYTES)) - guidanceBytes);
      const compacted = compactPass1Outputs(pass1Docs, { goal: plan.goal, maxBytes: effectiveMaxBytes });
      const seedMarkdown = apexGuidanceBlock ? `${apexGuidanceBlock}\n\n${compacted.markdown}` : compacted.markdown;
      const seedDir = path.resolve(store.dataDir, "tournaments");
      mkdirSync(seedDir, { recursive: true });
      const seedPath = path.resolve(seedDir, `${id}-pass2-seed.md`);
      writeFileSync(seedPath, seedMarkdown, "utf8");
      const seedBytes = Buffer.byteLength(seedMarkdown, "utf8");

      let pass2SessionId = state.pass2SessionId;
      if (!pass2SessionId) {
        pass2SessionId = await startAdhdSession(
          originUrl,
          {
            requestId: `${id}:apex`,
            goal: plan.pass2Apex.goal || `${plan.goal} [Pass 2 Apex Synthesis]`,
            contextFile: seedPath,
            configuration: plan.pass2Apex.configuration,
          },
          { fetchImpl, timeoutMs: safeTimeout },
        );
      }
      persist({
        status: "running_pass2",
        pass2SessionId,
        mergedSeedPath: seedPath,
        divergenceSummary: {
          ...compacted.divergenceSummary,
          seedBytes,
          compacted: compacted.compacted,
        },
      });

      await pollAdhdSessionUntilDone(originUrl, pass2SessionId, {
        fetchImpl,
        pollIntervalMs: safePoll,
        timeoutMs: safeTimeout,
      });
      finalDoc = await fetchAdhdFullDocument(originUrl, pass2SessionId, {
        fetchImpl,
        timeoutMs: safeTimeout,
        dataDir: resolvedAdhdDir,
      });
      finalSource = `apex:${pass2SessionId}`;
    }

    const extracted = extractTopologyFromText(finalDoc, { source: finalSource });
    if (!extracted.ok) {
      const errMsg = extracted.errors[0] || extracted.collisions[0]?.message || "Extracted Apex topology failed validation.";
      const failedRow = persist({ status: "failed", topology: null, error: errMsg });
      return {
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        tournament: failedRow,
        topology: null,
        planPayload: null,
        errors: extracted.errors,
        collisions: extracted.collisions,
        missingKeys: extracted.missingKeys,
      };
    }

    const completedRow = persist({
      status: "completed",
      topology: extracted.topology,
      error: null,
    });
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: true,
      tournament: completedRow,
      topology: extracted.topology,
      planPayload: extracted.planPayload,
      errors: [],
      collisions: [],
      missingKeys: [],
    };
  } catch (err) {
    persist({ status: "failed", error: String(err?.message || err) });
    throw err;
  }
}

export function getPodTournamentStatus(store, tournamentId) {
  const row = store.getPodTournament(tournamentId);
  if (!row) throw httpError(404, `Unknown pod tournament "${tournamentId}".`);
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: row.status !== "failed",
    tournament: row,
  };
}
