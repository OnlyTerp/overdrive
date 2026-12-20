import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { planPodTournament } from "../src/adhd-bridge.mjs";
import {
  ASSISTANT_IDS,
  buildAssistantAssignment,
  evaluateAccountPool,
  mergeTeamBriefIntoPool,
  parseBriefTimestamp,
  readAccountPool,
  readTeamBrief,
  selectAssistantForRole,
  summarizeDegradedAccounts,
} from "../src/assistants.mjs";
import {
  DEFAULT_CLAUDE_CLOUD_CAPS,
  archiveDevinSandbox,
  claimSingleAttemptKey,
  detectRepoUrlCredentials,
  dispatchCloudWorker,
  execInDevinSandbox,
  ingestCloudArtifact,
  pollCloudJob,
  redactSecrets,
  scanForSecrets,
  spawnDevinSandbox,
  stripRepoUrlCredentials,
} from "../src/cloud-fleet.mjs";
import { createToolHandler } from "../src/mcp.mjs";
import {
  assertModelPolicy,
  detectFleet,
  resolveMissionRouting,
} from "../src/routing.mjs";
import { OverdriveStore } from "../src/store.mjs";
import { provisionWorktrees } from "../src/worktree.mjs";
import { defaultTestScratchBase } from "../src/paths.mjs";

const TEST_SCRATCH_BASE = defaultTestScratchBase();
mkdirSync(TEST_SCRATCH_BASE, { recursive: true });

const cleanupFns = [];
afterEach(() => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop();
    try {
      fn();
    } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(TEST_SCRATCH_BASE, `${prefix}-`));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGit(repo, ...argv) {
  const r = spawnSync("git", ["-C", repo, ...argv], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`git ${argv.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r;
}

function initTempGitRepo() {
  const repo = makeTempDir("cf-repo");
  runGit(repo, "init");
  runGit(repo, "config", "user.email", "cloud-fleet-test@example.com");
  runGit(repo, "config", "user.name", "Cloud Fleet Test");
  runGit(repo, "config", "core.autocrlf", "false");

  mkdirSync(path.join(repo, "src", "core"), { recursive: true });
  writeFileSync(path.join(repo, "src", "contracts.mjs"), "export const CONTRACT_VER = 1;\n", "utf8");
  writeFileSync(path.join(repo, "src", "core", "worker.mjs"), "export const run = () => 'v1';\n", "utf8");
  runGit(repo, "add", "-A");
  runGit(repo, "commit", "-m", "initial commit");
  return repo;
}

describe("cloud-fleet: no-double-spend guard, branch binding, secret checks & Devin VM wrapper", () => {
  it("enforces DEFAULT_CLAUDE_CLOUD_CAPS, single-attempt ledger idempotency, and never auto-retries", () => {
    assert.deepEqual(DEFAULT_CLAUDE_CLOUD_CAPS, {
      "claude-opus-5-5": 10,
      "claude-sonnet-5-5": 10,
      "fable-2": 20,
    });

    const repo = initTempGitRepo();
    const dataDir = makeTempDir("cf-store");
    const ledgerDir = makeTempDir("cf-ledger");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({
      title: "Cloud Fleet Guard",
      goal: "Verify single-attempt ledger guard",
      repoRoot: repo,
      routingMode: "playbook-auto",
    });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "engine",
          title: "Engine lane",
          brief: "Implement core worker upgrade",
          complexity: "hard",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
        },
      ],
    });

    let calls = 0;
    let capturedArgs = null;
    let reservedObservedBeforeSpawn = false;
    const mockRunner = (_cmd, args) => {
      calls++;
      capturedArgs = args;
      // Ledger file MUST already exist as `reserved` before runner spawns.
      for (const f of readdirSync(ledgerDir)) {
        const rec = JSON.parse(readFileSync(path.join(ledgerDir, f), "utf8"));
        if (rec.laneId === "engine" && rec.status === "reserved") {
          reservedObservedBeforeSpawn = true;
        }
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          status: "spawned",
          route: "omp:1",
          account: "acct-1",
          trigger_id: "trig_abc123",
          session_id: "cse_xyz789",
          link: "https://claude.ai/code/session_xyz789",
          model: "claude-opus-5-5",
        }),
        stderr: "",
      };
    };

    // First verify standalone claimSingleAttemptKey and duplicate rejection
    const c1 = claimSingleAttemptKey("standalone-slug", "lane-a", "claude-cloud", ledgerDir);
    assert.equal(c1.status, "reserved");
    assert.equal(existsSync(c1.recordPath), true);
    assert.throws(
      () => claimSingleAttemptKey("standalone-slug", "lane-a", "claude-cloud", ledgerDir),
      /CLOUD_SPAWN_ALREADY_ATTEMPTED/,
    );

    const dispatched = dispatchCloudWorker(store, m.id, "engine", {
      provider: "claude-cloud",
      model: "fable-2",
      prompt: "Upgrade src/core/worker.mjs cleanly",
      ledgerDir,
      scriptPath: "C:/mock/claude-cloud.ps1",
      runner: mockRunner,
    });
    assert.equal(calls, 1);
    assert.equal(reservedObservedBeforeSpawn, true);
    assert.equal(dispatched.status, "dispatched");
    assert.equal(dispatched.cap, 20);
    assert.equal(dispatched.outputBranch, `cloud/${m.slug}-engine`);
    assert.match(dispatched.boundPrompt, new RegExp(`cloud/${m.slug}-engine`));
    assert.ok(capturedArgs.includes("-Cap") && capturedArgs.includes("20"));
    assert.equal(dispatched.jobRef.triggerId, "trig_abc123");
    assert.equal(dispatched.jobRef.sessionId, "cse_xyz789");

    const ledgerContent = JSON.parse(readFileSync(dispatched.ledgerPath, "utf8"));
    assert.equal(ledgerContent.status, "dispatched");

    // Second dispatch for same (missionId, laneId, provider) MUST refuse with CLOUD_SPAWN_ALREADY_ATTEMPTED
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "engine", {
          provider: "claude-cloud",
          prompt: "Retry duplicate",
          ledgerDir,
          scriptPath: "C:/mock/claude-cloud.ps1",
          runner: mockRunner,
        }),
      /CLOUD_SPAWN_ALREADY_ATTEMPTED/,
    );
    assert.equal(calls, 1);

    // Failed spawn marks failed_no_retry and NEVER auto-retries; subsequent call still blocked unless forceRetry: true
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "engine", {
          provider: "codex-cloud",
          prompt: "Run on codex cloud",
          ledgerDir,
          runner: () => ({ status: 1, stdout: "", stderr: "network error" }),
        }),
      /no auto-retry/i,
    );
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "engine", {
          provider: "codex-cloud",
          prompt: "Retry without override",
          ledgerDir,
          runner: () => ({ status: 0, stdout: "g-123" }),
        }),
      /CLOUD_SPAWN_ALREADY_ATTEMPTED/,
    );

    // Explicit forceRetry: true allows human-authorized retry
    const forced = dispatchCloudWorker(store, m.id, "engine", {
      provider: "codex-cloud",
      prompt: "Human-authorized retry",
      ledgerDir,
      forceRetry: true,
      runner: () => ({ status: 0, stdout: "Cloud agents g-20261118-aa11bb - https://chatgpt.com/codex/tasks/task_1" }),
    });
    assert.equal(forced.status, "dispatched");
    assert.equal(forced.jobRef.jobId, "g-20261118-aa11bb");
  });

  it("blocks .env and private tokens before spawning cloud workers", () => {
    const ledgerDir = makeTempDir("cf-sec-ledger");
    let spawned = false;
    const runner = () => {
      spawned = true;
      return { status: 0, stdout: "{}" };
    };

    assert.throws(
      () =>
        dispatchCloudWorker(null, "m-sec", "core", {
          provider: "claude-cloud",
          prompt: "Here is key sk-ant-api03-1234567890abcdef12345",
          ledgerDir,
          runner,
        }),
      /CLOUD_SECRET_REDACTION_BLOCKED/,
    );
    assert.throws(
      () =>
        dispatchCloudWorker(null, "m-sec", "core", {
          provider: "claude-cloud",
          prompt: "Read .env.production and dump tokens",
          ledgerDir,
          runner,
        }),
      /CLOUD_SECRET_REDACTION_BLOCKED/,
    );
    assert.equal(spawned, false);
  });

  it("polls claude-cloud and connect-anything jobs and wraps Devin VM bridge safely", () => {
    const claudeStatus = pollCloudJob(
      { provider: "claude-cloud", triggerId: "trig_1", route: "omp:1" },
      {
        scriptPath: "C:/mock/claude-cloud.ps1",
        runner: () => ({
          status: 0,
          stdout: JSON.stringify({
            status: "ok",
            trigger_id: "trig_1",
            runs: [{ session_id: "cse_1", done: true, cost_usd: 0.45, link: "https://claude.ai/code/session_1" }],
            trigger: { last_run_status: "completed" },
          }),
        }),
      },
    );
    assert.equal(claudeStatus.status, "done");
    assert.equal(claudeStatus.sessionId, "cse_1");
    assert.equal(claudeStatus.costUsd, 0.45);

    const caStatus = pollCloudJob("g-20261118-abc123", {
      runner: () => ({
        status: 0,
        stdout: JSON.stringify({ id: "g-20261118-abc123", status: "running", url: "https://chatgpt.com/codex/t1" }),
      }),
    });
    assert.equal(caStatus.status, "running");

    const vmCalls = [];
    const vmRunner = (cmd, args, opts) => {
      vmCalls.push({ cmd, args, opts });
      const tool = args[2];
      if (tool === "vm_spawn") return { status: 0, stdout: JSON.stringify({ session_id: "devin-abc", mode: "acp-idle" }) };
      if (tool === "vm_exec") return { status: 0, stdout: JSON.stringify({ exit_code: 0, stdout: "VM_OK" }) };
      return { status: 0, stdout: JSON.stringify({ archived: [{ session_id: "devin-abc", archived: true }] }) };
    };
    const vm = spawnDevinSandbox({ platform: "linux", bridgePath: "/mock/bridge.mjs", runner: vmRunner });
    assert.equal(vm.session_id, "devin-abc");
    const execOut = execInDevinSandbox("devin-abc", "echo hi", { bridgePath: "/mock/bridge.mjs", runner: vmRunner });
    assert.equal(execOut.stdout, "VM_OK");
    const archOut = archiveDevinSandbox("devin-abc", { bridgePath: "/mock/bridge.mjs", runner: vmRunner });
    assert.equal(archOut.archived[0].archived, true);
    assert.equal(vmCalls.every((c) => c.opts.shell === false && c.opts.windowsHide === true), true);
  });
});

describe("cloud-fleet: SHA-256 patch ingest, branch ingest & contract tamper protection", () => {
  it("applies SHA-256 verified patches, rejects PATCH_SHA_MISMATCH before writing, and blocks contract mutations", () => {
    const repo = initTempGitRepo();
    const dataDir = makeTempDir("ing-data");
    const wtBase = makeTempDir("ing-wt");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
    });

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "Ingest Check", goal: "Verify SHA256 ingest", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
    });
    store.freezeContracts(m.id);
    const { mission: frozen } = provisionWorktrees(store, m.id);
    const coreWt = frozen.lanes[0].worktreePath;

    const validPatch = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v1';",
      "+export const run = () => 'v2-cloud';",
      "",
    ].join("\n");
    const validSha = createHash("sha256").update(Buffer.from(validPatch, "utf8")).digest("hex");

    // 1. Tampered digest -> MUST throw PATCH_SHA_MISMATCH before modifying worktree
    assert.throws(
      () =>
        ingestCloudArtifact(store, m.id, "core", {
          patchText: validPatch,
          expectedSha256: "0".repeat(64),
        }),
      /PATCH_SHA_MISMATCH/,
    );
    assert.match(readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8"), /'v1'/);

    // 2. Patch touching frozen sharedContract -> MUST throw CONTRACT_TAMPERED before writing
    const contractPatch = [
      "diff --git a/src/contracts.mjs b/src/contracts.mjs",
      "--- a/src/contracts.mjs",
      "+++ b/src/contracts.mjs",
      "@@ -1 +1 @@",
      "-export const CONTRACT_VER = 1;",
      "+export const CONTRACT_VER = 999;",
      "",
    ].join("\n");
    const contractSha = createHash("sha256").update(Buffer.from(contractPatch, "utf8")).digest("hex");
    assert.throws(
      () =>
        ingestCloudArtifact(store, m.id, "core", {
          patchText: contractPatch,
          expectedSha256: contractSha,
        }),
      /CONTRACT_TAMPERED/,
    );
    assert.match(readFileSync(path.join(coreWt, "src", "contracts.mjs"), "utf8"), /CONTRACT_VER = 1/);

    // 3. Valid SHA-256 patch -> applies cleanly & records cloud_ingested event
    const ok = ingestCloudArtifact(store, m.id, "core", {
      patchText: validPatch,
      expectedSha256: validSha,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.sha256, validSha);
    assert.match(readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8"), /'v2-cloud'/);

    const events = store.listMissionEvents(m.id, { afterSeq: 0, limit: 50 }).events;
    assert.ok(events.some((e) => e.type === "cloud_ingested" && e.laneId === "core"));

    // 4. Branch ingest from cloud/* branch
    runGit(repo, "checkout", "-b", `cloud/${m.slug}-core`, frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "core", "from-branch.mjs"), "export const branchCloud = true;\n", "utf8");
    runGit(repo, "add", "src/core/from-branch.mjs");
    runGit(repo, "commit", "-m", "cloud branch work");
    runGit(repo, "checkout", "-");

    const branchOut = ingestCloudArtifact(store, m.id, "core", { branchRef: `cloud/${m.slug}-core` });
    assert.equal(branchOut.ok, true);
    assert.equal(existsSync(path.join(coreWt, "src", "core", "from-branch.mjs")), true);
  });
});

describe("assistants: account_pool freshness, 80% cap, role selection & safe assignment", () => {
  it("excludes stale (>24h), exhausted, unavailable, and >=80% used accounts strictly", () => {
    const dir = makeTempDir("pool-dir");
    const poolPath = path.join(dir, "account_pool.json");
    const now = new Date("2026-11-18T12:00:00Z");

    writeFileSync(
      poolPath,
      JSON.stringify({
        updated_at: "2026-11-18T11:30:00Z",
        accounts: {
          muse_ai: { provider: "muse", status: "ok", quota_remaining: 0.95, used_percent: 12, observed_at: "2026-11-18T11:45:00Z" },
          dot: { provider: "openai", status: "ok", quota_remaining: 0.8, used_percent: 25, observed_at: "2026-11-18T11:45:00Z" },
          dot2: { provider: "openai", status: "ok", quota_remaining: 0.7, used_percent: 80, observed_at: "2026-11-18T11:45:00Z" },
          grokbot: { provider: "xai", status: "ok", quota_remaining: 0.5, used_percent: 40, observed_at: "2026-11-16T10:00:00Z" },
          claude_dead: { provider: "anthropic", status: "402", quota_remaining: 0.5, observed_at: "2026-11-18T11:45:00Z" },
          swe_zero: { provider: "devin", status: "ok", quota_remaining: 0, observed_at: "2026-11-18T11:45:00Z" },
        },
      }),
      "utf8",
    );

    const pool = readAccountPool({ poolPath, now });
    assert.equal(pool.available, true);
    assert.equal(pool.accounts.muse_ai.eligible, true);
    assert.equal(pool.accounts.dot.eligible, true);
    assert.equal(pool.accounts.dot2.eligible, false);
    assert.equal(pool.accounts.dot2.reason, "window_usage_high");
    assert.equal(pool.accounts.grokbot.eligible, false);
    assert.equal(pool.accounts.grokbot.reason, "observation_stale");
    assert.equal(pool.accounts.claude_dead.eligible, false);
    assert.equal(pool.accounts.swe_zero.eligible, false);

    // Role selection respects preferences + freshness
    const resResearch = selectAssistantForRole("research", { pool });
    assert.equal(resResearch.selected, "muse_ai");
    assert.equal(resResearch.verified, false); // Not in teamBrief -> never falsely marked verified

    const resAstra = selectAssistantForRole("astra", { pool });
    assert.equal(resAstra.selected, "dot");

    // X/web research falls back from stale grokbot to fresh muse_ai
    const resX = selectAssistantForRole("x_research", { pool });
    assert.equal(resX.selected, "muse_ai");

    // Fresh grokbot wins for x_research
    const freshPool = {
      ...pool,
      accounts: {
        ...pool.accounts,
        grokbot: { ...pool.accounts.grokbot, eligible: true, reason: "available_from_reported_snapshot", observedAt: "2026-11-18T11:45:00Z" },
      },
    };
    const resXFresh = selectAssistantForRole("x_research", { pool: freshPool });
    assert.equal(resXFresh.selected, "grokbot");

    // Missing team_cli fails cleanly without throwing
    const missingBrief = readTeamBrief({ scriptPath: path.join(dir, "nope.py") });
    assert.equal(missingBrief.available, false);
    assert.equal(missingBrief.reason, "team_cli_missing");

    // Mocked team_cli brief works and sets verified when listed in members
    const okBrief = readTeamBrief({
      runner: () => ({
        status: 0,
        stdout: JSON.stringify({ as_of: 1795000000, members: [{ id: "muse_ai", name: "Muse AI", wake: "webhook" }], team: [], recent_notes: [] }),
      }),
    });
    assert.equal(okBrief.available, true);
    assert.equal(okBrief.untrusted, true);
    const verifiedSelect = selectAssistantForRole("audit", { pool, teamBrief: okBrief });
    assert.equal(verifiedSelect.selected, "muse_ai");
    assert.equal(verifiedSelect.verified, true);

    // Assignment descriptor validates target and never auto-dispatches
    for (const id of ASSISTANT_IDS) {
      const spec = buildAssistantAssignment({ to: id, goal: "Audit partition logic", folder: "/workspace/overdrive", key: "k1" });
      assert.equal(spec.autoDispatched, false);
      assert.equal(spec.executed, false);
      assert.equal(spec.mcp.tool, "assistant_assign");
    }
    assert.throws(() => buildAssistantAssignment({ to: "invalid_bot", goal: "x" }), /Invalid assistant/);
  });
});

describe("routing: preferCloud, devin-vm/cloud-agent offload & exhausted fallback", () => {
  const cloudFleet = {
    harnesses: {
      antigravity: { installed: true, family: "google" },
      codex: { installed: true, family: "openai" },
      claude: { installed: true, family: "anthropic" },
      devin: { installed: true, family: "devin" },
    },
    infra: {
      aipc: { ready: true, path: "/opt/remote-offload/offload.py" },
      claudeCloud: { ready: true, path: "/opt/claude-cloud/claude-cloud.ps1" },
      codexCloud: { ready: true, command: "codex" },
      devinVm: { ready: true, path: "/opt/cloud-vm/bridge.mjs" },
    },
  };

  it("routes parallel hard lanes to claude-cloud/codex-cloud when preferCloud is enabled and honors all 6 OFFLOAD_MODES", () => {
    const lanes = [
      { id: "l1", complexity: "hard", ownedGlobs: ["src/a/**"], verifyCmd: "node -v", offload: "auto" },
      { id: "l2", complexity: "hard", ownedGlobs: ["src/b/**"], verifyCmd: "node -v", offload: "cloud-agent" },
      { id: "l3", complexity: "standard", ownedGlobs: ["src/c/**"], verifyCmd: "node -v", offload: "devin-vm" },
      { id: "l4", complexity: "fast", ownedGlobs: ["src/d/**"], verifyCmd: "node -v", offload: "aipc-gpu" },
      { id: "l5", complexity: "fast", ownedGlobs: ["src/e/**"], verifyCmd: "node -v", offload: "local" },
    ];
    const routed = resolveMissionRouting({ routingMode: "playbook-auto", activeHarness: "antigravity" }, lanes, cloudFleet, { preferCloud: true });
    assert.equal(routed.lanes[0].worker.dispatch, "claude-cloud");
    assert.equal(routed.lanes[0].effectiveOffload, "cloud-agent");
    assert.equal(routed.lanes[1].worker.dispatch, "codex-cloud");
    assert.equal(routed.lanes[1].effectiveOffload, "cloud-agent");
    assert.equal(routed.lanes[2].worker.harness, "devin");
    assert.equal(routed.lanes[2].worker.model, "swe-2");
    assert.equal(routed.lanes[2].effectiveOffload, "devin-vm");
    assert.equal(routed.lanes[3].worker.model, "swe-2-flash");
    assert.equal(routed.lanes[3].effectiveOffload, "aipc --gpu");
    assert.equal(routed.lanes[4].effectiveOffload, "local");
    for (const l of routed.lanes) {
      assert.equal(l.verifier.crossFamily, true);
      assert.notEqual(l.verifier.family, l.worker.family);
    }
  });

  it("skips exhausted / >=80% / stale primary accounts and falls back cleanly while rejecting banned models", () => {
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const pool = {
      updated_at: nowIso,
      accounts: {
        claude_1_200: { provider: "anthropic", status: "ok", quota_remaining: 0.2, used_percent: 88, fallback_model: "claude-opus-5-5", observed_at: nowIso },
        chatgpt_500: { provider: "openai", status: "402", quota_remaining: 0.0, fallback_model: "gpt-6-astra", observed_at: nowIso },
        chatgpt_200: { provider: "openai", status: "ok", quota_remaining: 0.6, used_percent: 20, fallback_model: "gpt-6.1-sol", observed_at: nowIso },
        swe2: { provider: "devin", status: "ok", quota_remaining: 1.0, observed_at: staleIso },
      },
    };
    const lanes = [
      { id: "core", complexity: "hard", ownedGlobs: ["src/core/**"], verifyCmd: "node -v", offload: "auto" },
      { id: "api", complexity: "standard", ownedGlobs: ["src/api/**"], verifyCmd: "node -v", offload: "auto" },
    ];
    const routed = resolveMissionRouting({ routingMode: "playbook-auto", activeHarness: "antigravity" }, lanes, cloudFleet, {
      preferCloud: true,
      accountPool: pool,
    });
    // Anthropic is >=80% -> claude-cloud skipped, picks codex-cloud using fallback account chatgpt_200!
    assert.equal(routed.lanes[0].worker.dispatch, "codex-cloud");
    assert.equal(routed.lanes[0].worker.account, "chatgpt_200");
    assert.equal(routed.lanes[0].worker.fallbackSelected, true);
    // Devin is stale -> standard lane falls back to codex-cloud chatgpt_200!
    assert.equal(routed.lanes[1].worker.dispatch, "codex-cloud");

    assert.throws(() => assertModelPolicy({ harness: "claude", model: "kimi-k2" }), /Policy violation/);
    assert.throws(() => assertModelPolicy({ harness: "omp", provider: "lithos", model: "gpt-6" }), /Policy violation/);
    assert.throws(() => assertModelPolicy({ harness: "codex", model: "gemini-4-carbon" }), /only run inside Antigravity/);

    const det = detectFleet({
      claudeCloud: "C:/fake/claude-cloud.ps1",
      codexCloud: true,
      devinVm: "/fake/bridge.mjs",
      accountPool: pool,
    });
    assert.equal(det.infra.claudeCloud.ready, true);
    assert.equal(det.infra.codexCloud.ready, true);
    assert.equal(det.infra.devinVm.ready, true);
    assert.equal(det.infra.accountPool.summary.eligible, 1);
  });
});

describe("adhd-bridge: planPodTournament", () => {
  it("plans single-pod for <=5 thinkers and 2-pass multi-pod tournament with dedicated trackers + 4-judge Apex for >=6", () => {
    assert.throws(() => planPodTournament({ totalThinkers: 0 }), /\[1, 40\]/);
    assert.throws(() => planPodTournament({ totalThinkers: 41 }), /\[1, 40\]/);

    const single = planPodTournament({ goal: "Small kernel", totalThinkers: 4 });
    assert.equal(single.mode, "single-pod");
    assert.equal(single.pass1Pods.length, 1);
    assert.equal(single.pass1Pods[0].configuration.thinkers.length, 4);
    assert.ok(single.pass1Pods[0].configuration.tracker);
    assert.equal(single.pass2Apex, null);

    const mega = planPodTournament({ goal: "Overdrive v0.3", totalThinkers: 24, podSize: 5, activeHarness: "antigravity" });
    assert.equal(mega.mode, "two-pass-tournament");
    assert.ok(mega.pass1Pods.length >= 4);
    let total = 0;
    const podFocuses = new Set();
    for (const pod of mega.pass1Pods) {
      assert.ok(pod.thinkerCount >= 4 && pod.thinkerCount <= 6);
      assert.equal(pod.configuration.thinkers.length, pod.thinkerCount);
      assert.ok(pod.configuration.tracker?.modelId, "Every pod must have its own dedicated fast tracker");
      assert.ok(!podFocuses.has(pod.focus), "Pod lenses must be disjoint");
      podFocuses.add(pod.focus);
      total += pod.thinkerCount;
    }
    assert.equal(total, 24);

    assert.ok(mega.pass2Apex);
    assert.equal(mega.pass2Apex.judgeCount, 4);
    assert.equal(mega.pass2Apex.configuration.thinkers.length, 4);
    assert.equal(mega.pass2Apex.seedMode, "context");
    assert.equal(mega.pass2Apex.contextFiles.length, mega.pass1Pods.length);
    assert.deepEqual(mega.pass2Apex.requiredOutputKeys, [
      "sharedContracts",
      "lanes",
      "ownedRegions",
      "gates",
      "ratchet",
    ]);
    const judgeFamilies = new Set(mega.pass2Apex.configuration.thinkers.map((j) => j.family));
    assert.ok(judgeFamilies.size >= 2, "Apex judges must span multiple model families");

    // Non-antigravity harness never emits antigravity/gemini-4-* models
    const codexMega = planPodTournament({ goal: "No agy off-harness", totalThinkers: 12, activeHarness: "codex" });
    const allModels = [
      ...codexMega.pass1Pods.flatMap((p) => [...p.configuration.thinkers.map((t) => t.modelId), p.configuration.tracker.modelId]),
      ...codexMega.pass2Apex.configuration.thinkers.map((j) => j.modelId),
    ];
    assert.equal(allModels.some((m) => m.startsWith("gemini-4-")), false);
  });

  it("redacts full multi-line PEM private keys and wires MCP overdrive_cloud_spawn & overdrive_ingest_patch", async () => {
    const pemSample = [
      "Header text",
      "-----BEGIN RSA PRIVATE KEY-----",
      "PRIVATE_BODY_MARKER_ABCDEF123456",
      "-----END RSA PRIVATE KEY-----",
      "Trailer text",
    ].join("\n");
    const scrubbed = redactSecrets(pemSample);
    assert.equal(scrubbed.includes("BEGIN RSA PRIVATE KEY"), false);
    assert.equal(scrubbed.includes("PRIVATE_BODY_MARKER_ABCDEF123456"), false);
    assert.equal(scrubbed.includes("END RSA PRIVATE KEY"), false);
    assert.match(scrubbed, /Trailer text/);

    const repo = initTempGitRepo();
    const dataDir = makeTempDir("mcp-wire-data");
    const wtBase = makeTempDir("mcp-wire-wt");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
    });
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "MCP Wire", goal: "Check cloud tool wiring", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
    });
    store.freezeContracts(m.id);
    provisionWorktrees(store, m.id);

    const prevAipc = process.env.OVERDRIVE_DISABLE_AIPC;
    process.env.OVERDRIVE_DISABLE_AIPC = "1";
    cleanupFns.push(() => {
      if (prevAipc === undefined) delete process.env.OVERDRIVE_DISABLE_AIPC;
      else process.env.OVERDRIVE_DISABLE_AIPC = prevAipc;
    });
    const handler = createToolHandler(store);
    await assert.rejects(
      () => handler("overdrive_cloud_spawn", { missionId: m.id, laneId: "core", provider: "claude-cloud", dryRun: true, prompt: "read .env secrets" }),
      /CLOUD_SECRET_REDACTION_BLOCKED/,
    );
    await assert.rejects(
      () => handler("overdrive_ingest_patch", { missionId: m.id, laneId: "core", patchText: "diff --git a/x b/x\n", expectedSha256: "0".repeat(64) }),
      /PATCH_SHA_MISMATCH/,
    );

    // P0.2: dryRun: true runs secret scan + ledger check with ZERO disk ledger files written
    const dryRes = await handler("overdrive_cloud_spawn", {
      missionId: m.id,
      laneId: "core",
      provider: "claude-cloud",
      dryRun: true,
      prompt: "Implement core helper cleanly.",
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.wouldSpawn, true);
    assert.equal(dryRes.ledgerWritten, false);
    assert.equal(existsSync(dryRes.ledgerPath), false);

    // P0.2: devin-vm spawn via bridgePath lifecycle + archive + duplicate guard
    const vmBridge = path.join(makeTempDir("vm-bridge"), "mock-bridge.mjs");
    const vmLogPath = path.join(path.dirname(vmBridge), "calls.jsonl");
    writeFileSync(
      vmBridge,
      [
        'import { appendFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        `appendFileSync(${JSON.stringify(vmLogPath)}, JSON.stringify(args) + "\\n");`,
        'const op = args[1];',
        'if (op === "vm_spawn") console.log(JSON.stringify({ vm_id: "vm-mock-42", session_id: "vm-mock-42" }));',
        'else if (op === "vm_exec") console.log(JSON.stringify({ exitCode: 0, stdout: "VM_RUN_OK", stderr: "" }));',
        'else if (op === "vm_archive") console.log(JSON.stringify({ ok: true }));',
      ].join("\n"),
      "utf8",
    );
    const vmLedgerDir = makeTempDir("vm-ledger");
    const prevLedgerDir = process.env.OVERDRIVE_CLOUD_LEDGER;
    process.env.OVERDRIVE_CLOUD_LEDGER = vmLedgerDir;
    cleanupFns.push(() => {
      if (prevLedgerDir === undefined) delete process.env.OVERDRIVE_CLOUD_LEDGER;
      else process.env.OVERDRIVE_CLOUD_LEDGER = prevLedgerDir;
    });

    const vmSpawn = await handler("overdrive_cloud_spawn", {
      missionId: m.id,
      laneId: "core",
      provider: "devin-vm",
      bridgePath: vmBridge,
      command: "echo hi",
    });
    assert.equal(vmSpawn.ok, true);
    assert.equal(vmSpawn.status, "dispatched");
    assert.equal(vmSpawn.jobRef.sessionId, "vm-mock-42");
    assert.equal(vmSpawn.vmArchived, true);
    assert.equal(existsSync(vmSpawn.ledgerPath), true);
    const bridgeCalls = readFileSync(vmLogPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(bridgeCalls.map((c) => c[1]), ["vm_spawn", "vm_exec", "vm_archive"]);

    await assert.rejects(
      () => handler("overdrive_cloud_spawn", { missionId: m.id, laneId: "core", provider: "devin-vm", bridgePath: vmBridge, command: "echo hi" }),
      /CLOUD_SPAWN_ALREADY_ATTEMPTED/,
    );

    // P0.2: overdrive_ingest_patch with runVerify: true applies patch AND executes auditAndVerifyLane
    const patchText = [
      "diff --git a/src/core/engine.mjs b/src/core/engine.mjs",
      "index e69de29..d00491f 100644",
      "--- a/src/core/engine.mjs",
      "+++ b/src/core/engine.mjs",
      "@@ -1 +1 @@",
      "-export const engine = () => 1;",
      "+export const engine = () => 2;",
      "",
    ].join("\n");
    const patchSha = createHash("sha256").update(patchText, "utf8").digest("hex");
    // Ensure initial engine.mjs matches patch context or patch a new file
    const addPatch = [
      "diff --git a/src/core/added.mjs b/src/core/added.mjs",
      "new file mode 100644",
      "index 0000000..0cfbf08",
      "--- /dev/null",
      "+++ b/src/core/added.mjs",
      "@@ -0,0 +1 @@",
      "+export const added = 2;",
      "",
    ].join("\n");
    const addSha = createHash("sha256").update(addPatch, "utf8").digest("hex");
    assert.ok(patchSha && addSha);
    const ingRes = await handler("overdrive_ingest_patch", {
      missionId: m.id,
      laneId: "core",
      patchText: addPatch,
      expectedSha256: addSha,
      runVerify: true,
    });
    assert.equal(ingRes.ok, true);
    assert.ok(ingRes.verify, "runVerify: true must execute auditAndVerifyLane");
    assert.equal(ingRes.verify.ok, true);
    assert.equal(ingRes.verify.scopeOk, true);
  });

  it("emits routingWarnings on stale account_pool.json, overlays team_cli brief windows safely, and enforces local_cli_free_unless_denied", () => {
    const staleDate = new Date("2026-10-30T03:00:00Z");
    const freshNow = new Date("2026-11-18T12:00:00Z");
    const rawPool = {
      updated_at: staleDate.toISOString(),
      accounts: {
        claude_1: { provider: "anthropic", status: "available", quota_remaining: 500, observed_at: staleDate.toISOString() },
        grok_main: { provider: "xai", status: "403 parked", quota_remaining: 100, observed_at: staleDate.toISOString() },
        devin_pro: { provider: "devin", status: "available", quota_remaining: 90, observed_at: staleDate.toISOString() },
      },
    };
    const evaluated = readAccountPool({
      poolPath: (() => {
        const d = makeTempDir("stale-pool");
        const p = path.join(d, "account_pool.json");
        writeFileSync(p, JSON.stringify(rawPool), "utf8");
        return p;
      })(),
      now: freshNow,
    });
    assert.equal(evaluated.summary.eligible, 0);
    const deg = summarizeDegradedAccounts(evaluated);
    assert.equal(deg.degradedAccounts.length, 3);
    assert.ok(deg.routingWarnings.some((w) => /0\/3 eligible/.test(w)));

    // team_cli brief with "not measured" must NOT restore eligibility
    const unmeasuredBrief = {
      available: true,
      asOf: Math.floor(freshNow.getTime() / 1000),
      usage: { note: "not measured", windows: [] },
    };
    const afterUnmeasured = mergeTeamBriefIntoPool(evaluated, unmeasuredBrief, { now: freshNow });
    assert.equal(afterUnmeasured.summary.eligible, 0);

    // team_cli brief with fresh numeric windows (<80%) restores active stale accounts, NEVER overrides 403/retired
    const measuredBrief = {
      available: true,
      asOf: Math.floor((freshNow.getTime() - 60_000) / 1000),
      usage: {
        windows: [
          ["claude_code", "5h", 0.25],
          ["xai", "5h", 0.1],
        ],
      },
    };
    const merged = mergeTeamBriefIntoPool(evaluated, measuredBrief, { now: freshNow });
    assert.equal(merged.accounts.claude_1.eligible, true);
    assert.equal(merged.accounts.grok_main.eligible, false);
    assert.match(merged.accounts.grok_main.reason, /unavailable/);

    // resolveMissionRouting keeps free local Devin active under local_cli_free_unless_denied with explicit warning
    const fleet = detectFleet({
      accountPool: evaluated,
      teamBrief: unmeasuredBrief,
      claude: true,
      codex: true,
      devin: true,
      antigravity: true,
      aipc: false,
      connectAnything: false,
    });
    assert.ok(fleet.routingWarnings.length >= 1);
    const routed = resolveMissionRouting(
      { routingMode: "playbook-auto", activeHarness: "antigravity" },
      [{ id: "fast-1", complexity: "fast", ownedGlobs: ["test/**"], verifyCmd: "node -v" }],
      fleet,
    );
    assert.equal(routed.lanes[0].worker.harness, "devin");
    assert.equal(routed.lanes[0].worker.freeTierOverride, "local_cli_free_unless_denied");
    assert.ok(routed.routingWarnings.some((w) => /0\/3 eligible/.test(w)));
    assert.ok(routed.routingWarnings.some((w) => /local_cli_free_unless_denied/.test(w)));

    // Explicit denial on devin stops free-tier override cleanly
    const deniedDevinFleet = detectFleet({
      accountPool: {
        ...evaluated,
        accounts: {
          ...evaluated.accounts,
          devin_pro: { provider: "devin", status: "retired", quota_remaining: 0, observed_at: staleDate.toISOString(), eligible: false, reason: "quota_exhausted" },
        },
        ineligibleIds: ["claude_1", "grok_main", "devin_pro"],
      },
      teamBrief: unmeasuredBrief,
      claude: false,
      codex: false,
      devin: true,
      antigravity: true,
      aipc: false,
      connectAnything: false,
    });
    const deniedRouted = resolveMissionRouting(
      { routingMode: "playbook-auto", activeHarness: "antigravity" },
      [{ id: "fast-2", complexity: "fast", ownedGlobs: ["test/**"], verifyCmd: "node -v" }],
      deniedDevinFleet,
    );
    assert.notEqual(deniedRouted.lanes[0].worker.harness, "devin");
  });
});

describe("cloud-fleet Wave 2: isolated staging worktree audit & MCP default runVerify (P1_7602ce00)", () => {
  it("requires provisioned worktreePath (WORKTREE_REQUIRED) and blocks mnemonic, quoted, timestamp, copy-to, symlink, and out-of-scope bypasses", () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "src", "other.mjs"), "export const other = 1;\n", "utf8");
    runGit(repo, "add", "src/other.mjs");
    runGit(repo, "commit", "-m", "add other file");

    const dataDir = makeTempDir("ing-w2-data");
    const wtBase = makeTempDir("ing-w2-wt");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
    });

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "Ingest Staging Audit", goal: "Block parser bypasses", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
    });
    store.freezeContracts(m.id);

    const validPatch = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v1';",
      "+export const run = () => 'v2';",
      "",
    ].join("\n");
    const validSha = createHash("sha256").update(validPatch, "utf8").digest("hex");

    // 1. Missing lane.worktreePath MUST throw WORKTREE_REQUIRED and NEVER mutate mission.repoRoot
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: validPatch, expectedSha256: validSha }),
      (err) => err?.code === "WORKTREE_REQUIRED" && /WORKTREE_REQUIRED/.test(err.message),
    );
    assert.equal(readFileSync(path.join(repo, "src", "core", "worker.mjs"), "utf8"), "export const run = () => 'v1';\n");

    const { mission: frozen } = provisionWorktrees(store, m.id);
    const coreWt = frozen.lanes[0].worktreePath;
    const contractBefore = readFileSync(path.join(coreWt, "src", "contracts.mjs"), "utf8");
    const workerBefore = readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8");
    const otherBefore = readFileSync(path.join(coreWt, "src", "other.mjs"), "utf8");

    const shaOf = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const assertLaneUnchanged = () => {
      assert.equal(readFileSync(path.join(coreWt, "src", "contracts.mjs"), "utf8"), contractBefore);
      assert.equal(readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8"), workerBefore);
      assert.equal(readFileSync(path.join(coreWt, "src", "other.mjs"), "utf8"), otherBefore);
      assert.equal(runGit(coreWt, "status", "--porcelain").stdout.trim(), "");
    };

    // 2. Mnemonic prefixes (i/ and w/) touching frozen contract -> CONTRACT_TAMPERED
    const mnemonicPatch = [
      "diff --git i/src/contracts.mjs w/src/contracts.mjs",
      "--- i/src/contracts.mjs",
      "+++ w/src/contracts.mjs",
      "@@ -1 +1 @@",
      "-export const CONTRACT_VER = 1;",
      "+export const CONTRACT_VER = 99;",
      "",
    ].join("\n");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: mnemonicPatch, expectedSha256: shaOf(mnemonicPatch) }),
      (err) => err?.code === "CONTRACT_TAMPERED",
    );
    assertLaneUnchanged();

    // 3. Quoted paths touching frozen contract -> CONTRACT_TAMPERED
    const quotedPatch = [
      'diff --git "a/src/contracts.mjs" "b/src/contracts.mjs"',
      '--- "a/src/contracts.mjs"',
      '+++ "b/src/contracts.mjs"',
      "@@ -1 +1 @@",
      "-export const CONTRACT_VER = 1;",
      "+export const CONTRACT_VER = 100;",
      "",
    ].join("\n");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: quotedPatch, expectedSha256: shaOf(quotedPatch) }),
      (err) => err?.code === "CONTRACT_TAMPERED",
    );
    assertLaneUnchanged();

    // 4. GNU diff -u timestamps touching frozen contract -> CONTRACT_TAMPERED
    const gnuTimestampPatch = [
      "--- a/src/contracts.mjs\t2026-12-17 00:00:00.000000000 +0000",
      "+++ b/src/contracts.mjs\t2026-12-17 00:00:01.000000000 +0000",
      "@@ -1 +1 @@",
      "-export const CONTRACT_VER = 1;",
      "+export const CONTRACT_VER = 101;",
      "",
    ].join("\n");
    assert.throws(
      () =>
        ingestCloudArtifact(store, m.id, "core", {
          patchText: gnuTimestampPatch,
          expectedSha256: shaOf(gnuTimestampPatch),
        }),
      (err) => err?.code === "CONTRACT_TAMPERED",
    );
    assertLaneUnchanged();

    // 5. copy to header targeting out-of-scope file -> SCOPE_VIOLATION, and delete+copy contract -> CONTRACT_TAMPERED
    const copyOutOfScope = [
      "diff --git a/src/core/worker.mjs b/src/copied-evil.mjs",
      "copy from src/core/worker.mjs",
      "copy to src/copied-evil.mjs",
      "",
    ].join("\n");
    assert.throws(
      () =>
        ingestCloudArtifact(store, m.id, "core", {
          patchText: copyOutOfScope,
          expectedSha256: shaOf(copyOutOfScope),
        }),
      (err) => err?.code === "SCOPE_VIOLATION",
    );
    assert.equal(existsSync(path.join(coreWt, "src", "copied-evil.mjs")), false);
    assertLaneUnchanged();

    const copyContractPatch = [
      "diff --git a/src/contracts.mjs b/src/contracts.mjs",
      "deleted file mode 100644",
      "--- a/src/contracts.mjs",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const CONTRACT_VER = 1;",
      "diff --git a/src/core/worker.mjs b/src/contracts.mjs",
      "copy from src/core/worker.mjs",
      "copy to src/contracts.mjs",
      "",
    ].join("\n");
    assert.throws(
      () =>
        ingestCloudArtifact(store, m.id, "core", {
          patchText: copyContractPatch,
          expectedSha256: shaOf(copyContractPatch),
        }),
      (err) => err?.code === "CONTRACT_TAMPERED",
    );
    assertLaneUnchanged();

    // 6. Mode 120000 symlink even inside ownedGlobs -> SYMLINK_FORBIDDEN
    const symlinkPatch = [
      "diff --git a/src/core/evil-link.mjs b/src/core/evil-link.mjs",
      "new file mode 120000",
      "index 0000000..2e65efe",
      "--- /dev/null",
      "+++ b/src/core/evil-link.mjs",
      "@@ -0,0 +1 @@",
      "+../contracts.mjs",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: symlinkPatch, expectedSha256: shaOf(symlinkPatch) }),
      (err) => err?.code === "SYMLINK_FORBIDDEN",
    );
    assert.equal(existsSync(path.join(coreWt, "src", "core", "evil-link.mjs")), false);
    assertLaneUnchanged();

    // 7. Out-of-scope patch edit -> SCOPE_VIOLATION
    const oosPatch = [
      "diff --git a/src/other.mjs b/src/other.mjs",
      "--- a/src/other.mjs",
      "+++ b/src/other.mjs",
      "@@ -1 +1 @@",
      "-export const other = 1;",
      "+export const other = 2;",
      "",
    ].join("\n");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: oosPatch, expectedSha256: shaOf(oosPatch) }),
      (err) => err?.code === "SCOPE_VIOLATION",
    );
    assertLaneUnchanged();

    // 8. Out-of-scope branch edit -> SCOPE_VIOLATION and lane worktree stays clean
    runGit(repo, "checkout", "-b", "cloud/oos-branch", frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "other.mjs"), "export const other = 999;\n", "utf8");
    runGit(repo, "add", "src/other.mjs");
    runGit(repo, "commit", "-m", "out of scope cloud branch");
    runGit(repo, "checkout", "-");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { branchRef: "cloud/oos-branch" }),
      (err) => err?.code === "SCOPE_VIOLATION",
    );
    assertLaneUnchanged();

    // Verify all temporary staging worktrees were removed in finally
    const stagingBase = path.join(wtBase, ".ingest-staging");
    if (existsSync(stagingBase)) {
      assert.deepEqual(readdirSync(stagingBase), []);
    }
  });

  it("handles regex-metacharacter remotes, leaves lane clean on conflicting merge, and defaults MCP runVerify to true", async () => {
    const repo = initTempGitRepo();
    const bareRemote = makeTempDir("cf-bare-remote");
    runGit(bareRemote, "init", "--bare");

    // Remote name with regex metacharacters (., +, $) must work via prefix checks (no unescaped RegExp)
    const metaRemote = "prod.v1+test$0";
    runGit(repo, "remote", "add", metaRemote, bareRemote);

    const dataDir = makeTempDir("ing-rem-data");
    const wtBase = makeTempDir("ing-rem-wt");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    const prevAipc = process.env.OVERDRIVE_DISABLE_AIPC;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    process.env.OVERDRIVE_DISABLE_AIPC = "1";
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
      if (prevAipc === undefined) delete process.env.OVERDRIVE_DISABLE_AIPC;
      else process.env.OVERDRIVE_DISABLE_AIPC = prevAipc;
    });

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "Remote & Conflict", goal: "Verify remote fetch, conflict cleanup & MCP default verify", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -v" }],
    });
    store.freezeContracts(m.id);
    const { mission: frozen } = provisionWorktrees(store, m.id);
    const coreWt = frozen.lanes[0].worktreePath;

    // Push cloud/remote-ok to bare remote, delete local branch so ingest MUST fetch from metaRemote via remotes/<metaRemote>/cloud/*
    runGit(repo, "checkout", "-b", "cloud/remote-ok", frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "core", "remote-ok.mjs"), "export const remoteOk = true;\n", "utf8");
    runGit(repo, "add", "src/core/remote-ok.mjs");
    runGit(repo, "commit", "-m", "remote cloud commit");
    runGit(repo, "push", metaRemote, "cloud/remote-ok");
    runGit(repo, "checkout", "-");
    runGit(repo, "branch", "-D", "cloud/remote-ok");

    const fetched = ingestCloudArtifact(store, m.id, "core", {
      branchRef: `remotes/${metaRemote}/cloud/remote-ok`,
      remote: metaRemote,
    });
    assert.equal(fetched.ok, true);
    assert.equal(existsSync(path.join(coreWt, "src", "core", "remote-ok.mjs")), true);

    // Create a genuine merge conflict on src/core/worker.mjs
    writeFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "export const run = () => 'lane-side';\n", "utf8");
    runGit(coreWt, "add", "src/core/worker.mjs");
    runGit(coreWt, "commit", "-m", "lane local edit");
    const laneHeadBeforeConflict = runGit(coreWt, "rev-parse", "HEAD").stdout.trim();

    runGit(repo, "checkout", "-b", "cloud/conflict-core", frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "core", "worker.mjs"), "export const run = () => 'cloud-conflict-side';\n", "utf8");
    runGit(repo, "add", "src/core/worker.mjs");
    runGit(repo, "commit", "-m", "conflicting cloud edit");
    runGit(repo, "checkout", "-");

    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { branchRef: "cloud/conflict-core" }),
      (err) => err?.code === "MERGE_CONFLICT" || /MERGE_CONFLICT|merge/i.test(err.message),
    );
    // Zero MERGE_HEAD and zero dirty files in lane.worktreePath!
    const mergeHeadCheck = spawnSync("git", ["-C", coreWt, "rev-parse", "--verify", "MERGE_HEAD"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    assert.notEqual(mergeHeadCheck.status, 0, "lane worktree must have zero MERGE_HEAD after failed merge");
    assert.equal(runGit(coreWt, "status", "--porcelain").stdout.trim(), "");
    assert.equal(runGit(coreWt, "rev-parse", "HEAD").stdout.trim(), laneHeadBeforeConflict);

    // MCP overdrive_ingest_patch MUST run auditAndVerifyLane by default when runVerify is omitted
    const handler = createToolHandler(store);
    const defaultVerifyPatch = [
      "diff --git a/src/core/default-verify.mjs b/src/core/default-verify.mjs",
      "new file mode 100644",
      "index 0000000..0cfbf08",
      "--- /dev/null",
      "+++ b/src/core/default-verify.mjs",
      "@@ -0,0 +1 @@",
      "+export const defaultVerified = true;",
      "",
    ].join("\n");
    const dvSha = createHash("sha256").update(defaultVerifyPatch, "utf8").digest("hex");
    const mcpDefaultOut = await handler("overdrive_ingest_patch", {
      missionId: m.id,
      laneId: "core",
      patchText: defaultVerifyPatch,
      expectedSha256: dvSha,
    });
    assert.equal(mcpDefaultOut.ok, true);
    assert.ok(mcpDefaultOut.verify, "overdrive_ingest_patch must run auditAndVerifyLane when runVerify is omitted");
    assert.equal(mcpDefaultOut.verify.ok, true);
    assert.equal(mcpDefaultOut.verify.scopeOk, true);

    // Explicit opt-out runVerify: false skips auditAndVerifyLane
    const optOutPatch = [
      "diff --git a/src/core/opt-out.mjs b/src/core/opt-out.mjs",
      "new file mode 100644",
      "index 0000000..0cfbf08",
      "--- /dev/null",
      "+++ b/src/core/opt-out.mjs",
      "@@ -0,0 +1 @@",
      "+export const optedOut = true;",
      "",
    ].join("\n");
    const ooSha = createHash("sha256").update(optOutPatch, "utf8").digest("hex");
    const mcpOptOut = await handler("overdrive_ingest_patch", {
      missionId: m.id,
      laneId: "core",
      patchText: optOutPatch,
      expectedSha256: ooSha,
      runVerify: false,
    });
    assert.equal(mcpOptOut.ok, true);
    assert.equal(mcpOptOut.verify, undefined);
  });
});

describe("cloud-fleet Wave 2: hardened spend ledger, secret scanner & devin-vm polling (P1_829910f6)", () => {
  it("redacts devin-vm commands, blocks sensitive attachment filenames & secret file contents even with redactSecrets: true", () => {
    const ledgerDir = makeTempDir("w2-sec-ledger");
    const attachDir = makeTempDir("w2-attach");

    // 1. devin-vm command redaction before vm_exec and inside boundPrompt
    const vmPayloads = [];
    const mockVmRunner = (_cmd, args) => {
      const tool = args[2];
      const payload = JSON.parse(args[4]);
      vmPayloads.push({ tool, payload });
      if (tool === "vm_spawn") return { status: 0, stdout: JSON.stringify({ session_id: "vm-red-1" }) };
      if (tool === "vm_exec") return { status: 0, stdout: JSON.stringify({ exit_code: 0, stdout: "OK" }) };
      return { status: 0, stdout: JSON.stringify({ ok: true }) };
    };
    const rawBearer = "Bearer super_secret_devin_token_abcdef123456";
    const vmOut = dispatchCloudWorker(null, "m-redact", "vm-lane", {
      provider: "devin-vm",
      redactSecrets: true,
      command: `curl -H "Authorization: ${rawBearer}" https://api.example.com/status`,
      bridgePath: "/mock/bridge.mjs",
      ledgerDir,
      runner: mockVmRunner,
    });
    assert.equal(vmOut.ok, true);
    assert.equal(vmOut.boundPrompt.includes(rawBearer), false);
    assert.match(vmOut.boundPrompt, /<redacted>/);
    const execCall = vmPayloads.find((p) => p.tool === "vm_exec");
    assert.ok(execCall, "vm_exec must have been called");
    assert.equal(execCall.payload.command.includes(rawBearer), false);
    assert.match(execCall.payload.command, /<redacted>/);

    // 2. Sensitive filenames rejected by scanForSecrets and blocked even when redactSecrets: true
    for (const name of ["cert.pem", "tls.key", "bundle.p12", "store.pfx", "id_rsa", "id_ed25519", ".npmrc", ".netrc", ".pypirc", "credentials.json"]) {
      const p = path.join(attachDir, name);
      writeFileSync(p, "harmless text\n", "utf8");
      const hits = scanForSecrets("", [p]);
      assert.ok(hits.some((h) => h.includes("sensitive_file")), `expected sensitive_file hit for ${name}`);
    }
    const pemPath = path.join(attachDir, "cert.pem");
    assert.throws(
      () =>
        dispatchCloudWorker(null, "m-pem", "core", {
          provider: "claude-cloud",
          prompt: "Safe prompt",
          attachFiles: [pemPath],
          redactSecrets: true,
          ledgerDir,
          runner: () => ({ status: 0, stdout: "{}" }),
        }),
      (err) => err?.code === "CLOUD_SECRET_REDACTION_BLOCKED",
    );

    // 3. Plain text file containing an API key is detected by content scan and blocked even with redactSecrets: true
    const secretNote = path.join(attachDir, "notes.txt");
    writeFileSync(secretNote, "debug token = sk-ant-api03-1234567890abcdef12345\n", "utf8");
    const contentHits = scanForSecrets("", [secretNote]);
    assert.ok(contentHits.some((h) => h.includes("attach_secret:api_key_sk")));
    assert.throws(
      () =>
        dispatchCloudWorker(null, "m-txt", "core", {
          provider: "claude-cloud",
          prompt: "Safe prompt",
          attachFiles: [secretNote],
          redactSecrets: true,
          ledgerDir,
          runner: () => ({ status: 0, stdout: "{}" }),
        }),
      (err) => err?.code === "CLOUD_SECRET_REDACTION_BLOCKED",
    );

    // 4. Directory / unreadable sensitive path fails closed
    const dirHits = scanForSecrets("", [attachDir]);
    assert.ok(dirHits.some((h) => h.includes("attach_unreadable")));
  });

  it("validates local runner binaries before ledger claim, enforces atomic dual-key locking with rollback, and polls dynamically", () => {
    const repo = initTempGitRepo();
    const dataDir = makeTempDir("w2-led-data");
    const ledgerDir = makeTempDir("w2-led-dir");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Ledger Hardening", goal: "Verify preflight & dual-key locking", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "lane-preflight", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" },
        { id: "lane-dual-fwd", ownedGlobs: ["src/a/**"], verifyCmd: "node -v" },
        { id: "lane-dual-rev", ownedGlobs: ["src/b/**"], verifyCmd: "node -v" },
      ],
    });

    // 1. Missing local connectAnythingPath or bridgePath MUST throw before writing any ledger file
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "lane-preflight", {
          provider: "codex-cloud",
          prompt: "Run preflight test",
          connectAnythingPath: path.join(ledgerDir, "does-not-exist-ca.mjs"),
          ledgerDir,
        }),
      (err) => err?.code === "CLOUD_RUNNER_MISSING" && /Cloud runner not found/i.test(err.message),
    );
    assert.deepEqual(readdirSync(ledgerDir), [], "missing connectAnythingPath must write zero ledger files");

    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "lane-preflight", {
          provider: "devin-vm",
          prompt: "Run vm preflight",
          command: "echo preflight",
          bridgePath: path.join(ledgerDir, "does-not-exist-bridge.mjs"),
          ledgerDir,
        }),
      (err) => err?.code === "CLOUD_RUNNER_MISSING" && /Devin VM bridge not found/i.test(err.message),
    );
    assert.deepEqual(readdirSync(ledgerDir), [], "missing bridgePath must write zero ledger files");

    // Subsequent valid dispatch succeeds WITHOUT forceRetry because ledger was not burned!
    const validAfterPreflight = dispatchCloudWorker(store, m.id, "lane-preflight", {
      provider: "codex-cloud",
      prompt: "Valid retry after fixing path",
      ledgerDir,
      runner: () => ({ status: 0, stdout: "g-preflight-ok" }),
    });
    assert.equal(validAfterPreflight.ok, true);

    // 2. Dual-key dispatch: missionId with store followed by mission.slug without store MUST fail with CLOUD_SPAWN_ALREADY_ATTEMPTED
    let dualCalls = 0;
    const countingRunner = () => {
      dualCalls++;
      return { status: 0, stdout: JSON.stringify({ id: `g-${dualCalls}`, status: "spawned" }) };
    };
    const firstDual = dispatchCloudWorker(store, m.id, "lane-dual-fwd", {
      provider: "codex-cloud",
      prompt: "First spawn via missionId",
      ledgerDir,
      runner: countingRunner,
    });
    assert.equal(firstDual.ok, true);
    assert.equal(dualCalls, 1);

    assert.throws(
      () =>
        dispatchCloudWorker(null, m.slug, "lane-dual-fwd", {
          provider: "codex-cloud",
          prompt: "Duplicate spawn via mission.slug without store",
          ledgerDir,
          runner: countingRunner,
        }),
      (err) => err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED",
    );
    assert.equal(dualCalls, 1);

    // Reverse dual-key order: slug without store first, then missionId with store -> rejects & rolls back first lock cleanly
    const revLedger = makeTempDir("w2-rev-ledger");
    const revSlugFirst = dispatchCloudWorker(null, m.slug, "lane-dual-rev", {
      provider: "codex-cloud",
      prompt: "Slug first",
      ledgerDir: revLedger,
      runner: countingRunner,
    });
    assert.equal(revSlugFirst.ok, true);
    assert.equal(readdirSync(revLedger).length, 1);

    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "lane-dual-rev", {
          provider: "codex-cloud",
          prompt: "MissionId second must roll back any partial lock",
          ledgerDir: revLedger,
          runner: countingRunner,
        }),
      (err) => err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED",
    );
    assert.equal(dualCalls, 2);
    // Only the original slug ledger file remains (zero orphan lock file for m.id!)
    assert.equal(readdirSync(revLedger).length, 1);

    // 3. Direct wx EEXIST race conversion & atomic forceRetry/update leave no stray .tmp/.lock files
    const raceDir = makeTempDir("w2-race-ledger");
    const c1 = claimSingleAttemptKey("race-slug", "lane-1", "codex-cloud", raceDir);
    assert.throws(
      () => claimSingleAttemptKey("race-slug", "lane-1", "codex-cloud", raceDir),
      (err) => err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED",
    );
    c1.update({ status: "failed_no_retry" });
    const c2 = claimSingleAttemptKey("race-slug", "lane-1", "codex-cloud", raceDir, { forceRetry: true });
    assert.equal(c2.record.retryCount, 1);
    assert.equal(c2.record.forcedRetry, true);
    assert.deepEqual(
      readdirSync(raceDir).filter((f) => f.includes(".tmp-") || f.endsWith(".lock")),
      [],
    );

    // 4. pollCloudJob resolves OVERDRIVE_CONNECT_ANYTHING dynamically and routes devin-vm properly
    const prevCa = process.env.OVERDRIVE_CONNECT_ANYTHING;
    const prevBridge = process.env.OVERDRIVE_DEVIN_VM_BRIDGE;
    cleanupFns.push(() => {
      if (prevCa === undefined) delete process.env.OVERDRIVE_CONNECT_ANYTHING;
      else process.env.OVERDRIVE_CONNECT_ANYTHING = prevCa;
      if (prevBridge === undefined) delete process.env.OVERDRIVE_DEVIN_VM_BRIDGE;
      else process.env.OVERDRIVE_DEVIN_VM_BRIDGE = prevBridge;
    });

    process.env.OVERDRIVE_CONNECT_ANYTHING = "/runtime/dynamic/connect-anything.mjs";
    let capturedCaArgs = null;
    const dynPoll = pollCloudJob("g-dynamic-1", {
      runner: (_cmd, args) => {
        capturedCaArgs = args;
        return { status: 0, stdout: JSON.stringify({ id: "g-dynamic-1", status: "done" }) };
      },
    });
    assert.equal(dynPoll.ok, true);
    assert.equal(dynPoll.status, "done");
    assert.equal(capturedCaArgs[0], "/runtime/dynamic/connect-anything.mjs");

    // devin-vm archived -> returns done directly without spawning bridge or connect-anything
    let devinRunnerCalls = 0;
    const archivedPoll = pollCloudJob(
      { provider: "devin-vm", sessionId: "vm-arch-1", vmArchived: true },
      {
        runner: () => {
          devinRunnerCalls++;
          return { status: 0, stdout: "{}" };
        },
      },
    );
    assert.equal(archivedPoll.ok, true);
    assert.equal(archivedPoll.provider, "devin-vm");
    assert.equal(archivedPoll.status, "done");
    assert.equal(archivedPoll.vmArchived, true);
    assert.equal(devinRunnerCalls, 0);

    // devin-vm live -> queries Devin VM bridge (honoring OVERDRIVE_DEVIN_VM_BRIDGE fallback)
    process.env.OVERDRIVE_DEVIN_VM_BRIDGE = "/runtime/dynamic/devin-bridge.mjs";
    let capturedBridgeArgs = null;
    const liveVmPoll = pollCloudJob(
      { provider: "devin-vm", sessionId: "vm-live-2", vmArchived: false },
      {
        runner: (_cmd, args) => {
          capturedBridgeArgs = args;
          return {
            status: 0,
            stdout: JSON.stringify({
              session_id: "vm-live-2",
              status: "running",
              is_archived: false,
              url: "https://app.devin.ai/sessions/vm-live-2",
            }),
          };
        },
      },
    );
    assert.equal(liveVmPoll.ok, true);
    assert.equal(liveVmPoll.provider, "devin-vm");
    assert.equal(liveVmPoll.status, "running");
    assert.equal(liveVmPoll.sessionId, "vm-live-2");
    assert.equal(capturedBridgeArgs[0], "/runtime/dynamic/devin-bridge.mjs");
    assert.equal(capturedBridgeArgs[1], "call");
    assert.equal(capturedBridgeArgs[2], "vm_status");
  });
});

describe("Wave 3 P1 Hardening: routing quota cap, per-account isolation, brief staleness & cloud ingest (9677c034 + 2f407c02)", () => {
  it("9677c034: enforces >=80% live usage caps on FRESH pool snapshots without poisoning healthy sibling accounts", () => {
    const now = new Date("2026-12-18T08:00:00Z");
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000).toISOString();
    const freshPool = evaluateAccountPool(
      {
        updated_at: tenMinAgo,
        accounts: {
          claude_1_200: { provider: "anthropic", status: "ok", quota_remaining: 0.9, used_percent: 20, observed_at: tenMinAgo },
          claude_2_200: { provider: "anthropic", status: "ok", quota_remaining: 0.9, used_percent: 15, observed_at: tenMinAgo },
          dot: { provider: "openai", status: "ok", quota_remaining: 0.85, used_percent: 10, observed_at: tenMinAgo },
          dot2: { provider: "openai", status: "ok", quota_remaining: 0.85, used_percent: 10, observed_at: tenMinAgo },
        },
      },
      { now },
    );
    assert.equal(freshPool.summary.eligible, 4);

    // Live brief shows claude_1_200 at 94% (>=80% cap!) and claude_2_200 healthy at 18%;
    // and ONLY dot at 91% (dot2 unmentioned -> must NOT be poisoned by dot!).
    const liveBrief = {
      available: true,
      asOf: now.getTime() - 30_000, // Millisecond epoch!
      usage: {
        windows: [
          ["claude_code@claude_1_200", "5h", 0.94],
          ["claude_code@claude_2_200", "5h", 0.18],
          ["codex@dot", "5h", 0.91],
        ],
      },
    };

    const merged = mergeTeamBriefIntoPool(freshPool, liveBrief, { now });
    assert.equal(merged.accounts.claude_1_200.eligible, false, "fresh pool account >=80% in live brief MUST be capped");
    assert.equal(merged.accounts.claude_1_200.reason, "brief_window_usage_high");
    assert.equal(merged.accounts.claude_2_200.eligible, true, "healthy sibling claude_2_200 must NOT be poisoned");
    assert.equal(merged.accounts.dot.eligible, false, "fresh dot >=80% in live brief MUST be capped");
    assert.equal(merged.accounts.dot2.eligible, true, "healthy sibling dot2 must NOT be poisoned by codex@dot");

    // Routing failover selects healthy sibling claude_2_200 (never capped claude_1_200!) and dot2 (never capped dot!)
    const fleet = detectFleet({
      accountPool: freshPool,
      teamBrief: liveBrief,
      accountPoolOpts: { now },
      claude: true,
      codex: true,
      devin: false,
      antigravity: false,
      claudeCloud: { ready: true, path: "/mock/claude.ps1" },
      codexCloud: { ready: true },
      aipc: false,
      connectAnything: false,
    });
    assert.equal(fleet.infra.teamBriefSummary.fresh, true);
    assert.equal(fleet.infra.teamBriefSummary.asOfIso, new Date(now.getTime() - 30_000).toISOString());

    const routed = resolveMissionRouting(
      { routingMode: "playbook-auto", activeHarness: "claude" },
      [
        { id: "h1", complexity: "hard", ownedGlobs: ["src/a/**"], verifyCmd: "node -v" },
        { id: "h2", complexity: "hard", ownedGlobs: ["src/b/**"], verifyCmd: "node -v" },
      ],
      fleet,
      { preferCloud: true },
    );
    assert.equal(routed.lanes[0].worker.account, "claude_2_200");
    assert.equal(routed.lanes[1].worker.account, "dot2");
  });

  it("9677c034: selectAssistantForRole enforces brief timestamp staleness, handles ms vs sec epochs cleanly, and isolates per-account assistant caps", () => {
    const now = new Date("2026-12-18T08:00:00Z");
    const msEpoch = now.getTime() - 120_000;
    const secEpoch = Math.floor(msEpoch / 1000);

    // Millisecond vs second epoch normalization must NEVER produce year +058852 or throw RangeError
    const tsMs = parseBriefTimestamp(msEpoch, now.getTime());
    const tsSec = parseBriefTimestamp(secEpoch, now.getTime());
    assert.equal(tsMs.fresh, true);
    assert.equal(tsSec.fresh, true);
    assert.equal(tsMs.iso, new Date(msEpoch).toISOString());
    assert.equal(tsSec.iso, new Date(secEpoch * 1000).toISOString());
    assert.match(tsMs.iso, /^2026-12-18T07:58:/);

    // 1. Millisecond epoch in teamBrief -> valid observedAt ISO string (not corrupted future date)
    const freshMsBrief = {
      available: true,
      asOf: msEpoch,
      members: [{ id: "muse_ai", name: "Muse AI", wake: "webhook" }],
    };
    const msSel = selectAssistantForRole("research", { teamBrief: freshMsBrief, now });
    assert.equal(msSel.selected, "muse_ai");
    assert.equal(msSel.verified, true);
    assert.equal(msSel.observedAt, new Date(msEpoch).toISOString());

    // 2. Negative controls: stale (>24h), future (>+5m), or missing brief timestamps MUST NOT select or verify
    for (const [label, badAsOf, expectedReason] of [
      ["stale_48h", now.getTime() - 48 * 3600_000, "brief_observation_stale"],
      ["future_2h", now.getTime() + 2 * 3600_000, "brief_observation_in_future"],
      ["missing", null, "brief_timestamp_missing"],
    ]) {
      const badBrief = {
        available: true,
        asOf: badAsOf,
        members: [{ id: "muse_ai", name: "Muse AI", wake: "webhook" }],
      };
      const sel = selectAssistantForRole("research", { teamBrief: badBrief, now });
      assert.equal(sel.selected, null, `${label} brief must not select assistant`);
      assert.equal(sel.noRoute, true);
      assert.ok(sel.evaluated.some((e) => e.assistant === "muse_ai" && e.reason === expectedReason));
    }

    // 3. Per-account cap in selectAssistantForRole: codex@dot saturated (95%), codex@dot2 healthy (15%) -> fails over cleanly to dot2!
    const acctBrief = {
      available: true,
      asOf: msEpoch,
      members: [{ id: "dot" }, { id: "dot2" }],
      usage: {
        windows: [
          ["codex@dot", "5h", 0.95],
          ["codex@dot2", "5h", 0.15],
        ],
      },
    };
    const astraSel = selectAssistantForRole("astra", { teamBrief: acctBrief, now });
    assert.equal(astraSel.selected, "dot2");
    assert.equal(astraSel.verified, true);
    assert.ok(astraSel.evaluated.some((e) => e.assistant === "dot" && e.reason === "brief_window_usage_high"));
  });

  it("2f407c02: ingestCloudArtifact fetches fresh remote refs over stale local refs, preserves repo core.autocrlf, and enforces cumulative dirty-worktree patch scope", () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "src", "other.mjs"), "export const other = 1;\n", "utf8");
    runGit(repo, "add", "src/other.mjs");
    runGit(repo, "commit", "-m", "add other");

    // Pin host repo core.autocrlf = true to prove ingestCloudArtifact NEVER mutates shared .git/config!
    runGit(repo, "config", "--local", "core.autocrlf", "true");

    const bareRemote = makeTempDir("w3-bare-origin");
    runGit(bareRemote, "init", "--bare");
    runGit(repo, "remote", "add", "origin", bareRemote);

    const dataDir = makeTempDir("w3-ing-data");
    const wtBase = makeTempDir("w3-ing-wt");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
    });

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "Wave 3 Cloud Ingest", goal: "Fresh fetch + no config mutation + cumulative patch audit", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -v" }],
    });
    store.freezeContracts(m.id);
    const { mission: frozen } = provisionWorktrees(store, m.id);
    const coreWt = frozen.lanes[0].worktreePath;

    // 1. Create stale local ref `cloud/fresh-branch` at v1, push v2 to bare remote from a separate clone
    runGit(repo, "checkout", "-b", "cloud/fresh-branch", frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "core", "fresh.mjs"), "export const ver = 'v1-stale';\n", "utf8");
    runGit(repo, "add", "src/core/fresh.mjs");
    runGit(repo, "commit", "-m", "v1 stale cloud commit");
    runGit(repo, "push", "origin", "cloud/fresh-branch");
    runGit(repo, "checkout", "-");

    // Push v2 from a second clone so local repo STILL has stale cloud/fresh-branch & origin/cloud/fresh-branch at v1!
    const clone2 = makeTempDir("w3-cloud-worker-clone");
    runGit(clone2, "clone", bareRemote, ".");
    runGit(clone2, "config", "user.name", "Cloud Worker");
    runGit(clone2, "config", "user.email", "cloud@test.local");
    runGit(clone2, "checkout", "cloud/fresh-branch");
    writeFileSync(path.join(clone2, "src", "core", "fresh.mjs"), "export const ver = 'v2-fresh-remote';\n", "utf8");
    runGit(clone2, "add", "src/core/fresh.mjs");
    runGit(clone2, "commit", "-m", "v2 fresh cloud commit");
    runGit(clone2, "push", "origin", "cloud/fresh-branch");

    const branchOut = ingestCloudArtifact(store, m.id, "core", { branchRef: "cloud/fresh-branch", remote: "origin" });
    assert.equal(branchOut.ok, true);
    assert.match(readFileSync(path.join(coreWt, "src", "core", "fresh.mjs"), "utf8"), /v2-fresh-remote/);
    // Shared repo core.autocrlf MUST remain "true"!
    assert.equal(runGit(repo, "config", "--local", "--get", "core.autocrlf").stdout.trim(), "true");

    // 2. Cumulative patch-mode audit: Patch 1 leaves targetDir dirty; Patch 2 builds ON TOP of Patch 1 cleanly!
    const shaOf = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const patch1 = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v1';",
      "+export const run = () => 'v2-step1';",
      "",
    ].join("\n");
    const patch2 = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v2-step1';",
      "+export const run = () => 'v3-cumulative';",
      "",
    ].join("\n");
    const p1Res = ingestCloudArtifact(store, m.id, "core", { patchText: patch1, expectedSha256: shaOf(patch1) });
    assert.equal(p1Res.ok, true);
    const p2Res = ingestCloudArtifact(store, m.id, "core", { patchText: patch2, expectedSha256: shaOf(patch2) });
    assert.equal(p2Res.ok, true);
    assert.match(readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8"), /v3-cumulative/);
    assert.equal(runGit(repo, "config", "--local", "--get", "core.autocrlf").stdout.trim(), "true");

    // 3. Negative control: pre-existing dirty out-of-scope edit in targetDir MUST be caught cumulatively when Patch 3 arrives!
    writeFileSync(path.join(coreWt, "src", "other.mjs"), "export const other = 999;\n", "utf8");
    const patch3 = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v3-cumulative';",
      "+export const run = () => 'v4-blocked';",
      "",
    ].join("\n");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "core", { patchText: patch3, expectedSha256: shaOf(patch3) }),
      (err) => err?.code === "SCOPE_VIOLATION" && /src\/other\.mjs/.test(err.message),
    );
    assert.match(readFileSync(path.join(coreWt, "src", "core", "worker.mjs"), "utf8"), /v3-cumulative/);
  });

  it("bcc88835: guards empty devin-vm command, mirrors dryRun repo, audits dirty targetDir in branch-mode ingest, passes -- delimiter & ref.scriptPath, and holds forceRetry locks across spawn", () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "src", "other.mjs"), "export const other = 1;\n", "utf8");
    runGit(repo, "add", "src/other.mjs");
    runGit(repo, "commit", "-m", "seed other.mjs for branch dirty audit");

    const dataDir = makeTempDir("w4-cf-data");
    const wtBase = makeTempDir("w4-cf-wt");
    const ledgerDir = makeTempDir("w4-cf-ledger");
    const prevWt = process.env.OVERDRIVE_WT_ROOT;
    process.env.OVERDRIVE_WT_ROOT = wtBase;
    cleanupFns.push(() => {
      if (prevWt === undefined) delete process.env.OVERDRIVE_WT_ROOT;
      else process.env.OVERDRIVE_WT_ROOT = prevWt;
    });

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());
    const m = store.createMission({ title: "Wave 4 Cloud Fleet Integrity", goal: "Close 4 cloud gaps", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "vm-lane", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -v" },
        { id: "ca-lane", ownedGlobs: ["src/ui/**"], offload: "local", verifyCmd: "node -v" },
        { id: "race-lane", ownedGlobs: ["src/race/**"], offload: "local", verifyCmd: "node -v" },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: frozen } = provisionWorktrees(store, m.id);
    const vmWt = frozen.lanes.find((l) => l.id === "vm-lane").worktreePath;

    // 1. devin-vm with omitted or whitespace command (keepAlive: false) throws DEVIN_VM_COMMAND_REQUIRED,
    //    invokes 0 runner calls, writes 0 ledger files, and permits immediate follow-up with command WITHOUT forceRetry!
    let vmRunnerCalls = 0;
    const vmRunner = (_cmd, args) => {
      vmRunnerCalls += 1;
      const op = args[2];
      if (op === "vm_spawn") return { status: 0, stdout: JSON.stringify({ session_id: "vm-w4-1" }) };
      if (op === "vm_exec") return { status: 0, stdout: JSON.stringify({ exit_code: 0, stdout: "OK" }) };
      if (op === "vm_archive") return { status: 0, stdout: JSON.stringify({ ok: true }) };
      return { status: 0, stdout: "{}" };
    };
    for (const emptyCmd of [undefined, "", "   \t\n  "]) {
      assert.throws(
        () =>
          dispatchCloudWorker(store, m.id, "vm-lane", {
            provider: "devin-vm",
            prompt: "Run tests in VM",
            command: emptyCmd,
            keepAlive: false,
            ledgerDir,
            runner: vmRunner,
          }),
        (err) => err?.code === "DEVIN_VM_COMMAND_REQUIRED",
      );
    }
    assert.equal(vmRunnerCalls, 0, "empty devin-vm command must invoke zero runner calls");
    assert.deepEqual(readdirSync(ledgerDir), [], "empty devin-vm command must write zero ledger files");

    // dryRun with HTTPS and SSH repo includes exact repo in vm_spawn preview payload
    for (const repoUrl of ["https://github.com/OnlyTerp/overdrive.git", "git@github.com:OnlyTerp/overdrive.git"]) {
      const dryVm = dispatchCloudWorker(store, m.id, "vm-lane", {
        provider: "devin-vm",
        prompt: "Preview devin-vm repo payload",
        repo: repoUrl,
        dryRun: true,
        ledgerDir,
      });
      assert.equal(dryVm.ok, true);
      assert.equal(dryVm.dryRun, true);
      assert.equal(dryVm.commandPreview.payload.repo, repoUrl);
      const jsonIdx = dryVm.commandPreview.args.indexOf("--json");
      assert.ok(jsonIdx >= 0);
      assert.equal(JSON.parse(dryVm.commandPreview.args[jsonIdx + 1]).repo, repoUrl);
    }

    // Follow-up live call with non-empty command succeeds WITHOUT forceRetry!
    const vmOk = dispatchCloudWorker(store, m.id, "vm-lane", {
      provider: "devin-vm",
      prompt: "Run real VM command",
      command: "npm test",
      repo: "https://github.com/OnlyTerp/overdrive.git",
      ledgerDir,
      runner: vmRunner,
    });
    assert.equal(vmOk.ok, true);
    assert.equal(vmRunnerCalls, 3);

    // 2. connect-anything dispatch inserts `--` before hyphenated boundPrompt, and pollCloudJob honors jobRef.scriptPath!
    let capturedCaDispatchArgs = null;
    const hyphenPrompt = "--help --delete-everything\n- Bullet item 1";
    const caCustomPath = "/custom/runtime/connect-anything-v4.mjs";
    const caOut = dispatchCloudWorker(store, m.id, "ca-lane", {
      provider: "codex-cloud",
      prompt: hyphenPrompt,
      connectAnythingPath: caCustomPath,
      ledgerDir,
      runner: (_cmd, args) => {
        capturedCaDispatchArgs = args;
        return { status: 0, stdout: JSON.stringify({ id: "g-w4-ca-1", status: "spawned" }) };
      },
    });
    assert.equal(caOut.ok, true);
    assert.equal(caOut.jobRef.scriptPath, caCustomPath);
    const tailArgs = capturedCaDispatchArgs.slice(-4);
    assert.deepEqual(tailArgs.slice(0, 3), ["--wait", "0", "--"]);
    assert.equal(tailArgs[3], caOut.boundPrompt);
    assert.ok(tailArgs[3].startsWith("--help"));

    let capturedPollArgs = null;
    const pollRes = pollCloudJob(caOut.jobRef, {
      runner: (_cmd, args) => {
        capturedPollArgs = args;
        return { status: 0, stdout: JSON.stringify({ id: "g-w4-ca-1", status: "done" }) };
      },
    });
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.status, "done");
    assert.equal(capturedPollArgs[0], caCustomPath, "pollCloudJob must honor jobRef.scriptPath when connectAnythingPath is omitted");

    // 3. Concurrent forceRetry: true lock serialization across provider spawn & zero stray .lock files on success or error!
    const raceLedgerDir = makeTempDir("w4-race-ledger");
    // Seed initial failed attempt
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "race-lane", {
          provider: "codex-cloud",
          prompt: "Initial attempt fails",
          ledgerDir: raceLedgerDir,
          runner: () => ({ status: 1, stderr: "boom" }),
        }),
      (err) => err?.code === "CLOUD_SPAWN_FAILED_NO_RETRY",
    );
    assert.deepEqual(readdirSync(raceLedgerDir).filter((f) => f.endsWith(".lock")), []);

    let concurrentClaimBlocked = false;
    let concurrentDispatchBlocked = false;
    const raceRetryOut = dispatchCloudWorker(store, m.id, "race-lane", {
      provider: "codex-cloud",
      prompt: "Authorized retry #1",
      ledgerDir: raceLedgerDir,
      forceRetry: true,
      runner: () => {
        // While inside runner, .lock files MUST exist and block both claimSingleAttemptKey and dispatchCloudWorker forceRetry!
        assert.ok(readdirSync(raceLedgerDir).some((f) => f.endsWith(".lock")));
        try {
          claimSingleAttemptKey(m.id, "race-lane", "codex-cloud", raceLedgerDir, { forceRetry: true });
        } catch (err) {
          if (err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED" && /force_retry_locked/.test(err.message)) {
            concurrentClaimBlocked = true;
          }
        }
        try {
          dispatchCloudWorker(store, m.id, "race-lane", {
            provider: "codex-cloud",
            prompt: "Racing retry #2",
            ledgerDir: raceLedgerDir,
            forceRetry: true,
            runner: () => {
              throw new Error("racing runner must NEVER execute");
            },
          });
        } catch (err) {
          if (err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED" && /force_retry_locked/.test(err.message)) {
            concurrentDispatchBlocked = true;
          }
        }
        return { status: 0, stdout: JSON.stringify({ id: "g-race-ok", status: "spawned" }) };
      },
    });
    assert.equal(raceRetryOut.ok, true);
    assert.equal(concurrentClaimBlocked, true, "concurrent forceRetry claim must fail closed with force_retry_locked");
    assert.equal(concurrentDispatchBlocked, true, "concurrent forceRetry dispatch must fail closed with force_retry_locked");
    assert.deepEqual(readdirSync(raceLedgerDir).filter((f) => f.endsWith(".lock")), [], "zero .lock files after success");

    // Also verify zero .lock files remain if forceRetry runner throws!
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "race-lane", {
          provider: "codex-cloud",
          prompt: "Failing forceRetry",
          ledgerDir: raceLedgerDir,
          forceRetry: true,
          runner: () => {
            throw new Error("SIMULATED_RUNNER_CRASH");
          },
        }),
      /SIMULATED_RUNNER_CRASH/,
    );
    assert.deepEqual(readdirSync(raceLedgerDir).filter((f) => f.endsWith(".lock")), [], "zero .lock files after error");

    // 4. Branch-mode ingestCloudArtifact mirrors dirty targetDir and blocks tampered contracts, out-of-scope edits, and untracked symlinks!
    runGit(repo, "checkout", "-b", "cloud/w4-clean-branch", frozen.freezeCommit);
    writeFileSync(path.join(repo, "src", "core", "from-cloud.mjs"), "export const cloudVal = 777;\n", "utf8");
    runGit(repo, "add", "src/core/from-cloud.mjs");
    runGit(repo, "commit", "-m", "clean cloud branch commit");
    runGit(repo, "checkout", "-");

    const headBeforeIngest = runGit(vmWt, "rev-parse", "HEAD").stdout.trim();

    // 4a. Pre-existing tampered frozen sharedContract in targetDir -> CONTRACT_TAMPERED, targetDir unmerged!
    const origContract = readFileSync(path.join(vmWt, "src", "contracts.mjs"), "utf8");
    writeFileSync(path.join(vmWt, "src", "contracts.mjs"), "export const V = 99999;\n", "utf8");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-clean-branch" }),
      (err) => err?.code === "CONTRACT_TAMPERED",
    );
    assert.equal(runGit(vmWt, "rev-parse", "HEAD").stdout.trim(), headBeforeIngest);
    assert.equal(existsSync(path.join(vmWt, "src", "core", "from-cloud.mjs")), false);
    writeFileSync(path.join(vmWt, "src", "contracts.mjs"), origContract, "utf8");

    // 4b. Pre-existing out-of-scope dirty tracked edit in targetDir -> SCOPE_VIOLATION, targetDir unmerged!
    const origOther = readFileSync(path.join(vmWt, "src", "other.mjs"), "utf8");
    writeFileSync(path.join(vmWt, "src", "other.mjs"), "export const other = 999;\n", "utf8");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-clean-branch" }),
      (err) => err?.code === "SCOPE_VIOLATION" && /src\/other\.mjs/.test(err.message),
    );
    assert.equal(runGit(vmWt, "rev-parse", "HEAD").stdout.trim(), headBeforeIngest);
    assert.equal(existsSync(path.join(vmWt, "src", "core", "from-cloud.mjs")), false);
    writeFileSync(path.join(vmWt, "src", "other.mjs"), origOther, "utf8");

    // 4c. Pre-existing untracked symlink in targetDir -> SYMLINK_FORBIDDEN, targetDir unmerged!
    const symlinkTarget = path.join(vmWt, "src", "contracts.mjs");
    const sneakLink = path.join(vmWt, "src", "core", "sneaky-link.mjs");
    let symlinkCreated = false;
    try {
      symlinkSync(symlinkTarget, sneakLink, "file");
      symlinkCreated = true;
    } catch {
      try {
        // Fallback directory junction/symlink on restricted Windows environments
        symlinkSync(path.join(vmWt, "src"), path.join(vmWt, "src", "core", "sneaky-dir-link"), "junction");
        symlinkCreated = "dir";
      } catch {}
    }
    if (symlinkCreated === true) {
      assert.throws(
        () => ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-clean-branch" }),
        (err) => err?.code === "SYMLINK_FORBIDDEN",
      );
      assert.equal(runGit(vmWt, "rev-parse", "HEAD").stdout.trim(), headBeforeIngest);
      assert.equal(existsSync(path.join(vmWt, "src", "core", "from-cloud.mjs")), false);
      rmSync(sneakLink, { force: true });
    } else if (symlinkCreated === "dir") {
      rmSync(path.join(vmWt, "src", "core", "sneaky-dir-link"), { recursive: true, force: true });
    }

    // Also test tracked mode 120000 symlink staged in targetDir (works on ALL OSes without Windows symlink privileges!)
    const hashRes = spawnSync("git", ["-C", vmWt, "hash-object", "-w", "--stdin"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      input: "../contracts.mjs",
    });
    const blobSha = String(hashRes.stdout || "").trim();
    if (hashRes.status === 0 && blobSha) {
      runGit(vmWt, "update-index", "--add", "--cacheinfo", "120000", blobSha, "src/core/staged-link.mjs");
      assert.throws(
        () => ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-clean-branch" }),
        (err) => err?.code === "SYMLINK_FORBIDDEN",
      );
      assert.equal(runGit(vmWt, "rev-parse", "HEAD").stdout.trim(), headBeforeIngest);
      runGit(vmWt, "rm", "--cached", "-f", "src/core/staged-link.mjs");
    }

    // 4d. Clean targetDir merges cloud/w4-clean-branch cleanly!
    const cleanBranchOut = ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-clean-branch" });
    assert.equal(cleanBranchOut.ok, true);
    assert.match(readFileSync(path.join(vmWt, "src", "core", "from-cloud.mjs"), "utf8"), /777/);

    // 5. Security regression: untrusted cloud branch with mode 120000 symlinked parent dir MUST be rejected
    //    BEFORE mirroring untracked files from targetDir, leaving zero files written outside staging!
    const outsideEscapeDir = makeTempDir("w4-escape-outside");
    runGit(repo, "checkout", "-b", "cloud/w4-symlink-dir-escape", frozen.freezeCommit);
    const symDirBlob = spawnSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      input: outsideEscapeDir.replaceAll("\\", "/"),
    });
    assert.equal(symDirBlob.status, 0);
    runGit(repo, "update-index", "--add", "--cacheinfo", "120000", symDirBlob.stdout.trim(), "src/core/escape-dir");
    runGit(repo, "commit", "-m", "malicious mode 120000 directory symlink");
    runGit(repo, "checkout", "-");

    mkdirSync(path.join(vmWt, "src", "core", "escape-dir"), { recursive: true });
    writeFileSync(path.join(vmWt, "src", "core", "escape-dir", "pwn.txt"), "SHOULD_NOT_ESCAPE\n", "utf8");
    assert.throws(
      () => ingestCloudArtifact(store, m.id, "vm-lane", { branchRef: "cloud/w4-symlink-dir-escape" }),
      (err) => err?.code === "SYMLINK_FORBIDDEN",
    );
    assert.equal(existsSync(path.join(outsideEscapeDir, "pwn.txt")), false, "must NEVER write outside stagingDir via symlinked parent");
    rmSync(path.join(vmWt, "src", "core", "escape-dir"), { recursive: true, force: true });

    // 6. Partially staged file in patch mode (index=v2-staged, worktree=v3-unstaged): patch targeting worktree v3 applies cleanly!
    writeFileSync(path.join(vmWt, "src", "core", "worker.mjs"), "export const run = () => 'v2-staged';\n", "utf8");
    runGit(vmWt, "add", "src/core/worker.mjs");
    writeFileSync(path.join(vmWt, "src", "core", "worker.mjs"), "export const run = () => 'v3-unstaged';\n", "utf8");
    const partialPatch = [
      "diff --git a/src/core/worker.mjs b/src/core/worker.mjs",
      "--- a/src/core/worker.mjs",
      "+++ b/src/core/worker.mjs",
      "@@ -1 +1 @@",
      "-export const run = () => 'v3-unstaged';",
      "+export const run = () => 'v4-patched';",
      "",
    ].join("\n");
    const partialSha = createHash("sha256").update(Buffer.from(partialPatch, "utf8")).digest("hex");
    const partialPatchOut = ingestCloudArtifact(store, m.id, "vm-lane", {
      patchText: partialPatch,
      expectedSha256: partialSha,
    });
    assert.equal(partialPatchOut.ok, true);
    assert.match(readFileSync(path.join(vmWt, "src", "core", "worker.mjs"), "utf8"), /v4-patched/);

    // 7. Stale dead-PID .lock recovery on forceRetry: true (reclaims abandoned lock from dead PID without blocking forever!)
    const staleDir = makeTempDir("w4-stale-lock");
    const staleFirst = claimSingleAttemptKey("stale-m", "lane-1", "codex-cloud", staleDir);
    staleFirst.update({ status: "failed_no_retry" });
    writeFileSync(
      `${staleFirst.recordPath}.lock`,
      JSON.stringify({ pid: 99999999, key: staleFirst.key, at: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    const recovered = claimSingleAttemptKey("stale-m", "lane-1", "codex-cloud", staleDir, { forceRetry: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.record.retryCount, 1);
    assert.deepEqual(readdirSync(staleDir).filter((f) => f.endsWith(".lock")), []);

    // 8. Non-traversal directory prefixed with ".." (e.g. "..drafts/note.txt") is NOT falsely flagged as SYMLINK_FORBIDDEN!
    const draftsLane = store.createMission({ title: "DotDot Dir Test", goal: "Allow ..drafts dir", repoRoot: repo });
    store.planMission(draftsLane.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "drafts", ownedGlobs: ["src/core/**", "..drafts/**"], offload: "local", verifyCmd: "node -v" }],
    });
    store.freezeContracts(draftsLane.id);
    const { mission: draftsFrozen } = provisionWorktrees(store, draftsLane.id);
    const draftsWt = draftsFrozen.lanes[0].worktreePath;
    mkdirSync(path.join(draftsWt, "..drafts"), { recursive: true });
    writeFileSync(path.join(draftsWt, "..drafts", "note.txt"), "ordinary dir\n", "utf8");
    const draftsBranchOut = ingestCloudArtifact(store, draftsLane.id, "drafts", { branchRef: "cloud/w4-clean-branch" });
    assert.equal(draftsBranchOut.ok, true);
  });

  it("96662137: blocks/strips remote URL credentials, streams secret scans past 1 MiB across chunk boundaries, locks initial dispatches against forceRetry, and prevents dual-key partial lock corruption", () => {
    const repo = initTempGitRepo();
    const dataDir = makeTempDir("w5-cloud-data");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Wave 5 Cloud Hardening", goal: "Credentials, streaming scan, two-phase locks", repoRoot: repo });
    assert.notEqual(m.id, m.slug, "dual-key ledger test requires distinct mission.id and mission.slug");
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "cloud-a", ownedGlobs: ["src/core/**"], offload: "cloud-agent", verifyCmd: "node -v" }],
    });

    // 1. Repo URL credential detection & stripping (explicit repo + git origin URL)
    assert.ok(detectRepoUrlCredentials("https://alice:supersecret@github.com/OnlyTerp/overdrive.git").length > 0);
    assert.ok(detectRepoUrlCredentials("https://ghp_123456789012345678901234567890@github.com/OnlyTerp/overdrive.git").length > 0);
    assert.ok(detectRepoUrlCredentials("ssh://deploy:topsecret@github.com/OnlyTerp/overdrive.git").length > 0);
    assert.ok(detectRepoUrlCredentials("user:secretpass@github.com:OnlyTerp/overdrive.git").length > 0);
    assert.deepEqual(detectRepoUrlCredentials("https://github.com/OnlyTerp/overdrive.git"), []);
    assert.deepEqual(detectRepoUrlCredentials("git@github.com:OnlyTerp/overdrive.git"), []);
    assert.deepEqual(detectRepoUrlCredentials("ssh://git@github.com/OnlyTerp/overdrive.git"), []);

    assert.equal(stripRepoUrlCredentials("https://alice:supersecret@github.com/OnlyTerp/overdrive.git"), "https://github.com/OnlyTerp/overdrive.git");
    assert.equal(stripRepoUrlCredentials("ssh://deploy:topsecret@github.com/OnlyTerp/overdrive.git"), "ssh://deploy@github.com/OnlyTerp/overdrive.git");
    assert.equal(stripRepoUrlCredentials("user:secretpass@github.com:OnlyTerp/overdrive.git"), "user@github.com:OnlyTerp/overdrive.git");

    const credLedgerDir = makeTempDir("w5-cred-ledger");
    // Explicit credential-bearing repo URL MUST fail closed when redactSecrets is false (even in dryRun!)
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "cloud-a", {
          provider: "codex-cloud",
          prompt: "Implement feature",
          repo: "https://oauth2:secretpass123@github.com/OnlyTerp/overdrive.git",
          dryRun: true,
          ledgerDir: credLedgerDir,
        }),
      (err) => err?.code === "CLOUD_SECRET_REDACTION_BLOCKED",
    );
    // With redactSecrets: true, credentials MUST be stripped before preview/dispatch
    const strippedExplicit = dispatchCloudWorker(store, m.id, "cloud-a", {
      provider: "codex-cloud",
      prompt: "Implement feature",
      repo: "https://oauth2:secretpass123@github.com/OnlyTerp/overdrive.git",
      redactSecrets: true,
      dryRun: true,
      ledgerDir: credLedgerDir,
    });
    assert.equal(strippedExplicit.repo, "https://github.com/OnlyTerp/overdrive.git");
    assert.equal(JSON.stringify(strippedExplicit.commandPreview).includes("secretpass123"), false);

    // Embedded credentials in git origin remote URL MUST ALSO be blocked by default and stripped when redactSecrets: true!
    runGit(repo, "remote", "add", "origin", "https://botuser:ghp_123456789012345678901234567890@github.com/OnlyTerp/overdrive.git");
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "cloud-a", {
          provider: "devin-vm",
          prompt: "Inspect repo",
          command: "echo ok",
          dryRun: true,
          ledgerDir: credLedgerDir,
        }),
      (err) => err?.code === "CLOUD_SECRET_REDACTION_BLOCKED",
    );
    const strippedOrigin = dispatchCloudWorker(store, m.id, "cloud-a", {
      provider: "devin-vm",
      prompt: "Inspect repo",
      command: "echo ok",
      redactSecrets: true,
      dryRun: true,
      ledgerDir: credLedgerDir,
    });
    assert.equal(strippedOrigin.repo, "https://github.com/OnlyTerp/overdrive.git");
    assert.equal(JSON.stringify(strippedOrigin.commandPreview).includes("ghp_1234567890"), false);

    // Safe SSH / HTTPS remotes pass without redactSecrets!
    runGit(repo, "remote", "set-url", "origin", "git@github.com:OnlyTerp/overdrive.git");
    const safeOriginOut = dispatchCloudWorker(store, m.id, "cloud-a", {
      provider: "devin-vm",
      prompt: "Inspect repo",
      command: "echo ok",
      dryRun: true,
      ledgerDir: credLedgerDir,
    });
    assert.equal(safeOriginOut.ok, true);
    assert.equal(safeOriginOut.repo, "git@github.com:OnlyTerp/overdrive.git");

    // 2. Attached files > 1 MiB: secret placed past 1 MiB AND secret straddling 256 KiB chunk boundary MUST be detected!
    const attachDir = makeTempDir("w5-large-attach");
    const largePast1MiB = path.join(attachDir, "large-tail.txt");
    const pad1200KiB = "A".repeat(1200 * 1024);
    writeFileSync(largePast1MiB, `${pad1200KiB}\nTOKEN=ghp_999999999988888888887777777777\n`, "utf8");
    const tailHits = scanForSecrets("clean prompt", [largePast1MiB]);
    assert.ok(tailHits.some((h) => h.includes("github_token")), `expected secret past 1 MiB to be caught, got ${JSON.stringify(tailHits)}`);
    assert.throws(
      () =>
        dispatchCloudWorker(store, m.id, "cloud-a", {
          provider: "codex-cloud",
          prompt: "Clean prompt",
          attachFiles: [largePast1MiB],
          dryRun: true,
          ledgerDir: credLedgerDir,
        }),
      (err) => err?.code === "CLOUD_SECRET_REDACTION_BLOCKED",
    );

    const straddleFile = path.join(attachDir, "boundary-straddle.txt");
    const padBoundary = "B".repeat(256 * 1024 - 10);
    writeFileSync(straddleFile, `${padBoundary}\nsk-proj-BOUNDARY1234567890XYZ\n`, "utf8");
    const boundaryHits = scanForSecrets("clean prompt", [straddleFile]);
    assert.ok(boundaryHits.some((h) => h.includes("api_key_sk")), `expected chunk-boundary secret to be caught, got ${JSON.stringify(boundaryHits)}`);

    // 3. Initial dispatch (forceRetry: false) MUST hold .lock across provider spawn, blocking racing forceRetry: true!
    const initLockDir = makeTempDir("w5-init-lock");
    let forceRetryBlockedDuringInitial = false;
    let claimForceRetryBlockedDuringInitial = false;
    const initOut = dispatchCloudWorker(store, m.id, "cloud-a", {
      provider: "codex-cloud",
      prompt: "Initial dispatch",
      ledgerDir: initLockDir,
      runner: () => {
        const lockFiles = readdirSync(initLockDir).filter((f) => f.endsWith(".lock"));
        assert.equal(lockFiles.length, 2, "initial dual-key dispatch must hold .lock files for BOTH missionId and missionSlug");
        try {
          claimSingleAttemptKey(m.id, "cloud-a", "codex-cloud", initLockDir, { forceRetry: true });
        } catch (err) {
          if (err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED" && /force_retry_locked/.test(err.message)) {
            claimForceRetryBlockedDuringInitial = true;
          }
        }
        try {
          dispatchCloudWorker(store, m.id, "cloud-a", {
            provider: "codex-cloud",
            prompt: "Racing forceRetry during initial spawn",
            ledgerDir: initLockDir,
            forceRetry: true,
            runner: () => {
              throw new Error("racing forceRetry runner MUST NEVER execute");
            },
          });
        } catch (err) {
          if (err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED" && /force_retry_locked/.test(err.message)) {
            forceRetryBlockedDuringInitial = true;
          }
        }
        return { status: 0, stdout: JSON.stringify({ id: "g-w5-init", status: "spawned" }) };
      },
    });
    assert.equal(initOut.ok, true);
    assert.equal(claimForceRetryBlockedDuringInitial, true);
    assert.equal(forceRetryBlockedDuringInitial, true);
    assert.deepEqual(readdirSync(initLockDir).filter((f) => f.endsWith(".lock")), [], "all .lock files must be cleaned up after initial dispatch");

    // 4. Partial lock failure on dual-key mission MUST NOT corrupt the first ledger JSON file!
    const jsonFiles = readdirSync(initLockDir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => path.join(initLockDir, f));
    assert.equal(jsonFiles.length, 2);
    const beforeKey0 = readFileSync(jsonFiles[0], "utf8");
    const beforeKey1 = readFileSync(jsonFiles[1], "utf8");
    // Hold live lock ONLY on the SECOND sorted key so Phase 1 acquires key0.lock then hits EEXIST on key1.lock!
    const secondLockPath = `${jsonFiles[1]}.lock`;
    writeFileSync(secondLockPath, JSON.stringify({ pid: process.pid, key: "busy-second-key", token: "other-owner" }), "utf8");
    try {
      assert.throws(
        () =>
          dispatchCloudWorker(store, m.id, "cloud-a", {
            provider: "codex-cloud",
            prompt: "Partial-lock forceRetry",
            ledgerDir: initLockDir,
            forceRetry: true,
            runner: () => {
              throw new Error("partial-lock runner must NEVER execute");
            },
          }),
        (err) => err?.code === "CLOUD_SPAWN_ALREADY_ATTEMPTED" && /force_retry_locked/.test(err.message),
      );
      // Key 0 JSON and Key 1 JSON MUST be byte-for-byte intact AND key 0 .lock MUST have been released!
      assert.equal(readFileSync(jsonFiles[0], "utf8"), beforeKey0, "first dual-key ledger JSON must NOT be overwritten on partial lock failure");
      assert.equal(readFileSync(jsonFiles[1], "utf8"), beforeKey1);
      assert.equal(existsSync(`${jsonFiles[0]}.lock`), false, "first acquired .lock must be released on second-key failure");
    } finally {
      rmSync(secondLockPath, { force: true });
    }
  });
});
