import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { readAdhdSessionDetail } from "../src/adhd-bridge.mjs";
import { createToolHandler } from "../src/mcp.mjs";
import { validateTopology } from "../src/partition.mjs";
import { defaultTestScratchBase } from "../src/paths.mjs";
import { compactPass1Outputs, getPodTournamentStatus, runPodTournament, SEED_CONTEXT_MAX_BYTES } from "../src/pod-tournament.mjs";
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

async function startMockAdhdLoopbackServer({ apexDocument, failInvalidTopology = false } = {}) {
  let seq = 0;
  const startedPayloads = [];
  const sessions = new Map();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && url.pathname === "/api/runtime/document") {
      const sid = url.searchParams.get("sessionId");
      const s = sessions.get(sid);
      if (!s) return send(404, { error: "session not found" });
      return send(200, { sessionId: sid, markdown: s.markdown });
    }

    if (req.method === "POST" && url.pathname === "/api/tools") {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.name === "goal_loop_start") {
        seq += 1;
        const sid = `adhd-sess-${seq}`;
        startedPayloads.push({ sid, args: body.arguments });
        const isApex = body.arguments?.podId === "apex";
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
          : `# Pass 1 ${body.arguments?.podId || "pod"}\n\n## Findings\n${"Exploratory notes.\n".repeat(40)}\n## Final Synthesis\nPod ${seq} recommends disjoint core/ui split.\n`;
        sessions.set(sid, { sid, polls: 0, markdown });
        return send(200, { ok: true, sessionId: sid, state: "running" });
      }
      if (body.name === "session_status") {
        const sid = body.arguments?.sessionId;
        const s = sessions.get(sid);
        if (!s) return send(404, { error: "unknown session" });
        s.polls += 1;
        return send(200, { sessionId: sid, state: s.polls >= 1 ? "completed" : "running", inputRevision: 1 });
      }
      return send(400, { error: `Unknown tool ${body.name}` });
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

  it("executes end-to-end two-pass loopback HTTP tournament, supports crash resume, and wires Studio HTTP + MCP routes", async () => {
    const mockAdhd = await startMockAdhdLoopbackServer();
    cleanupFns.push(() => mockAdhd.close());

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
        adhdOrigin: mockAdhd.origin,
        goal: "Automated Wave 1 Pod Tournament",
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
    assert.ok(Buffer.byteLength(readFileSync(runJson.tournament.mergedSeedPath, "utf8"), "utf8") <= SEED_CONTEXT_MAX_BYTES);
    assert.equal(validateTopology(runJson.planPayload).ok, true);

    // GET /api/adhd/pod-runs/:id returns persisted SQLite state
    const stRes = await fetch(`${srv.origin}/api/adhd/pod-runs/${encodeURIComponent(runJson.tournament.id)}`, {
      headers: { "X-Overdrive-Token": srv.token },
    });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.tournament.id, runJson.tournament.id);
    assert.equal(stJson.tournament.status, "completed");

    // Crash-resume test: resuming an existing tournamentId reuses stored Pass 1 & Pass 2 sessionIds instead of re-launching pods
    const startsBeforeResume = mockAdhd.startedPayloads.length;
    const resumed = await runPodTournament(store, {
      tournamentId: runJson.tournament.id,
      adhdOrigin: mockAdhd.origin,
      pollIntervalMs: 10,
    });
    assert.equal(resumed.ok, true);
    assert.equal(mockAdhd.startedPayloads.length, startsBeforeResume);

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
    const badAdhd = await startMockAdhdLoopbackServer({ failInvalidTopology: true });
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
});
