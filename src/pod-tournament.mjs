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
export const TOURNAMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const MAX_REQUEST_ID_CONFLICT_RETRIES = 4;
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
    pass2_meta_json TEXT,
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

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

/** Validate a tournamentId strictly so Pass 2 seed paths can never escape store.dataDir/tournaments. */
export function assertValidTournamentId(rawId) {
  if (typeof rawId !== "string" || !TOURNAMENT_ID_RE.test(rawId)) {
    throw httpError(
      400,
      `INVALID_TOURNAMENT_ID: tournamentId must match ${TOURNAMENT_ID_RE} (letters, digits, "-", "_"; no path separators or ".."); got ${JSON.stringify(rawId)}.`,
      { code: "INVALID_TOURNAMENT_ID" },
    );
  }
  return rawId;
}

function resolveContainedSeedPath(dataDir, tournamentId) {
  const safeId = assertValidTournamentId(tournamentId);
  const seedDir = path.resolve(dataDir, "tournaments");
  const seedPath = path.resolve(seedDir, `${safeId}-pass2-seed.md`);
  const rel = path.relative(seedDir, seedPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes("/")) {
    throw httpError(400, `INVALID_TOURNAMENT_ID: resolved Pass 2 seed path escapes tournaments directory.`, {
      code: "INVALID_TOURNAMENT_ID",
    });
  }
  return { seedDir, seedPath };
}

function isTerminalFailureStatus(status) {
  const norm = String(status || "").trim().toLowerCase();
  return FAILED_STATES.has(norm) || norm === "error";
}

function buildPhaseRequestId(tournamentId, phaseKey, attempt = 1) {
  const n = Math.max(1, Math.trunc(Number(attempt) || 1));
  return n === 1 ? `${tournamentId}:${phaseKey}` : `${tournamentId}:${phaseKey}:attempt-${n}`;
}

function pushUniqueSessionId(list, sessionId) {
  const out = Array.isArray(list) ? [...list] : [];
  if (sessionId && !out.includes(sessionId)) out.push(sessionId);
  return out;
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
      throw httpError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        `ADHD ${method} ${pathname} failed (${res.status}): ${text.slice(0, 300)}`,
        { adhdStatus: res.status, adhdBody: json, adhdText: text },
      );
    }
    return { status: res.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function extractAdhdErrorText(err) {
  return [
    err?.adhdBody?.code,
    err?.adhdBody?.error,
    err?.adhdBody?.message,
    err?.adhdBody?.detail,
    err?.adhdText,
    err?.message,
  ]
    .filter((p) => typeof p === "string" && p.trim())
    .join(" | ");
}

/** Recognize ADHD reused/conflicting requestId responses across both HTTP 409 and hardened HTTP 400. */
export function isAdhdRequestIdConflictError(err) {
  if (!err) return false;
  if (err.status === 409 || err.adhdStatus === 409) return true;
  if (err.status !== 400 && err.adhdStatus !== 400) return false;
  const code = String(err?.adhdBody?.code || err?.code || "").trim();
  if (
    /request[\s_-]?id.*(conflict|reus(?:e|ed|ing)|duplicate|mismatch|exists|in[\s_-]?use)|idempotency.*(conflict|mismatch)/i.test(
      code,
    )
  ) {
    return true;
  }
  const text = extractAdhdErrorText(err);
  return (
    /\brequest[\s_-]?id\b[^.\n]{0,140}\b(conflict|duplicate|already\s+(?:exists|used|in\s+use|bound|registered|assigned)|reus(?:e|ed|ing)|in\s+use|mismatch|different|belongs\s+to|another\s+(?:workspace|session|run|request|payload))\b/i.test(
      text,
    ) ||
    /\b(conflict|duplicate|reus(?:e|ed|ing)|already\s+(?:exists|used|in\s+use))\b[^.\n]{0,80}\brequest[\s_-]?id\b/i.test(
      text,
    ) ||
    /\bidempotency\b[^.\n]{0,80}\b(conflict|mismatch|different|already\s+(?:used|exists))\b/i.test(text)
  );
}

/** Recognize ADHD missing/unknown workspace or session errors across both HTTP 404 and hardened HTTP 400. */
export function isAdhdMissingWorkspaceError(err) {
  if (!err) return false;
  if (err.status === 404 || err.adhdStatus === 404) return true;
  if (err.status !== 400 && err.adhdStatus !== 400) return false;
  const code = String(err?.adhdBody?.code || err?.code || "").trim();
  if (/^(?:workspace|session|run)_not_found$|^unknown_(?:workspace|session|run)$|^not_found$/i.test(code)) {
    return true;
  }
  const text = extractAdhdErrorText(err);
  return (
    /\b(?:unknown|nonexistent|no\s+such|cannot\s+find|could\s+not\s+find)\s+(?:adhd\s+)?(?:workspace|session|run|session\s*id)\b/i.test(
      text,
    ) ||
    /\bmissing\s+(?:adhd\s+)?(?:workspace|session|run)\b/i.test(text) ||
    /\b(?:workspace|session|run|session\s*id)\b[^.\n]{0,140}\b(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|is\s+missing|unknown|deleted|removed)\b/i.test(
      text,
    ) ||
    /\bno\s+(?:workspace|session|run)\b[^.\n]{0,80}\b(?:found|exists|for|with|matching)\b/i.test(text)
  );
}

function buildAdhdStartBody({ requestId, goal, goalFile, context, contextFile, configuration }) {
  const normReqId = String(requestId || "").trim();
  const normGoal = String(goal || "").trim();
  if (!normReqId) throw httpError(400, "ADHD runtime start requires a deterministic requestId.");
  if (goalFile !== undefined && goalFile !== null && String(goalFile).trim() !== "") {
    throw httpError(400, "ADHD HTTP /api/runtime/start forbids goalFile paths; pass inline goal instead.");
  }
  if (!normGoal) throw httpError(400, "ADHD runtime start requires a non-empty goal.");
  const hasContext = context !== undefined && context !== null;
  const hasContextFile = contextFile !== undefined && contextFile !== null && String(contextFile).trim() !== "";
  if (hasContextFile) {
    throw httpError(400, "ADHD HTTP /api/runtime/start forbids contextFile paths; pass inline context instead.");
  }
  if (hasContext && Buffer.byteLength(String(context), "utf8") > SEED_CONTEXT_MAX_BYTES) {
    throw httpError(400, `ADHD runtime start inline context exceeds ${SEED_CONTEXT_MAX_BYTES} bytes.`);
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
  const initialState = String(json?.run?.state || json?.state || "").trim().toLowerCase() || null;
  return { sessionId, initialState };
}

async function startAdhdSessionWithRetry(
  originUrl,
  { tournamentId, phaseKey, startAttempt = 1, goal, context, contextFile, configuration, onAttempt },
  { fetchImpl, timeoutMs },
) {
  let attempt = Math.max(1, Math.trunc(Number(startAttempt) || 1));
  for (let tries = 0; tries <= MAX_REQUEST_ID_CONFLICT_RETRIES; tries += 1) {
    const requestId = buildPhaseRequestId(tournamentId, phaseKey, attempt);
    if (typeof onAttempt === "function") onAttempt({ attempt, requestId });
    try {
      const started = await startAdhdSession(
        originUrl,
        { requestId, goal, context, contextFile, configuration },
        { fetchImpl, timeoutMs },
      );
      return { ...started, attempt, requestId };
    } catch (err) {
      const isConflict = isAdhdRequestIdConflictError(err);
      if (isConflict && tries < MAX_REQUEST_ID_CONFLICT_RETRIES) {
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
  throw httpError(409, `ADHD requestId conflict persisted for "${tournamentId}:${phaseKey}" after retries.`);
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
          { adhdTerminalFailed: true, adhdState: state, adhdSessionId: sessionId },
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

  let validatedTournamentId = null;
  if (tournamentId !== null && tournamentId !== undefined) {
    validatedTournamentId = assertValidTournamentId(tournamentId);
  }

  const existing = validatedTournamentId ? store.getPodTournament(validatedTournamentId) : null;
  const isResume = Boolean(existing);
  const id = assertValidTournamentId(existing?.id || validatedTournamentId || `pod-run-${randomUUID().slice(0, 12)}`);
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
    ? {
        ...existing,
        pass2Meta: existing.pass2Meta && typeof existing.pass2Meta === "object" ? { ...existing.pass2Meta } : null,
      }
    : {
        id,
        goal: plan.goal,
        mode: plan.mode,
        status: "running_pass1",
        adhdOrigin: originUrl.origin,
        plan,
        pass1Sessions: [],
        pass2SessionId: null,
        pass2Meta: null,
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

  const serializePass1 = (map) =>
    [...map.values()].map(({ _freshThisRun, _reusedPreexisting, ...clean }) => clean);

  const launchPass1Pod = async (pod, pass1ByPodId, { startAttempt, priorRec = null } = {}) => {
    const podGoal = pod.goal || `${plan.goal} [Pod ${pod.podId}: ${pod.focus}]`;
    const podContext =
      pod.seedContext ||
      [String(plan.contextSummary ?? contextSummary ?? "").trim(), pod.roleSummary || `Pod ${pod.podId} Focus Lens: ${pod.focus}`]
        .filter(Boolean)
        .join("\n\n");
    const priorFailed = pushUniqueSessionId(
      priorRec?.failedSessionIds,
      priorRec?.sessionId && isTerminalFailureStatus(priorRec?.status) ? priorRec.sessionId : null,
    );
    const rec = {
      podId: pod.podId,
      focus: pod.focus,
      sessionId: null,
      requestId: buildPhaseRequestId(id, pod.podId, startAttempt),
      attempt: startAttempt,
      status: "launching",
      ...(priorFailed.length ? { failedSessionIds: priorFailed } : {}),
      _freshThisRun: true,
      _reusedPreexisting: false,
    };
    pass1ByPodId.set(pod.podId, rec);
    persist({ pass1Sessions: serializePass1(pass1ByPodId), status: "running_pass1" });

    const started = await startAdhdSessionWithRetry(
      originUrl,
      {
        tournamentId: id,
        phaseKey: pod.podId,
        startAttempt,
        goal: podGoal,
        context: podContext,
        configuration: pod.configuration,
        onAttempt: ({ attempt, requestId }) => {
          rec.attempt = attempt;
          rec.requestId = requestId;
          rec.status = "launching";
          persist({ pass1Sessions: serializePass1(pass1ByPodId), status: "running_pass1" });
        },
      },
      { fetchImpl, timeoutMs: safeTimeout },
    );

    rec.sessionId = started.sessionId;
    rec.attempt = started.attempt;
    rec.requestId = started.requestId;
    rec.status = "running";
    delete rec.error;
    // If mid-launch recovery got back an idempotent session that already ended in a failed state, mark recoverable once.
    if (priorRec?.status === "launching" && started.attempt === startAttempt) {
      rec._reusedPreexisting = true;
    }
    persist({ pass1Sessions: serializePass1(pass1ByPodId), status: "running_pass1" });
    return rec;
  };

  try {
    // Pass 1: launch unstarted, mid-launch-crashed, or previously failed pods; reuse healthy sessions on restart.
    const pass1ByPodId = new Map(
      (state.pass1Sessions || []).map((s) => [
        s.podId,
        {
          ...s,
          attempt: Math.max(1, Math.trunc(Number(s.attempt) || 1)),
          _freshThisRun: false,
          _reusedPreexisting: Boolean(s.sessionId && !isTerminalFailureStatus(s.status)),
        },
      ]),
    );
    for (const pod of plan.pass1Pods) {
      const existingRec = pass1ByPodId.get(pod.podId);
      if (!existingRec) {
        await launchPass1Pod(pod, pass1ByPodId, { startAttempt: 1 });
      } else if (isTerminalFailureStatus(existingRec.status)) {
        const nextAttempt = (existingRec.attempt || 1) + 1;
        await launchPass1Pod(pod, pass1ByPodId, { startAttempt: nextAttempt, priorRec: existingRec });
      } else if (!existingRec.sessionId || existingRec.status === "launching") {
        // Mid-launch crash recovery: retry idempotently at same attempt; 409 Conflict auto-bumps to a fresh requestId.
        const resumeAttempt = Math.max(1, existingRec.attempt || 1);
        await launchPass1Pod(pod, pass1ByPodId, { startAttempt: resumeAttempt, priorRec: existingRec });
      }
    }

    // Poll Pass 1 sessions to completion and fetch full documents.
    // On resume, if a pre-existing running session died in ADHD while Overdrive was offline, relaunch ONCE with a fresh requestId.
    const pass1Docs = [];
    for (const pod of plan.pass1Pods) {
      let rec = pass1ByPodId.get(pod.podId);
      let markdown = "";
      for (let recovery = 0; recovery <= 1; recovery += 1) {
        try {
          await pollAdhdSessionUntilDone(originUrl, rec.sessionId, {
            fetchImpl,
            pollIntervalMs: safePoll,
            timeoutMs: safeTimeout,
          });
          markdown = await fetchAdhdFullDocument(originUrl, rec.sessionId, {
            fetchImpl,
            timeoutMs: safeTimeout,
            dataDir: resolvedAdhdDir,
          });
          break;
        } catch (err) {
          const isDead =
            Boolean(err?.adhdTerminalFailed) || (rec._reusedPreexisting && isAdhdMissingWorkspaceError(err));
          if (isDead) {
            rec.status = err?.adhdState || "failed";
            rec.error = String(err?.message || err);
            rec.failedSessionIds = pushUniqueSessionId(rec.failedSessionIds, rec.sessionId);
            persist({ pass1Sessions: serializePass1(pass1ByPodId) });
            if (isResume && rec._reusedPreexisting && recovery === 0) {
              const nextAttempt = (rec.attempt || 1) + 1;
              rec = await launchPass1Pod(pod, pass1ByPodId, { startAttempt: nextAttempt, priorRec: rec });
              rec._reusedPreexisting = false;
              continue;
            }
          }
          throw err;
        }
      }
      rec.status = "completed";
      rec.bytes = Buffer.byteLength(markdown, "utf8");
      delete rec.error;
      pass1Docs.push({ podId: pod.podId, sessionId: rec.sessionId, focus: pod.focus, markdown });
      persist({ pass1Sessions: serializePass1(pass1ByPodId) });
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
      const targetSeedLimit = Math.max(
        4096,
        Math.min(SEED_CONTEXT_MAX_BYTES, Math.trunc(Number(maxSeedBytes) || DEFAULT_SEED_TARGET_BYTES)),
      );
      const guidanceBytes = apexGuidanceBlock ? Buffer.byteLength(`${apexGuidanceBlock}\n\n`, "utf8") : 0;
      const effectiveMaxBytes = Math.max(4096, targetSeedLimit - guidanceBytes);
      const compacted = compactPass1Outputs(pass1Docs, { goal: plan.goal, maxBytes: effectiveMaxBytes });
      let seedMarkdown = apexGuidanceBlock ? `${apexGuidanceBlock}\n\n${compacted.markdown}` : compacted.markdown;
      if (Buffer.byteLength(seedMarkdown, "utf8") > SEED_CONTEXT_MAX_BYTES) {
        seedMarkdown = sliceUtf8End(seedMarkdown, SEED_CONTEXT_MAX_BYTES);
      }
      const { seedDir, seedPath } = resolveContainedSeedPath(store.dataDir, id);
      mkdirSync(seedDir, { recursive: true });
      writeFileSync(seedPath, seedMarkdown, "utf8");
      const seedBytes = Buffer.byteLength(seedMarkdown, "utf8");

      const divergencePayload = {
        ...compacted.divergenceSummary,
        seedBytes,
        compacted: compacted.compacted,
      };
      const pass2Meta = {
        attempt: Math.max(0, Math.trunc(Number(state.pass2Meta?.attempt) || (state.pass2SessionId ? 1 : 0))),
        status: state.pass2Meta?.status || (state.pass2SessionId ? "running" : "pending"),
        requestId: state.pass2Meta?.requestId || (state.pass2SessionId ? buildPhaseRequestId(id, "apex", 1) : null),
        failedSessionIds: Array.isArray(state.pass2Meta?.failedSessionIds) ? [...state.pass2Meta.failedSessionIds] : [],
      };

      const launchPass2 = async (startAttempt) => {
        pass2Meta.attempt = startAttempt;
        pass2Meta.requestId = buildPhaseRequestId(id, "apex", startAttempt);
        pass2Meta.status = "launching";
        delete pass2Meta.error;
        persist({
          status: "running_pass2",
          pass2SessionId: null,
          pass2Meta: { ...pass2Meta },
          mergedSeedPath: seedPath,
          divergenceSummary: divergencePayload,
        });

        const started = await startAdhdSessionWithRetry(
          originUrl,
          {
            tournamentId: id,
            phaseKey: "apex",
            startAttempt,
            goal: plan.pass2Apex.goal || `${plan.goal} [Pass 2 Apex Synthesis]`,
            context: seedMarkdown,
            configuration: plan.pass2Apex.configuration,
            onAttempt: ({ attempt, requestId }) => {
              pass2Meta.attempt = attempt;
              pass2Meta.requestId = requestId;
              pass2Meta.status = "launching";
              persist({
                status: "running_pass2",
                pass2SessionId: null,
                pass2Meta: { ...pass2Meta },
                mergedSeedPath: seedPath,
                divergenceSummary: divergencePayload,
              });
            },
          },
          { fetchImpl, timeoutMs: safeTimeout },
        );

        pass2Meta.attempt = started.attempt;
        pass2Meta.requestId = started.requestId;
        pass2Meta.status = "running";
        persist({
          status: "running_pass2",
          pass2SessionId: started.sessionId,
          pass2Meta: { ...pass2Meta },
          mergedSeedPath: seedPath,
          divergenceSummary: divergencePayload,
        });
        return started;
      };

      let pass2SessionId = state.pass2SessionId;
      let pass2ReusedPreexisting = false;
      if (isTerminalFailureStatus(pass2Meta.status)) {
        pass2Meta.failedSessionIds = pushUniqueSessionId(pass2Meta.failedSessionIds, pass2SessionId);
        const started = await launchPass2(Math.max(1, pass2Meta.attempt || 1) + 1);
        pass2SessionId = started.sessionId;
      } else if (!pass2SessionId || pass2Meta.status === "launching") {
        const wasLaunching = pass2Meta.status === "launching";
        const resumeAttempt = Math.max(1, pass2Meta.attempt || 1);
        const started = await launchPass2(resumeAttempt);
        pass2SessionId = started.sessionId;
        if (wasLaunching && started.attempt === resumeAttempt) {
          pass2ReusedPreexisting = true;
        }
      } else {
        pass2ReusedPreexisting = true;
        persist({
          status: "running_pass2",
          pass2SessionId,
          pass2Meta: { ...pass2Meta },
          mergedSeedPath: seedPath,
          divergenceSummary: divergencePayload,
        });
      }

      for (let recovery = 0; recovery <= 1; recovery += 1) {
        try {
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
          break;
        } catch (err) {
          const isDead =
            Boolean(err?.adhdTerminalFailed) || (pass2ReusedPreexisting && isAdhdMissingWorkspaceError(err));
          if (isDead) {
            pass2Meta.status = err?.adhdState || "failed";
            pass2Meta.error = String(err?.message || err);
            pass2Meta.failedSessionIds = pushUniqueSessionId(pass2Meta.failedSessionIds, pass2SessionId);
            persist({ pass2SessionId, pass2Meta: { ...pass2Meta } });
            if (isResume && pass2ReusedPreexisting && recovery === 0) {
              const started = await launchPass2(Math.max(1, pass2Meta.attempt || 1) + 1);
              pass2SessionId = started.sessionId;
              pass2ReusedPreexisting = false;
              continue;
            }
          }
          throw err;
        }
      }

      pass2Meta.status = "completed";
      delete pass2Meta.error;
      persist({ pass2SessionId, pass2Meta: { ...pass2Meta } });
      finalSource = `apex:${pass2SessionId}`;
    }

    const extracted = extractTopologyFromText(finalDoc, {
      source: finalSource,
      privateHoldoutId: `pod-extract-tournament-${id}`,
      persistHoldouts: true,
    });
    if (!extracted.ok) {
      const errMsg = extracted.errors[0] || extracted.collisions[0]?.message || "Extracted Apex topology failed validation.";
      const failedRow = persist({ status: "failed", topology: null, error: errMsg });
      return {
        schemaVersion: SCHEMA_VERSION,
        ok: false,
        tournament: failedRow,
        topology: null,
        planPayload: null,
        hasPrivateHoldouts: false,
        privateHoldoutRef: null,
        privateHoldoutKeys: [],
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
      hasPrivateHoldouts: Boolean(extracted.hasPrivateHoldouts),
      privateHoldoutRef: extracted.privateHoldoutRef || null,
      privateHoldoutKeys: extracted.privateHoldoutKeys || [],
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
