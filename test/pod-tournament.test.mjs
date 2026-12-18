import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  compactPass1Outputs,
  FAILED_STATES,
  getPodTournamentStatus,
  runPodTournament,
  SEED_CONTEXT_MAX_BYTES,
  TERMINAL_STATES,
} from "../src/pod-tournament.mjs";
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

const ALLOWED_START_KEYS = new Set(["requestId", "goal", "goalFile", "context", "contextFile", "configuration"]);
const ALLOWED_SELECTION_KEYS = new Set(["backend", "modelId", "speedId", "reasoning"]);

function validateStrictAdhdStartPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Body must be a JSON object.";
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_START_KEYS.has(key)) {
      return `Unexpected non-schema key "${key}" on POST /api/runtime/start.`;
    }
  }
  if (typeof body.requestId !== "string" || !body.requestId.trim()) {
    return "requestId is required.";
  }
  if ((typeof body.goal !== "string" || !body.goal.trim()) && !body.goalFile) {
    return "goal or goalFile is required.";
  }
  const hasContext = body.context !== undefined && body.context !== null;
  const hasContextFile = body.contextFile !== undefined && body.contextFile !== null;
  if (hasContext && hasContextFile) {
    return "Conflicting seed fields: pass context or contextFile, never both.";
  }
  if (hasContextFile) {
    if (typeof body.contextFile !== "string" || !path.isAbsolute(body.contextFile)) {
      return `contextFile must be an absolute path; got "${String(body.contextFile)}".`;
    }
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
    assert.equal(strictAdhd.startedPayloads[2].body.context, undefined, "Pass 2 must NOT send inline context alongside contextFile");
    assert.equal(path.isAbsolute(strictAdhd.startedPayloads[2].body.contextFile), true);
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
    const relPathRes = await fetch(`${strictAdhd.origin}/api/runtime/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "neg:2",
        goal: "relative",
        contextFile: "pod-1/research.md",
        configuration: { thinkers: [{ backend: "codex", modelId: "gpt-6-astra" }] },
      }),
    });
    assert.equal(relPathRes.status, 400);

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
