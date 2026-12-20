import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  isSupportedAdhdBackend,
  planPodTournament,
  readAdhdSessionDetail,
  sanitizeAdhdConfiguration,
} from "../src/adhd-bridge.mjs";
import { createToolHandler } from "../src/mcp.mjs";
import { validateTopology } from "../src/partition.mjs";
import { defaultTestScratchBase } from "../src/paths.mjs";
import {
  assertValidTournamentId,
  compactPass1Outputs,
  FAILED_STATES,
  getPodTournamentStatus,
  isAdhdMissingWorkspaceError,
  isAdhdRequestIdConflictError,
  runPodTournament,
  SEED_CONTEXT_MAX_BYTES,
  TERMINAL_STATES,
} from "../src/pod-tournament.mjs";
import { loadPrivateHoldout } from "../src/ratchet.mjs";
import { startStudioServer } from "../src/server.mjs";
import { OverdriveStore } from "../src/store.mjs";
import { extractTopologyFromAdhdSession, extractTopologyFromText } from "../src/topology-extractor.mjs";
import { validateRatchetSpec } from "../src/ui-contracts.mjs";

const TEST_SCRATCH_BASE = defaultTestScratchBase();
mkdirSync(TEST_SCRATCH_BASE, { recursive: true });

const cleanupFns = [];
afterEach(async () => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop();
    try {
      await fn();
    } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(TEST_SCRATCH_BASE, `${prefix}-`));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const VALID_APEX_TOPOLOGY = {
  sharedContracts: [{ path: "src/contracts.mjs", description: "Frozen public API" }],
  lanes: [
    {
      id: "core-lane",
      title: "Core engine",
      complexity: "hard",
      ownedGlobs: ["src/core/**"],
      verifyCmd: "node --test test/core.test.mjs",
      offload: "auto",
      ratchet: {
        metrics: [{ name: "parity", baseline: 90, target: 95, op: ">=", maxRegression: 0 }],
        holdoutCmd: "node secret_holdout_check.mjs",
        holdoutEnv: { SECRET_KEY: "super-secret" },
      },
    },
    {
      id: "ui-lane",
      title: "UI layer",
      complexity: "standard",
      ownedGlobs: ["ui/**"],
      verifyCmd: "node --test test/ui.test.mjs",
      offload: "local",
    },
  ],
  ownedRegions: [
    {
      laneId: "core-lane",
      path: "bin/monolith.mjs",
      startAnchor: "// BEGIN_CORE",
      endAnchor: "// END_CORE",
    },
  ],
  gates: [{ id: "g-all", title: "Full suite", cmd: "node --test", offload: "local" }],
  ratchet: {
    metrics: [{ name: "score", baseline: 95, target: 100, op: ">=", maxRegression: 0 }],
    holdoutCmd: "node private_gate_holdout.mjs",
  },
};

function createMockAdhdFixture(dir, sessionId, researchMarkdown, revisionMarkdown = "") {
  const dbPath = path.join(dir, "studio.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, request_id TEXT, goal TEXT, created_at TEXT);
    CREATE TABLE runs (session_id TEXT, state TEXT, config TEXT, detail TEXT);
    CREATE TABLE exports (session_id TEXT, source_head INT, revision_head INT, path TEXT, updated_at TEXT);
    CREATE TABLE sources (id TEXT PRIMARY KEY, session_id TEXT, content TEXT);
    CREATE TABLE revisions (session_id TEXT, sequence INT, through_source INT, markdown TEXT, feedback TEXT);
    CREATE TABLE evidence (id TEXT PRIMARY KEY, session_id TEXT, body TEXT);
  `);
  const docDir = path.join(dir, sessionId);
  mkdirSync(docDir, { recursive: true });
  const docPath = path.join(docDir, "research.md");
  writeFileSync(docPath, researchMarkdown, "utf8");
  db.prepare("INSERT INTO workspaces VALUES(?,?,?,?)").run(sessionId, "req-1", "Design zero-collision swarm", "2026-12-17T20:00:00Z");
  db.prepare("INSERT INTO runs VALUES(?,?,?,?)").run(sessionId, "completed", "{}", "ok");
  db.prepare("INSERT INTO exports VALUES(?,?,?,?,?)").run(sessionId, 2, 1, docPath, "2026-12-17T20:05:00Z");
  db.prepare("INSERT INTO revisions VALUES(?,?,?,?,?)").run(sessionId, 1, 2, revisionMarkdown || "# Rev 1", JSON.stringify({ questions: [] }));
  db.close();
  return { dbPath, docPath };
}

const ALLOWED_START_KEYS = new Set(["requestId", "goal", "context", "configuration"]);
const ALLOWED_SELECTION_KEYS = new Set(["backend", "modelId", "speedId", "reasoning"]);

function validateStrictAdhdStartPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Body must be a JSON object.";
  }
  for (const key of Object.keys(body)) {
    if (key === "contextFile" || key === "goalFile") {
      return `${key} is rejected over HTTP; pass inline context/goal instead.`;
    }
    if (!ALLOWED_START_KEYS.has(key)) {
      return `Unexpected non-schema key "${key}" on POST /api/runtime/start.`;
    }
  }
  if (typeof body.requestId !== "string" || !body.requestId.trim()) {
    return "requestId is required.";
  }
  if (typeof body.goal !== "string" || !body.goal.trim()) {
    return "goal is required.";
  }
  if (body.context !== undefined && body.context !== null && typeof body.context !== "string") {
    return "context must be a string.";
  }
  const cfg = body.configuration;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    return "configuration is required.";
  }
  if (!Array.isArray(cfg.thinkers) || cfg.thinkers.length < 1 || cfg.thinkers.length > 4) {
    return `Choose 1-4 thinkers; got ${Array.isArray(cfg.thinkers) ? cfg.thinkers.length : 0}.`;
  }
  if (cfg.maxConcurrentThinkers !== undefined && cfg.maxConcurrentThinkers > 4) {
    return `maxConcurrentThinkers must be <= 4; got ${cfg.maxConcurrentThinkers}.`;
  }
  for (const [idx, t] of cfg.thinkers.entries()) {
    if (!t || typeof t !== "object" || Array.isArray(t)) return `thinkers[${idx}] must be an object.`;
    for (const k of Object.keys(t)) {
      if (!ALLOWED_SELECTION_KEYS.has(k)) {
        return `Unexpected non-schema key "${k}" on thinkers[${idx}].`;
      }
    }
    if (!isSupportedAdhdBackend(t.backend)) {
      return `Unknown ADHD backend "${String(t.backend)}" on thinkers[${idx}].`;
    }
  }
  if (cfg.tracker !== undefined) {
    if (!cfg.tracker || typeof cfg.tracker !== "object" || Array.isArray(cfg.tracker)) {
      return "tracker must be an object.";
    }
    for (const k of Object.keys(cfg.tracker)) {
      if (!ALLOWED_SELECTION_KEYS.has(k)) {
        return `Unexpected non-schema key "${k}" on tracker.`;
      }
    }
    if (!isSupportedAdhdBackend(cfg.tracker.backend)) {
      return `Unknown ADHD backend "${String(cfg.tracker.backend)}" on tracker.`;
    }
  }
  return null;
}

/**
 * Strict loopback HTTP server enforcing ADHD's exact runtime wire contract:
 * - POST /api/runtime/start (validates seed exclusivity, absolute contextFile, 1-4 thinkers, supported backends, no extra keys, deterministic requestId)
 * - POST /api/tools (ONLY session_status; rejects goal_loop_start & unknown tools with 404)
 * - POST /api/runtime/document ({ sessionId }; rejects GET /api/runtime/document with 404)
 * - Emits realistic state transitions (ready -> running -> limited/completed or configured failure state) under json.run.state.
 */
async function startStrictAdhdContractServer({
  apexDocument,
  failInvalidTopology = false,
  stateSequence = ["ready", "running", "limited"],
} = {}) {
  let seq = 0;
  const startedPayloads = [];
  const sessions = new Map();
  const byRequestId = new Map();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) {
      return send(403, { error: "Cross-origin request rejected." });
    }

    if (req.method === "GET" && url.pathname === "/api/runtime/document") {
      return send(404, { error: "GET /api/runtime/document is not supported; use POST /api/runtime/document." });
    }

    if (req.method !== "POST") {
      return send(404, { error: "not found" });
    }

    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(400, { error: "Invalid JSON body." });
    }

    if (url.pathname === "/api/runtime/start") {
      const err = validateStrictAdhdStartPayload(body);
      if (err) return send(400, { error: err });

      if (byRequestId.has(body.requestId)) {
        const existingSid = byRequestId.get(body.requestId);
        return send(200, { ok: true, sessionId: existingSid, run: { sessionId: existingSid, state: "ready" } });
      }

      seq += 1;
      const sid = `adhd-sess-${seq}`;
      byRequestId.set(body.requestId, sid);
      const isApex = body.requestId.endsWith(":apex");
      const seedText = body.contextFile ? readFileSync(body.contextFile, "utf8") : String(body.context || "");
      startedPayloads.push({ sid, requestId: body.requestId, body, seedText });

      const markdown = isApex
        ? apexDocument ||
          (failInvalidTopology
            ? `# Apex Synthesis\n\`\`\`json\n${JSON.stringify({
                sharedContracts: [],
                lanes: [
                  { id: "a", ownedGlobs: ["packages/core"], verifyCmd: "node -v" },
                  { id: "b", ownedGlobs: ["packages/*/src/**"], verifyCmd: "node -v" },
                ],
                ownedRegions: [],
                gates: [],
                ratchet: null,
              })}\n\`\`\``
            : `# Apex Final Synthesis\n\n\`\`\`json\n${JSON.stringify(VALID_APEX_TOPOLOGY, null, 2)}\n\`\`\`\n`)
        : `# Pass 1 ${body.requestId}\n\n## Findings\n${"Exploratory notes.\n".repeat(40)}\n## Final Synthesis\nPod ${seq} recommends disjoint core/ui split.\n`;

      sessions.set(sid, { sid, polls: 0, markdown, states: [...stateSequence] });
      return send(200, { ok: true, sessionId: sid, run: { sessionId: sid, state: "ready" } });
    }

    if (url.pathname === "/api/tools") {
      if (body.name !== "session_status") {
        return send(404, { error: `Unsupported HTTP tool "${String(body.name || "")}".` });
      }
      const sid = body.arguments?.sessionId;
      const s = sessions.get(sid);
      if (!s) return send(404, { error: "unknown session" });
      const idx = Math.min(s.polls, s.states.length - 1);
      const currentState = s.states[idx];
      s.polls += 1;
      return send(200, {
        sessionId: sid,
        state: "ready",
        run: {
          sessionId: sid,
          state: currentState,
          detail: FAILED_STATES.has(currentState) ? `Simulated ${currentState}` : "",
        },
        inputRevision: 1,
      });
    }

    if (url.pathname === "/api/runtime/document") {
      const sid = body?.sessionId;
      const s = sessions.get(sid);
      if (!s) return send(404, { error: "session not found" });
      return send(200, { sessionId: sid, markdown: s.markdown });
    }

    return send(404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  return { origin, startedPayloads, sessions, close };
}

describe("Overdrive Pod-Tournament runner & fail-closed topology extractor (9fc14d53)", () => {
  it("retrieves topology blocks located past byte 10,000 in research.md via readAdhdSessionDetail and extractTopologyFromAdhdSession", () => {
    const adhdDir = makeTempDir("adhd-tail");
    const longPrefix = `# Long Research Session\n\n${"Early discussion line for padding.\n".repeat(400)}`;
    assert.ok(Buffer.byteLength(longPrefix, "utf8") > 12_000);
    const fullDoc = `${longPrefix}\n## Final Apex Topology\n\n\`\`\`json\n${JSON.stringify(VALID_APEX_TOPOLOGY, null, 2)}\n\`\`\`\n`;
    createMockAdhdFixture(adhdDir, "sess-long-1", fullDoc);

    const detail = readAdhdSessionDetail("sess-long-1", { dataDir: adhdDir });
    assert.ok(detail);
    assert.equal(detail.truncated, true);
    assert.ok(detail.markdownBytes > 12_000);
    assert.match(detail.markdownTail, /core-lane/);
    assert.match(detail.markdownExcerpt, /core-lane/);

    const fullDetail = readAdhdSessionDetail("sess-long-1", { dataDir: adhdDir, includeFull: true });
    assert.equal(fullDetail.fullMarkdown, fullDoc);

    const extracted = extractTopologyFromAdhdSession("sess-long-1", { dataDir: adhdDir });
    assert.equal(extracted.ok, true, extracted.errors.join("; "));
    assert.equal(extracted.topology.lanes.length, 2);
    assert.equal(extracted.topology.ownedRegions.length, 1);
    assert.equal(extracted.hasPrivateHoldouts, true);

    // Private holdout fields MUST be stripped from public topology & planPayload
    assert.equal(extracted.topology.ratchet.holdoutCmd, undefined);
    assert.equal(extracted.topology.ratchet.holdoutConfigured, true);
    assert.equal(validateRatchetSpec(extracted.topology.ratchet, { allowHoldout: false }).ok, true);
    const coreLane = extracted.topology.lanes.find((l) => l.id === "core-lane");
    assert.equal(coreLane.ratchet.holdoutCmd, undefined);
    assert.equal(coreLane.ratchet.holdoutEnv, undefined);
    assert.equal(coreLane.ratchet.holdoutConfigured, true);

    const recheck = validateTopology(extracted.planPayload);
    assert.equal(recheck.ok, true);
  });

  it("negative control 1: fails closed on colliding lane globs or missing requiredOutputKeys", () => {
    const missingKeyDoc = `\`\`\`json\n${JSON.stringify({
      sharedContracts: [],
      lanes: [{ id: "a", ownedGlobs: ["src/a/**"], verifyCmd: "node -v" }],
      gates: [],
    })}\n\`\`\``;
    const missRes = extractTopologyFromText(missingKeyDoc);
    assert.equal(missRes.ok, false);
    assert.ok(missRes.missingKeys.includes("ownedRegions"));
    assert.ok(missRes.missingKeys.includes("ratchet"));

    const collidingDoc = `\`\`\`json\n${JSON.stringify({
      sharedContracts: [],
      lanes: [
        { id: "pkg-core", ownedGlobs: ["packages/core"], verifyCmd: "node -v" },
        { id: "pkg-src", ownedGlobs: ["packages/*/src/**"], verifyCmd: "node -v" },
      ],
      ownedRegions: [],
      gates: [],
      ratchet: null,
    })}\n\`\`\``;
    const colRes = extractTopologyFromText(collidingDoc);
    assert.equal(colRes.ok, false);
    assert.ok(colRes.collisions.some((c) => c.kind === "lane_lane_overlap"));
  });

  it("negative control 2: rejects non-loopback adhdOrigin BEFORE sending any network request", async () => {
    const store = new OverdriveStore(makeTempDir("pod-nonloop"));
    cleanupFns.push(() => store.close());

    let fetchCalled = false;
    await assert.rejects(
      () =>
        runPodTournament(store, {
          adhdOrigin: "http://example.com",
          goal: "Should fail before network",
          totalThinkers: 8,
          fetchImpl: async () => {
            fetchCalled = true;
            throw new Error("should never be called");
          },
        }),
      /loopback/i,
    );
    assert.equal(fetchCalled, false);
  });

  it("negative control 3: deterministically compacts >500,000-byte Pass 1 outputs strictly under SEED_LIMITS.context while preserving synthesis tails", () => {
    const bigPods = [1, 2, 3].map((i) => ({
      podId: `pod-${i}`,
      sessionId: `sess-${i}`,
      focus: `lens-${i}`,
      markdown: `# Pod ${i} Heading\n\n${`Verbose exploration chunk ${i} `.repeat(9_000)}\n\n## Final Synthesis Tail ${i}\nUNIQUE_TAIL_TOKEN_POD_${i}\n`,
    }));
    const rawTotal = bigPods.reduce((acc, p) => acc + Buffer.byteLength(p.markdown, "utf8"), 0);
    assert.ok(rawTotal > SEED_CONTEXT_MAX_BYTES, `expected raw > ${SEED_CONTEXT_MAX_BYTES}, got ${rawTotal}`);

    const compacted = compactPass1Outputs(bigPods, { goal: "Stress compaction" });
    assert.equal(compacted.compacted, true);
    assert.ok(compacted.byteLength <= SEED_CONTEXT_MAX_BYTES, `compacted ${compacted.byteLength} exceeded ${SEED_CONTEXT_MAX_BYTES}`);
    for (const i of [1, 2, 3]) {
      assert.ok(compacted.markdown.includes(`UNIQUE_TAIL_TOKEN_POD_${i}`), `missing preserved tail for pod-${i}`);
    }
    assert.equal(compacted.divergenceSummary.podCount, 3);
  });

  it("executes end-to-end two-pass loopback HTTP tournament against strict ADHD wire contract, handles ready->running->limited, supports crash resume, and wires Studio HTTP + MCP routes", async () => {
    const strictAdhd = await startStrictAdhdContractServer({ stateSequence: ["ready", "running", "limited"] });
    cleanupFns.push(() => strictAdhd.close());

    const dataDir = makeTempDir("pod-e2e");
    const store = new OverdriveStore(dataDir);
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });

    // End-to-end two-pass run via HTTP POST /api/adhd/pod-run
    const runRes = await fetch(`${srv.origin}/api/adhd/pod-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token },
      body: JSON.stringify({
        adhdOrigin: strictAdhd.origin,
        goal: "Automated Wave 2 Pod Tournament",
        totalThinkers: 8,
        pollIntervalMs: 10,
      }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.ok, true);
    assert.equal(runJson.tournament.mode, "two-pass-tournament");
    assert.equal(runJson.tournament.status, "completed");
    assert.equal(runJson.tournament.pass1Sessions.length, 2);
    assert.ok(runJson.tournament.pass2SessionId);
    assert.ok(runJson.tournament.mergedSeedPath);
    assert.equal(path.isAbsolute(runJson.tournament.mergedSeedPath), true);
    assert.ok(Buffer.byteLength(readFileSync(runJson.tournament.mergedSeedPath, "utf8"), "utf8") <= SEED_CONTEXT_MAX_BYTES);
    assert.equal(validateTopology(runJson.planPayload).ok, true);

    // Verify every session polled through ready -> running -> limited (3 polls each; never exited early on ready!)
    for (const s of strictAdhd.sessions.values()) {
      assert.equal(s.polls, 3, `session ${s.sid} must poll past ready & running until limited`);
    }
    // Verify deterministic requestIds, exclusive context/contextFile, embedded role guidance, and schema-pure configs
    assert.equal(strictAdhd.startedPayloads.length, 3);
    assert.equal(strictAdhd.startedPayloads[0].requestId, `${runJson.tournament.id}:pod-1`);
    assert.equal(strictAdhd.startedPayloads[1].requestId, `${runJson.tournament.id}:pod-2`);
    assert.equal(strictAdhd.startedPayloads[2].requestId, `${runJson.tournament.id}:apex`);
    assert.equal(typeof strictAdhd.startedPayloads[2].body.context, "string", "Pass 2 must send inline context over HTTP");
    assert.equal(strictAdhd.startedPayloads[2].body.contextFile, undefined, "Pass 2 must NEVER send contextFile over HTTP");
    assert.equal(existsSync(runJson.tournament.mergedSeedPath), true, "Pass 2 still persists local mergedSeedPath audit file");
    assert.match(strictAdhd.startedPayloads[0].seedText, /Focus Lens:/);
    assert.match(strictAdhd.startedPayloads[2].seedText, /Pass 2 Apex Judge Role Guidance/);

    // GET /api/adhd/pod-runs/:id returns persisted SQLite state
    const stRes = await fetch(`${srv.origin}/api/adhd/pod-runs/${encodeURIComponent(runJson.tournament.id)}`, {
      headers: { "X-Overdrive-Token": srv.token },
    });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.tournament.id, runJson.tournament.id);
    assert.equal(stJson.tournament.status, "completed");

    // Crash-resume test: resuming an existing tournamentId reuses stored Pass 1 & Pass 2 sessionIds instead of re-launching pods
    const startsBeforeResume = strictAdhd.startedPayloads.length;
    const resumed = await runPodTournament(store, {
      tournamentId: runJson.tournament.id,
      adhdOrigin: strictAdhd.origin,
      pollIntervalMs: 10,
    });
    assert.equal(resumed.ok, true);
    assert.equal(strictAdhd.startedPayloads.length, startsBeforeResume);

    // MCP tools wiring: overdrive_pod_status + overdrive_pod_extract
    const handler = createToolHandler(store);
    const mcpStatus = await handler("overdrive_pod_status", { tournamentId: runJson.tournament.id });
    assert.equal(mcpStatus.ok, true);
    assert.equal(mcpStatus.tournament.status, "completed");

    const adhdFixtureDir = makeTempDir("pod-mcp-extract");
    createMockAdhdFixture(
      adhdFixtureDir,
      "sess-mcp-1",
      `# Apex\n\`\`\`json\n${JSON.stringify(VALID_APEX_TOPOLOGY)}\n\`\`\``,
    );
    const mcpExtract = await handler("overdrive_pod_extract", { sessionId: "sess-mcp-1", dataDir: adhdFixtureDir });
    assert.equal(mcpExtract.ok, true);
    assert.equal(mcpExtract.topology.lanes.length, 2);

    // Fail-closed tournament when Apex returns colliding topology
    const badAdhd = await startStrictAdhdContractServer({ failInvalidTopology: true, stateSequence: ["completed"] });
    cleanupFns.push(() => badAdhd.close());
    const badRun = await runPodTournament(store, {
      adhdOrigin: badAdhd.origin,
      goal: "Invalid topology test",
      totalThinkers: 8,
      pollIntervalMs: 10,
    });
    assert.equal(badRun.ok, false);
    assert.ok(badRun.collisions.some((c) => c.kind === "lane_lane_overlap"));
    assert.equal(getPodTournamentStatus(store, badRun.tournament.id).tournament.status, "failed");
  });

  it("enforces Wave 2 ADHD contract: single-harness multi-family Apex fallback, 1-4 pod cap, zero antigravity backends, and fail-closed wire/state negative controls (3d9197e4)", async () => {
    // 1. Single-harness hosts MUST still produce >= 2 distinct Apex families and ZERO antigravity backends
    for (const singleFleet of [
      { harnesses: { codex: { installed: true }, claude: { installed: false }, devin: { installed: false }, antigravity: { installed: false } } },
      { harnesses: { claude: { installed: true }, codex: { installed: false }, devin: { installed: false }, antigravity: { installed: false } } },
      { harnesses: { antigravity: { installed: true }, codex: { installed: false }, claude: { installed: false }, devin: { installed: false } } },
      { harnesses: { antigravity: { installed: false }, codex: { installed: false }, claude: { installed: false }, devin: { installed: false } } },
    ]) {
      const plan = planPodTournament({
        goal: "Single-harness multi-family verification",
        totalThinkers: 12,
        podSize: 6,
        activeHarness: "antigravity",
        fleet: singleFleet,
      });
      assert.equal(plan.mode, "two-pass-tournament");
      for (const pod of plan.pass1Pods) {
        assert.ok(pod.thinkerCount >= 1 && pod.thinkerCount <= 4, `pod ${pod.podId} exceeded 4 thinkers: ${pod.thinkerCount}`);
        assert.ok(pod.configuration.maxConcurrentThinkers <= 4);
        assert.equal(isSupportedAdhdBackend(pod.configuration.tracker.backend), true);
        assert.notEqual(pod.configuration.tracker.backend, "antigravity");
        for (const k of Object.keys(pod.configuration.tracker)) {
          assert.ok(ALLOWED_SELECTION_KEYS.has(k), `unexpected tracker key: ${k}`);
        }
        for (const t of pod.configuration.thinkers) {
          assert.equal(isSupportedAdhdBackend(t.backend), true);
          assert.notEqual(t.backend, "antigravity");
          for (const k of Object.keys(t)) {
            assert.ok(ALLOWED_SELECTION_KEYS.has(k), `unexpected thinker key: ${k}`);
          }
        }
      }
      const judgeFamilies = new Set(plan.pass2Apex.configuration.thinkers.map((j) => j.family));
      assert.ok(judgeFamilies.size >= 2, "Apex judges must span >= 2 distinct model families even on single-harness hosts");
      for (const j of plan.pass2Apex.configuration.thinkers) {
        assert.equal(isSupportedAdhdBackend(j.backend), true);
        assert.notEqual(j.backend, "antigravity");
        for (const k of Object.keys(j)) {
          assert.ok(ALLOWED_SELECTION_KEYS.has(k), `unexpected apex judge key: ${k}`);
        }
      }
    }

    // 2. Canonical terminal/failed state alignment
    assert.equal(TERMINAL_STATES.has("ready"), false, "ready must NOT be a terminal state");
    for (const s of ["completed", "limited", "stopped", "restored"]) {
      assert.equal(TERMINAL_STATES.has(s), true);
      assert.equal(FAILED_STATES.has(s), false);
    }
    for (const s of ["failed", "interrupted", "blocked", "recording_failed"]) {
      assert.equal(TERMINAL_STATES.has(s), true);
      assert.equal(FAILED_STATES.has(s), true);
    }

    // 3. Negative controls: >4 thinkers and unknown antigravity backend rejected fail-closed
    assert.throws(
      () =>
        sanitizeAdhdConfiguration({
          thinkers: Array.from({ length: 5 }, () => ({ backend: "codex", modelId: "gpt-6-astra" })),
        }),
      /1-4 thinkers/i,
    );
    assert.throws(
      () =>
        sanitizeAdhdConfiguration({
          thinkers: [{ backend: "antigravity", modelId: "gemini-4-carbon" }],
        }),
      /Unsupported ADHD backend/i,
    );

    // 4. Negative controls against strict ADHD HTTP server: unsupported routes, conflicting context+contextFile, non-absolute contextFile, premature ready timeout, and all failure states
    const strictAdhd = await startStrictAdhdContractServer({ stateSequence: ["ready"] });
    cleanupFns.push(() => strictAdhd.close());

    const getDocRes = await fetch(`${strictAdhd.origin}/api/runtime/document?sessionId=s1`, { method: "GET" });
    assert.equal(getDocRes.status, 404);
    const oldStartRes = await fetch(`${strictAdhd.origin}/api/tools`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "goal_loop_start", arguments: { goal: "legacy" } }),
    });
    assert.equal(oldStartRes.status, 404);
    const bothCtxRes = await fetch(`${strictAdhd.origin}/api/runtime/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "neg:1",
        goal: "conflict",
        context: "inline",
        contextFile: path.resolve(TEST_SCRATCH_BASE, "seed.md"),
        configuration: { thinkers: [{ backend: "codex", modelId: "gpt-6-astra" }] },
      }),
    });
    assert.equal(bothCtxRes.status, 400);
    const fileOnlyRes = await fetch(`${strictAdhd.origin}/api/runtime/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "neg:2",
        goal: "file-rejected",
        contextFile: path.resolve(TEST_SCRATCH_BASE, "seed.md"),
        configuration: { thinkers: [{ backend: "codex", modelId: "gpt-6-astra" }] },
      }),
    });
    assert.equal(fileOnlyRes.status, 400);

    // Premature "ready" state never completes early (times out cleanly rather than treating ready as done)
    const store = new OverdriveStore(makeTempDir("pod-neg-states"));
    cleanupFns.push(() => store.close());
    await assert.rejects(
      () =>
        runPodTournament(store, {
          adhdOrigin: strictAdhd.origin,
          goal: "Stuck ready negative control",
          totalThinkers: 2,
          pollIntervalMs: 15,
          timeoutMs: 1000,
        }),
      /Timed out waiting for ADHD session/i,
    );

    // Every canonical ADHD failure state fails closed immediately
    for (const failState of ["failed", "interrupted", "blocked", "recording_failed"]) {
      const failAdhd = await startStrictAdhdContractServer({ stateSequence: ["ready", "running", failState] });
      cleanupFns.push(() => failAdhd.close());
      await assert.rejects(
        () =>
          runPodTournament(store, {
            adhdOrigin: failAdhd.origin,
            goal: `Fail state ${failState}`,
            totalThinkers: 2,
            pollIntervalMs: 10,
            timeoutMs: 5000,
          }),
        new RegExp(`ended with state "${failState}"`, "i"),
      );
    }
  });
});

describe("Wave 3 P0/P1 Hardening: tournamentId traversal, resume deadlocks & topology extractor (43db6ac1 + 72e39e8f)", () => {
  it("43db6ac1 negative control: rejects path-traversal and invalid tournamentId BEFORE any DB/FS/network side effect", async () => {
    const dataDir = makeTempDir("pod-trav-data");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    for (const badId of [
      "../../outside",
      "../escape",
      "a/b",
      "a\\b",
      "C:\\temp\\pwn",
      "",
      "   ",
      "bad.dot",
      "-leading-dash",
    ]) {
      assert.throws(() => assertValidTournamentId(badId), /INVALID_TOURNAMENT_ID/);
      let fetchCalled = false;
      await assert.rejects(
        () =>
          runPodTournament(store, {
            tournamentId: badId,
            adhdOrigin: "http://127.0.0.1:65432",
            goal: "Should never escape dataDir",
            totalThinkers: 8,
            fetchImpl: async () => {
              fetchCalled = true;
              throw new Error("must not call fetch for invalid tournamentId");
            },
          }),
        (err) => err?.status === 400 && /INVALID_TOURNAMENT_ID/.test(err.message),
      );
      assert.equal(fetchCalled, false);
    }
    assert.equal(store.listPodTournaments().length, 0);
  });

  it("43db6ac1 crash-resume: never re-polls terminally failed Pass 1/Pass 2 sessions and rotates requestId on retry & HTTP 409 conflict", async () => {
    let seq = 0;
    const pollCounts = new Map();
    const requestIdsSeen = [];
    const sessionStates = new Map();
    const sessionDocs = new Map();
    const conflictOnceRequestIds = new Set(["w3-resume-1:pod-1", "w3-resume-1:apex"]);
    const conflictReturned = new Set();

    const server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host}`);
      const send = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (url.pathname === "/api/runtime/start") {
        requestIdsSeen.push(body.requestId);
        // Simulate mid-launch 409 requestId conflict on initial pod-1 & apex requestIds
        if (conflictOnceRequestIds.has(body.requestId) && !conflictReturned.has(body.requestId)) {
          conflictReturned.add(body.requestId);
          return send(409, { error: `requestId "${body.requestId}" conflict with prior mid-launch payload` });
        }
        seq += 1;
        const sid = `sess-w3-${seq}`;
        // Fail pod-2's first attempt AND apex's first non-409 attempt so resume must recover with new requestIds!
        if (body.requestId === "w3-resume-1:pod-2") {
          sessionStates.set(sid, ["running", "failed"]);
        } else if (body.requestId === "w3-resume-1:apex:attempt-2") {
          sessionStates.set(sid, ["running", "interrupted"]);
        } else {
          sessionStates.set(sid, ["running", "completed"]);
        }
        const isApex = body.requestId.includes(":apex");
        sessionDocs.set(
          sid,
          isApex
            ? `# Apex Final\n\`\`\`json\n${JSON.stringify(VALID_APEX_TOPOLOGY)}\n\`\`\`\n`
            : `# Pass 1 ${body.requestId}\nSynthesis done.\n`,
        );
        return send(200, { ok: true, sessionId: sid, run: { sessionId: sid, state: "ready" } });
      }

      if (url.pathname === "/api/tools") {
        const sid = body.arguments?.sessionId;
        const states = sessionStates.get(sid);
        if (!states) return send(404, { error: "unknown session" });
        const count = pollCounts.get(sid) || 0;
        pollCounts.set(sid, count + 1);
        const st = states[Math.min(count, states.length - 1)];
        return send(200, { sessionId: sid, run: { sessionId: sid, state: st, detail: st === "completed" ? "" : `sim ${st}` } });
      }

      if (url.pathname === "/api/runtime/document") {
        const sid = body.sessionId;
        return send(200, { sessionId: sid, markdown: sessionDocs.get(sid) || "" });
      }

      return send(404, { error: "not found" });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    cleanupFns.push(
      () =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        }),
    );

    const dataDir = makeTempDir("pod-w3-resume");
    const privDir = makeTempDir("pod-w3-priv");
    const prevPriv = process.env.OVERDRIVE_PRIVATE_DIR;
    process.env.OVERDRIVE_PRIVATE_DIR = privDir;
    cleanupFns.push(() => {
      if (prevPriv === undefined) delete process.env.OVERDRIVE_PRIVATE_DIR;
      else process.env.OVERDRIVE_PRIVATE_DIR = prevPriv;
    });
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    // Run 1: pod-1 recovers from 409 via attempt-2; pod-2 fails in ADHD -> fails closed and records pod-2 failure
    await assert.rejects(
      () =>
        runPodTournament(store, {
          tournamentId: "w3-resume-1",
          adhdOrigin: origin,
          goal: "Wave 3 resume verification",
          totalThinkers: 8,
          pollIntervalMs: 10,
        }),
      /ended with state "failed"/i,
    );
    const afterRun1 = store.getPodTournament("w3-resume-1");
    const deadPod2Sid = afterRun1.pass1Sessions.find((s) => s.podId === "pod-2").sessionId;
    const deadPod2PollsBeforeResume = pollCounts.get(deadPod2Sid);

    // Run 2 (Resume 1): MUST NOT re-poll deadPod2Sid; launches pod-2:attempt-2, then Pass 2 recovers from 409 -> hits interrupted on attempt-2
    await assert.rejects(
      () =>
        runPodTournament(store, {
          tournamentId: "w3-resume-1",
          adhdOrigin: origin,
          pollIntervalMs: 10,
        }),
      /ended with state "interrupted"/i,
    );
    assert.equal(pollCounts.get(deadPod2Sid), deadPod2PollsBeforeResume, "dead Pass 1 session must NEVER be re-polled on resume");
    assert.ok(requestIdsSeen.includes("w3-resume-1:pod-2:attempt-2"));

    const afterRun2 = store.getPodTournament("w3-resume-1");
    const deadApexSid = afterRun2.pass2SessionId;
    const deadApexPollsBeforeResume = pollCounts.get(deadApexSid);
    assert.equal(afterRun2.pass2Meta.status, "interrupted");

    // Run 3 (Resume 2): MUST NOT re-poll deadApexSid; launches apex:attempt-3 and completes!
    const finalRes = await runPodTournament(store, {
      tournamentId: "w3-resume-1",
      adhdOrigin: origin,
      pollIntervalMs: 10,
    });
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.tournament.status, "completed");
    assert.equal(pollCounts.get(deadApexSid), deadApexPollsBeforeResume, "dead Pass 2 session must NEVER be re-polled on resume");
    assert.ok(requestIdsSeen.includes("w3-resume-1:apex:attempt-3"));
    assert.equal(finalRes.hasPrivateHoldouts, true);
    assert.ok(finalRes.privateHoldoutRef);
    assert.equal(Object.hasOwn(finalRes.planPayload, "ratchet"), false, "planPayload must not emit unsupported top-level ratchet");
    assert.equal(JSON.stringify(finalRes).includes("secret_holdout_check.mjs"), false, "JSON output must never leak private holdoutCmd");

    // Private holdouts were persisted in OVERDRIVE_PRIVATE_DIR under privateHoldoutRef!
    const savedHoldouts = loadPrivateHoldout(finalRes.privateHoldoutRef, null, privDir);
    assert.ok(savedHoldouts?.mission?.holdoutCmd?.includes("private_gate_holdout.mjs"));
    assert.ok(savedHoldouts?.["lane:core-lane"]?.holdoutCmd?.includes("secret_holdout_check.mjs"));
  });

  it("72e39e8f: preserves private holdouts cleanly into planMission, omits unsupported planPayload.ratchet, rejects malformed lane ratchets, and parses tricky Markdown notebooks", async () => {
    const privDir = makeTempDir("topo-w3-priv");
    const dataDir = makeTempDir("topo-w3-data");
    const repoDir = makeTempDir("topo-w3-repo");
    const prevPriv = process.env.OVERDRIVE_PRIVATE_DIR;
    process.env.OVERDRIVE_PRIVATE_DIR = privDir;
    cleanupFns.push(() => {
      if (prevPriv === undefined) delete process.env.OVERDRIVE_PRIVATE_DIR;
      else process.env.OVERDRIVE_PRIVATE_DIR = prevPriv;
    });

    // 1. Tricky Markdown notebook: earlier ```js block + unrelated ```json snippet + prose with unmatched double quote `6" display` + final topology!
    const trickyFencedNotebook = [
      "# Research Notebook",
      'We measured latency on a 6" panel and noted "unclosed quote in prose.',
      "```js",
      'const sample = "{ not json }";',
      "```",
      "Here is an unrelated example snippet:",
      "```json",
      '{"unrelated": true, "note": "ignore me"}',
      "```",
      'Another unmatched "quote before final Apex output:',
      "```json",
      JSON.stringify(VALID_APEX_TOPOLOGY, null, 2),
      "```",
    ].join("\n");

    const extracted = extractTopologyFromText(trickyFencedNotebook, { persistHoldouts: true, privateDir: privDir });
    assert.equal(extracted.ok, true, extracted.errors.join("; "));
    assert.equal(extracted.hasPrivateHoldouts, true);
    assert.deepEqual(extracted.privateHoldoutKeys.sort(), ["lane:core-lane", "mission"]);
    assert.ok(extracted.privateHoldoutRef);
    assert.equal(Object.hasOwn(extracted.planPayload, "ratchet"), false, "planPayload must NOT emit unsupported top-level ratchet");
    assert.equal(JSON.stringify(extracted).includes("secret_holdout_check.mjs"), false);
    assert.equal(JSON.stringify(extracted).includes("super-secret"), false);
    assert.ok(extracted.privateHoldouts?.["lane:core-lane"]?.holdoutCmd?.includes("secret_holdout_check.mjs"));

    // Also test unfenced final topology after an earlier unrelated fenced JSON block AND unmatched double quotes in prose!
    const trickyUnfencedNotebook = [
      "# Unfenced Final Synthesis",
      "```json",
      '{"draft": "unrelated fenced snippet"}',
      "```",
      'Prose with unmatched "double quote and 12" ruler before raw JSON:',
      JSON.stringify(VALID_APEX_TOPOLOGY),
    ].join("\n");
    const extractedUnfenced = extractTopologyFromText(trickyUnfencedNotebook);
    assert.equal(extractedUnfenced.ok, true, extractedUnfenced.errors.join("; "));
    assert.equal(extractedUnfenced.topology.lanes.length, 2);

    // End-to-end: planning a mission from extracted.planPayload via MCP overdrive_plan imports ALL private holdouts!
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const mission = store.createMission({ title: "Apex Planned", goal: "Keep private holdouts", repoRoot: repoDir });
    const handler = createToolHandler(store);
    const planOut = await handler("overdrive_plan", {
      missionId: mission.id,
      ...extracted.planPayload,
    });
    assert.equal(planOut.ok, true, (planOut.errors || []).join("; "));
    const missionHoldouts = loadPrivateHoldout(mission.id, null, privDir);
    assert.ok(missionHoldouts?.mission?.holdoutCmd?.includes("private_gate_holdout.mjs"));
    assert.ok(missionHoldouts?.["lane:core-lane"]?.holdoutCmd?.includes("secret_holdout_check.mjs"));
    assert.equal(missionHoldouts?.["lane:core-lane"]?.holdoutEnv?.SECRET_KEY, "super-secret");

    // 2. Negative controls: malformed lane & gate ratchets (string, number, null, array, bad metrics) MUST fail closed!
    for (const badLaneRatchet of ["not-an-object", 42, null, [], { metrics: [] }]) {
      const doc = JSON.stringify({
        sharedContracts: [],
        lanes: [{ id: "bad-lane", ownedGlobs: ["src/**"], verifyCmd: "node -v", ratchet: badLaneRatchet }],
        ownedRegions: [],
        gates: [],
        ratchet: null,
      });
      const res = extractTopologyFromText(doc);
      assert.equal(res.ok, false, `malformed lane ratchet ${JSON.stringify(badLaneRatchet)} must fail closed`);
      assert.ok(res.errors.some((e) => /ratchet/i.test(e)));
    }

    for (const badGateRatchet of ["bad-gate-ratchet", 123, null, []]) {
      const doc = JSON.stringify({
        sharedContracts: [],
        lanes: [{ id: "ok-lane", ownedGlobs: ["src/**"], verifyCmd: "node -v" }],
        ownedRegions: [],
        gates: [{ id: "g1", cmd: "node -v", ratchet: badGateRatchet }],
        ratchet: null,
      });
      const res = extractTopologyFromText(doc);
      assert.equal(res.ok, false, `malformed gate ratchet ${JSON.stringify(badGateRatchet)} must fail closed`);
      assert.ok(res.errors.some((e) => /ratchet/i.test(e)));
    }
  });

  it("ed6cc9bc: Pass 2 sends inline context over HTTP, recovers from live ADHD HTTP 400 requestId conflict & missing workspace, and does not misclassify HTTP 400 validation errors", async () => {
    // 1. Direct classifier precision checks (positive + negative controls)
    assert.equal(isAdhdRequestIdConflictError({ adhdStatus: 409, message: "conflict" }), true);
    assert.equal(
      isAdhdRequestIdConflictError({
        adhdStatus: 400,
        adhdBody: { error: "requestId already exists with a different payload" },
        message: "ADHD HTTP 400: requestId already exists with a different payload",
      }),
      true,
    );
    assert.equal(
      isAdhdRequestIdConflictError({
        adhdStatus: 400,
        adhdBody: { error: "requestId is required." },
        message: "ADHD HTTP 400: requestId is required.",
      }),
      false,
      "validation error 'requestId is required' must NOT be treated as a requestId conflict",
    );
    assert.equal(
      isAdhdRequestIdConflictError({
        adhdStatus: 400,
        adhdBody: { error: "Choose 1-4 thinkers." },
        message: "ADHD HTTP 400: Choose 1-4 thinkers.",
      }),
      false,
    );

    assert.equal(isAdhdMissingWorkspaceError({ adhdStatus: 404, message: "not found" }), true);
    assert.equal(
      isAdhdMissingWorkspaceError({
        adhdStatus: 400,
        adhdBody: { error: "Unknown workspace session adhd-sess-old" },
        message: "ADHD HTTP 400: Unknown workspace session adhd-sess-old",
      }),
      true,
    );
    assert.equal(
      isAdhdMissingWorkspaceError({
        adhdStatus: 400,
        adhdBody: { error: "Workspace not found" },
        message: "ADHD HTTP 400: Workspace not found",
      }),
      true,
    );
    assert.equal(
      isAdhdMissingWorkspaceError({
        adhdStatus: 400,
        adhdBody: { error: "Missing sessionId" },
        message: "ADHD HTTP 400: Missing sessionId",
      }),
      false,
      "validation error 'Missing sessionId' must NOT be treated as a missing workspace",
    );

    // 2. End-to-end hardened ADHD HTTP 400 mock server:
    //    - Rejects ANY contextFile / goalFile with HTTP 400
    //    - Returns HTTP 400 (NOT 409!) on reused requestId conflict for pod-1 and apex
    //    - Returns HTTP 400 "Workspace not found" (NOT 404!) when a previously stored session disappears before resume
    const requestIdsSeen = [];
    const sessions = new Map();
    const dropSessionIds = new Set();
    let seq = 0;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host}`);
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname === "/api/runtime/start") {
        if ("contextFile" in body || "goalFile" in body) {
          return send(400, { error: "contextFile and goalFile are forbidden over HTTP; use inline context." });
        }
        requestIdsSeen.push(body.requestId);
        // Simulate live ADHD returning HTTP 400 on reused requestId mismatch (never 409)
        if (body.requestId === "w5-400-rec:pod-1" || body.requestId === "w5-400-rec:apex") {
          return send(400, { error: `requestId "${body.requestId}" already exists with mismatched parameters` });
        }
        seq += 1;
        const sid = `w5-sess-${seq}`;
        const isApex = body.requestId.includes(":apex");
        if (isApex) {
          assert.equal(typeof body.context, "string");
          assert.ok(Buffer.byteLength(body.context, "utf8") <= SEED_CONTEXT_MAX_BYTES);
          assert.equal(body.contextFile, undefined);
        }
        sessions.set(sid, {
          sid,
          state: "completed",
          markdown: isApex
            ? `# Apex\n\`\`\`json\n${JSON.stringify(VALID_APEX_TOPOLOGY)}\n\`\`\``
            : `# Pass 1 ${body.requestId}\n## Final Synthesis\nPod output.\n`,
        });
        return send(200, { ok: true, sessionId: sid, run: { sessionId: sid, state: "ready" } });
      }

      if (url.pathname === "/api/tools") {
        const sid = body.arguments?.sessionId;
        if (dropSessionIds.has(sid) || !sessions.has(sid)) {
          return send(400, { error: `Workspace "${sid}" not found` });
        }
        return send(200, { sessionId: sid, run: { sessionId: sid, state: sessions.get(sid).state } });
      }

      if (url.pathname === "/api/runtime/document") {
        const sid = body.sessionId;
        if (dropSessionIds.has(sid) || !sessions.has(sid)) {
          return send(400, { error: `Unknown session "${sid}"` });
        }
        return send(200, { sessionId: sid, markdown: sessions.get(sid).markdown });
      }
      return send(404, { error: "not found" });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    cleanupFns.push(
      () =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        }),
    );

    const store = new OverdriveStore(makeTempDir("pod-w5-400"));
    cleanupFns.push(() => store.close());

    // First full run recovers from HTTP 400 requestId conflicts on BOTH pod-1 and apex, and sends inline context on Pass 2!
    const run1 = await runPodTournament(store, {
      tournamentId: "w5-400-rec",
      adhdOrigin: origin,
      goal: "Wave 5 HTTP 400 recovery & inline Pass 2 seed",
      totalThinkers: 8,
      pollIntervalMs: 10,
    });
    assert.equal(run1.ok, true);
    assert.ok(requestIdsSeen.includes("w5-400-rec:pod-1:attempt-2"));
    assert.ok(requestIdsSeen.includes("w5-400-rec:apex:attempt-2"));
    assert.equal(existsSync(run1.tournament.mergedSeedPath), true);

    // Simulate ADHD database reset (old Pass 1 & Pass 2 sessionIds now return HTTP 400 "Workspace not found")
    // and mark tournament in-progress to verify crash-resume recovery against HTTP 400 missing workspace!
    const saved = store.getPodTournament("w5-400-rec");
    dropSessionIds.add(saved.pass1Sessions[0].sessionId);
    dropSessionIds.add(saved.pass2SessionId);
    store.upsertPodTournament({
      ...saved,
      status: "pass2_running",
      pass1Sessions: saved.pass1Sessions.map((s, idx) => (idx === 0 ? { ...s, status: "running" } : s)),
      pass2SessionId: saved.pass2SessionId,
      pass2Meta: { status: "running" },
      topology: null,
      error: null,
    });

    const run2 = await runPodTournament(store, {
      tournamentId: "w5-400-rec",
      adhdOrigin: origin,
      pollIntervalMs: 10,
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.tournament.status, "completed");
    assert.notEqual(run2.tournament.pass2SessionId, saved.pass2SessionId);

    // 3. Negative control: HTTP 400 validation error MUST fail immediately without blind requestId retries!
    const valRequests = [];
    const valServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      valRequests.push(body.requestId);
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Choose 1-4 thinkers." }));
    });
    await new Promise((resolve) => valServer.listen(0, "127.0.0.1", resolve));
    const valOrigin = `http://127.0.0.1:${valServer.address().port}`;
    cleanupFns.push(
      () =>
        new Promise((resolve) => {
          valServer.close(resolve);
          valServer.closeAllConnections?.();
        }),
    );

    await assert.rejects(
      () =>
        runPodTournament(store, {
          tournamentId: "w5-400-val-fail",
          adhdOrigin: valOrigin,
          goal: "Should not retry validation 400",
          totalThinkers: 2,
          pollIntervalMs: 10,
        }),
      /Choose 1-4 thinkers/i,
    );
    assert.equal(valRequests.length, 1, "HTTP 400 validation error must NEVER trigger requestId conflict retries");
  });
});
