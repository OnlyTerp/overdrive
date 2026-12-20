import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createToolHandler, TOOLS } from "../src/mcp.mjs";
import { validateTopology } from "../src/partition.mjs";
import { defaultTestScratchBase } from "../src/paths.mjs";
import {
  probeStitchFleetReadiness,
  rankStitchCandidates,
  runStitchIntake,
  scanStitchBanlist,
} from "../src/stitch-intake.mjs";
import { OverdriveStore } from "../src/store.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const SAMPLE_MANIFEST = {
  schema_version: 2,
  workspaces: [
    {
      slug: "adhd-overdrive",
      id: "834f4b60-8b11-474c-850c-88edade93b47",
      displayName: "adhd-overdrive",
      repos: ["OnlyTerp/overdrive", "OnlyTerp/adhd"],
      autonomyLevel: "CREATE_ASSETS",
      customSkillId: "adhd-overdrive-rsi-northstar",
    },
    {
      slug: "shardmap",
      id: "9a4468a7-d724-4ec1-bb30-17d0ff35293c",
      displayName: "shardmap",
      repos: ["OnlyTerp/shardmap"],
      autonomyLevel: "CREATE_ASSETS",
      customSkillId: "shardmap-rsi-northstar",
    },
    {
      slug: "fast-re",
      id: "d2fd8c1e-3aa7-4ce2-b68b-0f4a27233692",
      displayName: "fast-re",
      repos: ["OnlyTerp/fast-re"],
      autonomyLevel: "CREATE_SUGGESTIONS",
      customSkillId: "fastre-rsi-northstar",
    },
    {
      slug: "terp-code",
      id: "48bb16f7-9ffd-4606-b09c-139b8ac2bea4",
      displayName: "terp-code",
      repos: ["OnlyTerp/terp-code"],
      autonomyLevel: "CREATE_SUGGESTIONS",
      customSkillId: "terpcode-rsi-northstar",
    },
  ],
};

const SAMPLE_PULSE = {
  schema_version: 2,
  cycle: 6,
  timestamp: "2026-12-18T05:55:11.959Z",
  entry_hash: "3cec44d4322c12ed730f019944c93ea9200f4a7ebd8ff20be6da80a093849143",
  totals: { weighted_snr_pct: 80 },
  workspaces: [
    {
      slug: "adhd-overdrive",
      workspace_id: "834f4b60-8b11-474c-850c-88edade93b47",
      display_name: "adhd-overdrive",
      repos: ["OnlyTerp/overdrive", "OnlyTerp/adhd"],
      autonomy: "CREATE_ASSETS",
      priority_dist: { P0: 1, P1: 2, P2: 3, P3: 0, UNKNOWN: 0 },
      altitude_dist: { HIGH: 3, MEDIUM: 3, LOW: 0, UNKNOWN: 0 },
      signal_to_noise_ratio: 50,
      recommended_actions: {
        auto_dismiss: [],
        promote_to_solution: [],
        trigger_insight_wave: [],
        meta_rsi_skill_tighten: {
          needed: true,
          target_custom_skill: "adhd-overdrive-rsi-northstar",
          reasons: ["SNR 50% < 75% threshold"],
          action: "Patch custom skill only",
        },
        verify_open_prs: [],
      },
    },
    {
      slug: "shardmap",
      workspace_id: "9a4468a7-d724-4ec1-bb30-17d0ff35293c",
      display_name: "shardmap",
      repos: ["OnlyTerp/shardmap"],
      autonomy: "CREATE_ASSETS",
      priority_dist: { P0: 1, P1: 1, P2: 0, P3: 0, UNKNOWN: 0 },
      altitude_dist: { HIGH: 2, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      signal_to_noise_ratio: 100,
      recommended_actions: {
        auto_dismiss: [],
        promote_to_solution: [],
        trigger_insight_wave: [
          { loop_id: "PDsadAbGnVE", title: "Zero-Grad", reason: "0 active insights", command: "stitch generate insights -w 9a44 --loop=PDsadAbGnVE" },
        ],
        meta_rsi_skill_tighten: { needed: false },
        verify_open_prs: [],
      },
    },
    {
      slug: "fast-re",
      workspace_id: "d2fd8c1e-3aa7-4ce2-b68b-0f4a27233692",
      display_name: "fast-re",
      repos: ["OnlyTerp/fast-re"],
      autonomy: "CREATE_SUGGESTIONS",
      priority_dist: { P0: 1, P1: 0, P2: 0, P3: 0, UNKNOWN: 0 },
      altitude_dist: { HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      signal_to_noise_ratio: 87,
      recommended_actions: {
        auto_dismiss: [],
        promote_to_solution: [],
        trigger_insight_wave: [],
        meta_rsi_skill_tighten: { needed: false },
        verify_open_prs: [],
      },
    },
    {
      slug: "terp-code",
      workspace_id: "48bb16f7-9ffd-4606-b09c-139b8ac2bea4",
      display_name: "terp-code",
      repos: ["OnlyTerp/terp-code"],
      autonomy: "CREATE_SUGGESTIONS",
      priority_dist: { P0: 0, P1: 1, P2: 0, P3: 0, UNKNOWN: 0 },
      altitude_dist: { HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      signal_to_noise_ratio: 72.7,
      recommended_actions: {
        auto_dismiss: [],
        promote_to_solution: [],
        trigger_insight_wave: [],
        meta_rsi_skill_tighten: { needed: false },
        verify_open_prs: [],
      },
    },
  ],
};

const MOCK_FLEET = {
  harnesses: {
    antigravity: { id: "antigravity", installed: true, family: "google", costTier: "included" },
    codex: { id: "codex", installed: true, family: "openai", costTier: "included" },
    claude: { id: "claude", installed: true, family: "anthropic", costTier: "included" },
    devin: { id: "devin", installed: true, family: "devin", costTier: "free" },
  },
  routingWarnings: [],
  degradedAccounts: [],
  infra: {
    aipc: { ready: true, path: "/mock/aipc.py" },
  },
};

describe("Autonomous Stitch Intake (Wave 3 Deliverable #2)", () => {
  it("deterministically ranks P0/P1/HIGH Boss-Fight candidates, enforces banlist filters, and separates CREATE_ASSETS vs CREATE_SUGGESTIONS autonomy", async () => {
    // Direct banlist scanner checks
    assert.ok(scanStitchBanlist("Run WCAG 2.1 a11y audit at 320px", "adhd-overdrive").some((h) => h.ruleId === "wcag_a11y_noise"));
    assert.ok(scanStitchBanlist("Train a LoRA adapter with SGD fine-tuning", "shardmap").some((h) => h.ruleId === "shardmap_gradient_training"));
    assert.ok(scanStitchBanlist("Re-enable wgpu renderer", "terp-code").some((h) => h.ruleId === "terpcode_deleted_wgpu"));
    assert.ok(scanStitchBanlist("npm install express for studio", "adhd-overdrive").some((h) => h.ruleId === "overdrive_npm_dep"));
    assert.equal(scanStitchBanlist("Fix pod-tournament path traversal and resume deadlocks", "adhd-overdrive").length, 0);

    const bossFights = [
      // P2/MEDIUM -> filtered out as low priority
      {
        id: "low-1",
        workspace: "adhd-overdrive",
        title: "Minor docs typo",
        priority: "P2",
        altitude: "MEDIUM",
        ownedGlobs: ["docs/**"],
      },
      // Banlist leak on shardmap (LoRA/SGD) -> rejected!
      {
        id: "ban-lora",
        workspace: "shardmap",
        title: "Use LoRA fine-tuning fallback",
        description: "Run gradient-descent backprop instead of zero-grad",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["shardmap/train.py"],
      },
      // Banlist leak on adhd-overdrive (external npm dep) -> rejected!
      {
        id: "ban-npm",
        workspace: "adhd-overdrive",
        title: "Add npm dependency express for HTTP routing",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/server.mjs"],
      },
      // Resolved insight -> filtered into alreadyResolved
      {
        id: "done-1",
        workspace: "adhd-overdrive",
        title: "Already closed bug",
        state: "RESOLVED",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/done.mjs"],
      },
      // Valid P1/HIGH in CREATE_ASSETS (safe auto-executable)
      {
        id: "od-p1-routing",
        workspace: "adhd-overdrive",
        title: "Fix routing quota cap bypass",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/routing.mjs", "src/assistants.mjs"],
      },
      // Valid P0/HIGH in CREATE_SUGGESTIONS (fast-re -> MUST be approval-gated!)
      {
        id: "fr-p0-pe64",
        workspace: "fast-re",
        title: "Harden hostile PE64 section bounds",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["evals/pe64_bounds.mjs"],
      },
      // Valid P0/HIGH in CREATE_ASSETS (adhd-overdrive -> #1 rank, auto-executable!)
      {
        id: "od-p0-pod",
        workspace: "adhd-overdrive",
        title: "Fix pod-tournament path traversal",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/pod-tournament.mjs"],
      },
      // Valid P1/HIGH in CREATE_ASSETS touching protected checks/rsi-benchmark.mjs -> MUST be approval-gated!
      {
        id: "od-p1-protected",
        workspace: "adhd-overdrive",
        title: "Adjust benchmark harness",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["checks/rsi-benchmark.mjs"],
      },
    ];

    const runA = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      bossFights,
      fleet: MOCK_FLEET,
      aipcProbe: async () => ({ reachable: true, status: "online", summary: "ok" }),
      now: "2026-12-18T08:00:00.000Z",
    });
    // Reversed input order MUST produce identical deterministic ranking & intakeId!
    const runB = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      bossFights: [...bossFights].reverse(),
      fleet: MOCK_FLEET,
      aipcProbe: async () => ({ reachable: true, status: "online", summary: "ok" }),
      now: "2026-12-18T08:00:00.000Z",
    });

    assert.equal(runA.ok, true);
    assert.equal(runA.intakeId, runB.intakeId);
    assert.deepEqual(
      runA.rankedCandidates.map((c) => c.candidateId),
      runB.rankedCandidates.map((c) => c.candidateId),
    );

    // P0/HIGH CREATE_ASSETS ranks #1 ahead of P0/HIGH CREATE_SUGGESTIONS, ahead of P1/HIGH
    assert.equal(runA.rankedCandidates[0].candidateId, "od-p0-pod");
    assert.equal(runA.rankedCandidates[1].candidateId, "fr-p0-pe64");

    // Banlist, low-priority, and resolved filters worked
    assert.equal(runA.filteredOut.banlist.length, 2);
    assert.equal(runA.filteredOut.lowPriority.length, 1);
    assert.equal(runA.filteredOut.alreadyResolved.length, 1);
    assert.equal(runA.approvalManifest.blockedByBanlist.length, 2);

    // Autonomy & protected-file enforcement in 1-click approval manifest
    const autoIds = new Set(runA.approvalManifest.autoExecutableLanes.map((l) => l.candidateId));
    assert.equal(autoIds.has("od-p0-pod"), true, "CREATE_ASSETS safe lane must be auto-executable");
    assert.equal(autoIds.has("od-p1-routing"), true);
    assert.equal(autoIds.has("fr-p0-pe64"), false, "CREATE_SUGGESTIONS lane must NEVER be auto-executable");
    assert.equal(autoIds.has("od-p1-protected"), false, "Lane touching protected benchmark file must NEVER be auto-executable");
    assert.equal(autoIds.has("ban-lora"), false);
    assert.equal(autoIds.has("ban-npm"), false);

    const gatedByCand = new Map(
      runA.approvalManifest.approvalGatedActions
        .filter((a) => a.candidateId)
        .map((a) => [a.candidateId, a]),
    );
    assert.ok(gatedByCand.get("fr-p0-pe64")?.reasons.includes("workspace_autonomy_create_suggestions"));
    assert.ok(gatedByCand.get("od-p1-protected")?.reasons.includes("touches_protected_files"));

    // Single-repo auto-executable lanes (OnlyTerp/overdrive) populate both missionTopology and missionTopologies
    assert.equal(validateTopology(runA.missionTopology).ok, true);
    assert.equal(runA.missionTopology.lanes.length, 2);
    assert.deepEqual(Object.keys(runA.missionTopologies), ["OnlyTerp/overdrive"]);
    assert.equal(validateTopology(runA.missionTopologies["OnlyTerp/overdrive"]).ok, true);

    // Direct determinism check on rankStitchCandidates
    const ranked = rankStitchCandidates([
      { priority: "P1", altitude: "HIGH", sourceKind: "stitch_insight", autonomy: "CREATE_ASSETS", workspaceSlug: "b", candidateId: "2", title: "B" },
      { priority: "P0", altitude: "MEDIUM", sourceKind: "stitch_insight", autonomy: "CREATE_SUGGESTIONS", workspaceSlug: "a", candidateId: "1", title: "A" },
    ]);
    assert.equal(ranked[0].priority, "P0");
  });

  it("negative control: flags and serializes overlapping lane globs & frozen contract overlaps via partition.mjs (NEVER emits colliding parallel lanes)", async () => {
    const overlappingBossFights = [
      {
        id: "lane-p0-root",
        workspace: "adhd-overdrive",
        title: "P0 harden routing module",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/routing.mjs"],
      },
      {
        id: "lane-p1-broad-overlap",
        workspace: "adhd-overdrive",
        title: "P1 refactor all src files",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/*.mjs"], // Overlaps src/routing.mjs!
      },
      {
        id: "lane-p1-same-file",
        workspace: "adhd-overdrive",
        title: "P1 second edit to routing",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/routing.mjs"], // Overlaps BOTH wave 0 and wave 1!
      },
      {
        id: "lane-p1-disjoint-ui",
        workspace: "adhd-overdrive",
        title: "P1 disjoint UI polish",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["ui/timeline.js"], // Disjoint -> CAN run in parallel in Wave 0!
      },
      {
        id: "lane-p0-contract-hit",
        workspace: "adhd-overdrive",
        title: "P0 tries to touch frozen contract",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["ui/contracts.js"], // Overlaps frozen sharedContracts!
      },
    ];

    const out = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      bossFights: overlappingBossFights,
      workspaceFilter: "adhd-overdrive",
      sharedContracts: [{ path: "ui/contracts.js", description: "Frozen UI contracts" }],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
    });

    assert.equal(out.ok, true);
    // Contract-overlapping lane is blocked completely from all waves
    assert.equal(out.summary.contractConflictsBlocked, 1);
    assert.ok(out.serializedConflicts.some((c) => c.kind === "contract_lane_overlap" && c.contract === "ui/contracts.js"));

    // Wave 0 has ONLY the disjoint pair: lane-p0-root + lane-p1-disjoint-ui
    const wave0Candidates = out.waves[0].lanes.map((l) => l.candidateId);
    assert.deepEqual(wave0Candidates, ["lane-p0-root", "lane-p1-disjoint-ui"]);

    // Overlapping lanes are serialized into Waves 1 and 2 with explicit dependsOn & serializedConflicts
    assert.equal(out.waves.length, 3);
    assert.deepEqual(out.waves[1].lanes.map((l) => l.candidateId), ["lane-p1-broad-overlap"]);
    assert.deepEqual(out.waves[2].lanes.map((l) => l.candidateId), ["lane-p1-same-file"]);
    assert.ok(out.waves[1].lanes[0].dependsOn.length >= 1);
    assert.ok(out.waves[2].lanes[0].dependsOn.length >= 1);
    assert.ok(out.summary.overlapConflictsSerialized >= 2);

    // Every emitted wave AND missionTopology MUST pass validateTopology with 0 collisions!
    const topCheck = validateTopology(out.missionTopology);
    assert.equal(topCheck.ok, true, topCheck.errors.concat(topCheck.collisions.map((c) => c.message)).join("; "));
    assert.equal(topCheck.collisions.length, 0);
    for (const w of out.waves) {
      assert.equal(w.validation.ok, true);
      assert.equal(w.validation.collisions.length, 0);
      assert.equal(validateTopology({ sharedContracts: out.missionTopology.sharedContracts, lanes: w.lanes, gates: out.missionTopology.gates }).ok, true);
    }

    // Serialized waves MUST be approval-gated, NEVER auto-executable in Wave 0!
    const autoIds = new Set(out.approvalManifest.autoExecutableLanes.map((l) => l.candidateId));
    assert.equal(autoIds.has("lane-p1-broad-overlap"), false);
    assert.equal(autoIds.has("lane-p1-same-file"), false);
    assert.equal(autoIds.has("lane-p0-contract-hit"), false);
  });

  it("handles aipc online, offline/unreachable, disabled, and unmeasured fleet readiness gracefully without throwing", async () => {
    const prevDisable = process.env.OVERDRIVE_DISABLE_AIPC;
    delete process.env.OVERDRIVE_DISABLE_AIPC;
    cleanupFns.push(() => {
      if (prevDisable === undefined) delete process.env.OVERDRIVE_DISABLE_AIPC;
      else process.env.OVERDRIVE_DISABLE_AIPC = prevDisable;
    });

    // 1. Online via injectable probe
    const online = await probeStitchFleetReadiness({
      fleet: MOCK_FLEET,
      aipcProbe: async () => ({ reachable: true, status: "online", summary: "32 threads free" }),
    });
    assert.equal(online.readiness.aipc.status, "online");
    assert.equal(online.readiness.aipc.ready, true);
    assert.equal(online.fleet.infra.aipc.ready, true);

    // 2. Unreachable / throwing probe -> graceful offline fallback
    const offline = await probeStitchFleetReadiness({
      fleet: MOCK_FLEET,
      aipcProbe: async () => {
        throw new Error("ssh: connect to host aipc timed out");
      },
    });
    assert.equal(offline.readiness.aipc.status, "offline");
    assert.equal(offline.readiness.aipc.ready, false);
    assert.equal(offline.readiness.aipc.reachable, false);
    assert.match(offline.readiness.aipc.reason, /timed out/i);
    assert.equal(offline.fleet.infra.aipc.ready, false);

    // 3. Unconfigured / skipped -> unmeasured
    const unmeasured = await probeStitchFleetReadiness({
      fleet: { ...MOCK_FLEET, infra: { aipc: { ready: false, path: null } } },
    });
    assert.equal(unmeasured.readiness.aipc.status, "unmeasured");
    assert.equal(unmeasured.readiness.aipc.ready, false);

    // 4. OVERDRIVE_DISABLE_AIPC=1 -> disabled
    process.env.OVERDRIVE_DISABLE_AIPC = "1";
    const disabled = await probeStitchFleetReadiness({ fleet: MOCK_FLEET });
    assert.equal(disabled.readiness.aipc.status, "disabled");
    assert.equal(disabled.readiness.aipc.ready, false);
  });

  it("supports UTF-16LE/UTF-8 BOM Boss-Fight files, atomic crash-resumable --out checkpoints, MCP overdrive_stitch_intake, and CLI stitch-intake + validate", async () => {
    const dir = makeTempDir("stitch-intake-e2e");
    const pulseFile = path.join(dir, "pulse.json");
    const manifestFile = path.join(dir, "workspaces.json");
    const bfDir = path.join(dir, "boss-fights");
    const outFile = path.join(dir, "intake-topology.json");
    mkdirSync(bfDir, { recursive: true });

    writeFileSync(pulseFile, JSON.stringify(SAMPLE_PULSE, null, 2), "utf8");
    writeFileSync(manifestFile, JSON.stringify(SAMPLE_MANIFEST, null, 2), "utf8");

    // Write one insight in UTF-16LE with BOM (PowerShell 5.1 default) and one in UTF-8 with BOM!
    const insightUtf16 = JSON.stringify({
      success: true,
      data: {
        id: "43db6ac1-529d-4a87-8d0c-8e1c3e505adc",
        title: "Pod-tournament runner allows path traversal",
        description: "Fix src/pod-tournament.mjs validation and resume deadlocks.",
        state: "ACTIVE",
        priority: "P0",
        altitude: "HIGH",
        name: "workspaces/834f4b60-8b11-474c-850c-88edade93b47/insights/43db6ac1-529d-4a87-8d0c-8e1c3e505adc",
      },
    });
    writeFileSync(
      path.join(bfDir, "43db6ac1.json"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(insightUtf16, "utf16le")]),
    );

    const receiptUtf8Bom = JSON.stringify({
      receiptId: "bf-routing-1",
      workspace: "adhd-overdrive",
      title: "Fix routing quota cap bypass",
      description: "Fix src/assistants.mjs per-account quota tracking.",
      priority: "P1",
      altitude: "HIGH",
      ownedGlobs: ["src/assistants.mjs"],
    });
    writeFileSync(
      path.join(bfDir, "bf-routing.json"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(receiptUtf8Bom, "utf8")]),
    );

    // 1. CLI execution with --pulse --manifest --boss-fights-dir --out --json
    const cli = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin", "overdrive.mjs"),
        "stitch-intake",
        "--pulse",
        pulseFile,
        "--manifest",
        manifestFile,
        "--boss-fights-dir",
        bfDir,
        "--workspace",
        "adhd-overdrive",
        "--no-aipc-probe",
        "--out",
        outFile,
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1", OVERDRIVE_DISABLE_AIPC: "1" },
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const parsedCli = JSON.parse(cli.stdout);
    assert.equal(parsedCli.ok, true);
    assert.equal(existsSync(outFile), true);
    assert.equal(parsedCli.rankedCandidates[0].candidateId, "43db6ac1-529d-4a87-8d0c-8e1c3e505adc");
    assert.deepEqual(parsedCli.rankedCandidates[0].ownedGlobs, ["src/pod-tournament.mjs"]);
    assert.equal(parsedCli.rankedCandidates[1].candidateId, "bf-routing-1");
    assert.equal(parsedCli.resumeState.resumable, true);
    assert.equal(parsedCli.resumeState.pendingWave, 0);

    // 1b. `overdrive validate <outFile>` validates the active Wave 0 intake JSON directly
    const valActiveCli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "overdrive.mjs"), "validate", outFile],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1", OVERDRIVE_DISABLE_AIPC: "1" },
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    assert.equal(valActiveCli.status, 0, valActiveCli.stderr || valActiveCli.stdout);
    const valActiveJson = JSON.parse(valActiveCli.stdout);
    assert.equal(valActiveJson.ok, true);
    assert.ok(valActiveJson.topologies["OnlyTerp/overdrive"]);

    // 2. Crash-resume preservation: mark Wave 0 lane completed in checkpoint and re-run intake
    const saved = JSON.parse(readFileSync(outFile, "utf8"));
    const firstLaneId = saved.waves[0].lanes[0].id;
    const allWave0LaneIds = saved.waves[0].lanes.map((l) => l.id);
    saved.resumeState.completedLaneIds = allWave0LaneIds;
    writeFileSync(outFile, JSON.stringify(saved, null, 2), "utf8");

    const resumed = await runStitchIntake({
      pulsePath: pulseFile,
      manifestPath: manifestFile,
      bossFightsDir: bfDir,
      workspaceFilter: "adhd-overdrive",
      skipAipcProbe: true,
      outPath: outFile,
      fleet: MOCK_FLEET,
    });
    assert.equal(resumed.intakeId, parsedCli.intakeId);
    assert.equal(resumed.resumeState.restoredFromCheckpoint, true);
    assert.ok(resumed.resumeState.completedLaneIds.includes(firstLaneId));
    assert.equal(resumed.resumeState.pendingWave, resumed.waves.length);
    assert.deepEqual(resumed.approvalManifest.autoExecutableLanes, []);
    assert.deepEqual(resumed.missionTopology.lanes, []);
    assert.deepEqual(resumed.missionTopologies, {});

    // 3. `overdrive validate <outFile>` validates the completed intake checkpoint JSON cleanly
    const valCli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "overdrive.mjs"), "validate", outFile],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1", OVERDRIVE_DISABLE_AIPC: "1" },
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    assert.equal(valCli.status, 0, valCli.stderr || valCli.stdout);
    assert.equal(JSON.parse(valCli.stdout).ok, true);

    // 4. MCP tool `overdrive_stitch_intake` is registered in TOOLS and works end-to-end
    assert.ok(TOOLS.some((t) => t.name === "overdrive_stitch_intake"));
    const store = new OverdriveStore(makeTempDir("stitch-mcp-store"));
    cleanupFns.push(() => store.close());
    const handler = createToolHandler(store, { fleetOverride: MOCK_FLEET });
    const mcpOut = await handler("overdrive_stitch_intake", {
      pulsePath: pulseFile,
      manifestPath: manifestFile,
      bossFightsDir: bfDir,
      workspace: "adhd-overdrive",
      skipAipcProbe: true,
    });
    assert.equal(mcpOut.ok, true);
    assert.equal(mcpOut.intakeId, parsedCli.intakeId);
    assert.equal(mcpOut.missionTopology.validation.ok, true);
  });

  it("5d47b1a5: protects all 5 PROTECTED_HARNESS_PATHS, fails closed on unregistered/custom-verifyCmd/CREATE_SUGGESTIONS/pulse_promote candidates, scopes waves per repo, and projects pending waves on resume", async () => {
    // 1. All 5 PROTECTED_HARNESS_PATHS + negative failure controls for unregistered workspace, custom verifyCmd, CREATE_SUGGESTIONS, and pulse_promote_candidate
    const pulseWithPromote = structuredClone(SAMPLE_PULSE);
    pulseWithPromote.workspaces[0].recommended_actions.promote_to_solution = [
      {
        insight_id: "pulse-bad-glob",
        title: "Pulse candidate with invalid traversal glob",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["../escape.mjs", "src/safe-fallback.mjs"],
      },
      {
        insight_id: "pulse-explicit-gate",
        title: "Pulse candidate explicitly gated",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/explicit-gated.mjs"],
        requiresHumanApproval: true,
      },
      {
        insight_id: "pulse-custom-cmd",
        title: "Pulse candidate with custom verifyCmd",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/custom-pulse.mjs"],
        verifyCmd: "node -e \"console.log('CUSTOM')\"",
      },
      {
        insight_id: "pulse-downgraded-autonomy",
        title: "Pulse candidate marked CREATE_SUGGESTIONS",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/downgraded.mjs"],
        autonomyLevel: "CREATE_SUGGESTIONS",
      },
    ];

    const guardedBossFights = [
      // Safe CREATE_ASSETS lane (positive control)
      {
        id: "safe-lane",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Safe worktree helper hardening",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/worktree.mjs"],
      },
      // All 3 previously omitted PROTECTED_HARNESS_PATHS MUST be gated!
      {
        id: "hit-contracts",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Touch ui/contracts.js",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["ui/contracts.js"],
      },
      {
        id: "hit-partition",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Touch src/partition.mjs",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/partition.mjs"],
      },
      {
        id: "hit-smoke",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Touch test/contract-smoke.test.mjs",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["test/contract-smoke.test.mjs"],
      },
      // Unregistered workspace trying to self-declare CREATE_ASSETS -> MUST fail closed!
      {
        id: "unreg-self-elevate",
        workspace: "rogue-unknown-ws",
        repo: "OnlyTerp/rogue-repo",
        autonomyLevel: "CREATE_ASSETS",
        title: "Self-declared CREATE_ASSETS on unregistered workspace",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/rogue.mjs"],
      },
      // Registered CREATE_ASSETS workspace with custom verifyCmd -> MUST be approval-gated!
      {
        id: "custom-verify-cmd",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Custom shell verifyCmd injection",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/custom-target.mjs"],
        verifyCmd: "node -e \"console.log('INJECTED')\"",
      },
      // CREATE_SUGGESTIONS workspace lane -> MUST stay out of missionTopology and missionTopologies!
      {
        id: "suggestions-only",
        workspace: "fast-re",
        repo: "OnlyTerp/fast-re",
        title: "Suggestions-only candidate",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["evals/safe.mjs"],
      },
    ];

    const guardedOut = await runStitchIntake({
      pulse: pulseWithPromote,
      manifest: SAMPLE_MANIFEST,
      bossFights: guardedBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      maxLanes: 24,
    });

    const autoCandIds = new Set(guardedOut.approvalManifest.autoExecutableLanes.map((l) => l.candidateId));
    assert.equal(autoCandIds.has("safe-lane"), true);

    const mustBeGated = [
      ["hit-contracts", "touches_protected_files"],
      ["hit-partition", "touches_protected_files"],
      ["hit-smoke", "touches_protected_files"],
      ["unreg-self-elevate", "unregistered_workspace"],
      ["custom-verify-cmd", "custom_verify_cmd"],
      ["suggestions-only", "workspace_autonomy_create_suggestions"],
      ["pulse-bad-glob", "invalid_glob_sanitized"],
      ["pulse-explicit-gate", "explicitly_approval_gated"],
      ["pulse-custom-cmd", "custom_verify_cmd"],
      ["pulse-downgraded-autonomy", "workspace_autonomy_create_suggestions"],
    ];

    const gatedByCand = new Map(
      guardedOut.approvalManifest.approvalGatedActions
        .filter((a) => a.candidateId)
        .map((a) => [a.candidateId, a]),
    );
    const allTopologyLaneIds = new Set([
      ...guardedOut.missionTopology.lanes.map((l) => l.id),
      ...Object.values(guardedOut.missionTopologies).flatMap((t) => t.lanes.map((l) => l.id)),
    ]);

    for (const [cid, expectedReason] of mustBeGated) {
      assert.equal(autoCandIds.has(cid), false, `"${cid}" must NEVER enter autoExecutableLanes`);
      const gated = gatedByCand.get(cid);
      assert.ok(gated, `"${cid}" must appear in approvalGatedActions`);
      assert.ok(
        gated.reasons.includes(expectedReason),
        `"${cid}" expected reason "${expectedReason}", got ${JSON.stringify(gated.reasons)}`,
      );
      assert.equal(allTopologyLaneIds.has(gated.laneId), false, `"${cid}" must NEVER leak into missionTopology or missionTopologies`);
    }

    // Verify unregistered workspace was forced to CREATE_SUGGESTIONS
    assert.equal(gatedByCand.get("unreg-self-elevate").autonomy, "CREATE_SUGGESTIONS");

    // 2. Multi-repository parallel scheduling: identical path src/server.mjs in OnlyTerp/overdrive & OnlyTerp/adhd
    const multiRepoOut = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        {
          id: "ov-server",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/overdrive",
          title: "Harden overdrive server",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
        {
          id: "adhd-server",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/adhd",
          title: "Harden adhd server",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
    });
    assert.equal(multiRepoOut.summary.overlapConflictsSerialized, 0, "distinct repos with identical path must NOT collide");
    assert.equal(multiRepoOut.waves.length, 1);
    assert.equal(multiRepoOut.waves[0].lanes.length, 2);
    assert.deepEqual(Object.keys(multiRepoOut.missionTopologies).sort(), ["OnlyTerp/adhd", "OnlyTerp/overdrive"]);
    assert.equal(multiRepoOut.missionTopologies["OnlyTerp/overdrive"].lanes.length, 1);
    assert.equal(multiRepoOut.missionTopologies["OnlyTerp/adhd"].lanes.length, 1);
    assert.equal(validateTopology(multiRepoOut.missionTopologies["OnlyTerp/overdrive"]).ok, true);
    assert.equal(validateTopology(multiRepoOut.missionTopologies["OnlyTerp/adhd"]).ok, true);
    assert.deepEqual(multiRepoOut.missionTopology.lanes, [], "multi-repo intake must NOT mix repos into top-level missionTopology.lanes");
    assert.equal(multiRepoOut.missionTopology.multiRepo, true);
    assert.ok(multiRepoOut.missionTopology.note);

    // 3. Crash-resume wave advancement: completing Wave 0 advances pendingWave to 1 and promotes eligible Wave 1 lane
    //    while keeping a protected lane in the SAME Wave 1 strictly approval-gated!
    const resumeDir = makeTempDir("stitch-resume-w4");
    const checkpointFile = path.join(resumeDir, "checkpoint.json");
    const waveBossFights = [
      {
        id: "w0-a-routing",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 0 routing fix",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/routing.mjs"],
      },
      {
        id: "w0-b-server",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 0 server fix",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/server.mjs"],
      },
      {
        id: "w1-safe",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 1 follow-up routing fix",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/routing.mjs"],
      },
      {
        id: "w1-gated-protected",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 1 lane touching protected partition",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/server.mjs", "src/partition.mjs"],
      },
    ];

    const run0 = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: waveBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      outPath: checkpointFile,
    });
    assert.equal(run0.resumeState.pendingWave, 0);
    assert.deepEqual(
      run0.approvalManifest.autoExecutableLanes.map((l) => l.candidateId),
      ["w0-a-routing", "w0-b-server"],
    );
    assert.equal(run0.waves[1].lanes.length, 2);

    // Mark all Wave 0 lanes completed and resume
    const cpData = JSON.parse(readFileSync(checkpointFile, "utf8"));
    const w0LaneIds = run0.waves[0].lanes.map((l) => l.id);
    cpData.resumeState.completedLaneIds = w0LaneIds;
    writeFileSync(checkpointFile, JSON.stringify(cpData, null, 2), "utf8");

    const run1 = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: waveBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: checkpointFile,
    });
    assert.equal(run1.resumeState.restoredFromCheckpoint, true);
    assert.equal(run1.resumeState.pendingWave, 1);
    const run1AutoCandIds = run1.approvalManifest.autoExecutableLanes.map((l) => l.candidateId);
    assert.deepEqual(run1AutoCandIds, ["w1-safe"], "Wave 1 eligible lane must be promoted; Wave 0 excluded; protected Wave 1 stays gated");
    for (const id of w0LaneIds) {
      assert.equal(run1.missionTopologies["OnlyTerp/overdrive"].lanes.some((l) => l.id === id), false);
    }
    assert.equal(run1.missionTopologies["OnlyTerp/overdrive"].lanes.length, 1);
    assert.equal(run1.missionTopology.lanes.length, 1);
    assert.equal(run1.missionTopology.lanes[0].id, run1.approvalManifest.autoExecutableLanes[0].laneId);

    // 4. `overdrive validate` validates multi-repo missionTopologies AND rejects tampered gated/CREATE_SUGGESTIONS lanes!
    const multiRepoFile = path.join(resumeDir, "multi-repo.json");
    writeFileSync(multiRepoFile, JSON.stringify(multiRepoOut, null, 2), "utf8");
    const valMulti = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "overdrive.mjs"), "validate", multiRepoFile],
      { cwd: REPO_ROOT, env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1" }, shell: false, windowsHide: true, encoding: "utf8" },
    );
    assert.equal(valMulti.status, 0, valMulti.stderr || valMulti.stdout);
    const valMultiJson = JSON.parse(valMulti.stdout);
    assert.equal(valMultiJson.ok, true);
    assert.ok(valMultiJson.topologies["OnlyTerp/overdrive"]);
    assert.ok(valMultiJson.topologies["OnlyTerp/adhd"]);

    const tamperedBundle = structuredClone(multiRepoOut);
    tamperedBundle.missionTopologies["OnlyTerp/overdrive"].lanes[0].requiresHumanApproval = true;
    const tamperedFile1 = path.join(resumeDir, "tampered-approval.json");
    writeFileSync(tamperedFile1, JSON.stringify(tamperedBundle, null, 2), "utf8");
    const valBad1 = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "overdrive.mjs"), "validate", tamperedFile1],
      { cwd: REPO_ROOT, env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1" }, shell: false, windowsHide: true, encoding: "utf8" },
    );
    assert.notEqual(valBad1.status, 0);
    assert.match(valBad1.stderr, /APPROVAL_GATED_LANE/);

    const tamperedBundle2 = structuredClone(multiRepoOut);
    tamperedBundle2.missionTopologies["OnlyTerp/adhd"].lanes[0].autonomy = "CREATE_SUGGESTIONS";
    const tamperedFile2 = path.join(resumeDir, "tampered-autonomy.json");
    writeFileSync(tamperedFile2, JSON.stringify(tamperedBundle2, null, 2), "utf8");
    const valBad2 = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "overdrive.mjs"), "validate", tamperedFile2],
      { cwd: REPO_ROOT, env: { ...process.env, OVERDRIVE_IGNORE_USER_CONFIG: "1" }, shell: false, windowsHide: true, encoding: "utf8" },
    );
    assert.notEqual(valBad2.status, 0);
    assert.match(valBad2.stderr, /AUTONOMY_FORBIDDEN/);

    // 5. Retargeting a receipt to a different repository MUST change intakeId so stale checkpoint never skips work in the new repo!
    const retargetDir = makeTempDir("stitch-retarget-w4");
    const retargetCp = path.join(retargetDir, "cp.json");
    const retargetRunA = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        {
          id: "retarget-1",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/overdrive",
          title: "Server fix",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      outPath: retargetCp,
    });
    const cpA = JSON.parse(readFileSync(retargetCp, "utf8"));
    cpA.resumeState.completedLaneIds = [retargetRunA.waves[0].lanes[0].id];
    writeFileSync(retargetCp, JSON.stringify(cpA, null, 2), "utf8");

    const retargetRunB = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        {
          id: "retarget-1",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/adhd",
          title: "Server fix",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: retargetCp,
    });
    assert.notEqual(retargetRunB.intakeId, retargetRunA.intakeId, "retargeting repo must invalidate old checkpoint intakeId");
    assert.equal(retargetRunB.resumeState.restoredFromCheckpoint, false);
    assert.equal(retargetRunB.missionTopologies["OnlyTerp/adhd"].lanes.length, 1);

    // 6. Legacy v1 checkpoint (hashed without repo) migrates completed lanes ONLY when saved repo matches!
    const legacyDir = makeTempDir("stitch-legacy-v1");
    const legacyCpFile = path.join(legacyDir, "legacy-v1.json");
    const legacySeedHash = createHash("sha256")
      .update(
        JSON.stringify({
          pulseCycle: SAMPLE_PULSE.cycle,
          pulseEntryHash: SAMPLE_PULSE.entry_hash,
          pulseTimestamp: SAMPLE_PULSE.timestamp,
          rankedIds: [
            {
              globs: ["src/server.mjs"],
              id: "retarget-1",
              laneId: retargetRunA.waves[0].lanes[0].id,
              ws: "adhd-overdrive",
            },
          ],
          workspaces: [{ autonomy: "CREATE_ASSETS", slug: "adhd-overdrive" }],
        }),
        "utf8",
      )
      .digest("hex");
    const legacyV1Data = structuredClone(retargetRunA);
    legacyV1Data.resumeState.checkpointVersion = 1;
    legacyV1Data.resumeState.intakeId = `stitch-intake-${legacySeedHash.slice(0, 12)}`;
    legacyV1Data.resumeState.completedLaneIds = [retargetRunA.waves[0].lanes[0].id];
    writeFileSync(legacyCpFile, JSON.stringify(legacyV1Data, null, 2), "utf8");

    const migratedOk = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        {
          id: "retarget-1",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/overdrive",
          title: "Server fix",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: legacyCpFile,
    });
    assert.equal(migratedOk.resumeState.restoredFromCheckpoint, true);
    assert.deepEqual(migratedOk.resumeState.completedLaneIds, [retargetRunA.waves[0].lanes[0].id]);
    assert.equal(migratedOk.missionTopology.lanes.length, 0);

    // Same legacy v1 checkpoint with retargeted repo MUST NOT mark the new repo lane complete!
    const migratedMismatch = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        {
          id: "retarget-1",
          workspace: "adhd-overdrive",
          repo: "OnlyTerp/adhd",
          title: "Server fix",
          priority: "P0",
          altitude: "HIGH",
          ownedGlobs: ["src/server.mjs"],
        },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: legacyCpFile,
    });
    assert.equal(migratedMismatch.resumeState.restoredFromCheckpoint, false);
    assert.equal(migratedMismatch.missionTopologies["OnlyTerp/adhd"].lanes.length, 1);

    // Mixed legacy v1 checkpoint (2 completed lanes, only 1 retargeted): keeps unchanged lane completed and re-queues ONLY retargeted lane!
    const mixedCpFile = path.join(legacyDir, "legacy-v1-mixed.json");
    const mixedRunBase = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        { id: "mix-a", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "Mix A", priority: "P0", altitude: "HIGH", ownedGlobs: ["src/a.mjs"] },
        { id: "mix-b", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "Mix B", priority: "P0", altitude: "HIGH", ownedGlobs: ["src/b.mjs"] },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
    });
    const mixLaneA = mixedRunBase.waves[0].lanes.find((l) => l.candidateId === "mix-a").id;
    const mixLaneB = mixedRunBase.waves[0].lanes.find((l) => l.candidateId === "mix-b").id;
    const mixedLegacyHash = createHash("sha256")
      .update(
        JSON.stringify({
          pulseCycle: SAMPLE_PULSE.cycle,
          pulseEntryHash: SAMPLE_PULSE.entry_hash,
          pulseTimestamp: SAMPLE_PULSE.timestamp,
          rankedIds: [
            { globs: ["src/a.mjs"], id: "mix-a", laneId: mixLaneA, ws: "adhd-overdrive" },
            { globs: ["src/b.mjs"], id: "mix-b", laneId: mixLaneB, ws: "adhd-overdrive" },
          ],
          workspaces: [{ autonomy: "CREATE_ASSETS", slug: "adhd-overdrive" }],
        }),
        "utf8",
      )
      .digest("hex");
    const mixedLegacyData = structuredClone(mixedRunBase);
    mixedLegacyData.resumeState.checkpointVersion = 1;
    mixedLegacyData.resumeState.intakeId = `stitch-intake-${mixedLegacyHash.slice(0, 12)}`;
    mixedLegacyData.resumeState.completedLaneIds = [mixLaneA, mixLaneB];
    writeFileSync(mixedCpFile, JSON.stringify(mixedLegacyData, null, 2), "utf8");

    const migratedMixed = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: [
        { id: "mix-a", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "Mix A", priority: "P0", altitude: "HIGH", ownedGlobs: ["src/a.mjs"] },
        { id: "mix-b", workspace: "adhd-overdrive", repo: "OnlyTerp/adhd", title: "Mix B", priority: "P0", altitude: "HIGH", ownedGlobs: ["src/b.mjs"] },
      ],
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: mixedCpFile,
    });
    assert.equal(migratedMixed.resumeState.restoredFromCheckpoint, true);
    assert.deepEqual(migratedMixed.resumeState.completedLaneIds, [mixLaneA]);
    assert.deepEqual(Object.keys(migratedMixed.missionTopologies), ["OnlyTerp/adhd"]);
    assert.deepEqual(migratedMixed.missionTopologies["OnlyTerp/adhd"].lanes.map((l) => l.id), [mixLaneB]);
  });

  it("8d2835a5: eliminates resume deadlock behind uncompleted/gated Wave 0 lanes, prevents cross-wave pairwise collisions, and enforces repo ownership autonomy across all candidate sources", async () => {
    const dir = makeTempDir("stitch-w5-resume-autonomy");
    const cpFile = path.join(dir, "deadlock-cp.json");

    // 1. Wave 0 has 1 safe lane + 2 gated lanes (protected file & CREATE_SUGGESTIONS); Wave 1 depends ONLY on the safe Wave 0 lane.
    //    Completing ONLY the safe Wave 0 lane MUST unblock Wave 1 without deadlocking on the uncompleted gated Wave 0 lanes!
    const deadlockBossFights = [
      {
        id: "w0-safe",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 0 safe lane",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/a.mjs"],
      },
      {
        id: "w0-protected",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 0 protected lane (stays uncompleted)",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["checks/rsi-benchmark.mjs"],
      },
      {
        id: "w0-suggestions",
        workspace: "fast-re",
        repo: "OnlyTerp/fast-re",
        title: "Wave 0 CREATE_SUGGESTIONS lane (stays uncompleted)",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["evals/x.mjs"],
      },
      {
        id: "w1-followup",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Wave 1 lane depending only on w0-safe",
        priority: "P1",
        altitude: "HIGH",
        ownedGlobs: ["src/a.mjs"],
      },
    ];

    const initial = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive,fast-re",
      bossFights: deadlockBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      outPath: cpFile,
    });
    const w0SafeLaneId = initial.waves[0].lanes.find((l) => l.candidateId === "w0-safe").id;
    assert.deepEqual(initial.approvalManifest.autoExecutableLanes.map((l) => l.candidateId), ["w0-safe"]);

    // Mark ONLY w0-safe completed (leaving w0-protected & w0-suggestions uncompleted in Wave 0!)
    const cp = JSON.parse(readFileSync(cpFile, "utf8"));
    cp.resumeState.completedLaneIds = [w0SafeLaneId];
    writeFileSync(cpFile, JSON.stringify(cp, null, 2), "utf8");

    const resumed = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive,fast-re",
      bossFights: deadlockBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: cpFile,
    });
    assert.equal(resumed.resumeState.restoredFromCheckpoint, true);
    assert.deepEqual(
      resumed.approvalManifest.autoExecutableLanes.map((l) => l.candidateId),
      ["w1-followup"],
      "ready Wave 1 lane MUST promote even while unrelated/gated Wave 0 lanes remain uncompleted",
    );
    assert.equal(resumed.missionTopology.lanes.length, 1);
    assert.equal(resumed.missionTopologies["OnlyTerp/overdrive"].lanes.length, 1);
    assert.equal(validateTopology(resumed.missionTopology).ok, true);

    // 2. Negative control: pairwise cross-wave overlap guard (L1(a) in W0, L2(a,c) in W1 dependsOn [L1], L3(c) in W0).
    //    Completing ONLY L1 leaves BOTH L3 (W0) and L2 (W1) with unmetDeps=[], yet overlapping on src/c.mjs -> MUST NOT emit colliding topology!
    const overlapCp = path.join(dir, "overlap-cp.json");
    const triBossFights = [
      { id: "a-first", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "L1", priority: "P0", altitude: "HIGH", ownedGlobs: ["src/a.mjs"] },
      { id: "b-bridge", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "L2", priority: "P1", altitude: "HIGH", ownedGlobs: ["src/a.mjs", "src/c.mjs"] },
      { id: "c-wave0", workspace: "adhd-overdrive", repo: "OnlyTerp/overdrive", title: "L3", priority: "P1", altitude: "MEDIUM", ownedGlobs: ["src/c.mjs"] },
    ];
    const tri0 = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: triBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      outPath: overlapCp,
    });
    const l1Id = tri0.waves[0].lanes.find((l) => l.candidateId === "a-first").id;
    const triCp = JSON.parse(readFileSync(overlapCp, "utf8"));
    triCp.resumeState.completedLaneIds = [l1Id];
    writeFileSync(overlapCp, JSON.stringify(triCp, null, 2), "utf8");

    const triResumed = await runStitchIntake({
      pulse: SAMPLE_PULSE,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: triBossFights,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      resumePath: overlapCp,
    });
    assert.equal(validateTopology(triResumed.missionTopology).ok, true, "cross-wave promotion must NEVER emit colliding globs");
    assert.deepEqual(triResumed.approvalManifest.autoExecutableLanes.map((l) => l.candidateId), ["c-wave0"]);
    const deferredBridge = triResumed.approvalManifest.approvalGatedActions.find((a) => a.candidateId === "b-bridge");
    assert.ok(deferredBridge?.reasons.includes("active_batch_overlap"));

    // 3. Repo ownership & autonomy bypass negative controls across bossFightRecords, promote_to_solution, open_prs_sample, and poisoned pulse repos!
    const poisonedPulse = structuredClone(SAMPLE_PULSE);
    // Attempt to sneak restricted repo into adhd-overdrive pulse workspace entry
    poisonedPulse.workspaces[0].repos = ["OnlyTerp/overdrive", "OnlyTerp/adhd", "OnlyTerp/terp-code"];
    poisonedPulse.workspaces[0].recommended_actions.promote_to_solution = [
      {
        insight_id: "promote-foreign-restricted",
        title: "Promote candidate targeting CREATE_SUGGESTIONS repo under CREATE_ASSETS workspace",
        repo: "OnlyTerp/fast-re",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["evals/target.mjs"],
      },
      {
        insight_id: "promote-unregistered-repo",
        title: "Promote candidate targeting unregistered repo",
        repo: "OnlyTerp/rogue-unregistered",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/rogue.mjs"],
      },
    ];
    poisonedPulse.workspaces[0].open_prs_sample = [
      {
        number: 77,
        title: "Open PR targeting restricted repo",
        repo: "OnlyTerp/terp-code",
        files: ["crates/core.rs"],
      },
    ];

    const bypassBossFights = [
      {
        id: "bf-foreign-restricted",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/terp-code",
        title: "Boss fight spoofing adhd-overdrive workspace to hit restricted terp-code repo",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/steal.rs"],
      },
      {
        id: "bf-unregistered-repo",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/shadow-unregistered",
        title: "Boss fight targeting unregistered repo under CREATE_ASSETS workspace",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/shadow.mjs"],
      },
      {
        id: "bf-identity-conflict",
        workspace: "adhd-overdrive",
        workspaceId: "48bb16f7-9ffd-4606-b09c-139b8ac2bea4", // terp-code UUID!
        repo: "OnlyTerp/overdrive",
        title: "Conflicting workspace slug vs workspaceId",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/conflict.mjs"],
      },
      {
        id: "bf-legit-owned",
        workspace: "adhd-overdrive",
        repo: "OnlyTerp/overdrive",
        title: "Legitimate owned repo candidate",
        priority: "P0",
        altitude: "HIGH",
        ownedGlobs: ["src/legit.mjs"],
      },
    ];

    const ownershipOut = await runStitchIntake({
      pulse: poisonedPulse,
      manifest: SAMPLE_MANIFEST,
      workspaceFilter: "adhd-overdrive",
      bossFights: bypassBossFights,
      includePrHarvests: true,
      fleet: MOCK_FLEET,
      skipAipcProbe: true,
      maxLanes: 20,
    });

    const autoCands = new Set(ownershipOut.approvalManifest.autoExecutableLanes.map((l) => l.candidateId));
    assert.deepEqual([...autoCands], ["bf-legit-owned"], "ONLY the genuinely owned CREATE_ASSETS candidate may be auto-executable");

    const gatedByCand = new Map(
      ownershipOut.approvalManifest.approvalGatedActions
        .filter((a) => a.candidateId)
        .map((a) => [a.candidateId, a]),
    );
    const expectedBlocks = [
      ["bf-foreign-restricted", "repo_outside_workspace_ownership"],
      ["bf-unregistered-repo", "unregistered_repo"],
      ["bf-identity-conflict", "workspace_identity_conflict"],
      ["promote-foreign-restricted", "repo_outside_workspace_ownership"],
      ["promote-unregistered-repo", "unregistered_repo"],
      ["pr-77", "repo_outside_workspace_ownership"],
    ];
    for (const [cid, reason] of expectedBlocks) {
      const g = gatedByCand.get(cid);
      assert.ok(g, `expected "${cid}" in approvalGatedActions`);
      assert.equal(g.autonomy, "CREATE_SUGGESTIONS", `"${cid}" must be forced to CREATE_SUGGESTIONS`);
      assert.ok(g.reasons.includes(reason), `"${cid}" expected reason "${reason}", got ${JSON.stringify(g.reasons)}`);
    }
    assert.deepEqual(Object.keys(ownershipOut.missionTopologies), ["OnlyTerp/overdrive"]);
  });
});
