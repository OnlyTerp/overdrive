import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runWithCompute, withSlot } from "./compute.mjs";
import { auditContracts, parseNameStatusZ } from "./diff.mjs";
import { fileMatchesAnyGlob } from "./partition.mjs";
import {
  evaluateRatchet,
  extractOverdriveMetrics,
  loadPrivateHoldout,
  stripPrivateRatchetFields,
} from "./ratchet.mjs";
import { mergeRegions, validateBaseSeams, verifyLaneRegionContainment } from "./seam.mjs";
import { validateRatchetResult } from "./ui-contracts.mjs";
import {
  assertMutableRealMission,
  classifyUntrackedPaths,
  cleanupWorktrees,
  computeCommittedLaneTreeSha256,
  computeLaneVerificationSnapshot,
  DEFAULT_IGNORE_UNTRACKED_GLOBS,
  laneScratchEnv,
  mountReadOnlyJunctions,
  unmountAllJunctions,
  worktreeRootBase,
} from "./worktree.mjs";

function repoFolderName(repoRoot) {
  return path.basename(path.resolve(repoRoot)).replace(/[^A-Za-z0-9_.-]/g, "_") || "repo";
}

function repoLockKey(repoRoot) {
  const hash = createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 12);
  return `repo-integrate-${hash}`;
}

function runGit(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (!allowFail && r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in "${cwd}": ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r;
}

function gitText(cwd, args) {
  const r = runGit(cwd, args);
  return r.stdout;
}

function gitShowText(cwd, rev, relPath) {
  const r = runGit(cwd, ["show", `${rev}:${relPath}`], { allowFail: true });
  return r.status === 0 ? r.stdout : null;
}

function parsePorcelainZ(raw) {
  const tokens = String(raw || "").split("\0");
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i++];
    if (!tok) continue;
    const x = tok[0] || " ";
    const y = tok[1] || " ";
    const relPath = tok.slice(3).replaceAll("\\", "/");
    let oldPath = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = (tokens[i++] || "").replaceAll("\\", "/") || null;
    }
    out.push({
      xy: `${x}${y}`,
      untracked: x === "?" && y === "?",
      path: relPath,
      oldPath,
    });
  }
  return out;
}

function resolveLaneConfigOverride(lanesConfig, laneId) {
  if (!lanesConfig) return {};
  if (lanesConfig instanceof Map) return lanesConfig.get(laneId) || {};
  if (Array.isArray(lanesConfig)) return lanesConfig.find((l) => l?.id === laneId) || {};
  if (typeof lanesConfig === "object") return lanesConfig[laneId] || {};
  return {};
}

function commitCleanOwnedWorktreeEdits(lane, m, extraIgnoreGlobs) {
  const wt = lane.worktreePath;
  if (!wt || !existsSync(wt)) return;

  const porcelainRaw = gitText(wt, ["status", "--porcelain", "-uall", "-z"]);
  const dirty = parsePorcelainZ(porcelainRaw);
  if (dirty.length === 0) return;

  const ignoreGlobs = [
    ...DEFAULT_IGNORE_UNTRACKED_GLOBS,
    ...(Array.isArray(lane.ignoreUntrackedGlobs) ? lane.ignoreUntrackedGlobs : []),
    ...extraIgnoreGlobs,
  ];
  const mounts = Array.isArray(lane.readOnlyMounts) ? lane.readOnlyMounts : [];
  const contractSet = new Set((m.contracts || []).map((c) => c.path));
  const regionPaths = new Set((lane.ownedRegions || []).map((r) => r.path));
  const rawUntrackedPaths = [];
  const untrackedToAdd = [];
  let hasTrackedDirty = false;

  for (const item of dirty) {
    if (item.untracked) {
      rawUntrackedPaths.push(item.path);
    } else {
      hasTrackedDirty = true;
      for (const p of [item.path, item.oldPath].filter(Boolean)) {
        if (contractSet.has(p)) {
          throw new Error(`CONTRACT_TAMPERED: lane "${lane.id}" modified contract "${p}"`);
        }
        if (!fileMatchesAnyGlob(p, lane.ownedGlobs || []) && !regionPaths.has(p)) {
          throw new Error(`SCOPE_VIOLATION: lane "${lane.id}" has uncommitted out-of-scope tracked file "${p}"`);
        }
      }
    }
  }

  const { activeUntrackedPaths } = classifyUntrackedPaths(wt, rawUntrackedPaths, mounts, ignoreGlobs);
  for (const p of activeUntrackedPaths) {
    if (p.endsWith("/")) {
      throw new Error(`SCOPE_VIOLATION: lane "${lane.id}" has collapsed directory entry "${p}"`);
    }
    if (contractSet.has(p)) {
      throw new Error(`CONTRACT_TAMPERED: lane "${lane.id}" modified contract "${p}"`);
    }
    const inGlobs = fileMatchesAnyGlob(p, lane.ownedGlobs || []);
    const inRegion = regionPaths.has(p);
    if (!inGlobs && !inRegion) {
      throw new Error(`SCOPE_VIOLATION: lane "${lane.id}" has uncommitted out-of-scope file "${p}"`);
    }
    const absPath = path.resolve(wt, p);
    let lst = null;
    try {
      lst = lstatSync(absPath);
    } catch {}
    if (lst && lst.isDirectory() && !lst.isSymbolicLink()) {
      throw new Error(`SCOPE_VIOLATION: lane "${lane.id}" refusing to stage directory path "${p}"`);
    }
    untrackedToAdd.push(p);
  }

  if (!hasTrackedDirty && untrackedToAdd.length === 0) return;

  if (hasTrackedDirty) {
    runGit(wt, ["add", "-u"]);
  }
  if (untrackedToAdd.length > 0) {
    runGit(wt, ["add", "--", ...untrackedToAdd]);
  }
  const staged = runGit(wt, ["diff", "--cached", "--quiet"], { allowFail: true });
  if (staged.status !== 0) {
    runGit(wt, [
      "-c",
      "user.name=Overdrive",
      "-c",
      "user.email=overdrive@local",
      "commit",
      "-m",
      `chore(overdrive): commit verified lane ${lane.id}`,
    ]);
  }
}

function resolveHoldoutExecutionOptions(spec, integrateWt, baseScratchEnv, label) {
  const mergedEnv = { ...baseScratchEnv };
  if (spec.holdoutEnv !== undefined) {
    if (!spec.holdoutEnv || typeof spec.holdoutEnv !== "object" || Array.isArray(spec.holdoutEnv)) {
      throw new Error(`HOLDOUT_ENV_INVALID: ${label} holdoutEnv must be a plain object.`);
    }
    for (const [k, v] of Object.entries(spec.holdoutEnv)) {
      if (!k || typeof k !== "string") {
        throw new Error(`HOLDOUT_ENV_INVALID: ${label} holdoutEnv contains an invalid key.`);
      }
      if (v === null || v === undefined || typeof v === "object") {
        throw new Error(`HOLDOUT_ENV_INVALID: ${label} holdoutEnv.${k} must be a primitive value.`);
      }
      mergedEnv[k] = String(v);
    }
  }

  let resolvedCwd = integrateWt;
  if (spec.holdoutCwd !== undefined) {
    if (typeof spec.holdoutCwd !== "string" || !spec.holdoutCwd.trim()) {
      throw new Error(`HOLDOUT_CWD_INVALID: ${label} holdoutCwd must be a non-empty string.`);
    }
    const candidate = path.isAbsolute(spec.holdoutCwd)
      ? path.resolve(spec.holdoutCwd)
      : path.resolve(integrateWt, spec.holdoutCwd);
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new Error(`HOLDOUT_CWD_MISSING: ${label} configured holdoutCwd directory does not exist.`);
    }
    resolvedCwd = candidate;
  }

  return { cwd: resolvedCwd, env: mergedEnv };
}

function makeHoldoutFailureResult(spec, violation, exitCode = 1) {
  return {
    ok: false,
    exitCode: Number.isInteger(exitCode) ? exitCode : 1,
    metrics: {},
    baseline: {},
    deltas: {},
    violations: [violation],
    violation,
    coveragePassed: false,
    holdoutConfigured: true,
    holdoutPassed: false,
    nonce: null,
    spec: stripPrivateRatchetFields(spec),
  };
}

/**
 * Shared fail-closed holdout execution and ratchet evaluation helper used across
 * gate, lane, and standalone mission holdouts during Stage 6 integration.
 */
async function executeAndEvaluateRatchetWithHoldout({
  spec,
  label,
  scratchKey,
  runHoldouts,
  offload,
  integrateWt,
  mission,
  timeoutMs,
  computeRunner,
  lockDir,
  aipcScript,
  devinBridge,
  primaryStdout = "",
  primaryExitCode = 0,
  primaryMetrics = null,
  runPrimaryFn = null,
  useHoldoutAsPrimaryMetrics = false,
}) {
  const hasPublicMetrics = Array.isArray(spec.metrics) && spec.metrics.length > 0;
  const hasHoldoutRules = spec.holdoutMetrics !== undefined || spec.holdoutMetricsSpec !== undefined;

  let holdoutExitCode = null;
  let holdoutMetrics = null;
  if (runHoldouts) {
    const hasHoldoutExecConfig =
      spec.holdoutCmd !== undefined || spec.holdoutEnv !== undefined || spec.holdoutCwd !== undefined;
    if (hasHoldoutExecConfig) {
      const baseScratch = laneScratchEnv(mission.slug || mission.id, scratchKey);
      let execOpts;
      try {
        execOpts = resolveHoldoutExecutionOptions(spec, integrateWt, baseScratch, label);
      } catch (err) {
        return makeHoldoutFailureResult(spec, err?.message || String(err), primaryExitCode || 1);
      }
      if (spec.holdoutCmd !== undefined) {
        if (typeof spec.holdoutCmd !== "string" || !spec.holdoutCmd.trim()) {
          return makeHoldoutFailureResult(
            spec,
            `HOLDOUT_SPEC_INVALID: ${label} holdoutCmd must be a non-empty string.`,
            1,
          );
        }
        const hRes = await runWithCompute(spec.holdoutCmd, {
          cwd: execOpts.cwd,
          offload: offload || "auto",
          timeoutMs,
          env: execOpts.env,
          runner: computeRunner,
          lockDir,
          aipcScript,
          devinBridge,
        });
        holdoutExitCode = hRes.exitCode;
        const ext = extractOverdriveMetrics(hRes.stdout);
        if (ext.ok) {
          holdoutMetrics = ext.metrics;
        } else if (hRes.exitCode === 0 && (hasHoldoutRules || ext.code !== "METRICS_MISSING")) {
          const msg = ext.error || `METRICS_INVALID_JSON: ${label} holdout emitted invalid metrics`;
          return makeHoldoutFailureResult(spec, msg, 0);
        }
      } else if (hasHoldoutRules) {
        return makeHoldoutFailureResult(
          spec,
          `HOLDOUT_SPEC_INVALID: ${label} configures holdoutMetrics/holdoutMetricsSpec without holdoutCmd.`,
          0,
        );
      }
    } else if (hasHoldoutRules) {
      return makeHoldoutFailureResult(
        spec,
        `HOLDOUT_SPEC_INVALID: ${label} configures holdoutMetrics/holdoutMetricsSpec without holdoutCmd.`,
        0,
      );
    }
  }

  let resolvedPrimaryStdout = primaryStdout;
  let resolvedPrimaryExit = primaryExitCode;
  let resolvedPrimaryMetrics = primaryMetrics;

  if (hasPublicMetrics) {
    if (useHoldoutAsPrimaryMetrics) {
      resolvedPrimaryMetrics = holdoutMetrics || {};
    } else if (!resolvedPrimaryMetrics && typeof runPrimaryFn === "function") {
      const pRes = await runPrimaryFn();
      resolvedPrimaryStdout = pRes.stdout;
      resolvedPrimaryExit = pRes.exitCode;
    }
  }

  return evaluateRatchet(spec, {
    stdout: resolvedPrimaryStdout,
    exitCode: resolvedPrimaryExit,
    metrics: resolvedPrimaryMetrics,
    holdoutExitCode,
    holdoutMetrics,
  });
}

function combineRatchetResults(results) {
  if (results.length === 0) return null;
  if (results.length === 1) return results[0];
  const metrics = {};
  const baseline = {};
  const deltas = {};
  const violations = [];
  let holdoutConfigured = false;
  let holdoutPassed = null;
  let exitCode = 0;

  for (const r of results) {
    Object.assign(metrics, r.metrics || {});
    Object.assign(baseline, r.baseline || {});
    Object.assign(deltas, r.deltas || {});
    if (Array.isArray(r.violations)) violations.push(...r.violations);
    if (r.holdoutConfigured) {
      holdoutConfigured = true;
      if (r.holdoutPassed === false) holdoutPassed = false;
      else if (holdoutPassed === null && r.holdoutPassed === true) holdoutPassed = true;
    }
    if (Number.isInteger(r.exitCode) && r.exitCode !== 0 && exitCode === 0) {
      exitCode = r.exitCode;
    }
  }
  const ok = results.every((r) => r.ok) && violations.length === 0 && exitCode === 0 && (!holdoutConfigured || holdoutPassed !== false);
  const combined = {
    ok,
    exitCode,
    metrics,
    baseline,
    deltas,
    violations,
    violation: violations.length ? violations.join("; ") : null,
    holdoutConfigured,
    holdoutPassed,
  };
  return combined;
}

/**
 * Atomically integrate verified lane branches in an ephemeral -integrate worktree:
 * - Acquires per-repo semaphore lock
 * - Checks repoRoot has no overlapping dirty tracked files before promoting
 * - Merges verified lane branches with deterministic seam.mergeRegions for shared ownedRegions files
 * - Verifies frozen contracts, required gates, and coordinator-private holdouts/ratchets inside -integrate
 * - Fast-forwards repoRoot ONLY on 100% pass (leaves repoRoot 100% untouched on ANY failure)
 * - Always cleans up -integrate worktree (unmounting junctions first) and records integration_verified / integration_failed
 */
export async function integrateMission(
  store,
  missionId,
  {
    runGates = true,
    runHoldouts = true,
    promoteToRepoRoot = undefined,
    laneIds = null,
    gateId = null,
    cleanupWorktrees: shouldCleanupLanes = false,
    lanesConfig = null,
    ignoreUntrackedGlobs = [],
    computeRunner = null,
    timeoutMs = 180_000,
    lockDir = undefined,
    aipcScript = undefined,
    devinBridge = undefined,
    cleanupIntegrateWorktree = null,
  } = {},
) {
  const m = store.requireMission(missionId);
  assertMutableRealMission(m);
  if (!m.freezeCommit) {
    throw new Error(`Mission "${m.id}" has no freezeCommit; freeze contracts before integrating.`);
  }

  let selectedRawLanes = m.lanes || [];
  if (Array.isArray(laneIds) && laneIds.length > 0) {
    const byId = new Map(selectedRawLanes.map((l) => [l.id, l]));
    for (const reqId of laneIds) {
      if (!byId.has(reqId)) {
        throw new Error(`UNKNOWN_LANE: lane "${reqId}" not found in mission "${m.id}".`);
      }
    }
    const want = new Set(laneIds);
    selectedRawLanes = selectedRawLanes.filter((l) => want.has(l.id));
  }

  const allMissionLaneIds = (m.lanes || []).map((l) => l.id);
  const selectedLaneIdSet = new Set(selectedRawLanes.map((l) => l.id));
  const isPartialLaneSubset =
    allMissionLaneIds.length > 0 && !allMissionLaneIds.every((id) => selectedLaneIdSet.has(id));
  const explicitPartialPromoteRequested = isPartialLaneSubset && promoteToRepoRoot === true;
  const effectivePromoteToRepoRoot =
    promoteToRepoRoot === undefined ? !isPartialLaneSubset : Boolean(promoteToRepoRoot);

  const preIntegrateHead = gitText(m.repoRoot, ["rev-parse", "HEAD"]).trim();
  const baseWtDir = path.join(worktreeRootBase(), repoFolderName(m.repoRoot));
  const candidateWt = path.join(baseWtDir, `${m.slug}-integrate`).replaceAll("\\", "/");
  const hasIntegrateCollision = (m.lanes || []).some(
    (l) =>
      l.id === "integrate" ||
      (l.worktreePath && path.resolve(l.worktreePath) === path.resolve(candidateWt)),
  );
  const integrateWt = hasIntegrateCollision
    ? path.join(baseWtDir, `${m.slug}--overdrive-integrate`).replaceAll("\\", "/")
    : candidateWt;
  const extraIgnore = Array.isArray(ignoreUntrackedGlobs) ? ignoreUntrackedGlobs : [];

  return withSlot(repoLockKey(m.repoRoot), { limit: 1, lockDir, waitMs: 10_000 }, async () => {
    store.recordEvent(m.id, "coordinator", "integration_started", {
      preIntegrateHead,
      freezeCommit: m.freezeCommit,
    });

    const effectiveLanes = selectedRawLanes.map((l) => {
      const cfg = resolveLaneConfigOverride(lanesConfig, l.id);
      return {
        ...l,
        ownedRegions: cfg.ownedRegions ?? l.ownedRegions ?? [],
        ignoreUntrackedGlobs: cfg.ignoreUntrackedGlobs ?? l.ignoreUntrackedGlobs ?? [],
        readOnlyMounts: cfg.readOnlyMounts ?? l.readOnlyMounts ?? [],
        ratchet: cfg.ratchet ?? l.ratchet ?? null,
      };
    });

    const mergedLanes = [];
    const ratchetChecks = [];
    const passedGateIdsForCommit = new Set();
    let seamMergeApplied = false;
    let gatesPassed = true;
    let integratedCommit = null;
    let fastForwarded = false;
    let ratchetResult = null;
    let failureError = null;
    let cleanupInfo = { removed: false, worktreePath: integrateWt, junctionsUnmounted: [], errors: [] };
    let createdWorktree = false;
    const allMissionGates = Array.isArray(m.gates) ? m.gates : [];

    try {
      if (effectiveLanes.length === 0) {
        throw new Error("NO_LANES: mission has no lanes to integrate.");
      }

      if (explicitPartialPromoteRequested) {
        const selectedList = effectiveLanes.map((l) => l.id).join(", ");
        const missingList = allMissionLaneIds.filter((id) => !selectedLaneIdSet.has(id)).join(", ");
        throw new Error(
          `PARTIAL_PROMOTION_BLOCKED: cannot promoteToRepoRoot for partial lane subset [${selectedList}] (missing [${missingList}]) because fast-forwarding repoRoot without advancing freezeCommit wedges later lane promotions; omit laneIds to promote all lanes or use promoteToRepoRoot: false for dry-run.`,
        );
      }

      const unverified = effectiveLanes.filter(
        (l) =>
          l.status !== "verified" ||
          l.lastVerify?.ok !== true ||
          l.lastVerify?.ranCommand !== true ||
          !l.lastVerify?.verifiedFreezeCommit ||
          l.lastVerify.verifiedFreezeCommit !== m.freezeCommit ||
          !l.lastVerify?.verifiedHeadSha ||
          !l.lastVerify?.verifiedTreeSha256 ||
          !l.lastVerify?.verifiedStateSha256,
      );
      if (unverified.length > 0) {
        throw new Error(
          `UNVERIFIED_LANES: cannot integrate unverified lane(s): ${unverified.map((l) => `${l.id}(${l.status})`).join(", ")}`,
        );
      }

      // 1a. Fail-closed verification snapshot audit across ALL lanes BEFORE committing or merging any lane.
      //     Blocks post-verify dirty edits, new commits, branch ref moves, and cloud ingestions.
      const laneAuditPlans = [];
      for (const lane of effectiveLanes) {
        const lv = lane.lastVerify;
        const hasWorktree = Boolean(lane.worktreePath && existsSync(lane.worktreePath));
        if (hasWorktree) {
          const auditOpts = {
            ownedRegions: lane.ownedRegions || [],
            ignoreUntrackedGlobs: [...(lane.ignoreUntrackedGlobs || []), ...extraIgnore],
            readOnlyMounts: lane.readOnlyMounts || [],
          };
          const currentAudit = computeLaneVerificationSnapshot(m, lane, lane.worktreePath, auditOpts);
          if (currentAudit.tamperedContracts.length > 0) {
            throw new Error(
              `CONTRACT_TAMPERED: lane "${lane.id}" modified contract(s) after verification: ${currentAudit.tamperedContracts.map((t) => t.path).join(", ")}`,
            );
          }
          if (currentAudit.outOfScopeFiles.length > 0) {
            throw new Error(
              `SCOPE_VIOLATION: lane "${lane.id}" touched out-of-scope file(s) after verification: ${currentAudit.outOfScopeFiles.join(", ")}`,
            );
          }

          const matchesVerifiedDirect =
            currentAudit.headSha === lv.verifiedHeadSha &&
            currentAudit.stateSha256 === lv.verifiedStateSha256 &&
            currentAudit.treeSha256 === lv.verifiedTreeSha256;
          const matchesVerifiedAutoCommit =
            Boolean(lv.verifiedCommitSha && lv.verifiedCommitStateSha256) &&
            !currentAudit.hasUncommittedChanges &&
            currentAudit.headSha === lv.verifiedCommitSha &&
            currentAudit.stateSha256 === lv.verifiedCommitStateSha256 &&
            currentAudit.treeSha256 === lv.verifiedTreeSha256;

          if (!matchesVerifiedDirect && !matchesVerifiedAutoCommit) {
            throw new Error(
              `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" worktree or git state changed after verification; re-run auditAndVerifyLane before integrating.`,
            );
          }
          laneAuditPlans.push({
            lane,
            hasWorktree: true,
            auditOpts,
            currentAudit,
            needsCommit: matchesVerifiedDirect && currentAudit.hasUncommittedChanges,
          });
        } else {
          if (lv.hasUncommittedChanges && !lv.verifiedCommitSha) {
            throw new Error(
              `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" was verified with uncommitted edits but worktree is missing; re-run auditAndVerifyLane.`,
            );
          }
          const expectedCommitSha = lv.verifiedCommitSha || lv.verifiedHeadSha;
          const ref = lane.branchName || `overdrive/${m.slug}/${lane.id}`;
          const refCheck = runGit(m.repoRoot, ["rev-parse", "--verify", ref], { allowFail: true });
          if (refCheck.status !== 0) {
            throw new Error(`MISSING_LANE_REF: branch/ref "${ref}" for lane "${lane.id}" not found.`);
          }
          const refSha = refCheck.stdout.trim();
          if (refSha !== expectedCommitSha) {
            throw new Error(
              `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" branch ref "${ref}" (${refSha.slice(0, 8)}) diverged from verified commit (${expectedCommitSha.slice(0, 8)}).`,
            );
          }
          const committedTreeSha = computeCommittedLaneTreeSha256(m, m.repoRoot, refSha);
          if (committedTreeSha !== lv.verifiedTreeSha256) {
            throw new Error(
              `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" committed tree no longer matches verified snapshot.`,
            );
          }
          laneAuditPlans.push({
            lane,
            hasWorktree: false,
            ref,
            expectedCommitSha: refSha,
          });
        }
      }

      // 1b. Commit ONLY already-verified dirty owned changes and re-confirm identical tree digest + pinned ref.
      const laneRefs = new Map();
      for (const plan of laneAuditPlans) {
        const { lane } = plan;
        const lv = lane.lastVerify;
        if (plan.hasWorktree) {
          let expectedCommitSha = plan.currentAudit.headSha;
          if (plan.needsCommit) {
            commitCleanOwnedWorktreeEdits(lane, m, extraIgnore);
            const postCommitAudit = computeLaneVerificationSnapshot(m, lane, lane.worktreePath, plan.auditOpts);
            if (
              postCommitAudit.tamperedContracts.length > 0 ||
              postCommitAudit.outOfScopeFiles.length > 0 ||
              postCommitAudit.hasUncommittedChanges ||
              postCommitAudit.treeSha256 !== lv.verifiedTreeSha256
            ) {
              throw new Error(
                `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" tree changed while committing verified edits; re-run auditAndVerifyLane.`,
              );
            }
            expectedCommitSha = postCommitAudit.headSha;
            store.recordLaneVerifiedCommit(m.id, lane.id, {
              verifiedCommitSha: postCommitAudit.headSha,
              verifiedCommitStateSha256: postCommitAudit.stateSha256,
            });
          }
          const ref =
            lane.branchName ||
            gitText(lane.worktreePath, ["rev-parse", "HEAD"]).trim() ||
            `overdrive/${m.slug}/${lane.id}`;
          const refCheck = runGit(m.repoRoot, ["rev-parse", "--verify", ref], { allowFail: true });
          if (refCheck.status !== 0) {
            throw new Error(`MISSING_LANE_REF: branch/ref "${ref}" for lane "${lane.id}" not found.`);
          }
          const refSha = refCheck.stdout.trim();
          if (refSha !== expectedCommitSha) {
            throw new Error(
              `UNVERIFIED_LANE_MUTATED: lane "${lane.id}" branch ref "${ref}" (${refSha.slice(0, 8)}) diverged from verified commit (${expectedCommitSha.slice(0, 8)}).`,
            );
          }
          laneRefs.set(lane.id, { ref, sha: expectedCommitSha });
        } else {
          laneRefs.set(lane.id, { ref: plan.ref, sha: plan.expectedCommitSha });
        }
      }

      // 2. Collect every lane's verified branch diff against freezeCommit & check file ownership / collisions.
      const fileToLanes = new Map();
      const allTouchedByLanes = new Set();
      const contractSet = new Set((m.contracts || []).map((c) => c.path));

      for (const lane of effectiveLanes) {
        const { sha } = laneRefs.get(lane.id);

        const nsBuf = spawnSync(
          "git",
          ["-C", m.repoRoot, "diff", "--name-status", "-z", "-M", m.freezeCommit, sha],
          { shell: false, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        );
        if (nsBuf.status !== 0) {
          throw new Error(`git diff failed for lane "${lane.id}": ${String(nsBuf.stderr || "")}`);
        }
        const entries = parseNameStatusZ(nsBuf.stdout);
        const regionPaths = new Set((lane.ownedRegions || []).map((r) => r.path));
        for (const e of entries) {
          for (const p of [e.path, e.oldPath].filter(Boolean)) {
            if (contractSet.has(p)) {
              throw new Error(`CONTRACT_TAMPERED: lane "${lane.id}" modified frozen contract "${p}"`);
            }
            const inGlobs = fileMatchesAnyGlob(p, lane.ownedGlobs || []);
            const inRegion = regionPaths.has(p) && e.status !== "deleted" && e.status !== "renamed" && !e.oldPath;
            if (!inGlobs && !inRegion) {
              throw new Error(`SCOPE_VIOLATION: lane "${lane.id}" touched out-of-scope path "${p}"`);
            }
          }
          allTouchedByLanes.add(e.path);
          if (e.oldPath) allTouchedByLanes.add(e.oldPath);
          if (!fileToLanes.has(e.path)) fileToLanes.set(e.path, []);
          fileToLanes.get(e.path).push(lane);
        }
      }

      // 3. Check repoRoot has no dirty tracked or untracked files overlapping lane changes if effectivePromoteToRepoRoot.
      if (effectivePromoteToRepoRoot) {
        const repoDirty = parsePorcelainZ(gitText(m.repoRoot, ["status", "--porcelain", "-uall", "-z"]));
        const overlapping = repoDirty.filter((d) => {
          const hit = allTouchedByLanes.has(d.path) || (d.oldPath && allTouchedByLanes.has(d.oldPath));
          if (!hit) return false;
          return !d.untracked || allTouchedByLanes.has(d.path);
        });
        if (overlapping.length > 0) {
          throw new Error(
            `DIRTY_REPO_OVERLAP: repoRoot has uncommitted changes overlapping lane edits: ${overlapping.map((o) => o.path).join(", ")}`,
          );
        }
      }

      // 4. Validate base seams across all lanes with ownedRegions.
      if (effectiveLanes.some((l) => (l.ownedRegions || []).length > 0)) {
        const seamCheck = validateBaseSeams((p) => gitShowText(m.repoRoot, m.freezeCommit, p), effectiveLanes);
        if (!seamCheck.ok) {
          throw new Error(seamCheck.error);
        }
      }

      // 5. Verify every file touched by multiple lanes is covered by disjoint ownedRegions and compute deterministic seam merge.
      const seamMergedFiles = new Map();
      for (const [filePath, touchingLanes] of fileToLanes.entries()) {
        const anyRegion = touchingLanes.some((l) => (l.ownedRegions || []).some((r) => r.path === filePath));
        if (touchingLanes.length < 2 && !anyRegion) continue;

        const baseText = gitShowText(m.repoRoot, m.freezeCommit, filePath);
        if (baseText === null) {
          throw new Error(`ANCHOR_MISSING: base file "${filePath}" missing at freezeCommit ${m.freezeCommit}`);
        }

        if (touchingLanes.length >= 2) {
          for (const tl of touchingLanes) {
            const regs = (tl.ownedRegions || []).filter((r) => r.path === filePath);
            if (regs.length === 0) {
              throw new Error(
                `SEAM_CONFLICT: multiple lanes (${touchingLanes.map((x) => x.id).join(", ")}) modified "${filePath}" without disjoint ownedRegions`,
              );
            }
          }
        }

        const laneVersions = [];
        for (const tl of touchingLanes) {
          const regs = (tl.ownedRegions || []).filter((r) => r.path === filePath);
          if (regs.length === 0) continue; // Single-lane glob-owned file without regions
          const sha = laneRefs.get(tl.id).sha;
          const text = gitShowText(m.repoRoot, sha, filePath);
          if (text === null) {
            throw new Error(`REGION_OUTSIDE_EDIT: lane "${tl.id}" deleted "${filePath}"`);
          }
          const cCheck = verifyLaneRegionContainment(baseText, text, regs);
          if (!cCheck.ok) {
            throw new Error(`SCOPE_VIOLATION: lane "${tl.id}" failed region containment on "${filePath}": ${cCheck.error}`);
          }
          laneVersions.push({ laneId: tl.id, regions: regs, text });
        }

        if (laneVersions.length >= 2) {
          const merged = mergeRegions({ baseText, laneVersions, filePath });
          seamMergedFiles.set(filePath, merged.text);
        }
      }

      // 6. Provision ephemeral -integrate worktree from freezeCommit.
      mkdirSync(baseWtDir, { recursive: true });
      if (existsSync(integrateWt)) {
        unmountAllJunctions(integrateWt);
        runGit(m.repoRoot, ["worktree", "remove", "--force", integrateWt], { allowFail: true });
        if (existsSync(integrateWt)) rmSync(integrateWt, { recursive: true, force: true });
        runGit(m.repoRoot, ["worktree", "prune"], { allowFail: true });
      }
      runGit(m.repoRoot, ["-c", "core.autocrlf=false", "worktree", "add", "--detach", integrateWt, m.freezeCommit]);
      createdWorktree = true;

      // 7. Merge each verified lane branch cleanly (--no-ff), using deterministic seam.mergeRegions on shared region conflicts.
      for (const lane of effectiveLanes) {
        const { ref, sha } = laneRefs.get(lane.id);
        const ahead = Number(gitText(m.repoRoot, ["rev-list", "--count", `${m.freezeCommit}..${sha}`]).trim() || "0");
        if (ahead === 0) {
          mergedLanes.push(lane.id);
          continue;
        }

        const mergeRes = runGit(
          integrateWt,
          ["-c", "core.autocrlf=false", "-c", "user.name=Overdrive", "-c", "user.email=overdrive@local", "merge", "--no-ff", "--no-edit", sha],
          { allowFail: true },
        );

        if (mergeRes.status !== 0) {
          const conflictedRaw = gitText(integrateWt, ["diff", "--name-only", "--diff-filter=U"]);
          const conflicted = conflictedRaw
            .split(/\r?\n/)
            .map((s) => s.trim().replaceAll("\\", "/"))
            .filter(Boolean);

          const canResolveViaSeam =
            conflicted.length > 0 && conflicted.every((cf) => seamMergedFiles.has(cf));
          if (!canResolveViaSeam) {
            runGit(integrateWt, ["merge", "--abort"], { allowFail: true });
            throw new Error(
              `MERGE_CONFLICT: failed merging lane "${lane.id}" (${ref}): ${(conflicted.join(", ") || mergeRes.stderr || mergeRes.stdout).trim()}`,
            );
          }

          for (const cf of conflicted) {
            writeFileSync(path.join(integrateWt, cf), seamMergedFiles.get(cf), "utf8");
            runGit(integrateWt, ["-c", "core.autocrlf=false", "add", "--", cf]);
          }
          runGit(integrateWt, [
            "-c",
            "core.autocrlf=false",
            "-c",
            "user.name=Overdrive",
            "-c",
            "user.email=overdrive@local",
            "commit",
            "--no-edit",
          ]);
          seamMergeApplied = true;
        }

        mergedLanes.push(lane.id);
      }

      // Ensure final shared region files match deterministic seam.mergeRegions byte-for-byte.
      for (const [filePath, expectedText] of seamMergedFiles.entries()) {
        seamMergeApplied = true;
        const full = path.join(integrateWt, filePath);
        const currentText = existsSync(full) ? readFileSync(full, "utf8") : "";
        if (currentText !== expectedText) {
          writeFileSync(full, expectedText, "utf8");
          runGit(integrateWt, ["-c", "core.autocrlf=false", "add", "--", filePath]);
          const staged = runGit(integrateWt, ["diff", "--cached", "--quiet"], { allowFail: true });
          if (staged.status !== 0) {
            runGit(integrateWt, [
              "-c",
              "core.autocrlf=false",
              "-c",
              "user.name=Overdrive",
              "-c",
              "user.email=overdrive@local",
              "commit",
              "-m",
              `chore(overdrive): apply deterministic seam merge for ${filePath}`,
            ]);
          }
        }
      }

      // 8. Verify frozen contract SHA-256 hashes inside -integrate and pin integratedCommit before gates/holdouts run.
      const contractAudit = auditContracts(m, integrateWt);
      const tampered = contractAudit.filter((c) => !c.intact);
      if (tampered.length > 0) {
        throw new Error(`CONTRACT_TAMPERED in -integrate: ${tampered.map((t) => t.path).join(", ")}`);
      }
      integratedCommit = gitText(integrateWt, ["rev-parse", "HEAD"]).trim();

      // Mount read-only junctions if any lanes declare them, so gates/holdouts inside -integrate see them too.
      for (const lane of effectiveLanes) {
        if (Array.isArray(lane.readOnlyMounts) && lane.readOnlyMounts.length > 0) {
          mountReadOnlyJunctions(integrateWt, lane.readOnlyMounts);
        }
      }

      const holdoutMap = runHoldouts ? (loadPrivateHoldout(m.id, null) || {}) : {};
      const allGates = Array.isArray(m.gates) ? m.gates : [];
      let gatesToRun = allGates;
      if (gateId) {
        gatesToRun = allGates.filter((g) => g.id === gateId);
        if (gatesToRun.length === 0) {
          throw new Error(`UNKNOWN_GATE: gate "${gateId}" not found in mission "${m.id}".`);
        }
      }

      // 9. Run gates inside -integrate.
      if (runGates && gatesToRun.length > 0) {
        for (const gate of gatesToRun) {
          const gateScratch = laneScratchEnv(m.slug || m.id, `integrate-gate-${gate.id}`);
          const execRes = await runWithCompute(gate.cmd, {
            cwd: integrateWt,
            offload: gate.offload || "auto",
            timeoutMs,
            env: gateScratch,
            runner: computeRunner,
            lockDir,
            aipcScript,
            devinBridge,
          });

          const gateHoldout = runHoldouts ? (holdoutMap[`gate:${gate.id}`] || holdoutMap[gate.id] || null) : null;
          const gateRatchetSpec = gate.ratchet || gateHoldout
            ? { ...(gate.ratchet || {}), ...(gateHoldout || {}) }
            : null;

          let gateRatchet = null;
          let gateOk = execRes.exitCode === 0;
          if (gateRatchetSpec) {
            gateRatchet = await executeAndEvaluateRatchetWithHoldout({
              spec: gateRatchetSpec,
              label: `gate "${gate.id}"`,
              scratchKey: `integrate-gate-${gate.id}`,
              runHoldouts,
              offload: gate.offload || "auto",
              integrateWt,
              mission: m,
              timeoutMs,
              computeRunner,
              lockDir,
              aipcScript,
              devinBridge,
              primaryStdout: execRes.stdout,
              primaryExitCode: execRes.exitCode,
            });
            ratchetChecks.push(gateRatchet);
            if (!gateRatchet.ok) gateOk = false;
          }

          const mergedSetNow = new Set(mergedLanes);
          const isPartialLaneRun = !allMissionLaneIds.every((id) => mergedSetNow.has(id));
          const gateResultPayload = {
            exitCode: execRes.exitCode,
            durationMs: execRes.durationMs,
            machine: execRes.machine,
            stdoutTail: execRes.stdoutTail,
            stderrTail: execRes.stderrTail,
            ok: gateOk,
            cmd: gate.cmd,
            verifiedCommit: integratedCommit,
            commitSha: integratedCommit,
            dryRun: !effectivePromoteToRepoRoot,
            partial: isPartialLaneRun,
            ...(gateRatchet ? { ratchet: gateRatchet } : {}),
          };
          store.recordGateResult(m.id, gate.id, {
            status: gateOk ? "passed" : "failed",
            result: gateResultPayload,
          });
          if (gateOk) {
            passedGateIdsForCommit.add(gate.id);
          }

          if (!gateOk && gate.required !== false) {
            gatesPassed = false;
            throw new Error(
              gateRatchet?.violation || `GATE_FAILED: required gate "${gate.id}" failed (exit ${execRes.exitCode})`,
            );
          }
        }
      }

      // 10. Run coordinator-private lane/mission holdouts & ratchets inside -integrate.
      const consumedHoldoutKeys = new Set();
      for (const gate of m.gates || []) {
        consumedHoldoutKeys.add(`gate:${gate.id}`);
        consumedHoldoutKeys.add(gate.id);
      }

      for (const lane of effectiveLanes) {
        const laneHoldout = runHoldouts ? (holdoutMap[`lane:${lane.id}`] || holdoutMap[lane.id] || null) : null;
        if (holdoutMap[`lane:${lane.id}`]) consumedHoldoutKeys.add(`lane:${lane.id}`);
        if (holdoutMap[lane.id]) consumedHoldoutKeys.add(lane.id);

        const combinedSpec =
          lane.ratchet || laneHoldout
            ? { ...(lane.ratchet || {}), ...(laneHoldout || {}) }
            : null;
        if (!combinedSpec) continue;

        const evalRes = await executeAndEvaluateRatchetWithHoldout({
          spec: combinedSpec,
          label: `lane "${lane.id}"`,
          scratchKey: `integrate-holdout-${lane.id}`,
          runHoldouts,
          offload: lane.offload || "auto",
          integrateWt,
          mission: m,
          timeoutMs,
          computeRunner,
          lockDir,
          aipcScript,
          devinBridge,
          primaryMetrics: lane.lastVerify?.ratchet?.metrics || null,
          runPrimaryFn: async () => {
            const lScratch = laneScratchEnv(m.slug || m.id, `integrate-lane-${lane.id}`);
            return runWithCompute(lane.verifyCmd, {
              cwd: integrateWt,
              offload: lane.offload || "auto",
              timeoutMs,
              env: lScratch,
              runner: computeRunner,
              lockDir,
              aipcScript,
              devinBridge,
            });
          },
        });

        ratchetChecks.push(evalRes);
        if (!evalRes.ok) {
          throw new Error(evalRes.violation || `RATCHET_FAILED: lane "${lane.id}" failed ratchet/holdout`);
        }
      }

      if (runHoldouts) {
        for (const [k, spec] of Object.entries(holdoutMap)) {
          if (consumedHoldoutKeys.has(k)) continue;
          if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
            const badRes = makeHoldoutFailureResult({}, `HOLDOUT_SPEC_INVALID: holdout "${k}" must be a plain object.`, 1);
            ratchetChecks.push(badRes);
            throw new Error(badRes.violation);
          }
          const evalRes = await executeAndEvaluateRatchetWithHoldout({
            spec,
            label: `holdout "${k}"`,
            scratchKey: `integrate-holdout-${k}`,
            runHoldouts: true,
            offload: spec.offload || "auto",
            integrateWt,
            mission: m,
            timeoutMs,
            computeRunner,
            lockDir,
            aipcScript,
            devinBridge,
            primaryExitCode: 0,
            useHoldoutAsPrimaryMetrics: true,
          });
          ratchetChecks.push(evalRes);
          if (!evalRes.ok) {
            throw new Error(evalRes.violation || `HOLDOUT_FAILED: "${k}" failed`);
          }
        }
      }

      ratchetResult = combineRatchetResults(ratchetChecks);
      if (ratchetResult) {
        const vr = validateRatchetResult(ratchetResult);
        if (!vr.ok) {
          throw new Error(`CONTRACT_INVALID: ${vr.errors.join("; ")}`);
        }
      }

      // 11. Promote to repoRoot ONLY if 100% passed AND effectivePromoteToRepoRoot.
      // Never trust stale SQLite gate records from older commits or pre-merge runs,
      // and never fast-forward repoRoot for a partial lane subset.
      if (effectivePromoteToRepoRoot) {
        if (isPartialLaneSubset) {
          throw new Error(
            "PARTIAL_PROMOTION_BLOCKED: refusing to fast-forward repoRoot for a partial lane subset.",
          );
        }
        const currentMissionState = store.getMission(m.id);
        const gatesToVerify = currentMissionState?.gates || allMissionGates;
        const unverifiedRequiredGates = gatesToVerify.filter((g) => {
          if (g.required === false) return false;
          if (passedGateIdsForCommit.has(g.id)) return false;
          return !(g.status === "passed" && g.lastRun?.ok === true && g.lastRun?.verifiedCommit === integratedCommit);
        });
        if (unverifiedRequiredGates.length > 0) {
          gatesPassed = false;
          throw new Error(
            `UNVERIFIED_GATES: cannot promoteToRepoRoot because required gate(s) [${unverifiedRequiredGates.map((g) => g.id).join(", ")}] were not verified against integratedCommit ${integratedCommit.slice(0, 12)}.`,
          );
        }
        if (!runHoldouts && Object.keys(loadPrivateHoldout(m.id, null) || {}).length > 0) {
          throw new Error(
            "UNVERIFIED_HOLDOUTS: cannot promoteToRepoRoot with runHoldouts=false when private holdouts are configured.",
          );
        }
        const curHead = gitText(m.repoRoot, ["rev-parse", "HEAD"]).trim();
        if (curHead !== preIntegrateHead) {
          throw new Error(`REPO_HEAD_MOVED: repoRoot HEAD moved from ${preIntegrateHead} to ${curHead} during integration.`);
        }
        const ff = runGit(m.repoRoot, ["-c", "core.autocrlf=false", "merge", "--ff-only", integratedCommit], { allowFail: true });
        if (ff.status !== 0) {
          throw new Error(`FF_ONLY_FAILED: ${(ff.stderr || ff.stdout || "").trim()}`);
        }
        fastForwarded = true;
      }
    } catch (err) {
      failureError = err?.message || String(err);
      if (!ratchetResult && ratchetChecks.length > 0) {
        ratchetResult = combineRatchetResults(ratchetChecks);
      }
    } finally {
      if (createdWorktree) {
        const cleanupErrors = [];
        let unmounted = [];
        try {
          if (typeof cleanupIntegrateWorktree === "function") {
            const customRes = await cleanupIntegrateWorktree({ repoRoot: m.repoRoot, integrateWt });
            if (Array.isArray(customRes?.junctionsUnmounted)) unmounted = customRes.junctionsUnmounted;
            if (Array.isArray(customRes?.errors)) cleanupErrors.push(...customRes.errors);
          } else if (existsSync(integrateWt)) {
            try {
              unmounted = unmountAllJunctions(integrateWt);
            } catch (err) {
              cleanupErrors.push(`unmountAllJunctions: ${err?.message || err}`);
            }
            try {
              const rmWt = runGit(m.repoRoot, ["worktree", "remove", "--force", integrateWt], { allowFail: true });
              if (rmWt.status !== 0 && existsSync(integrateWt)) {
                try {
                  rmSync(integrateWt, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
                } catch (rmErr) {
                  cleanupErrors.push(`rmSync: ${rmErr?.message || rmErr}`);
                }
              }
            } catch (wtErr) {
              cleanupErrors.push(`worktree remove: ${wtErr?.message || wtErr}`);
            }
            try {
              runGit(m.repoRoot, ["worktree", "prune"], { allowFail: true });
            } catch (pruneErr) {
              cleanupErrors.push(`worktree prune: ${pruneErr?.message || pruneErr}`);
            }
          }
        } catch (teardownErr) {
          // Never allow teardown errors to mask primary integration failureError.
          cleanupErrors.push(`teardown: ${teardownErr?.message || teardownErr}`);
        }
        let stillExists = false;
        try {
          stillExists = existsSync(integrateWt);
        } catch {
          stillExists = true;
        }
        cleanupInfo = {
          removed: !stillExists,
          worktreePath: integrateWt,
          junctionsUnmounted: unmounted,
          ...(cleanupErrors.length > 0 ? { errors: cleanupErrors, error: cleanupErrors.join("; ") } : { errors: [] }),
        };
      }
    }

    const ok = failureError === null;
    const mergedLaneSet = new Set(mergedLanes);
    const mergedAllMissionLanes =
      allMissionLaneIds.length > 0 && allMissionLaneIds.every((id) => mergedLaneSet.has(id));
    const currentGatesAfter = store.getMission(m.id)?.gates || allMissionGates;
    const allRequiredGatesVerifiedForCommit = currentGatesAfter.every((g) => {
      if (g.required === false) return true;
      if (passedGateIdsForCommit.has(g.id)) return true;
      return Boolean(
        integratedCommit &&
          g.status === "passed" &&
          g.lastRun?.ok === true &&
          g.lastRun?.verifiedCommit === integratedCommit,
      );
    });
    const hasConfiguredPrivateHoldouts = Object.keys(loadPrivateHoldout(m.id, null) || {}).length > 0;
    const holdoutsVerified = runHoldouts || !hasConfiguredPrivateHoldouts;
    const canCompleteMission = Boolean(
      ok &&
        effectivePromoteToRepoRoot &&
        fastForwarded &&
        mergedAllMissionLanes &&
        allRequiredGatesVerifiedForCommit &&
        holdoutsVerified,
    );

    let laneWorktreesCleaned = null;
    let laneWorktreesCleanupSkippedReason = null;
    if (ok) {
      store.recordEvent(m.id, "coordinator", "integration_verified", {
        preIntegrateHead,
        integratedCommit,
        fastForwarded,
        mergedLanes,
        partial: !mergedAllMissionLanes,
        dryRun: !effectivePromoteToRepoRoot,
        seamMergeApplied,
        gatesPassed,
        ratchetOk: ratchetResult ? ratchetResult.ok : null,
      });
      if (canCompleteMission) {
        store.setMissionState(m.id, "completed", { integratedCommit, fastForwarded });
      }
      if (shouldCleanupLanes) {
        if (canCompleteMission) {
          laneWorktreesCleaned = cleanupWorktrees(store, m.id);
        } else {
          laneWorktreesCleanupSkippedReason = !effectivePromoteToRepoRoot || !fastForwarded
            ? "dry_run_not_promoted"
            : !mergedAllMissionLanes
              ? "partial_lane_integration"
              : "mission_not_complete";
        }
      }
    } else {
      store.recordEvent(m.id, "coordinator", "integration_failed", {
        preIntegrateHead,
        integratedCommit: null,
        fastForwarded: false,
        mergedLanes,
        seamMergeApplied,
        gatesPassed,
        error: failureError,
        ...(cleanupInfo.error ? { cleanupError: cleanupInfo.error } : {}),
      });
    }

    return {
      ok,
      missionId: m.id,
      integrateWorktree: integrateWt,
      preIntegrateHead,
      integratedCommit: ok ? integratedCommit : null,
      fastForwarded,
      mergedLanes,
      partial: !mergedAllMissionLanes,
      dryRun: !effectivePromoteToRepoRoot,
      missionCompleted: canCompleteMission,
      seamMergeApplied,
      gatesPassed,
      ratchetResult,
      cleanup: cleanupInfo,
      ...(laneWorktreesCleaned ? { laneWorktreesCleaned } : {}),
      ...(laneWorktreesCleanupSkippedReason ? { laneWorktreesCleanupSkippedReason } : {}),
      ...(failureError ? { error: failureError, violation: failureError } : {}),
    };
  });
}

