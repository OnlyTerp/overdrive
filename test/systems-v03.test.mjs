import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ingestCloudArtifact } from "../src/cloud-fleet.mjs";
import { acquireSlot, isPidAlive, runWithCompute, withSlot } from "../src/compute.mjs";
import { integrateMission } from "../src/integrate.mjs";
import { createToolHandler } from "../src/mcp.mjs";
import {
  clearPrivateHoldouts,
  evaluateHoldoutChecks,
  evaluateRatchet,
  extractOverdriveMetrics,
  loadPrivateHoldout,
  makeExtractedHoldoutRef,
  PRIVATE_HOLDOUT_REF_RE,
  privateHoldoutPath,
  replacePrivateHoldouts,
  savePrivateHoldout,
} from "../src/ratchet.mjs";
import { detectFleet, resolveMissionRouting } from "../src/routing.mjs";
import { startStudioServer } from "../src/server.mjs";
import {
  ANCHOR_ERRORS,
  mergeRegions,
  resolveRegionInBase,
  validateBaseSeams,
  verifyLaneRegionContainment,
} from "../src/seam.mjs";
import { OverdriveStore } from "../src/store.mjs";
import { extractTopologyFromText } from "../src/topology-extractor.mjs";
import { validateRatchetResult, validateRatchetSpec } from "../src/ui-contracts.mjs";
import {
  auditAndVerifyLane,
  buildLaneBrief,
  classifyUntrackedPaths,
  cleanupWorktrees,
  DEFAULT_IGNORE_UNTRACKED_GLOBS,
  isDeclaredMountedJunction,
  laneScratchEnv,
  mountReadOnlyJunctions,
  provisionWorktrees,
  runCommandChecked,
  runMissionGate,
  unmountJunctionSafe,
} from "../src/worktree.mjs";
import { defaultTestScratchBase } from "../src/paths.mjs";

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

function setTempEnv(key, value) {
  const prev = process.env[key];
  process.env[key] = value;
  cleanupFns.push(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });
}

function runGit(cwd, ...argv) {
  const r = spawnSync("git", ["-C", cwd, ...argv], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`git ${argv.join(" ")} failed in ${cwd}: ${r.stderr || r.stdout}`);
  }
  return r;
}

function initMonolithRepo() {
  const repo = makeTempDir("sys-repo");
  runGit(repo, "init");
  runGit(repo, "config", "user.email", "systems-test@example.com");
  runGit(repo, "config", "user.name", "Systems Test");
  runGit(repo, "config", "core.autocrlf", "false");

  mkdirSync(path.join(repo, "src", "core"), { recursive: true });
  mkdirSync(path.join(repo, "src", "ui"), { recursive: true });
  mkdirSync(path.join(repo, "bin"), { recursive: true });

  writeFileSync(path.join(repo, "src", "contracts.mjs"), "export const API_VERSION = 3;\n", "utf8");
  writeFileSync(path.join(repo, "src", "core", "calc.mjs"), "export const score = () => 96;\n", "utf8");
  writeFileSync(path.join(repo, "src", "ui", "badge.mjs"), "export const badge = () => 'v3';\n", "utf8");
  writeFileSync(path.join(repo, "tracked.log"), "initial tracked log\n", "utf8");
  // Adjacent anchor boundaries (END_A immediately followed by BEGIN_B) so git diff3 conflicts!
  writeFileSync(
    path.join(repo, "bin", "monolith.mjs"),
    [
      "// HEADER",
      "// BEGIN_A",
      "export const partA = 'base-a';",
      "// END_A",
      "// BEGIN_B",
      "export const partB = 'base-b';",
      "// END_B",
      "// FOOTER",
      "",
    ].join("\n"),
    "utf8",
  );

  runGit(repo, "add", "-A");
  runGit(repo, "commit", "-m", "initial commit");
  return repo;
}

describe("v0.3.0 ratchet extraction, evaluation & private holdout isolation", () => {
  it("enforces exact single OVERDRIVE_METRICS_JSON emit, finite numbers, nonce & requiredKeys", () => {
    const ok = extractOverdriveMetrics(
      "noise\nOVERDRIVE_METRICS_JSON:[nonce=abc-1]: {\"parity\": 97.5, \"cases\": 40}\ndone\n",
      { expectedNonce: "abc-1", requiredKeys: ["parity", "cases"] },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.nonce, "abc-1");
    assert.deepEqual(ok.metrics, { parity: 97.5, cases: 40 });

    // Missing emit
    const missing = extractOverdriveMetrics("just plain stdout\n");
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "METRICS_MISSING");

    // Multi-emit spoof rejection
    const multi = extractOverdriveMetrics(
      "OVERDRIVE_METRICS_JSON: {\"parity\": 50}\nOVERDRIVE_METRICS_JSON: {\"parity\": 99}\n",
    );
    assert.equal(multi.ok, false);
    assert.equal(multi.code, "METRICS_AMBIGUOUS_MULTI_EMIT");

    // Array / null / malformed JSON rejection
    const arr = extractOverdriveMetrics("OVERDRIVE_METRICS_JSON: [1, 2, 3]\n");
    assert.equal(arr.ok, false);
    assert.equal(arr.code, "METRICS_INVALID_JSON");

    const nil = extractOverdriveMetrics("OVERDRIVE_METRICS_JSON: null\n");
    assert.equal(nil.ok, false);
    assert.equal(nil.code, "METRICS_INVALID_JSON");

    // Non-finite numbers (1e500 -> Infinity in JSON.parse; "NaN" string; null value)
    const infRes = extractOverdriveMetrics("OVERDRIVE_METRICS_JSON: {\"parity\": 1e500}\n");
    assert.equal(infRes.ok, false);
    assert.equal(infRes.code, "METRICS_NON_FINITE");

    const nanStr = extractOverdriveMetrics("OVERDRIVE_METRICS_JSON: {\"parity\": \"NaN\"}\n");
    assert.equal(nanStr.ok, false);
    assert.equal(nanStr.code, "METRICS_NON_FINITE");

    // Nonce mismatch and missing required key
    const badNonce = extractOverdriveMetrics(
      "OVERDRIVE_METRICS_JSON:[nonce=wrong]: {\"parity\": 99}\n",
      { expectedNonce: "right" },
    );
    assert.equal(badNonce.ok, false);
    assert.equal(badNonce.code, "METRICS_NONCE_MISMATCH");

    const missKey = extractOverdriveMetrics("OVERDRIVE_METRICS_JSON: {\"parity\": 99}\n", {
      requiredKeys: ["parity", "cases"],
    });
    assert.equal(missKey.ok, false);
    assert.equal(missKey.code, "METRICS_MISSING_KEY");
  });

  it("evaluates operators, coverageFloor, bad-exit spoof, regression fail-closed & private holdouts", () => {
    const spec = {
      metrics: [
        { name: "parity", baseline: 95, op: ">=", maxRegression: 0.5 },
        { name: "latencyMs", baseline: 120, op: "<=", tolerance: 10 },
        { name: "exact", target: 7, op: "==", tolerance: 0 },
        { name: "gain", baseline: 10, target: 2, op: "delta>=" },
        { name: "errs", baseline: 5, target: -1, op: "delta<=" },
      ],
      coverageFloor: { countMetric: "cases", minValue: 20 },
      holdoutCmd: "node secret-holdout.mjs",
    };

    // Passing evaluation
    const good = evaluateRatchet(spec, {
      exitCode: 0,
      stdout:
        'OVERDRIVE_METRICS_JSON: {"parity": 94.6, "latencyMs": 128, "exact": 7, "gain": 12.5, "errs": 3, "cases": 25}\n',
      holdoutExitCode: 0,
      holdoutMetrics: { parity: 96, latencyMs: 115, exact: 7, gain: 13, errs: 2 },
    });
    assert.equal(good.ok, true);
    assert.equal(good.holdoutConfigured, true);
    assert.equal(good.holdoutPassed, true);
    assert.equal(good.holdoutCmd, undefined);
    assert.equal(good.spec.holdoutCmd, undefined);
    assert.equal(validateRatchetResult(good).ok, true);

    // Bad-exit spoof rejection: metrics look great, but command exited 1
    const badExit = evaluateRatchet(spec, {
      exitCode: 1,
      stdout:
        'OVERDRIVE_METRICS_JSON: {"parity": 99, "latencyMs": 50, "exact": 7, "gain": 20, "errs": 0, "cases": 50}\n',
    });
    assert.equal(badExit.ok, false);
    assert.match(badExit.violation, /EXIT_NONZERO/);
    assert.equal(validateRatchetResult(badExit).ok, true);

    // exitCode === 0 with regressed metric -> METRIC_REGRESSION fail-closed
    const regressed = evaluateRatchet(spec, {
      exitCode: 0,
      stdout:
        'OVERDRIVE_METRICS_JSON: {"parity": 93.0, "latencyMs": 120, "exact": 7, "gain": 12, "errs": 4, "cases": 25}\n',
    });
    assert.equal(regressed.ok, false);
    assert.match(regressed.violation, /^METRIC_REGRESSION:/);
    assert.equal(validateRatchetResult(regressed).ok, true);

    // coverageFloor violation
    const lowCov = evaluateRatchet(spec, {
      exitCode: 0,
      stdout:
        'OVERDRIVE_METRICS_JSON: {"parity": 96, "latencyMs": 110, "exact": 7, "gain": 12, "errs": 4, "cases": 5}\n',
    });
    assert.equal(lowCov.ok, false);
    assert.match(lowCov.violation, /COVERAGE_FLOOR_VIOLATION/);
    assert.equal(validateRatchetResult(lowCov).ok, true);

    // Holdout failure fails result cleanly without leaking holdout keys
    const badHoldout = evaluateRatchet(spec, {
      exitCode: 0,
      stdout:
        'OVERDRIVE_METRICS_JSON: {"parity": 98, "latencyMs": 100, "exact": 7, "gain": 13, "errs": 3, "cases": 30}\n',
      holdoutExitCode: 1,
    });
    assert.equal(badHoldout.ok, false);
    assert.equal(badHoldout.holdoutPassed, false);
    assert.equal(badHoldout.holdoutCmd, undefined);
    assert.equal(validateRatchetResult(badHoldout).ok, true);

    // Private holdout persistence under OVERDRIVE_PRIVATE_DIR
    const privDir = makeTempDir("priv-holdout");
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    const savedPath = savePrivateHoldout("mission-xyz", "lane:core", {
      holdoutCmd: "node secret_eval.mjs --token=supersecret",
      metrics: [{ name: "parity", baseline: 95, op: ">=" }],
    });
    assert.ok(savedPath.startsWith(privDir.replaceAll("\\", "/")));
    assert.equal(privateHoldoutPath("mission-xyz"), savedPath);
    const loaded = loadPrivateHoldout("mission-xyz", "lane:core");
    assert.equal(loaded.holdoutCmd, "node secret_eval.mjs --token=supersecret");
  });

  it("strips holdoutCmd from buildLaneBrief and fails lane on exitCode 0 metric regression in auditAndVerifyLane", () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("ratchet-data");
    const wtBase = makeTempDir("ratchet-wt");
    const lockDir = makeTempDir("ratchet-locks");
    const scratchBase = makeTempDir("ratchet-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Ratchet Lane Test", goal: "Fail closed on regression", repoRoot: repo });
    const ratchetSpec = {
      metrics: [{ name: "parity", baseline: 95, op: ">=", maxRegression: 0 }],
      holdoutCmd: "node secret_holdout_check.mjs",
    };
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          ratchet: ratchetSpec,
          verifyCmd:
            "node -e \"console.log(JSON.stringify({temp:process.env.TEMP,scratch:process.env.OVERDRIVE_SCRATCH_DIR,art:process.env.ANTIGRAVITY_ARTIFACTS_DIR})); console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({parity: 91.2}))\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: frozen } = provisionWorktrees(store, m.id);
    const lane = frozen.lanes[0];
    const brief = buildLaneBrief(frozen, { ...lane, ratchet: ratchetSpec });
    assert.equal(brief.includes("secret_holdout_check"), false);
    assert.equal(brief.includes("holdoutCmd"), false);
    assert.match(brief, /holdoutConfigured/);
    assert.ok(brief.includes(scratchBase.replaceAll("\\", "/")), "brief must include configured scratch workspace");
    assert.match(brief, /isolated per lane/);

    // Verify laneScratchEnv paths & METRIC_REGRESSION fail-closed on exitCode === 0
    const ver = auditAndVerifyLane(store, m.id, "core", {
      runCmd: true,
      ratchet: ratchetSpec,
      lockDir,
    });
    assert.equal(ver.result.exitCode, 0);
    assert.equal(ver.result.ok, false);
    assert.match(ver.result.violation, /^METRIC_REGRESSION:/);
    assert.equal(ver.mission.lanes[0].status, "failed");
    assert.equal(validateRatchetResult(ver.result.ratchet).ok, true);
    assert.equal(validateRatchetSpec(ver.result.ratchet.spec, { allowHoldout: false }).ok, true);
    const envTail = JSON.parse(ver.result.stdoutTail.trim().split(/\r?\n/)[0]);
    assert.ok(envTail.scratch.startsWith(scratchBase.replaceAll("\\", "/")));
    assert.ok(envTail.temp.startsWith(scratchBase.replaceAll("\\", "/")));
    assert.ok(envTail.art.startsWith(scratchBase.replaceAll("\\", "/")));

    cleanupWorktrees(store, m.id);
  });
});

describe("v0.3.0 compute semaphores, stale-PID reaper, aipc & devin-vm cleanup", () => {
  it("enforces cross-process slot limits, waits cleanly, and reaps stale dead-PID lockfiles", async () => {
    const lockDir = makeTempDir("sem-locks");

    // 1. Default limits: aipc allows 2 concurrent slots; 3rd rejects with SLOT_BUSY
    const s1 = acquireSlot("aipc", { lockDir });
    const s2 = acquireSlot("aipc", { lockDir });
    assert.throws(() => acquireSlot("aipc", { lockDir, waitMs: 60 }), /SLOT_BUSY/);
    s1.release();
    const s3 = acquireSlot("aipc", { lockDir, waitMs: 50 });
    s2.release();
    s3.release();

    // 2. Stale dead-PID reaper: spawn a process that exits immediately, write lockfile with dead PID
    const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"], { shell: false, windowsHide: true });
    assert.equal(isPidAlive(deadChild.pid), false);
    const staleLockPath = path.join(lockDir, "local-heavy.slot-0.lock");
    writeFileSync(
      staleLockPath,
      JSON.stringify({ pid: deadChild.pid, resourceKey: "local-heavy", slot: 0, acquiredAt: Date.now(), nonce: "dead" }),
      "utf8",
    );
    const reapedSlot = acquireSlot("local-heavy", { lockDir, waitMs: 100 });
    assert.equal(reapedSlot.pid, process.pid);
    reapedSlot.release();

    // 3. Cross-process contention: child holds local-heavy for 250ms then releases; parent waits & acquires
    const holdScript = [
      `import { acquireSlot } from ${JSON.stringify(new URL("../src/compute.mjs", import.meta.url).href)};`,
      `const s = acquireSlot("local-heavy", { lockDir: ${JSON.stringify(lockDir)}, waitMs: 100 });`,
      `console.log("HELD");`,
      `setTimeout(() => { s.release(); process.exit(0); }, 250);`,
    ].join(" ");
    const child = spawn(process.execPath, ["--input-type=module", "-e", holdScript], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d;
        if (buf.includes("HELD")) resolve();
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!buf.includes("HELD")) reject(new Error(`child exited ${code}`));
      });
    });

    // While child holds slot, short waitMs fails; longer waitMs acquires after child releases
    assert.throws(() => acquireSlot("local-heavy", { lockDir, waitMs: 40 }), /SLOT_BUSY/);
    const waited = acquireSlot("local-heavy", { lockDir, waitMs: 3000 });
    waited.release();
    await new Promise((resolve) => child.on("close", resolve));

    // 4. withSlot releases on thrown error
    assert.throws(
      () =>
        withSlot("aipc-gpu", { lockDir }, () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    const afterErr = acquireSlot("aipc-gpu", { lockDir, waitMs: 10 });
    afterErr.release();
  });

  it("routes aipc / aipc-gpu without OVERDRIVE_ALLOW_AIPC, falls back local, and guarantees devin-vm archive", async () => {
    const lockDir = makeTempDir("compute-locks");
    const workDir = makeTempDir("compute-cwd");
    const mockAipc = path.join(workDir, "mock_aipc.py");
    writeFileSync(
      mockAipc,
      [
        "import sys, json",
        'print("MOCK_AIPC_ARGS:" + json.dumps(sys.argv[1:]))',
      ].join("\n"),
      "utf8",
    );

    const prevAllow = process.env.OVERDRIVE_ALLOW_AIPC;
    delete process.env.OVERDRIVE_ALLOW_AIPC;
    cleanupFns.push(() => {
      if (prevAllow !== undefined) process.env.OVERDRIVE_ALLOW_AIPC = prevAllow;
    });

    // aipc-gpu routes directly to python mock_aipc.py auto --gpu -- cmd without OVERDRIVE_ALLOW_AIPC
    const gpuRes = runWithCompute("echo gpu-ok", {
      cwd: workDir,
      offload: "aipc-gpu",
      aipcScript: mockAipc,
      lockDir,
    });
    assert.equal(gpuRes.ok, true);
    assert.equal(gpuRes.machine, "aipc-gpu");
    const argsLine = gpuRes.stdout.trim().replace(/^MOCK_AIPC_ARGS:/, "");
    assert.deepEqual(JSON.parse(argsLine), ["auto", "--gpu", "--", "echo gpu-ok"]);

    // P0.3: offload: "auto" dispatches through aipc auto when OVERDRIVE_DISABLE_AIPC is not "1", matching routing.mjs!
    const prevDisableAipc = process.env.OVERDRIVE_DISABLE_AIPC;
    delete process.env.OVERDRIVE_DISABLE_AIPC;
    cleanupFns.push(() => {
      if (prevDisableAipc !== undefined) process.env.OVERDRIVE_DISABLE_AIPC = prevDisableAipc;
      else delete process.env.OVERDRIVE_DISABLE_AIPC;
    });
    const fakeFleetAipc = {
      harnesses: {
        antigravity: { installed: true, family: "google" },
        codex: { installed: true, family: "openai" },
        claude: { installed: true, family: "anthropic" },
        devin: { installed: true, family: "devin" },
      },
      infra: { aipc: { ready: true, path: mockAipc } },
    };
    const autoRoute = resolveMissionRouting(
      { routingMode: "playbook-auto", activeHarness: "antigravity" },
      [{ id: "core", complexity: "hard", ownedGlobs: ["src/**"], verifyCmd: "echo auto-ok", offload: "auto" }],
      fakeFleetAipc,
    );
    assert.equal(autoRoute.lanes[0].effectiveOffload, "aipc auto");
    const autoRes = runWithCompute("echo auto-ok", {
      cwd: workDir,
      offload: "auto",
      aipcScript: mockAipc,
      lockDir,
    });
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.machine, "aipc-auto");
    const autoArgsLine = autoRes.stdout.trim().replace(/^MOCK_AIPC_ARGS:/, "");
    assert.deepEqual(JSON.parse(autoArgsLine), ["auto", "--", "echo auto-ok"]);

    process.env.OVERDRIVE_DISABLE_AIPC = "1";
    const autoDisabledRes = runWithCompute("node -e \"console.log('DISABLED_AUTO_LOCAL')\"", {
      cwd: workDir,
      offload: "auto",
      aipcScript: mockAipc,
      lockDir,
    });
    assert.equal(autoDisabledRes.ok, true);
    assert.equal(autoDisabledRes.machine, "local");
    delete process.env.OVERDRIVE_DISABLE_AIPC;

    // Missing aipcScript falls back cleanly to local PowerShell/sh
    const fbRes = runWithCompute("node -e \"console.log('LOCAL_FALLBACK')\"", {
      cwd: workDir,
      offload: "aipc",
      aipcScript: path.join(workDir, "does-not-exist.py"),
      lockDir,
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.machine, "local");
    assert.match(fbRes.stdout, /LOCAL_FALLBACK/);

    // devin-vm guarantees try ... finally archive even when exec throws
    let archivedId = null;
    await assert.rejects(
      async () =>
        runWithCompute("pytest", {
          cwd: workDir,
          offload: "devin-vm",
          lockDir,
          runner: {
            async spawn() {
              return { session_id: "vm-999" };
            },
            async exec() {
              throw new Error("VM_EXEC_CRASH");
            },
            async archive(id) {
              archivedId = id;
            },
          },
        }),
      /VM_EXEC_CRASH/,
    );
    assert.equal(archivedId, "vm-999");

    // Slot was also released in finally despite thrown error
    const slotAfterCrash = acquireSlot("devin-vm", { lockDir, waitMs: 50 });
    slotAfterCrash.release();
  });

  it("allows ancestor-to-descendant slot reentrancy without self-deadlock and ignores dead-PID tokens", async () => {
    const lockDir = makeTempDir("reentrant-locks");
    const workDir = makeTempDir("reentrant-cwd");
    const computeUrl = new URL("../src/compute.mjs", import.meta.url).href;
    const childScript = path.join(workDir, "child.mjs");
    writeFileSync(
      childScript,
      [
        `import { runWithCompute } from ${JSON.stringify(computeUrl)};`,
        `const res = runWithCompute("node -e \\"console.log('CHILD_OK')\\"", {`,
        `  cwd: ${JSON.stringify(workDir)},`,
        `  offload: "local",`,
        `  lockDir: ${JSON.stringify(lockDir)},`,
        `  limit: 1,`,
        `  waitMs: 50,`,
        `});`,
        `if (res.exitCode !== 0 || !res.stdout.includes("CHILD_OK")) process.exit(2);`,
        `console.log("NESTED_RUN_OK");`,
      ].join("\n"),
      "utf8",
    );

    const parentRes = runWithCompute(`node "${childScript}"`, {
      cwd: workDir,
      offload: "local",
      lockDir,
      limit: 1,
      waitMs: 1000,
    });
    assert.equal(parentRes.exitCode, 0);
    assert.match(parentRes.stdout, /NESTED_RUN_OK/);

    // Negative control: dead-PID token in OVERDRIVE_HELD_SLOTS does NOT bypass a live holder.
    const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"], { shell: false, windowsHide: true });
    assert.ok(deadChild && deadChild.pid > 0);
    const deadPid = deadChild.pid;
    const heldSlot = acquireSlot("local-heavy", { lockDir, limit: 1, waitMs: 50 });
    try {
      const resolved = path.resolve(lockDir);
      const normRoot = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      const forgedEnv = {
        OVERDRIVE_HELD_SLOTS: JSON.stringify([{ token: `local-heavy@${normRoot}`, pid: deadPid }]),
      };
      await assert.rejects(
        async () =>
          runWithCompute("echo should-block", {
            cwd: workDir,
            offload: "local",
            lockDir,
            limit: 1,
            waitMs: 50,
            env: forgedEnv,
          }),
        /SLOT_BUSY/,
      );
    } finally {
      heldSlot.release();
    }
  });
});

describe("v0.3.0 seam regions, untracked ignore globs & junction safety", () => {
  it("enforces anchor uniqueness, line-ending preservation, non-overlap & deterministic mergeRegions", () => {
    const baseCRLF = [
      "// HEADER",
      "// BEGIN_A",
      "const a = 1;",
      "// END_A",
      "// BEGIN_B",
      "const b = 2;",
      "// END_B",
      "// FOOTER",
    ].join("\r\n");

    const regA = { path: "bin/monolith.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_A" };
    const regB = { path: "bin/monolith.mjs", startAnchor: "// BEGIN_B", endAnchor: "// END_B" };

    // Missing & ambiguous anchor checks
    assert.throws(() => resolveRegionInBase(baseCRLF, { startAnchor: "// NOPE", endAnchor: "// END_A" }), /ANCHOR_MISSING/);
    assert.throws(
      () => resolveRegionInBase(`${baseCRLF}\r\n// BEGIN_A`, regA),
      /ANCHOR_AMBIGUOUS/,
    );
    assert.throws(
      () => resolveRegionInBase(baseCRLF, { startAnchor: "// END_A", endAnchor: "// BEGIN_A" }),
      /ANCHOR_ORDER/,
    );

    // Adjacent regions (END_A on line 3, BEGIN_B on line 4) pass validateBaseSeams
    const seamOk = validateBaseSeams(() => baseCRLF, [
      { id: "a", ownedRegions: [regA] },
      { id: "b", ownedRegions: [regB] },
    ]);
    assert.equal(seamOk.ok, true);

    // Overlapping regions fail with ANCHOR_OVERLAP
    const seamOverlap = validateBaseSeams(() => baseCRLF, [
      { id: "a", ownedRegions: [{ path: "bin/monolith.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_B" }] },
      { id: "b", ownedRegions: [regB] },
    ]);
    assert.equal(seamOverlap.ok, false);
    assert.equal(seamOverlap.code, ANCHOR_ERRORS.ANCHOR_OVERLAP);

    // Containment positive & negative controls
    const laneAText = baseCRLF.replace("const a = 1;", "const a = 100;\r\nconst a2 = 200;");
    const laneBText = baseCRLF.replace("const b = 2;", "const b = 999;");
    assert.equal(verifyLaneRegionContainment(baseCRLF, laneAText, [regA]).ok, true);

    const outsideEdit = laneAText.replace("// FOOTER", "// HACKED_FOOTER");
    const badCont = verifyLaneRegionContainment(baseCRLF, outsideEdit, [regA]);
    assert.equal(badCont.ok, false);
    assert.equal(badCont.code, ANCHOR_ERRORS.REGION_OUTSIDE_EDIT);

    const dupAnchor = baseCRLF.replace("const a = 1;", "// BEGIN_A\r\nconst a = 1;");
    const badDup = verifyLaneRegionContainment(baseCRLF, dupAnchor, [regA]);
    assert.equal(badDup.ok, false);
    assert.equal(badDup.code, ANCHOR_ERRORS.ANCHOR_AMBIGUOUS);

    // Deterministic mergeRegions even when passed in reverse lane order & with adjacent lines
    const merged = mergeRegions({
      baseText: baseCRLF,
      laneVersions: [
        { laneId: "b", regions: [regB], text: laneBText },
        { laneId: "a", regions: [regA], text: laneAText },
      ],
    });
    assert.equal(merged.ok, true);
    assert.ok(merged.text.includes("const a = 100;\r\nconst a2 = 200;\r\n// END_A\r\n// BEGIN_B\r\nconst b = 999;"));
    assert.ok(merged.text.endsWith("// FOOTER"));
  });

  it("ignores untracked build/log artifacts while flagging out-of-scope source and tracked .log edits, and unmounts junctions safely", () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("ign-data");
    const wtBase = makeTempDir("ign-wt");
    const lockDir = makeTempDir("ign-locks");
    const scratchBase = makeTempDir("ign-scratch");
    const sharedTarget = makeTempDir("junc-target");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);

    writeFileSync(path.join(sharedTarget, "precious.txt"), "DO_NOT_DELETE\n", "utf8");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Ignore & Junction", goal: "Verify untracked ignores & safe junction unmount", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          ignoreUntrackedGlobs: ["*.tmpbuild"],
          readOnlyMounts: [{ source: sharedTarget, target: "vendor/shared" }],
          verifyCmd: "node -e \"console.log('OK')\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const coreWt = swarming.lanes[0].worktreePath;

    // Mount junction directly (also works if store didn't persist readOnlyMounts)
    mountReadOnlyJunctions(coreWt, [{ source: sharedTarget, target: "vendor/shared" }]);
    assert.equal(readFileSync(path.join(coreWt, "vendor", "shared", "precious.txt"), "utf8"), "DO_NOT_DELETE\n");

    // Refuse non-junction real directory in unmountJunctionSafe
    assert.throws(() => unmountJunctionSafe(path.join(coreWt, "src")), /REFUSE_NON_JUNCTION/);

    // Write dirty untracked .log, .pdb, __pycache__, .fleet, and custom *.tmpbuild
    assert.ok(DEFAULT_IGNORE_UNTRACKED_GLOBS.includes("*.log"));
    writeFileSync(path.join(coreWt, "build.log"), "noisy\n", "utf8");
    writeFileSync(path.join(coreWt, "src", "core", "app.pdb"), "pdb\n", "utf8");
    mkdirSync(path.join(coreWt, "src", "__pycache__"), { recursive: true });
    writeFileSync(path.join(coreWt, "src", "__pycache__", "mod.pyc"), "pyc\n", "utf8");
    mkdirSync(path.join(coreWt, ".fleet"), { recursive: true });
    writeFileSync(path.join(coreWt, ".fleet", "state.json"), "{}\n", "utf8");
    writeFileSync(path.join(coreWt, "artifact.tmpbuild"), "tmp\n", "utf8");

    // Owned change + ignored untracked artifacts -> PASS!
    writeFileSync(path.join(coreWt, "src", "core", "calc.mjs"), "export const score = () => 99;\n", "utf8");
    const okIgnored = auditAndVerifyLane(store, m.id, "core", {
      runCmd: true,
      ignoreUntrackedGlobs: ["*.tmpbuild"],
      readOnlyMounts: [{ source: sharedTarget, target: "vendor/shared" }],
    });
    assert.equal(okIgnored.result.ok, true, okIgnored.result.violation);
    assert.equal(okIgnored.result.scopeOk, true);

    // Out-of-scope untracked .mjs -> SCOPE_VIOLATION!
    writeFileSync(path.join(coreWt, "src", "ui", "intruder.mjs"), "export const bad = 1;\n", "utf8");
    const badSrc = auditAndVerifyLane(store, m.id, "core", {
      runCmd: true,
      readOnlyMounts: [{ source: sharedTarget, target: "vendor/shared" }],
    });
    assert.equal(badSrc.result.ok, false);
    assert.match(badSrc.result.violation, /SCOPE_VIOLATION.*intruder\.mjs/);
    rmSync(path.join(coreWt, "src", "ui", "intruder.mjs"));

    // Negative control: modifying a TRACKED .log file outside ownedGlobs is NEVER ignored!
    writeFileSync(path.join(coreWt, "tracked.log"), "tampered tracked log\n", "utf8");
    const badTrackedLog = auditAndVerifyLane(store, m.id, "core", {
      runCmd: true,
      readOnlyMounts: [{ source: sharedTarget, target: "vendor/shared" }],
    });
    assert.equal(badTrackedLog.result.ok, false);
    assert.match(badTrackedLog.result.violation, /SCOPE_VIOLATION.*tracked\.log/);

    // cleanupWorktrees unmounts junction safely BEFORE git worktree remove, leaving sharedTarget intact
    const removed = cleanupWorktrees(store, m.id);
    assert.equal(removed.length, 1);
    assert.equal(existsSync(coreWt), false);
    assert.equal(readFileSync(path.join(sharedTarget, "precious.txt"), "utf8"), "DO_NOT_DELETE\n");
  });
});

describe("v0.3.0 atomic integrateMission (-integrate, seam merge, holdouts & negative controls)", () => {
  it("merges disjoint lanes + adjacent ownedRegions monolith, ignores dirty logs, passes gates/holdouts, and fast-forwards repoRoot", async () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("int-data");
    const wtBase = makeTempDir("int-wt");
    const lockDir = makeTempDir("int-locks");
    const privDir = makeTempDir("int-priv");
    const scratchBase = makeTempDir("int-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const regA = [{ path: "bin/monolith.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_A" }];
    const regB = [{ path: "bin/monolith.mjs", startAnchor: "// BEGIN_B", endAnchor: "// END_B" }];

    const m = store.createMission({ title: "Atomic Integrate", goal: "Merge adjacent monolith seams safely", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "lane-a",
          title: "Lane A",
          ownedGlobs: ["src/core/**"],
          ownedRegions: regA,
          offload: "local",
          verifyCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({parity: 98.0}))\"",
        },
        {
          id: "lane-b",
          title: "Lane B",
          ownedGlobs: ["src/ui/**"],
          ownedRegions: regB,
          offload: "local",
          verifyCmd: "node -e \"console.log('LANE_B_OK')\"",
        },
      ],
      gates: [
        {
          id: "g-merged",
          title: "Check merged monolith",
          offload: "local",
          required: true,
          cmd: 'node --input-type=module -e "import { partA, partB } from \'./bin/monolith.mjs\'; if (partA !== \'lane-a-v2\' || partB !== \'lane-b-v2\') process.exit(1); console.log(\'MERGED_OK\');"',
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const wtA = swarming.lanes.find((l) => l.id === "lane-a").worktreePath;
    const wtB = swarming.lanes.find((l) => l.id === "lane-b").worktreePath;

    // Lane A edits src/core/calc.mjs + Region A of bin/monolith.mjs + leaves dirty untracked debug.log (must NOT be staged!)
    writeFileSync(path.join(wtA, "src", "core", "calc.mjs"), "export const score = () => 98;\n", "utf8");
    writeFileSync(
      path.join(wtA, "bin", "monolith.mjs"),
      readFileSync(path.join(wtA, "bin", "monolith.mjs"), "utf8").replace("export const partA = 'base-a';", "export const partA = 'lane-a-v2';"),
      "utf8",
    );
    writeFileSync(path.join(wtA, "debug.log"), "transient lane log\n", "utf8");
    runGit(wtA, "add", "src/core/calc.mjs", "bin/monolith.mjs");
    runGit(wtA, "commit", "-m", "lane-a changes");

    // Lane B edits src/ui/badge.mjs + adjacent Region B of bin/monolith.mjs (left uncommitted to also test clean auto-commit without .log!)
    writeFileSync(path.join(wtB, "src", "ui", "badge.mjs"), "export const badge = () => 'v3-ready';\n", "utf8");
    writeFileSync(
      path.join(wtB, "bin", "monolith.mjs"),
      readFileSync(path.join(wtB, "bin", "monolith.mjs"), "utf8").replace("export const partB = 'base-b';", "export const partB = 'lane-b-v2';"),
      "utf8",
    );
    writeFileSync(path.join(wtB, "b.log"), "do not stage\n", "utf8");

    const ratchetA = { metrics: [{ name: "parity", baseline: 95, op: ">=", maxRegression: 0 }] };
    const verA = auditAndVerifyLane(store, m.id, "lane-a", { ownedRegions: regA, ratchet: ratchetA });
    const verB = auditAndVerifyLane(store, m.id, "lane-b", { ownedRegions: regB });
    assert.equal(verA.result.ok, true);
    assert.equal(verB.result.ok, true);

    // Save private holdout that verifies merged calc + badge in -integrate
    savePrivateHoldout(m.id, "lane:lane-a", {
      holdoutCmd:
        "node --input-type=module -e \"import { score } from './src/core/calc.mjs'; import { badge } from './src/ui/badge.mjs'; if (score() !== 98 || badge() !== 'v3-ready') process.exit(1); console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({parity: 98.5}))\"",
    });

    const out = await integrateMission(store, m.id, {
      lanesConfig: {
        "lane-a": { ownedRegions: regA, ratchet: ratchetA },
        "lane-b": { ownedRegions: regB },
      },
    });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.fastForwarded, true);
    assert.equal(out.seamMergeApplied, true);
    assert.equal(out.gatesPassed, true);
    assert.deepEqual(out.mergedLanes, ["lane-a", "lane-b"]);
    assert.equal(out.ratchetResult?.ok, true);
    assert.equal(out.ratchetResult?.holdoutPassed, true);
    assert.equal(validateRatchetResult(out.ratchetResult).ok, true);
    assert.equal(out.cleanup.removed, true);
    assert.equal(existsSync(out.integrateWorktree), false);

    // Verify repoRoot received clean merge, WITHOUT debug.log or b.log!
    const rootHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    assert.equal(rootHead, out.integratedCommit);
    const mergedMonolith = readFileSync(path.join(repo, "bin", "monolith.mjs"), "utf8");
    assert.match(mergedMonolith, /partA = 'lane-a-v2'/);
    assert.match(mergedMonolith, /partB = 'lane-b-v2'/);
    assert.equal(existsSync(path.join(repo, "debug.log")), false);
    assert.equal(existsSync(path.join(repo, "b.log")), false);

    const events = store.listMissionEvents(m.id, { afterSeq: 0, limit: 100 }).events;
    assert.ok(events.some((e) => e.type === "integration_verified"));

    cleanupWorktrees(store, m.id);
  });

  it("supports mission-level holdouts without spec.metrics (P0.1) and laneIds/gateId/cleanupWorktrees in overdrive_integrate (P0.2)", async () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("p01-data");
    const wtBase = makeTempDir("p01-wt");
    const lockDir = makeTempDir("p01-locks");
    const privDir = makeTempDir("p01-priv");
    const scratchBase = makeTempDir("p01-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Holdout & Partial Integrate", goal: "Verify P0.1 and P0.2", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "lane-a", title: "Lane A", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -e \"process.exit(0)\"" },
        { id: "lane-b", title: "Lane B", ownedGlobs: ["src/ui/**"], offload: "local", verifyCmd: "node -e \"process.exit(0)\"" },
      ],
      gates: [
        { id: "g1", title: "Gate 1", cmd: "node -e \"console.log('G1')\"", offload: "local", required: true },
        { id: "g2", title: "Gate 2", cmd: "node -e \"console.log('G2')\"", offload: "local", required: true },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const wtA = swarming.lanes.find((l) => l.id === "lane-a").worktreePath;
    const wtB = swarming.lanes.find((l) => l.id === "lane-b").worktreePath;

    writeFileSync(path.join(wtA, "src", "core", "calc.mjs"), "export const score = () => 99;\n", "utf8");
    runGit(wtA, "add", "-A");
    runGit(wtA, "commit", "-m", "lane a");
    writeFileSync(path.join(wtB, "src", "ui", "badge.mjs"), "export const badge = () => 'v4';\n", "utf8");
    runGit(wtB, "add", "-A");
    runGit(wtB, "commit", "-m", "lane b");

    assert.equal(auditAndVerifyLane(store, m.id, "lane-a").result.ok, true);
    assert.equal(auditAndVerifyLane(store, m.id, "lane-b").result.ok, true);

    // P0.1: mission-level private holdout WITHOUT spec.metrics (used to crash with ReferenceError: toPublicRatchetSpec)
    savePrivateHoldout(m.id, "mission", {
      holdoutCmd: "node -e \"console.log('MISSION_HOLDOUT_PASS')\"",
    });

    const handler = createToolHandler(store);
    // Partial gateId run with promoteToRepoRoot: true (full lanes) must fail because g2 is still pending
    const badPartialGate = await handler("overdrive_integrate", { missionId: m.id, gateId: "g1", promoteToRepoRoot: true });
    assert.equal(badPartialGate.ok, false);
    assert.match(badPartialGate.error, /UNVERIFIED_GATES/);

    // Explicit promoteToRepoRoot: true on partial laneIds must fail closed with PARTIAL_PROMOTION_BLOCKED
    const badPartialLane = await handler("overdrive_integrate", { missionId: m.id, laneIds: ["lane-a"], gateId: "g1", promoteToRepoRoot: true });
    assert.equal(badPartialLane.ok, false);
    assert.match(badPartialLane.error, /PARTIAL_PROMOTION_BLOCKED/);

    // Partial laneIds + gateId with promoteToRepoRoot: false succeeds, evaluates mission holdout cleanly, and strips private fields
    const partial = await handler("overdrive_integrate", {
      missionId: m.id,
      laneIds: ["lane-a"],
      gateId: "g1",
      promoteToRepoRoot: false,
      cleanupWorktrees: false,
    });
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.mergedLanes, ["lane-a"]);
    assert.equal(partial.fastForwarded, false);
    assert.ok(partial.ratchetResult, "mission-level holdout result must be returned");
    assert.equal(partial.ratchetResult.ok, true);
    assert.equal(partial.ratchetResult.holdoutConfigured, true);
    assert.equal(partial.ratchetResult.holdoutPassed, true);
    assert.equal(partial.ratchetResult.spec.holdoutCmd, undefined);

    // Full integrate with cleanupWorktrees: true fast-forwards repoRoot and cleans up both lane worktrees
    const full = await handler("overdrive_integrate", {
      missionId: m.id,
      cleanupWorktrees: true,
    });
    assert.equal(full.ok, true);
    assert.equal(full.fastForwarded, true);
    assert.ok(Array.isArray(full.laneWorktreesCleaned) && full.laneWorktreesCleaned.length === 2);
    assert.equal(existsSync(wtA), false);
    assert.equal(existsSync(wtB), false);
  });

  it("leaves repoRoot HEAD and working tree 100% untouched on gate failure, holdout failure, or dirty repo overlap", async () => {
    const repo = initMonolithRepo();
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    const initialCalc = readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8");
    const dataDir = makeTempDir("fail-int-data");
    const wtBase = makeTempDir("fail-int-wt");
    const lockDir = makeTempDir("fail-int-locks");
    const privDir = makeTempDir("fail-int-priv");
    const scratchBase = makeTempDir("fail-int-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Fail Closed Integrate", goal: "Do not touch repoRoot on failure", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          verifyCmd: "node -e \"console.log('CORE_OK')\"",
        },
      ],
      gates: [
        {
          id: "g-fail",
          title: "Failing Gate",
          offload: "local",
          required: true,
          cmd: "node -e \"process.exit(1)\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const coreWt = swarming.lanes[0].worktreePath;
    writeFileSync(path.join(coreWt, "src", "core", "calc.mjs"), "export const score = () => 123;\n", "utf8");
    runGit(coreWt, "add", "src/core/calc.mjs");
    runGit(coreWt, "commit", "-m", "core edit");
    const ver = auditAndVerifyLane(store, m.id, "core");
    assert.equal(ver.result.ok, true);

    // 1. Failing required gate -> repoRoot 100% untouched, -integrate cleaned
    const gateFailOut = await integrateMission(store, m.id);
    assert.equal(gateFailOut.ok, false);
    assert.equal(gateFailOut.fastForwarded, false);
    assert.equal(gateFailOut.gatesPassed, false);
    assert.equal(gateFailOut.cleanup.removed, true);
    assert.equal(existsSync(gateFailOut.integrateWorktree), false);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), initialCalc);

    // 2. Gate skipped, but private holdout fails -> repoRoot 100% untouched!
    savePrivateHoldout(m.id, "lane:core", {
      holdoutCmd: "node -e \"process.exit(1)\"",
      metrics: [{ name: "parity", baseline: 95, op: ">=" }],
    });
    const holdoutFailOut = await integrateMission(store, m.id, {
      runGates: false,
      runHoldouts: true,
      lanesConfig: {
        core: {
          ratchet: { metrics: [{ name: "parity", baseline: 95, op: ">=" }] },
          verifyCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({parity: 99}))\"",
        },
      },
    });
    assert.equal(holdoutFailOut.ok, false);
    assert.equal(holdoutFailOut.fastForwarded, false);
    assert.equal(holdoutFailOut.ratchetResult?.holdoutPassed, false);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), initialCalc);

    // 3. Dirty overlapping tracked file in repoRoot -> DIRTY_REPO_OVERLAP, repoRoot HEAD untouched
    writeFileSync(path.join(repo, "src", "core", "calc.mjs"), "export const score = () => 777;\n", "utf8");
    const dirtyFail = await integrateMission(store, m.id, { runGates: false, runHoldouts: false });
    assert.equal(dirtyFail.ok, false);
    assert.match(dirtyFail.error, /DIRTY_REPO_OVERLAP/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), "export const score = () => 777;\n");

    const evs = store.listMissionEvents(m.id, { afterSeq: 0, limit: 100 }).events;
    assert.ok(evs.some((e) => e.type === "integration_failed"));

    cleanupWorktrees(store, m.id);
  });

  it("rejects outside-region edits in real worktrees via auditAndVerifyLane and enforces gate ratchets in runMissionGate", () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("reg-gate-data");
    const wtBase = makeTempDir("reg-gate-wt");
    const lockDir = makeTempDir("reg-gate-locks");
    const scratchBase = makeTempDir("reg-gate-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const regA = [{ path: "bin/monolith.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_A" }];
    const m = store.createMission({ title: "Region & Gate Ratchet", goal: "Verify region fail & gate ratchet", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "lane-a",
          title: "Lane A",
          ownedGlobs: ["src/core/**"],
          ownedRegions: regA,
          offload: "local",
          verifyCmd: "node -e \"console.log('OK')\"",
        },
      ],
      gates: [
        {
          id: "g-ratchet",
          title: "Gate Ratchet",
          offload: "local",
          required: true,
          cmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({parity: 88.0}))\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const regionBrief = buildLaneBrief(swarming, { ...swarming.lanes[0], ownedRegions: regA });
    assert.match(regionBrief, /\/\/ BEGIN_A/);
    assert.match(regionBrief, /\/\/ END_A/);
    const wtA = swarming.lanes[0].worktreePath;

    // Negative control: lane-a edits outside its (BEGIN_A, END_A) region in bin/monolith.mjs -> SCOPE_VIOLATION
    const origMono = readFileSync(path.join(wtA, "bin", "monolith.mjs"), "utf8");
    writeFileSync(
      path.join(wtA, "bin", "monolith.mjs"),
      origMono.replace("export const partB = 'base-b';", "export const partB = 'trespassed';"),
      "utf8",
    );
    const badReg = auditAndVerifyLane(store, m.id, "lane-a", { ownedRegions: regA });
    assert.equal(badReg.result.ok, false);
    assert.equal(badReg.result.scopeOk, false);
    assert.match(badReg.result.violation, /SCOPE_VIOLATION/);
    assert.match(badReg.result.violation, /REGION_OUTSIDE_EDIT/);

    // Repair monolith to valid in-region edit -> PASS
    writeFileSync(
      path.join(wtA, "bin", "monolith.mjs"),
      origMono.replace("export const partA = 'base-a';", "export const partA = 'ok-a';"),
      "utf8",
    );
    const okReg = auditAndVerifyLane(store, m.id, "lane-a", { ownedRegions: regA });
    assert.equal(okReg.result.ok, true, okReg.result.violation);

    // Gate ratchet regression fail even though command exited 0
    const badGate = runMissionGate(store, m.id, "g-ratchet", {
      ratchet: { metrics: [{ name: "parity", baseline: 95, op: ">=", maxRegression: 0 }] },
    });
    assert.equal(badGate.result.exitCode, 0);
    assert.equal(badGate.result.ok, false);
    assert.match(badGate.result.violation, /^METRIC_REGRESSION:/);

    // Gate ratchet pass when threshold satisfied (diagnostic only: never marks mission completed or deletes worktrees)
    const okGate = runMissionGate(store, m.id, "g-ratchet", {
      ratchet: { metrics: [{ name: "parity", baseline: 85, op: ">=", maxRegression: 0 }] },
      cleanupAfterPass: true,
    });
    assert.equal(okGate.result.ok, true);
    assert.equal(okGate.result.unintegrated, true);
    assert.equal(okGate.cleanupSkippedReason, "unintegrated_gate_only");
    assert.notEqual(okGate.mission.state, "completed");
    assert.equal(existsSync(wtA), true);
    cleanupWorktrees(store, m.id);
    assert.equal(existsSync(wtA), false);
  });
});

describe("v0.3.1 Wave 2: shared untracked classifier across Stage 4 & Stage 6 (P1_42936f68)", () => {
  it("integrates lanes with readOnlyMounts, new subdirs under narrower globs, and excludes ignored .log files from HEAD", async () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("w2-cls-data");
    const wtBase = makeTempDir("w2-cls-wt");
    const lockDir = makeTempDir("w2-cls-locks");
    const privDir = makeTempDir("w2-cls-priv");
    const scratchBase = makeTempDir("w2-cls-scratch");
    const sharedMount = makeTempDir("w2-cls-mount");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    writeFileSync(path.join(sharedMount, "asset.txt"), "MOUNT_DATA\n", "utf8");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Classifier Positive", goal: "Mounts, narrower globs, ignored logs", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "sub-lane",
          title: "Sub Lane",
          ownedGlobs: ["src/sub/*.js"],
          offload: "local",
          readOnlyMounts: [{ source: sharedMount, target: "vendor/shared" }],
          verifyCmd: "node -e \"console.log('SUB_OK')\"",
        },
        {
          id: "auth-lane",
          title: "Auth Lane",
          ownedGlobs: ["src/auth/**"],
          offload: "local",
          verifyCmd: "node -e \"console.log('AUTH_OK')\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const subWt = swarming.lanes.find((l) => l.id === "sub-lane").worktreePath;
    const authWt = swarming.lanes.find((l) => l.id === "auth-lane").worktreePath;

    // Direct export check on isDeclaredMountedJunction & classifyUntrackedPaths
    assert.equal(isDeclaredMountedJunction(subWt, "vendor/shared/asset.txt", [{ source: sharedMount, target: "vendor/shared" }]), true);
    const classified = classifyUntrackedPaths(
      subWt,
      ["vendor/shared/asset.txt", "src/sub/new.js", "src/sub/debug.log"],
      [{ source: sharedMount, target: "vendor/shared" }],
      DEFAULT_IGNORE_UNTRACKED_GLOBS,
    );
    assert.deepEqual(classified.ignoredUntrackedFiles, ["vendor/shared/asset.txt", "src/sub/debug.log"]);
    assert.deepEqual(classified.activeUntrackedPaths, ["src/sub/new.js"]);

    // 1. Narrower glob lane creates new subdirectory src/sub/new.js (uncommitted!) + has declared readOnlyMounts
    mkdirSync(path.join(subWt, "src", "sub"), { recursive: true });
    writeFileSync(path.join(subWt, "src", "sub", "new.js"), "export const subNew = 42;\n", "utf8");

    // 2. Auth lane creates new dir src/auth/newdir/ with ok.js + ignored secret-debug.log (uncommitted!)
    mkdirSync(path.join(authWt, "src", "auth", "newdir"), { recursive: true });
    writeFileSync(path.join(authWt, "src", "auth", "newdir", "ok.js"), "export const authOk = true;\n", "utf8");
    writeFileSync(path.join(authWt, "src", "auth", "newdir", "secret-debug.log"), "DO_NOT_COMMIT_ME\n", "utf8");

    assert.equal(auditAndVerifyLane(store, m.id, "sub-lane").result.ok, true);
    assert.equal(auditAndVerifyLane(store, m.id, "auth-lane").result.ok, true);

    const integrated = await integrateMission(store, m.id, {
      lanesConfig: {
        "sub-lane": { readOnlyMounts: [{ source: sharedMount, target: "vendor/shared" }] },
      },
    });
    assert.equal(integrated.ok, true, integrated.error);
    assert.equal(integrated.fastForwarded, true);

    // Verify HEAD contains src/sub/new.js & src/auth/newdir/ok.js, NEVER vendor/shared or secret-debug.log
    const headFiles = runGit(repo, "ls-tree", "-r", "--name-only", "HEAD").stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(headFiles.includes("src/sub/new.js"), "src/sub/new.js must be committed to HEAD");
    assert.ok(headFiles.includes("src/auth/newdir/ok.js"), "src/auth/newdir/ok.js must be committed to HEAD");
    assert.equal(headFiles.some((f) => f.includes("secret-debug.log")), false, "ignored .log must be excluded from HEAD");
    assert.equal(headFiles.some((f) => f.startsWith("vendor/shared")), false, "mounted junction must never be committed");
    assert.equal(runGit(repo, "status", "--porcelain").stdout.trim(), "");
    assert.equal(readFileSync(path.join(sharedMount, "asset.txt"), "utf8"), "MOUNT_DATA\n");

    cleanupWorktrees(store, m.id);
  });

  it("fails closed on mount spoofing, unowned sibling files, and overlapping untracked files in new repoRoot directories", async () => {
    const repo = initMonolithRepo();
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    const dataDir = makeTempDir("w2-neg-data");
    const wtBase = makeTempDir("w2-neg-wt");
    const lockDir = makeTempDir("w2-neg-locks");
    const privDir = makeTempDir("w2-neg-priv");
    const scratchBase = makeTempDir("w2-neg-scratch");
    const declaredMount = makeTempDir("w2-neg-mount-ok");
    const undeclaredMount = makeTempDir("w2-neg-mount-evil");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    writeFileSync(path.join(declaredMount, "legit.txt"), "OK\n", "utf8");
    writeFileSync(path.join(undeclaredMount, "evil.txt"), "EVIL\n", "utf8");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Classifier Negative Controls", goal: "Reject spoofed mounts, siblings, overlap", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "sub",
          title: "Sub",
          ownedGlobs: ["src/sub/*.js"],
          offload: "local",
          readOnlyMounts: [{ source: declaredMount, target: "vendor/shared" }],
          verifyCmd: "node -e \"console.log('OK')\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const subWt = swarming.lanes[0].worktreePath;

    // Create legitimate owned file in new subdir and verify lane first so Stage 6 runs commitCleanOwnedWorktreeEdits
    mkdirSync(path.join(subWt, "src", "sub"), { recursive: true });
    writeFileSync(path.join(subWt, "src", "sub", "new.js"), "export const ok = 1;\n", "utf8");
    assert.equal(auditAndVerifyLane(store, m.id, "sub").result.ok, true);

    // Negative Control 1a: Replace declared mount symlink with a REAL file -> SCOPE_VIOLATION
    unmountJunctionSafe(path.join(subWt, "vendor", "shared"));
    writeFileSync(path.join(subWt, "vendor", "shared"), "spoofed real file\n", "utf8");
    const spoofReal = await integrateMission(store, m.id);
    assert.equal(spoofReal.ok, false);
    assert.match(spoofReal.error, /SCOPE_VIOLATION/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    rmSync(path.join(subWt, "vendor", "shared"), { force: true });

    // Negative Control 1b: Replace declared mount with symlink to UNDECLARED source -> SCOPE_VIOLATION
    symlinkSync(undeclaredMount, path.join(subWt, "vendor", "shared"), process.platform === "win32" ? "junction" : "dir");
    const spoofLink = await integrateMission(store, m.id);
    assert.equal(spoofLink.ok, false);
    assert.match(spoofLink.error, /SCOPE_VIOLATION/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    unmountJunctionSafe(path.join(subWt, "vendor", "shared"));
    mountReadOnlyJunctions(subWt, [{ source: declaredMount, target: "vendor/shared" }]);

    // Negative Control 2: Unowned sibling file beside declared mount OR beside owned file in new dir -> SCOPE_VIOLATION
    writeFileSync(path.join(subWt, "vendor", "sneaky.js"), "export const sneaky = 1;\n", "utf8");
    const siblingMountFail = await integrateMission(store, m.id);
    assert.equal(siblingMountFail.ok, false);
    assert.match(siblingMountFail.error, /SCOPE_VIOLATION.*sneaky\.js/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    rmSync(path.join(subWt, "vendor", "sneaky.js"), { force: true });

    writeFileSync(path.join(subWt, "src", "sub", "unowned.txt"), "not matching *.js\n", "utf8");
    const siblingDirFail = await integrateMission(store, m.id);
    assert.equal(siblingDirFail.ok, false);
    assert.match(siblingDirFail.error, /SCOPE_VIOLATION.*unowned\.txt/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    rmSync(path.join(subWt, "src", "sub", "unowned.txt"), { force: true });

    // Negative Control 3: Overlapping untracked file inside a NEW untracked dir in repoRoot -> DIRTY_REPO_OVERLAP
    mkdirSync(path.join(repo, "src", "sub"), { recursive: true });
    writeFileSync(path.join(repo, "src", "sub", "new.js"), "export const localUntracked = true;\n", "utf8");
    const overlapFail = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(overlapFail.ok, false);
    assert.match(overlapFail.error, /DIRTY_REPO_OVERLAP.*src\/sub\/new\.js/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "sub", "new.js"), "utf8"), "export const localUntracked = true;\n");

    cleanupWorktrees(store, m.id);
  });
});

describe("v0.3.1 Wave 2: unified fail-closed private holdouts, holdoutEnv & holdoutCwd (P1_50e0afec)", () => {
  it("normalizes array & plain-object holdoutMetrics/holdoutMetricsSpec and fails closed on non-numeric thresholds, missing keys, unknown ops & bad types", () => {
    // 1. Plain-object holdoutMetricsSpec on holdout-only spec (no public spec.metrics)
    const holdoutOnlySpec = {
      holdoutCmd: "node private-check.mjs",
      holdoutMetricsSpec: { parity: 95, latencyMs: { op: "<=", target: 120 } },
    };
    const passRes = evaluateRatchet(holdoutOnlySpec, {
      exitCode: 0,
      holdoutExitCode: 0,
      holdoutMetrics: { parity: 97, latencyMs: 110 },
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.holdoutConfigured, true);
    assert.equal(passRes.holdoutPassed, true);
    assert.equal(passRes.spec.holdoutMetricsSpec, undefined);
    assert.equal(passRes.spec.holdoutCmd, undefined);
    assert.equal(passRes.spec.holdoutConfigured, true);
    assert.equal(validateRatchetResult(passRes).ok, true);

    // Regressed holdout-only metric fails closed
    const regressRes = evaluateRatchet(holdoutOnlySpec, {
      exitCode: 0,
      holdoutExitCode: 0,
      holdoutMetrics: { parity: 88, latencyMs: 110 },
    });
    assert.equal(regressRes.ok, false);
    assert.equal(regressRes.holdoutPassed, false);
    assert.match(regressRes.violation, /METRIC_REGRESSION.*parity/);

    // Missing holdout metric key fails closed
    const missingKeyRes = evaluateRatchet(holdoutOnlySpec, {
      exitCode: 0,
      holdoutExitCode: 0,
      holdoutMetrics: { parity: 99 },
    });
    assert.equal(missingKeyRes.ok, false);
    assert.equal(missingKeyRes.holdoutPassed, false);
    assert.match(missingKeyRes.violation, /METRICS_MISSING_KEY.*latencyMs/);

    // 2. Non-numeric thresholds ("99", null, NaN), unknown operators, and unsupported field types fail closed in BOTH evaluateHoldoutChecks and evaluateRatchet
    const invalidSpecs = [
      { holdoutCmd: "node h.mjs", holdoutMetricsSpec: { parity: "99" } },
      { holdoutCmd: "node h.mjs", holdoutMetricsSpec: { parity: null } },
      { holdoutCmd: "node h.mjs", holdoutMetrics: { parity: Number.NaN } },
      { holdoutCmd: "node h.mjs", holdoutMetricsSpec: [{ name: "parity", op: ">", target: 95 }] },
      { holdoutCmd: "node h.mjs", holdoutMetricsSpec: "not-an-object" },
      { holdoutCmd: "node h.mjs", holdoutMetrics: 42 },
      { holdoutCmd: "node h.mjs", holdoutMetricsSpec: {} },
    ];
    for (const badSpec of invalidSpecs) {
      const violations = [];
      const checkPassed = evaluateHoldoutChecks(badSpec, 0, { parity: 100 }, violations);
      assert.equal(checkPassed, false, `evaluateHoldoutChecks must fail closed for ${JSON.stringify(badSpec)}`);
      assert.ok(violations.length > 0);

      const evalRes = evaluateRatchet(badSpec, {
        exitCode: 0,
        holdoutExitCode: 0,
        holdoutMetrics: { parity: 100 },
      });
      assert.equal(evalRes.ok, false, `evaluateRatchet must fail closed for ${JSON.stringify(badSpec)}`);
      assert.equal(evalRes.holdoutPassed, false);
      assert.equal(evalRes.spec.holdoutMetricsSpec, undefined);
    }
  });

  it("blocks regressed holdout-only promotion leaving repoRoot untouched, applies holdoutEnv/holdoutCwd, and rejects invalid holdoutCwd/holdoutEnv", async () => {
    const repo = initMonolithRepo();
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    const initialCalc = readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8");
    const dataDir = makeTempDir("w2-ho-data");
    const wtBase = makeTempDir("w2-ho-wt");
    const lockDir = makeTempDir("w2-ho-locks");
    const privDir = makeTempDir("w2-ho-priv");
    const scratchBase = makeTempDir("w2-ho-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Holdout Only Gate", goal: "Fail closed on holdout-only regression", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "core", title: "Core", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -e \"console.log('OK')\"" },
      ],
      gates: [
        { id: "g1", title: "Gate 1", offload: "local", required: true, cmd: "node -e \"console.log('GATE_OK')\"" },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const coreWt = swarming.lanes[0].worktreePath;
    writeFileSync(path.join(coreWt, "src", "core", "calc.mjs"), "export const score = () => 101;\n", "utf8");
    runGit(coreWt, "add", "src/core/calc.mjs");
    runGit(coreWt, "commit", "-m", "core candidate");
    assert.equal(auditAndVerifyLane(store, m.id, "core").result.ok, true);

    // 1. Regressed holdout-only mission (no top-level metrics!) MUST fail closed & leave repoRoot unchanged
    savePrivateHoldout(m.id, "lane:core", {
      holdoutCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ secret_parity: 82 }))\"",
      holdoutMetricsSpec: { secret_parity: 95 },
    });
    const regressedInt = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(regressedInt.ok, false);
    assert.equal(regressedInt.fastForwarded, false);
    assert.equal(regressedInt.ratchetResult?.holdoutPassed, false);
    assert.match(regressedInt.error, /METRIC_REGRESSION.*secret_parity/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), initialCalc);

    // 2. Regressed holdout-only gate also fails closed & leaves repoRoot unchanged
    savePrivateHoldout(m.id, "lane:core", {
      holdoutCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ secret_parity: 98 }))\"",
      holdoutMetricsSpec: { secret_parity: 95 },
    });
    savePrivateHoldout(m.id, "gate:g1", {
      holdoutCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ gate_score: 50 }))\"",
      holdoutMetricsSpec: { gate_score: 90 },
    });
    const gateRegressed = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(gateRegressed.ok, false);
    assert.equal(gateRegressed.fastForwarded, false);
    assert.match(gateRegressed.error, /METRIC_REGRESSION.*gate_score/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 3. Invalid holdoutCwd fails closed & leaves repoRoot unchanged
    savePrivateHoldout(m.id, "gate:g1", {
      holdoutCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ gate_score: 95 }))\"",
      holdoutMetricsSpec: { gate_score: 90 },
      holdoutCwd: "does/not/exist/subdir",
    });
    const badCwdInt = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(badCwdInt.ok, false);
    assert.equal(badCwdInt.fastForwarded, false);
    assert.match(badCwdInt.error, /HOLDOUT_CWD_MISSING/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 4. Invalid holdoutEnv (not a plain object) fails closed & leaves repoRoot unchanged
    savePrivateHoldout(m.id, "gate:g1", {
      holdoutCmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ gate_score: 95 }))\"",
      holdoutMetricsSpec: { gate_score: 90 },
      holdoutEnv: ["BAD=1"],
    });
    const badEnvInt = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(badEnvInt.ok, false);
    assert.equal(badEnvInt.fastForwarded, false);
    assert.match(badEnvInt.error, /HOLDOUT_ENV_INVALID/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 5. Valid holdoutEnv & relative holdoutCwd reach the holdout process and promote cleanly when thresholds pass
    savePrivateHoldout(m.id, "gate:g1", {
      holdoutCmd:
        "node -e \"const path = require('node:path'); if (process.env.PRIVATE_HOLDOUT_FLAG !== 'verified-42') process.exit(2); if (path.basename(process.cwd()) !== 'core') process.exit(3); console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({ gate_score: 96 }))\"",
      holdoutMetricsSpec: { gate_score: 90 },
      holdoutEnv: { PRIVATE_HOLDOUT_FLAG: "verified-42" },
      holdoutCwd: "src/core",
    });
    const passInt = await integrateMission(store, m.id, { promoteToRepoRoot: true });
    assert.equal(passInt.ok, true, passInt.error);
    assert.equal(passInt.fastForwarded, true);
    assert.equal(passInt.ratchetResult?.ok, true);
    assert.equal(passInt.ratchetResult?.holdoutPassed, true);
    assert.equal(validateRatchetResult(passInt.ratchetResult).ok, true);
    assert.notEqual(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.match(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), /score = \(\) => 101/);

    cleanupWorktrees(store, m.id);
  });
});

describe("Wave 3 P1 Hardening: Stage 6 integrateMission dry-run/partial safety, commit-bound gates & teardown preservation (3670fc9f)", () => {
  it("never marks mission completed or deletes lane worktrees after dry-run or partial merge, blocks stale SQLite gates, and preserves primary error on teardown failure", async () => {
    const repo = initMonolithRepo();
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    const dataDir = makeTempDir("w3-int-data");
    const wtBase = makeTempDir("w3-int-wt");
    const lockDir = makeTempDir("w3-int-locks");
    const privDir = makeTempDir("w3-int-priv");
    const scratchBase = makeTempDir("w3-int-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Wave 3 Stage 6 Safety", goal: "Block early complete, worktree wipe & stale gates", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "lane-a", title: "Lane A", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -e \"process.exit(0)\"" },
        { id: "lane-b", title: "Lane B", ownedGlobs: ["src/ui/**"], offload: "local", verifyCmd: "node -e \"process.exit(0)\"" },
      ],
      gates: [
        { id: "g1", title: "Gate 1", cmd: "node -e \"console.log('G1_OK')\"", offload: "local", required: true },
        { id: "g2", title: "Gate 2", cmd: "node -e \"console.log('G2_OK')\"", offload: "local", required: true },
      ],
    });
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const wtA = swarming.lanes.find((l) => l.id === "lane-a").worktreePath;
    const wtB = swarming.lanes.find((l) => l.id === "lane-b").worktreePath;

    writeFileSync(path.join(wtA, "src", "core", "calc.mjs"), "export const score = () => 111;\n", "utf8");
    runGit(wtA, "add", "src/core/calc.mjs");
    runGit(wtA, "commit", "-m", "lane-a update");

    writeFileSync(path.join(wtB, "src", "ui", "badge.mjs"), "export const badge = () => 'w3';\n", "utf8");
    runGit(wtB, "add", "src/ui/badge.mjs");
    runGit(wtB, "commit", "-m", "lane-b update");

    assert.equal(auditAndVerifyLane(store, m.id, "lane-a").result.ok, true);
    assert.equal(auditAndVerifyLane(store, m.id, "lane-b").result.ok, true);

    // 1. Dry-run with cleanupWorktrees: true MUST NOT mark mission completed AND MUST NOT delete lane worktrees!
    const dryRunOut = await integrateMission(store, m.id, {
      promoteToRepoRoot: false,
      cleanupWorktrees: true,
    });
    assert.equal(dryRunOut.ok, true, dryRunOut.error);
    assert.equal(dryRunOut.fastForwarded, false);
    assert.equal(dryRunOut.missionCompleted, false);
    assert.equal(dryRunOut.laneWorktreesCleanupSkippedReason, "dry_run_not_promoted");
    assert.notEqual(store.getMission(m.id).state, "completed", "dry-run must NOT mark mission completed");
    assert.equal(existsSync(wtA), true, "dry-run must NOT destroy lane-a worktree");
    assert.equal(existsSync(wtB), true, "dry-run must NOT destroy lane-b worktree");
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 2. Stale SQLite gate bypass blocked: even though g1 & g2 are status="passed" in SQLite from the dry-run commit,
    //    mutating lane-a produces a NEW integratedCommit, so runGates: false OR single gateId promotion MUST fail with UNVERIFIED_GATES!
    writeFileSync(path.join(wtA, "src", "core", "calc.mjs"), "export const score = () => 222;\n", "utf8");
    runGit(wtA, "add", "src/core/calc.mjs");
    runGit(wtA, "commit", "-m", "lane-a second commit");
    assert.equal(auditAndVerifyLane(store, m.id, "lane-a").result.ok, true);

    const staleSkipAll = await integrateMission(store, m.id, { runGates: false, promoteToRepoRoot: true });
    assert.equal(staleSkipAll.ok, false);
    assert.equal(staleSkipAll.fastForwarded, false);
    assert.match(staleSkipAll.error, /UNVERIFIED_GATES/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    const stalePartialGate = await integrateMission(store, m.id, { gateId: "g1", promoteToRepoRoot: true });
    assert.equal(stalePartialGate.ok, false);
    assert.equal(stalePartialGate.fastForwarded, false);
    assert.match(stalePartialGate.error, /UNVERIFIED_GATES.*g2/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 3. Partial lane merge: explicit promoteToRepoRoot: true MUST fail closed with PARTIAL_PROMOTION_BLOCKED;
    //    omitted promoteToRepoRoot defaults to dry-run and leaves HEAD untouched so later full promotion fast-forwards cleanly!
    const blockedPartial = await integrateMission(store, m.id, {
      laneIds: ["lane-a"],
      promoteToRepoRoot: true,
      cleanupWorktrees: true,
    });
    assert.equal(blockedPartial.ok, false);
    assert.equal(blockedPartial.fastForwarded, false);
    assert.match(blockedPartial.error, /PARTIAL_PROMOTION_BLOCKED/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.notEqual(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);

    const partialDryRun = await integrateMission(store, m.id, {
      laneIds: ["lane-a"],
      cleanupWorktrees: true,
    });
    assert.equal(partialDryRun.ok, true, partialDryRun.error);
    assert.equal(partialDryRun.partial, true);
    assert.equal(partialDryRun.dryRun, true);
    assert.equal(partialDryRun.fastForwarded, false);
    assert.equal(partialDryRun.missionCompleted, false);
    assert.equal(partialDryRun.laneWorktreesCleanupSkippedReason, "dry_run_not_promoted");
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.notEqual(store.getMission(m.id).state, "completed", "partial lane merge must NOT mark mission completed");
    assert.equal(existsSync(wtA), true, "partial merge must NOT destroy lane-a worktree");
    assert.equal(existsSync(wtB), true, "partial merge must NOT destroy unintegrated lane-b worktree");

    // 4. Primary error preservation: teardown exception inside finally MUST NEVER mask primary GATE_FAILED error!
    const m2 = store.createMission({ title: "Teardown Preservation", goal: "Do not mask primary error", repoRoot: repo });
    store.planMission(m2.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -e \"process.exit(0)\"" }],
      gates: [{ id: "g-boom", cmd: "node -e \"process.exit(2)\"", offload: "local", required: true }],
    });
    store.freezeContracts(m2.id);
    const { mission: m2Swarm } = provisionWorktrees(store, m2.id);
    const m2Wt = m2Swarm.lanes[0].worktreePath;
    writeFileSync(path.join(m2Wt, "src", "core", "calc.mjs"), "export const score = () => 333;\n", "utf8");
    runGit(m2Wt, "add", "src/core/calc.mjs");
    runGit(m2Wt, "commit", "-m", "m2 core");
    assert.equal(auditAndVerifyLane(store, m2.id, "core").result.ok, true);

    const teardownFailOut = await integrateMission(store, m2.id, {
      cleanupIntegrateWorktree: async ({ integrateWt }) => {
        runGit(repo, "worktree", "remove", "--force", integrateWt);
        throw new Error("SIMULATED_EBUSY_TEARDOWN_ERROR");
      },
    });
    assert.equal(teardownFailOut.ok, false);
    assert.match(teardownFailOut.error, /GATE_FAILED/, "primary GATE_FAILED error must NOT be masked by teardown error");
    assert.match(teardownFailOut.cleanup.error, /SIMULATED_EBUSY_TEARDOWN_ERROR/);

    cleanupWorktrees(store, m.id);
    cleanupWorktrees(store, m2.id);
  });
});

describe("Wave 4 P0/P1 Hardening: Stage 6 unintegrated gate safety, partial promotion wedge & planning holdout isolation (d950754b + f60bae49)", () => {
  it("d950754b: runMissionGate, MCP overdrive_gate, and HTTP /run-gate never complete missions or delete worktrees; partial integrate defaults dry-run, blocks explicit promote, and never wedges full promotion", async () => {
    const repo = initMonolithRepo();
    writeFileSync(path.join(repo, "src", "core", "calc.mjs"), "export const score = () => 1;\n", "utf8");
    writeFileSync(path.join(repo, "src", "ui", "badge.mjs"), "export const badge = () => 'base';\n", "utf8");
    runGit(repo, "add", "src/core/calc.mjs", "src/ui/badge.mjs");
    runGit(repo, "commit", "-m", "seed wave4 stage6 files");
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();

    const dataDir = makeTempDir("w4-s6-data");
    const wtBase = makeTempDir("w4-s6-wt");
    const lockDir = makeTempDir("w4-s6-locks");
    const privDir = makeTempDir("w4-s6-priv");
    const scratchBase = makeTempDir("w4-s6-scratch");
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_SCRATCH_DIR_BASE", scratchBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });
    const mcpHandler = createToolHandler(store);

    const m = store.createMission({ title: "Wave 4 Stage 6 Safety", goal: "No dropped worktrees or FF wedge", repoRoot: repo });
    const planOut = store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "lane-a", ownedGlobs: ["src/core/**"], offload: "local", verifyCmd: "node -e \"console.log('A_OK')\"" },
        { id: "lane-b", ownedGlobs: ["src/ui/**"], offload: "local", verifyCmd: "node -e \"console.log('B_OK')\"" },
      ],
      gates: [
        {
          id: "g1",
          title: "Primary gate with private holdout",
          cmd: "node -e \"console.log('OVERDRIVE_METRICS_JSON: ' + JSON.stringify({score:100}))\"",
          offload: "local",
          required: true,
          ratchet: {
            metrics: [{ name: "score", baseline: 90, op: ">=", maxRegression: 0 }],
            holdoutCmd: "node -e \"process.exit(1)\"",
          },
        },
      ],
    });
    assert.equal(planOut.ok, true);
    store.freezeContracts(m.id);
    const { mission: swarming } = provisionWorktrees(store, m.id);
    const wtA = swarming.lanes.find((l) => l.id === "lane-a").worktreePath;
    const wtB = swarming.lanes.find((l) => l.id === "lane-b").worktreePath;

    writeFileSync(path.join(wtA, "src", "core", "calc.mjs"), "export const score = () => 42;\n", "utf8");
    runGit(wtA, "add", "src/core/calc.mjs");
    runGit(wtA, "commit", "-m", "lane-a work");

    writeFileSync(path.join(wtB, "src", "ui", "badge.mjs"), "export const badge = () => 'wave4';\n", "utf8");
    runGit(wtB, "add", "src/ui/badge.mjs");
    runGit(wtB, "commit", "-m", "lane-b work");

    assert.equal(auditAndVerifyLane(store, m.id, "lane-a").result.ok, true);
    assert.equal(auditAndVerifyLane(store, m.id, "lane-b").result.ok, true);

    // 1. Direct runMissionGate with cleanupAfterPass: true and failing private holdout (gate:g1):
    //    MUST NOT mark mission completed and MUST preserve both lane worktrees!
    const directGate = runMissionGate(store, m.id, "g1", { cleanupAfterPass: true });
    assert.equal(directGate.result.ok, true);
    assert.equal(directGate.result.unintegrated, true);
    assert.equal(directGate.cleanupSkippedReason, "unintegrated_gate_only");
    assert.notEqual(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);

    // 2. MCP overdrive_gate (both single gateId and all-gates loop) with cleanupWorktrees: true:
    //    MUST NOT mark completed or destroy lane worktrees!
    const mcpGateSingle = await mcpHandler("overdrive_gate", { missionId: m.id, gateId: "g1", cleanupWorktrees: true });
    assert.equal(mcpGateSingle.result.unintegrated, true);
    assert.equal(mcpGateSingle.cleanupSkippedReason, "unintegrated_gate_only");
    assert.notEqual(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);

    const mcpGateAll = await mcpHandler("overdrive_gate", { missionId: m.id, cleanupWorktrees: true });
    assert.equal(mcpGateAll.cleanupSkippedReason, "unintegrated_gate_only");
    assert.equal(mcpGateAll.results[0].unintegrated, true);
    assert.notEqual(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);

    // 3. HTTP POST /api/missions/:id/run-gate with cleanupWorktrees: true:
    //    MUST NOT mark completed or destroy lane worktrees!
    const httpGateRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/run-gate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({ gateId: "g1", cleanupWorktrees: true }),
    });
    assert.equal(httpGateRes.status, 200);
    const httpGateJson = await httpGateRes.json();
    assert.equal(httpGateJson.result.unintegrated, true);
    assert.equal(httpGateJson.cleanupSkippedReason, "unintegrated_gate_only");
    assert.notEqual(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);

    // Negative control: integrateMission catches the failing private holdout and refuses promotion!
    const failHoldoutInt = await integrateMission(store, m.id);
    assert.equal(failHoldoutInt.ok, false);
    assert.equal(failHoldoutInt.fastForwarded, false);
    assert.match(failHoldoutInt.error, /HOLDOUT_FAILED/i);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // Replace failing gate:g1 holdout with a passing holdout to test partial vs full integration!
    replacePrivateHoldouts(m.id, { "gate:g1": { holdoutCmd: "node -e \"process.exit(0)\"" } }, privDir);

    // 4. Partial laneIds via MCP overdrive_integrate & HTTP /integrate with omitted promoteToRepoRoot -> defaults to dry-run!
    const mcpPartialDry = await mcpHandler("overdrive_integrate", {
      missionId: m.id,
      laneIds: ["lane-a"],
    });
    assert.equal(mcpPartialDry.ok, true, mcpPartialDry.error);
    assert.equal(mcpPartialDry.partial, true);
    assert.equal(mcpPartialDry.dryRun, true);
    assert.equal(mcpPartialDry.fastForwarded, false);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    const httpPartialDryRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/integrate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({ laneIds: ["lane-a"] }),
    });
    assert.equal(httpPartialDryRes.status, 200);
    const httpPartialDryJson = await httpPartialDryRes.json();
    assert.equal(httpPartialDryJson.ok, true);
    assert.equal(httpPartialDryJson.partial, true);
    assert.equal(httpPartialDryJson.dryRun, true);
    assert.equal(httpPartialDryJson.fastForwarded, false);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 5. Explicit promoteToRepoRoot: true on partial laneIds -> fails closed with PARTIAL_PROMOTION_BLOCKED across JS, MCP, and HTTP!
    const httpPartialBlockedRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/integrate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({ laneIds: ["lane-a"], promoteToRepoRoot: true }),
    });
    assert.equal(httpPartialBlockedRes.status, 400);
    const httpPartialBlockedJson = await httpPartialBlockedRes.json();
    assert.equal(httpPartialBlockedJson.ok, false);
    assert.match(httpPartialBlockedJson.error, /PARTIAL_PROMOTION_BLOCKED/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    const mcpPartialBlocked = await mcpHandler("overdrive_integrate", {
      missionId: m.id,
      laneIds: ["lane-a"],
      promoteToRepoRoot: true,
    });
    assert.equal(mcpPartialBlocked.ok, false);
    assert.match(mcpPartialBlocked.error, /PARTIAL_PROMOTION_BLOCKED/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // 6. Full integration for ["lane-a", "lane-b"] succeeds cleanly without FF_ONLY_FAILED, marks completed, and cleans up worktrees!
    const fullPromote = await integrateMission(store, m.id, {
      laneIds: ["lane-a", "lane-b"],
      cleanupWorktrees: true,
    });
    assert.equal(fullPromote.ok, true, fullPromote.error);
    assert.equal(fullPromote.partial, false);
    assert.equal(fullPromote.dryRun, false);
    assert.equal(fullPromote.fastForwarded, true);
    assert.equal(fullPromote.missionCompleted, true);
    assert.equal(store.getMission(m.id).state, "completed");
    assert.equal(existsSync(wtA), false);
    assert.equal(existsSync(wtB), false);
    assert.match(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), /42/);
    assert.match(readFileSync(path.join(repo, "src", "ui", "badge.mjs"), "utf8"), /wave4/);
  });

  it("f60bae49: rejects HTTP privateDir injection, enforces git-repo containment, blocks cross-mission/missing/invalid privateHoldoutRef, and clears stale holdouts atomically on re-plan", async () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("w4-plan-data");
    const privDir = makeTempDir("w4-plan-priv");
    const wtBase = makeTempDir("w4-plan-wt");
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);
    setTempEnv("OVERDRIVE_WT_ROOT", wtBase);
    setTempEnv("OVERDRIVE_DISABLE_AIPC", "1");

    const store = new OverdriveStore(dataDir);
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });
    const mcpHandler = createToolHandler(store);

    const mA = store.createMission({ title: "Mission A Secret Holdouts", goal: "Owner mission", repoRoot: repo });
    const planA = store.planMission(mA.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
          ratchet: {
            metrics: [{ name: "score", baseline: 90, op: ">=" }],
            holdoutCmd: "node secret_mission_a.mjs",
          },
        },
        {
          id: "ui",
          ownedGlobs: ["src/ui/**"],
          verifyCmd: "node -v",
          ratchet: {
            metrics: [{ name: "ui_score", baseline: 80, op: ">=" }],
            holdoutCmd: "node secret_ui_a.mjs",
          },
        },
      ],
      gates: [
        {
          id: "g1",
          cmd: "node -v",
          ratchet: { holdoutCmd: "node secret_gate_a.mjs" },
        },
      ],
    });
    assert.equal(planA.ok, true);
    const mAHoldoutFile = privateHoldoutPath(mA.id, privDir);
    assert.equal(existsSync(mAHoldoutFile), true);

    const mB = store.createMission({ title: "Mission B Untrusted", goal: "Must stay isolated", repoRoot: repo });

    // 1. Negative control: HTTP POST /api/missions/:id/plan with privateDir -> HTTP 400 and ZERO files written inside repo!
    const injectedDir = path.join(repo, "leaked-holdouts");
    const httpPlanInject = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(mB.id)}/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({
        sharedContracts: [{ path: "src/contracts.mjs" }],
        lanes: [
          {
            id: "core",
            ownedGlobs: ["src/core/**"],
            verifyCmd: "node -v",
            ratchet: { holdoutCmd: "node leak.mjs" },
          },
        ],
        privateDir: injectedDir,
      }),
    });
    assert.equal(httpPlanInject.status, 400);
    const httpPlanInjectJson = await httpPlanInject.json();
    assert.match(httpPlanInjectJson.error || "", /PRIVATE_DIR_FORBIDDEN/);
    assert.equal(existsSync(injectedDir), false, "HTTP privateDir injection must write zero files");

    // Also block privateDir on POST /api/missions and MCP overdrive_plan
    const httpCreateInject = await fetch(`${srv.origin}/api/missions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({
        title: "Injected Create",
        goal: "Reject privateDir",
        repoRoot: repo,
        privateDir: injectedDir,
      }),
    });
    assert.equal(httpCreateInject.status, 400);

    await assert.rejects(
      () =>
        mcpHandler("overdrive_plan", {
          missionId: mB.id,
          lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
          privateDir: injectedDir,
        }),
      /PRIVATE_DIR_FORBIDDEN/,
    );

    // 2. Negative control: savePrivateHoldout & replacePrivateHoldouts throw when baseDir is inside a git repo OR git worktree!
    assert.throws(
      () => savePrivateHoldout(mB.id, "lane:core", { holdoutCmd: "node x.mjs" }, path.join(repo, "nested", "priv")),
      (err) => err?.code === "PRIVATE_DIR_IN_GIT_REPO",
    );
    assert.throws(
      () => replacePrivateHoldouts(mB.id, { "lane:core": { holdoutCmd: "node x.mjs" } }, repo),
      (err) => err?.code === "PRIVATE_DIR_IN_GIT_REPO",
    );
    // Also test inside a provisioned git worktree (where .git is a file, not a directory!)
    store.freezeContracts(mA.id);
    const { mission: frozenA } = provisionWorktrees(store, mA.id);
    const wtCoreA = frozenA.lanes.find((l) => l.id === "core").worktreePath;
    assert.throws(
      () => savePrivateHoldout(mB.id, "lane:core", { holdoutCmd: "node x.mjs" }, path.join(wtCoreA, "priv-sub")),
      (err) => err?.code === "PRIVATE_DIR_IN_GIT_REPO",
    );
    cleanupWorktrees(store, mA.id);

    // 3. Negative controls: cross-mission privateHoldoutRef, bad prefix, and missing pod-extract-* ref ALL fail closed!
    const crossMissionPlan = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      privateHoldoutRef: mA.id,
      privateDir: privDir,
    });
    assert.equal(crossMissionPlan.ok, false);
    assert.ok(crossMissionPlan.errors.some((e) => /INVALID_PRIVATE_HOLDOUT_REF/.test(e)));
    assert.equal(loadPrivateHoldout(mB.id, null, privDir), null, "cross-mission holdout must NEVER be copied");

    for (const badRef of ["extract-abc123", "tournament-1", "../escape", "pod-extract-bad/slash", ""]) {
      const badRefOut = store.planMission(mB.id, {
        sharedContracts: [{ path: "src/contracts.mjs" }],
        lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
        privateHoldoutRef: badRef,
        privateDir: privDir,
      });
      assert.equal(badRefOut.ok, false, `bad privateHoldoutRef "${badRef}" must fail closed`);
    }

    const missingRefOut = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      privateHoldoutRef: "pod-extract-nonexistent-999",
      privateDir: privDir,
    });
    assert.equal(missingRefOut.ok, false);
    assert.ok(missingRefOut.errors.some((e) => /MISSING_PRIVATE_HOLDOUT_REF/.test(e)));

    // 4. Negative controls: invalid imported holdout spec AND unscoped key outside planned topology fail closed!
    replacePrivateHoldouts(
      "pod-extract-bad-spec",
      { "lane:core": { holdoutCmd: "", holdoutMetrics: "not-valid" } },
      privDir,
    );
    const badSpecOut = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      privateHoldoutRef: "pod-extract-bad-spec",
      privateDir: privDir,
    });
    assert.equal(badSpecOut.ok, false);
    assert.ok(badSpecOut.errors.some((e) => /INVALID_HOLDOUT_SPEC/.test(e)));
    assert.equal(loadPrivateHoldout(mB.id, null, privDir), null);

    replacePrivateHoldouts(
      "pod-extract-bad-key",
      { "lane:ghost-lane": { holdoutCmd: "node ok.mjs" } },
      privDir,
    );
    const badKeyOut = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      privateHoldoutRef: "pod-extract-bad-key",
      privateDir: privDir,
    });
    assert.equal(badKeyOut.ok, false);
    assert.ok(badKeyOut.errors.some((e) => /INVALID_HOLDOUT_KEY/.test(e)));
    assert.equal(loadPrivateHoldout(mB.id, null, privDir), null);

    // 5. Positive control: extracted topology emits pod-extract-* ref and plans cleanly, then re-planning atomically prunes & clears stale holdouts!
    const extracted = extractTopologyFromText(
      JSON.stringify({
        sharedContracts: [{ path: "src/contracts.mjs" }],
        lanes: [
          {
            id: "core",
            ownedGlobs: ["src/core/**"],
            verifyCmd: "node -v",
            ratchet: { metrics: [{ name: "s", baseline: 1, op: ">=" }], holdoutCmd: "node h_core.mjs" },
          },
          {
            id: "ui",
            ownedGlobs: ["src/ui/**"],
            verifyCmd: "node -v",
            ratchet: { metrics: [{ name: "u", baseline: 1, op: ">=" }], holdoutCmd: "node h_ui.mjs" },
          },
        ],
        ownedRegions: [],
        gates: [{ id: "g1", cmd: "node -v", ratchet: { holdoutCmd: "node h_gate.mjs" } }],
        ratchet: { metrics: [{ name: "m", baseline: 1, op: ">=" }], holdoutCmd: "node h_mission.mjs" },
      }),
      { persistHoldouts: true, privateDir: privDir },
    );
    assert.equal(extracted.ok, true);
    assert.match(extracted.privateHoldoutRef, PRIVATE_HOLDOUT_REF_RE);
    assert.equal(makeExtractedHoldoutRef("custom_1"), "pod-extract-custom_1");

    const planB1 = store.planMission(mB.id, { ...extracted.planPayload, privateDir: privDir });
    assert.equal(planB1.ok, true, (planB1.errors || []).join("; "));
    const afterB1 = loadPrivateHoldout(mB.id, null, privDir);
    assert.deepEqual(Object.keys(afterB1).sort(), ["gate:g1", "lane:core", "lane:ui", "mission"]);

    // Re-plan mB removing ui lane and gate holdout -> ONLY lane:core holdout remains (zero stale keys!)
    const planB2 = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
          ratchet: { holdoutCmd: "node h_core_v2.mjs" },
        },
      ],
      privateDir: privDir,
    });
    assert.equal(planB2.ok, true);
    const afterB2 = loadPrivateHoldout(mB.id, null, privDir);
    assert.deepEqual(Object.keys(afterB2), ["lane:core"]);
    assert.equal(afterB2["lane:core"].holdoutCmd, "node h_core_v2.mjs");

    // Re-plan mB with NO holdouts -> <mB.id>.holdouts.json is unlinked cleanly!
    const planB3 = store.planMission(mB.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      privateDir: privDir,
    });
    assert.equal(planB3.ok, true);
    assert.equal(existsSync(privateHoldoutPath(mB.id, privDir)), false, "re-plan without holdouts must delete stale holdouts file");
    assert.equal(clearPrivateHoldouts(mB.id, privDir), false);

    // 6. Studio plan edit preservation (`preservePrivateHoldouts: true`): preserves mission + surviving lane/gate holdouts, prunes removed lanes!
    const mStudio = store.createMission({ title: "Studio Preserve", goal: "Keep private checks across UI edits", repoRoot: repo });
    const studioInit = store.planMission(mStudio.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        { id: "core", title: "Core v1", ownedGlobs: ["src/core/**"], verifyCmd: "node -v", ratchet: { holdoutCmd: "node -e \"process.exit(1)\"" } },
        { id: "ui", title: "UI v1", ownedGlobs: ["src/ui/**"], verifyCmd: "node -v", ratchet: { holdoutCmd: "node -e \"process.exit(0)\"" } },
      ],
      gates: [{ id: "g1", title: "Gate 1", cmd: "node -v", required: true, ratchet: { holdoutCmd: "node -e \"process.exit(1)\"" } }],
      privateDir: privDir,
    });
    assert.equal(studioInit.ok, true);
    const studioEditRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(mStudio.id)}/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
      body: JSON.stringify({
        sharedContracts: [{ path: "src/contracts.mjs" }],
        lanes: [
          { id: "core", title: "Core Renamed in Studio", ownedGlobs: ["src/core/**"], verifyCmd: "node -v", ratchet: { holdoutConfigured: true } },
        ],
        gates: [{ id: "g1", title: "Gate 1", cmd: "node -v", required: true, ratchet: { holdoutConfigured: true } }],
        preservePrivateHoldouts: true,
      }),
    });
    assert.equal(studioEditRes.status, 200);
    const preservedHoldouts = loadPrivateHoldout(mStudio.id, null, privDir);
    assert.deepEqual(Object.keys(preservedHoldouts).sort(), ["gate:g1", "lane:core"]);
    assert.equal(preservedHoldouts["lane:ui"], undefined, "removed lane holdout must be pruned");

    // Negative control: unreadable/corrupt holdout file in preservePrivateHoldouts mode MUST fail closed and leave file intact!
    const mCorrupt = store.createMission({ title: "Preserve Corrupt", goal: "Never erase unreadable holdouts", repoRoot: repo });
    const corruptInit = store.planMission(mCorrupt.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v", ratchet: { metrics: [{ name: "s", baseline: 1, op: ">=" }], holdoutCmd: "node h.mjs" } }],
      privateDir: privDir,
    });
    assert.equal(corruptInit.ok, true);
    const corruptPath = privateHoldoutPath(mCorrupt.id, privDir);
    writeFileSync(corruptPath, "{ not-valid-json", "utf8");
    const corruptPreserve = store.planMission(mCorrupt.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", title: "Renamed", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      preservePrivateHoldouts: true,
      privateDir: privDir,
    });
    assert.equal(corruptPreserve.ok, false);
    assert.ok(corruptPreserve.errors.some((e) => /UNREADABLE_PRIVATE_HOLDOUTS/.test(e)));
    assert.equal(existsSync(corruptPath), true, "failed preserve must NOT delete unreadable holdout file");

    // 7. Holdout-only extracted lane end-to-end: planMission rejects unbacked holdoutConfigured,
    //    accepts backed extraction, passes Stage 4 auditAndVerifyLane, and enforces private holdout in Stage 6 integrateMission!
    const mHo = store.createMission({ title: "Holdout-Only E2E", goal: "Deferred Stage 6 holdout-only lane", repoRoot: repo });
    const unbackedHo = store.planMission(mHo.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v", ratchet: { holdoutConfigured: true } }],
      privateDir: privDir,
    });
    assert.equal(unbackedHo.ok, false);
    assert.ok(unbackedHo.errors.some((e) => /MISSING_PRIVATE_HOLDOUT/.test(e)));

    const hoExtracted = extractTopologyFromText(
      JSON.stringify({
        sharedContracts: [{ path: "src/contracts.mjs" }],
        lanes: [
          {
            id: "core",
            ownedGlobs: ["src/core/**"],
            verifyCmd: "node -e \"console.log('CORE_OK')\"",
            offload: "local",
            ratchet: { holdoutCmd: "node -e \"process.exit(1)\"" },
          },
        ],
        ownedRegions: [],
        gates: [{ id: "g-opt", title: "Optional check", cmd: "node -e \"process.exit(1)\"", offload: "local", required: false }],
        ratchet: null,
      }),
      { persistHoldouts: true, privateDir: privDir },
    );
    assert.equal(hoExtracted.ok, true);
    const hoPlan = store.planMission(mHo.id, { ...hoExtracted.planPayload, privateDir: privDir });
    assert.equal(hoPlan.ok, true, (hoPlan.errors || []).join("; "));
    store.freezeContracts(mHo.id);
    const { mission: hoSwarm } = provisionWorktrees(store, mHo.id);
    const hoWt = hoSwarm.lanes[0].worktreePath;
    writeFileSync(path.join(hoWt, "src", "core", "calc.mjs"), "export const score = () => 77;\n", "utf8");
    runGit(hoWt, "add", "src/core/calc.mjs");
    runGit(hoWt, "commit", "-m", "holdout-only lane edit");

    // Stage 4 auditAndVerifyLane MUST succeed when verifyCmd exits 0 (deferring private holdout to Stage 6)
    const hoVerify = auditAndVerifyLane(store, mHo.id, "core");
    assert.equal(hoVerify.result.ok, true, hoVerify.result.violation);
    assert.equal(hoVerify.result.ratchet.holdoutConfigured, true);
    assert.equal(hoVerify.result.ratchet.holdoutPassed, null);

    // Stage 6 integrateMission MUST run the private holdout and fail closed when it exits 1
    const hoIntFail = await integrateMission(store, mHo.id);
    assert.equal(hoIntFail.ok, false);
    assert.match(hoIntFail.error, /HOLDOUT_FAILED/);

    // Switch private holdout to pass -> Stage 6 succeeds & marks mission completed
    replacePrivateHoldouts(mHo.id, { "lane:core": { holdoutCmd: "node -e \"process.exit(0)\"" } }, privDir);
    const hoIntOk = await integrateMission(store, mHo.id, { cleanupWorktrees: true });
    assert.equal(hoIntOk.ok, true, hoIntOk.error);
    assert.equal(store.getMission(mHo.id).state, "completed");

    // Running failing optional gate on an already-completed mission MUST NOT reopen it to "verifying"!
    const optAfterComplete = runMissionGate(store, mHo.id, "g-opt");
    assert.equal(optAfterComplete.result.ok, false);
    assert.equal(store.getMission(mHo.id).state, "completed", "completed mission must never be reopened by diagnostic gate failure");
  });
});

describe("Wave 5 P1 Hardening: Compute Promise Await, Stale Holdout Guard & Post-Verify / verifyCmd Integrity (c0063bf7 + b1a31db9 + c93aae1d)", () => {
  it("c0063bf7: verification helpers await compute promises under same-process slot contention & async runners across direct, MCP, and HTTP without unhandled rejections", async () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("w5-promise-data");
    const lockDir = makeTempDir("w5-promise-locks");
    setTempEnv("OVERDRIVE_LOCK_DIR", lockDir);

    const store = new OverdriveStore(dataDir);
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });

    const m = store.createMission({ title: "Wave 5 Promise Await", goal: "Await compute promises cleanly", repoRoot: repo });
    store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          verifyCmd: "node -e \"console.log('LANE_VERIFY_PASS')\"",
        },
      ],
      gates: [
        {
          id: "g1",
          title: "Gate 1",
          offload: "local",
          required: true,
          cmd: "node -e \"console.log('GATE_PASS')\"",
        },
      ],
    });
    store.freezeContracts(m.id);
    provisionWorktrees(store, m.id);
    const laneWt = store.getMission(m.id).lanes[0].worktreePath;
    cleanupFns.push(() => cleanupWorktrees(store, m.id));

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanupFns.push(() => process.off("unhandledRejection", onUnhandled));

    // 1. Async runner in auditAndVerifyLane, runCommandChecked, and runMissionGate returns a Promise that resolves cleanly!
    const asyncLaneOut = await auditAndVerifyLane(store, m.id, "core", {
      lockDir,
      runner: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { exitCode: 0, stdout: "ASYNC_RUNNER_OK\n", stderr: "" };
      },
    });
    assert.equal(asyncLaneOut.result.ok, true);
    assert.equal(asyncLaneOut.result.exitCode, 0);
    assert.equal(asyncLaneOut.mission.lanes[0].status, "verified");

    const asyncCmdOut = await runCommandChecked("echo hi", {
      cwd: laneWt,
      offload: "local",
      lockDir,
      runner: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { exitCode: 0, stdout: "CMD_OK\n", stderr: "" };
      },
    });
    assert.equal(asyncCmdOut.exitCode, 0);
    assert.match(asyncCmdOut.stdout, /CMD_OK/);

    const asyncGateOut = await runMissionGate(store, m.id, "g1", {
      lockDir,
      runner: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { exitCode: 0, stdout: "GATE_ASYNC_OK\n", stderr: "" };
      },
    });
    assert.equal(asyncGateOut.result.ok, true);
    assert.equal(asyncGateOut.result.exitCode, 0);

    // 2. Same-process local-heavy slot contention: hold slot for 150ms while MCP & HTTP verify/gate await release!
    const holdSlotMs = (ms) => {
      const slot = acquireSlot("local-heavy", { limit: 1, lockDir, waitMs: 500 });
      const timer = setTimeout(() => slot.release(), ms);
      return { slot, timer };
    };

    const handler = createToolHandler(store);
    const hold1 = holdSlotMs(150);
    try {
      const mcpVerify = await handler("overdrive_verify", { missionId: m.id, laneId: "core" });
      assert.equal(mcpVerify.result.ok, true);
      assert.equal(mcpVerify.result.exitCode, 0);
      assert.equal(mcpVerify.mission.lanes[0].status, "verified");
    } finally {
      clearTimeout(hold1.timer);
      hold1.slot.release();
    }

    const hold2 = holdSlotMs(150);
    try {
      const mcpGate = await handler("overdrive_gate", { missionId: m.id, gateId: "g1" });
      assert.equal(mcpGate.result.ok, true);
      assert.equal(mcpGate.result.exitCode, 0);
    } finally {
      clearTimeout(hold2.timer);
      hold2.slot.release();
    }

    const hold3 = holdSlotMs(150);
    try {
      const httpVerifyRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/verify-lane`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
        body: JSON.stringify({ laneId: "core" }),
      });
      assert.equal(httpVerifyRes.status, 200);
      const httpVerifyJson = await httpVerifyRes.json();
      assert.equal(httpVerifyJson.result.ok, true);
      assert.equal(httpVerifyJson.result.exitCode, 0);
    } finally {
      clearTimeout(hold3.timer);
      hold3.slot.release();
    }

    const hold4 = holdSlotMs(150);
    try {
      const httpGateRes = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/run-gate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
        body: JSON.stringify({ gateId: "g1" }),
      });
      assert.equal(httpGateRes.status, 200);
      const httpGateJson = await httpGateRes.json();
      assert.equal(httpGateJson.result.ok, true);
      assert.equal(httpGateJson.result.exitCode, 0);
    } finally {
      clearTimeout(hold4.timer);
      hold4.slot.release();
    }

    // 3. Negative control: SLOT_BUSY timeout under same-process contention rejects cleanly with HTTP 503,
    //    ZERO unhandled rejections, ZERO bogus failed SQLite receipt, and ZERO state regression!
    const prevReceiptId = store.getMission(m.id).lanes[0].lastReceiptId;
    const prevMissionState = store.getMission(m.id).state;
    const busySlot = acquireSlot("local-heavy", { limit: 1, lockDir, waitMs: 500 });
    try {
      await assert.rejects(
        () => auditAndVerifyLane(store, m.id, "core", { lockDir, waitMs: 80 }),
        (err) => err?.code === "SLOT_BUSY",
      );
      await assert.rejects(
        () => runMissionGate(store, m.id, "g1", { lockDir, waitMs: 80 }),
        (err) => err?.code === "SLOT_BUSY",
      );
      const httpBusy = await fetch(`${srv.origin}/api/missions/${encodeURIComponent(m.id)}/verify-lane`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token, Connection: "close" },
        body: JSON.stringify({ laneId: "core", waitMs: 80 }),
      });
      assert.equal(httpBusy.status, 503);
      const httpBusyJson = await httpBusy.json();
      assert.match(httpBusyJson.error, /SLOT_BUSY/);
    } finally {
      busySlot.release();
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(unhandled.length, 0, `expected 0 unhandled rejections, got: ${unhandled.map(String).join("; ")}`);
    assert.equal(store.getMission(m.id).lanes[0].lastReceiptId, prevReceiptId, "SLOT_BUSY must not write a bogus failed receipt");
    assert.equal(store.getMission(m.id).lanes[0].status, "verified");
    assert.equal(store.getMission(m.id).state, prevMissionState);
  });

  it("b1a31db9: planMission rejects stale holdoutConfigured badges even when public metrics are present, and keeps SQLite & disk holdouts aligned", () => {
    const repo = initMonolithRepo();
    const dataDir = makeTempDir("w5-holdout-data");
    const privDir = makeTempDir("w5-holdout-priv");
    setTempEnv("OVERDRIVE_PRIVATE_DIR", privDir);

    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "Stale Badge Guard", goal: "Fail closed on unbacked holdoutConfigured", repoRoot: repo });
    // Negative control 1: lane with BOTH public metrics AND holdoutConfigured: true but NO backing private holdout -> MUST fail closed!
    const badLane = store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
          ratchet: {
            metrics: [{ name: "parity", baseline: 90, op: ">=", maxRegression: 0 }],
            holdoutConfigured: true,
          },
        },
      ],
      privateDir: privDir,
    });
    assert.equal(badLane.ok, false);
    assert.ok(badLane.errors.some((e) => /MISSING_PRIVATE_HOLDOUT.*Lane "core"/.test(e)));
    assert.equal(store.getMission(m.id).lanes.length, 0, "failed planMission must not leave stale SQLite lane badges");

    // Negative control 2: gate with BOTH public metrics AND holdoutConfigured: true but NO backing private holdout -> MUST fail closed!
    const badGate = store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [{ id: "core", ownedGlobs: ["src/core/**"], verifyCmd: "node -v" }],
      gates: [
        {
          id: "g1",
          title: "Gate 1",
          cmd: "node -v",
          required: true,
          ratchet: {
            metrics: [{ name: "gate_score", baseline: 95, op: ">=", maxRegression: 0 }],
            holdoutConfigured: true,
          },
        },
      ],
      privateDir: privDir,
    });
    assert.equal(badGate.ok, false);
    assert.ok(badGate.errors.some((e) => /MISSING_PRIVATE_HOLDOUT.*Gate "g1"/.test(e)));
    assert.equal(store.getMission(m.id).gates.length, 0, "failed planMission must not leave stale SQLite gate badges");

    // Positive control: seed backing holdouts, then re-plan WITH preservePrivateHoldouts: true -> succeeds & preserves both!
    const seeded = store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
          ratchet: {
            metrics: [{ name: "parity", baseline: 90, op: ">=", maxRegression: 0 }],
            holdoutCmd: "node -e \"process.exit(0)\"",
          },
        },
      ],
      gates: [
        {
          id: "g1",
          title: "Gate 1",
          cmd: "node -v",
          required: true,
          ratchet: {
            metrics: [{ name: "gate_score", baseline: 95, op: ">=", maxRegression: 0 }],
            holdoutCmd: "node -e \"process.exit(0)\"",
          },
        },
      ],
      privateDir: privDir,
    });
    assert.equal(seeded.ok, true);

    const edited = store.planMission(m.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core Edited",
          ownedGlobs: ["src/core/**"],
          verifyCmd: "node -v",
          ratchet: {
            metrics: [{ name: "parity", baseline: 92, op: ">=", maxRegression: 0 }],
            holdoutConfigured: true,
          },
        },
      ],
      gates: [
        {
          id: "g1",
          title: "Gate 1 Edited",
          cmd: "node -v",
          required: true,
          ratchet: {
            metrics: [{ name: "gate_score", baseline: 96, op: ">=", maxRegression: 0 }],
            holdoutConfigured: true,
          },
        },
      ],
      preservePrivateHoldouts: true,
      privateDir: privDir,
    });
    assert.equal(edited.ok, true, (edited.errors || []).join("; "));
    const diskHoldouts = loadPrivateHoldout(m.id, null, privDir);
    assert.deepEqual(Object.keys(diskHoldouts).sort(), ["gate:g1", "lane:core"]);
    assert.equal(edited.mission.lanes[0].ratchet.holdoutConfigured, true);
    assert.equal(edited.mission.gates[0].ratchet.holdoutConfigured, true);
  });

  it("c93aae1d: verifyCmd mutations fail closed and integrateMission blocks post-verify dirty edits, new commits, ref moves, and cloud ingestions", async () => {
    const repo = initMonolithRepo();
    const initialHead = runGit(repo, "rev-parse", "HEAD").stdout.trim();
    const initialCalc = readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8");
    const dataDir = makeTempDir("w5-postverify-data");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    // 1. Negative controls for verifyCmd mutating frozen contract, out-of-scope file, and owned file DURING auditAndVerifyLane!
    const mMut = store.createMission({ title: "VerifyCmd Mutation Guard", goal: "Block mutations inside verifyCmd", repoRoot: repo });
    store.planMission(mMut.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "mut-contract",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          verifyCmd: "node -e \"require('node:fs').appendFileSync('src/contracts.mjs', '// tampered\\n')\"",
        },
        {
          id: "mut-oos",
          ownedGlobs: ["src/ui/**"],
          offload: "local",
          verifyCmd: "node -e \"require('node:fs').writeFileSync('sneaky-oos.txt', 'escape')\"",
        },
        {
          id: "mut-owned",
          ownedGlobs: ["docs/**"],
          offload: "local",
          verifyCmd: "node -e \"require('node:fs').mkdirSync('docs', { recursive: true }); require('node:fs').writeFileSync('docs/mutated.md', 'dirty')\"",
        },
      ],
    });
    store.freezeContracts(mMut.id);
    provisionWorktrees(store, mMut.id);
    cleanupFns.push(() => cleanupWorktrees(store, mMut.id));

    const vContract = await auditAndVerifyLane(store, mMut.id, "mut-contract");
    assert.equal(vContract.result.ok, false);
    assert.equal(vContract.result.scopeOk, false);
    assert.match(vContract.result.violation, /CONTRACT_TAMPERED/);

    const vOos = await auditAndVerifyLane(store, mMut.id, "mut-oos");
    assert.equal(vOos.result.ok, false);
    assert.equal(vOos.result.scopeOk, false);
    assert.match(vOos.result.violation, /SCOPE_VIOLATION/);

    const vOwned = await auditAndVerifyLane(store, mMut.id, "mut-owned");
    assert.equal(vOwned.result.ok, false);
    assert.match(vOwned.result.violation, /VERIFY_MUTATED_WORKTREE/);
    assert.equal(store.getMission(mMut.id).lanes.find((l) => l.id === "mut-owned").status, "failed");

    // 2. Post-verify tamper negative controls in integrateMission: dirty edit, new commit, branch ref move, and cloud ingest (patch + branch)!
    const mInt = store.createMission({ title: "Post-Verify Integrity", goal: "Block unverified edits before merge", repoRoot: repo });
    store.planMission(mInt.id, {
      sharedContracts: [{ path: "src/contracts.mjs" }],
      lanes: [
        {
          id: "core",
          title: "Core",
          ownedGlobs: ["src/core/**"],
          offload: "local",
          verifyCmd: "node -e \"console.log('CORE_OK')\"",
        },
      ],
    });
    store.freezeContracts(mInt.id);
    const { mission: swarming } = provisionWorktrees(store, mInt.id);
    const coreWt = swarming.lanes[0].worktreePath;
    const coreBranch = swarming.lanes[0].branchName;
    cleanupFns.push(() => cleanupWorktrees(store, mInt.id));

    writeFileSync(path.join(coreWt, "src", "core", "calc.mjs"), "export const score = () => 200;\n", "utf8");
    runGit(coreWt, "add", "src/core/calc.mjs");
    runGit(coreWt, "commit", "-m", "verified commit");
    const vClean = await auditAndVerifyLane(store, mInt.id, "core");
    assert.equal(vClean.result.ok, true);
    const verifiedCommitSha = runGit(coreWt, "rev-parse", "HEAD").stdout.trim();

    // Negative control A: post-verify dirty edit to owned file -> MUST fail with UNVERIFIED_LANE_MUTATED and NOT auto-commit!
    writeFileSync(path.join(coreWt, "src", "core", "calc.mjs"), "export const score = () => 666;\n", "utf8");
    const dirtyPostVerify = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(dirtyPostVerify.ok, false);
    assert.match(dirtyPostVerify.error, /UNVERIFIED_LANE_MUTATED/);
    assert.equal(runGit(coreWt, "rev-parse", "HEAD").stdout.trim(), verifiedCommitSha, "must NOT auto-commit unverified dirty edit");
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // Negative control B: post-verify new commit on lane branch -> MUST fail with UNVERIFIED_LANE_MUTATED!
    runGit(coreWt, "add", "src/core/calc.mjs");
    runGit(coreWt, "commit", "-m", "unverified post-verify commit");
    const commitPostVerify = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(commitPostVerify.ok, false);
    assert.match(commitPostVerify.error, /UNVERIFIED_LANE_MUTATED/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // Negative control C: reset worktree to verified commit, then move branch ref externally -> MUST fail with UNVERIFIED_LANE_MUTATED!
    const extraCommitSha = runGit(coreWt, "rev-parse", "HEAD").stdout.trim();
    runGit(coreWt, "reset", "--hard", verifiedCommitSha);
    // Detach worktree at verifiedCommitSha and point branchName to extraCommitSha to simulate branch ref move
    runGit(coreWt, "checkout", "--detach", verifiedCommitSha);
    runGit(repo, "update-ref", `refs/heads/${coreBranch}`, extraCommitSha);
    const refMovePostVerify = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(refMovePostVerify.ok, false);
    assert.match(refMovePostVerify.error, /UNVERIFIED_LANE_MUTATED/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // Restore branch checkout at verifiedCommitSha
    runGit(repo, "update-ref", `refs/heads/${coreBranch}`, verifiedCommitSha);
    runGit(coreWt, "checkout", coreBranch);

    // Negative control D: cloud patch ingestion AFTER verify MUST immediately invalidate verification and block integrateMission!
    const patchText = [
      "diff --git a/src/core/calc.mjs b/src/core/calc.mjs",
      "--- a/src/core/calc.mjs",
      "+++ b/src/core/calc.mjs",
      "@@ -1 +1 @@",
      "-export const score = () => 200;",
      "+export const score = () => 300;",
      "",
    ].join("\n");
    const patchSha = createHash("sha256").update(patchText, "utf8").digest("hex");
    const patchIngest = ingestCloudArtifact(store, mInt.id, "core", { patchText, expectedSha256: patchSha });
    assert.equal(patchIngest.ok, true);
    assert.equal(store.getMission(mInt.id).lanes[0].status, "active", "cloud patch ingest must invalidate lane verification");
    assert.equal(store.getMission(mInt.id).lanes[0].lastVerify, null);
    const patchBypass = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(patchBypass.ok, false);
    assert.match(patchBypass.error, /UNVERIFIED_LANES/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);

    // Re-verify cleanly after patch, then test Negative control E: cloud branch ingestion invalidates verification too!
    runGit(coreWt, "add", "src/core/calc.mjs");
    runGit(coreWt, "commit", "-m", "commit patched calc");
    assert.equal((await auditAndVerifyLane(store, mInt.id, "core")).result.ok, true);

    const cloudBranchName = "cloud/w5-postverify-branch";
    runGit(repo, "branch", cloudBranchName, verifiedCommitSha);
    const tmpCloudWt = makeTempDir("w5-cloud-br");
    runGit(repo, "worktree", "add", tmpCloudWt, cloudBranchName);
    try {
      writeFileSync(path.join(tmpCloudWt, "src", "core", "extra.mjs"), "export const extra = 42;\n", "utf8");
      runGit(tmpCloudWt, "add", "src/core/extra.mjs");
      runGit(tmpCloudWt, "commit", "-m", "cloud branch commit");
    } finally {
      runGit(repo, "worktree", "remove", "--force", tmpCloudWt);
    }

    const branchIngest = ingestCloudArtifact(store, mInt.id, "core", { branchRef: cloudBranchName });
    assert.equal(branchIngest.ok, true);
    assert.equal(store.getMission(mInt.id).lanes[0].status, "active", "cloud branch ingest must invalidate lane verification");
    const branchBypass = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(branchBypass.ok, false);
    assert.match(branchBypass.error, /UNVERIFIED_LANES/);
    assert.equal(runGit(repo, "rev-parse", "HEAD").stdout.trim(), initialHead);
    assert.equal(readFileSync(path.join(repo, "src", "core", "calc.mjs"), "utf8"), initialCalc);

    // Positive control: re-verify after cloud branch ingest -> integrateMission succeeds and promotes!
    assert.equal((await auditAndVerifyLane(store, mInt.id, "core")).result.ok, true);
    const finalOk = await integrateMission(store, mInt.id, { runGates: false, runHoldouts: false });
    assert.equal(finalOk.ok, true, finalOk.error);
    assert.equal(finalOk.fastForwarded, true);
    assert.match(readFileSync(path.join(repo, "src", "core", "extra.mjs"), "utf8"), /extra = 42/);
  });
});
