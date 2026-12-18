import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runRsiBenchmark } from "../checks/rsi-benchmark.mjs";
import { mineIntentionDigest, redactPrivateSignals } from "./intentions.mjs";
import { assertModelPolicy, detectFleet } from "./routing.mjs";
import { SCHEMA_VERSION, validateIntentionDigest, validateRsiCandidate } from "./ui-contracts.mjs";
import {
  defaultConnectAnythingBin,
  defaultExternalRepoHints,
  defaultPrivateDir,
  defaultScratchBase,
  defaultWorktreeRoot,
} from "./paths.mjs";
import { unmountAllJunctions, worktreeRootBase } from "./worktree.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PROTECTED_HARNESS_PATHS = Object.freeze([
  "checks/rsi-benchmark.mjs",
  "checks/ui-security.mjs",
  "ui/contracts.js",
  "src/partition.mjs",
  "test/contract-smoke.test.mjs",
]);
const PROTECTED_HARNESS_SET = new Set(PROTECTED_HARNESS_PATHS.map((p) => p.toLowerCase()));
const REQUIRED_TRIAL_HARNESS_FILES = Object.freeze([
  "checks/rsi-benchmark.mjs",
  "src/partition.mjs",
  "ui/contracts.js",
]);
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const AUDIT_DIGEST_RE = /^[0-9a-f]{32,128}$/i;
const DEFAULT_AUDIT_CHALLENGE_TTL_MS = 30 * 60 * 1000;
const MAX_AUDIT_DIFF_PROMPT_BYTES = 24_000;
let ephemeralAuditSecret = null;

const EXTERNAL_REPO_HINT_RE = /\b(?:canonical_rules\.md|agents\.md)\b/i;

function hasExternalRepoHint(text) {
  const value = String(text || "");
  if (EXTERNAL_REPO_HINT_RE.test(value)) return true;
  const hints = defaultExternalRepoHints();
  const lower = value.toLowerCase();
  return hints.some((hint) => lower.includes(String(hint).toLowerCase()));
}

export const RSI_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS rsi_candidates (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    target_repo TEXT NOT NULL,
    tier TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'proposed',
    baseline_score REAL,
    candidate_score REAL,
    regressions INTEGER NOT NULL DEFAULT 0,
    touches_harness INTEGER NOT NULL DEFAULT 0,
    human_approved INTEGER NOT NULL DEFAULT 0,
    branch_name TEXT,
    pre_promote_commit TEXT,
    proposer_json TEXT,
    audit_json TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rsi_runs (
    id TEXT PRIMARY KEY,
    candidate_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    baseline_score REAL,
    candidate_score REAL,
    regressions INTEGER NOT NULL DEFAULT 0,
    touches_harness INTEGER NOT NULL DEFAULT 0,
    metrics_json TEXT NOT NULL DEFAULT '{}',
    audit_json TEXT,
    commit_sha TEXT,
    note TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rsi_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_rsi_runs_candidate ON rsi_runs(candidate_id, created_at DESC);
`;

function iso() {
  return new Date().toISOString();
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function normalizeRelPath(p) {
  const raw = String(p || "").trim().replaceAll("\\", "/");
  if (!raw) return "";
  let norm = path.posix.normalize(raw);
  while (norm.startsWith("./")) norm = norm.slice(2);
  if (norm === ".") return "";
  if (norm.endsWith("/") && norm.length > 1) norm = norm.slice(0, -1);
  return norm;
}

function isUnsafeOrProtectedPath(rawPath) {
  const norm = normalizeRelPath(rawPath);
  if (!norm) return false;
  if (norm === ".." || norm.startsWith("../") || norm.startsWith("/") || /^[a-z]:/i.test(norm)) {
    return true;
  }
  return PROTECTED_HARNESS_SET.has(norm.toLowerCase());
}

export function touchesProtectedHarness(files = []) {
  return (Array.isArray(files) ? files : []).some((f) => isUnsafeOrProtectedPath(f));
}

function sha256Hex(textOrBuf) {
  return createHash("sha256").update(textOrBuf).digest("hex");
}

function timingSafeHexEqual(a, b) {
  const x = Buffer.from(String(a || "").toLowerCase(), "utf8");
  const y = Buffer.from(String(b || "").toLowerCase(), "utf8");
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

function loadOrCreateAuditSecret() {
  try {
    const privDir = defaultPrivateDir();
    mkdirSync(privDir, { recursive: true });
    const secretPath = path.join(privDir, "rsi-audit-secret.key");
    if (!existsSync(secretPath)) {
      writeFileSync(secretPath, randomBytes(32).toString("base64url"), { mode: 0o600 });
    }
    const secret = readFileSync(secretPath, "utf8").trim();
    if (secret.length >= 32) return secret;
  } catch {
    // Fall back to process-local ephemeral secret if private dir is unwritable.
  }
  if (!ephemeralAuditSecret) {
    ephemeralAuditSecret = randomBytes(32).toString("base64url");
  }
  return ephemeralAuditSecret;
}

function auditChallengeKvKey(candidateId) {
  return `audit_challenge:${candidateId}`;
}

function signAuditChallengeToken(secret, { candidateId, commitSha, diffSha256, proposerFamily, challengeId, nonce, expiresAt }) {
  const payload = JSON.stringify([
    String(candidateId),
    String(commitSha || "").toLowerCase(),
    String(diffSha256 || "").toLowerCase(),
    String(proposerFamily || "").toLowerCase(),
    String(challengeId),
    String(nonce),
    String(expiresAt),
  ]);
  const mac = createHmac("sha256", secret).update(payload).digest("hex");
  return `v1.${challengeId}.${nonce}.${mac}`;
}

function issueAuditChallenge(store, { candidateId, commitSha, diffSha256, proposerFamily, ttlMs = DEFAULT_AUDIT_CHALLENGE_TTL_MS }) {
  const secret = loadOrCreateAuditSecret();
  const challengeId = randomUUID();
  const nonce = randomBytes(16).toString("hex");
  const issuedAt = iso();
  const expiresAt = new Date(Date.now() + Math.max(1000, Number(ttlMs) || DEFAULT_AUDIT_CHALLENGE_TTL_MS)).toISOString();
  const normCommit = String(commitSha || "").trim().toLowerCase();
  const normDiff = String(diffSha256 || "").trim().toLowerCase();
  const normFamily = String(proposerFamily || "").trim().toLowerCase();
  const token = signAuditChallengeToken(secret, {
    candidateId,
    commitSha: normCommit,
    diffSha256: normDiff,
    proposerFamily: normFamily,
    challengeId,
    nonce,
    expiresAt,
  });
  const storedRecord = {
    challengeId,
    nonce,
    tokenDigest: sha256Hex(token),
    commitSha: normCommit,
    diffSha256: normDiff,
    proposerFamily: normFamily,
    issuedAt,
    expiresAt,
    consumed: false,
  };
  store.setRsiKv(auditChallengeKvKey(candidateId), storedRecord);
  return {
    challengeId,
    token,
    nonce,
    commitSha: normCommit,
    diffSha256: normDiff,
    proposerFamily: normFamily,
    issuedAt,
    expiresAt,
  };
}

function verifyAuditChallenge(store, { candidateId, challengeToken, commitSha, diffSha256, proposerFamily }) {
  if (typeof challengeToken !== "string" || !challengeToken.trim()) {
    throw httpError(400, "Audit receipt requires a valid coordinator-issued challengeToken.");
  }
  const record = store.getRsiKv(auditChallengeKvKey(candidateId));
  if (!record || typeof record !== "object") {
    throw httpError(400, `No active audit challenge exists for candidate "${candidateId}".`);
  }
  if (record.consumed === true) {
    throw httpError(400, `Audit challenge "${record.challengeId}" has already been consumed and cannot be replayed.`);
  }
  const expMs = Date.parse(record.expiresAt || "");
  if (!Number.isFinite(expMs) || Date.now() > expMs) {
    throw httpError(400, `Audit challenge "${record.challengeId}" has expired; rerun verification cycle.`);
  }
  const suppliedToken = challengeToken.trim();
  const suppliedDigest = sha256Hex(suppliedToken);
  if (!timingSafeHexEqual(suppliedDigest, record.tokenDigest)) {
    throw httpError(400, "Invalid audit challengeToken (digest mismatch).");
  }
  const secret = loadOrCreateAuditSecret();
  const expectedToken = signAuditChallengeToken(secret, {
    candidateId,
    commitSha: record.commitSha,
    diffSha256: record.diffSha256,
    proposerFamily: record.proposerFamily,
    challengeId: record.challengeId,
    nonce: record.nonce,
    expiresAt: record.expiresAt,
  });
  if (!timingSafeHexEqual(suppliedToken, expectedToken)) {
    throw httpError(400, "Invalid audit challengeToken (HMAC signature verification failed).");
  }
  const normCommit = String(commitSha || "").trim().toLowerCase();
  const normDiff = String(diffSha256 || "").trim().toLowerCase();
  const normFamily = String(proposerFamily || "").trim().toLowerCase();
  if (!HEX_SHA_RE.test(normCommit) || normCommit !== String(record.commitSha || "").toLowerCase()) {
    throw httpError(
      400,
      `Audit receipt commitSha "${commitSha || ""}" does not match challenge commitSha "${record.commitSha}".`,
    );
  }
  if (!SHA256_HEX_RE.test(normDiff) || normDiff !== String(record.diffSha256 || "").toLowerCase()) {
    throw httpError(400, "Audit receipt diffSha256 does not match the verified candidate diff.");
  }
  if (!normFamily || normFamily !== String(record.proposerFamily || "").toLowerCase()) {
    throw httpError(400, "Audit challenge proposerFamily mismatch.");
  }
  return record;
}

function clearAuditChallenge(store, candidateId) {
  const existing = store.getRsiKv(auditChallengeKvKey(candidateId));
  if (existing && existing.consumed !== true) {
    store.setRsiKv(auditChallengeKvKey(candidateId), { ...existing, consumed: true, invalidatedAt: iso() });
  }
}

function parsePorcelainZ(rawStdout) {
  const text = String(rawStdout || "");
  if (!text) return [];
  const tokens = text.split("\0");
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    let oldPath = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[i++] || null;
    }
    out.push({ status: `${x}${y}`, path: filePath, oldPath });
  }
  return out;
}

function parseDiffRawZ(rawStdout) {
  const text = String(rawStdout || "");
  if (!text) return [];
  const tokens = text.split("\0");
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i++];
    if (!header || !header.startsWith(":")) continue;
    const parts = header.slice(1).trim().split(/\s+/);
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldOid, newOid, statusCode] = parts;
    const code = statusCode[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++] || "";
      const newPath = tokens[i++] || "";
      out.push({
        oldMode,
        newMode,
        oldOid,
        newOid,
        status: statusCode,
        path: newPath,
        oldPath,
        isSymlink: oldMode === "120000" || newMode === "120000",
      });
    } else {
      const filePath = tokens[i++] || "";
      out.push({
        oldMode,
        newMode,
        oldOid,
        newOid,
        status: statusCode,
        path: filePath,
        oldPath: null,
        isSymlink: oldMode === "120000" || newMode === "120000",
      });
    }
  }
  return out;
}

function inspectGitBranchDiff(repoRoot, baseCommit, targetCommit) {
  const rawRes = spawnSync("git", ["-C", repoRoot, "diff", "--raw", "-z", "-M", `${baseCommit}..${targetCommit}`], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (rawRes.status !== 0) {
    throw httpError(
      400,
      `Failed to inspect git diff ${baseCommit.slice(0, 8)}..${targetCommit.slice(0, 8)}: ${(rawRes.stderr || rawRes.stdout || "").trim()}`,
    );
  }
  const entries = parseDiffRawZ(rawRes.stdout || "");
  const touchedPaths = [];
  const protectedViolations = [];
  for (const e of entries) {
    const candidates = [e.path, e.oldPath].filter(Boolean);
    for (const p of candidates) {
      const norm = normalizeRelPath(p);
      if (norm) touchedPaths.push(norm);
      if (isUnsafeOrProtectedPath(p)) {
        protectedViolations.push(`${norm || p} (${e.status}${e.isSymlink ? ",symlink" : ""})`);
      }
    }
    if (e.newMode === "120000" && e.path) {
      const showLink = spawnSync("git", ["-C", repoRoot, "show", `${targetCommit}:${e.path}`], {
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      });
      if (showLink.status === 0 && showLink.stdout) {
        const targetRaw = showLink.stdout.trim();
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(normalizeRelPath(e.path)), targetRaw));
        if (isUnsafeOrProtectedPath(targetRaw) || isUnsafeOrProtectedPath(resolved)) {
          protectedViolations.push(`${normalizeRelPath(e.path)} -> symlink(${targetRaw})`);
        }
      }
    }
  }

  const patchRes = spawnSync("git", ["-C", repoRoot, "diff", "--binary", "-M", `${baseCommit}..${targetCommit}`], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (patchRes.status !== 0) {
    throw httpError(400, `Failed to compute git diff digest: ${(patchRes.stderr || patchRes.stdout || "").trim()}`);
  }
  const patchText = patchRes.stdout || "";
  return {
    entries,
    touchedPaths: Array.from(new Set(touchedPaths)),
    protectedViolations: Array.from(new Set(protectedViolations)),
    patchText,
    diffSha256: sha256Hex(patchText),
    diffExcerpt: redactPrivateSignals(patchText).slice(0, MAX_AUDIT_DIFF_PROMPT_BYTES),
  };
}

function resolveGitCommitShaStrict(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) {
    throw httpError(400, `Cannot resolve git HEAD: repoRoot "${repoRoot || ""}" does not exist.`);
  }
  const r = spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", "HEAD^{commit}"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const sha = (r.stdout || "").trim();
  if (r.status !== 0 || !FULL_HEX_SHA_RE.test(sha)) {
    throw httpError(
      400,
      `Cannot resolve git HEAD commit in repoRoot "${repoRoot}": ${(r.stderr || r.stdout || "not a git repository").trim()}`,
    );
  }
  return sha;
}

function resolveGitRefCommitStrict(repoRoot, ref) {
  const r = spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const sha = (r.stdout || "").trim();
  if (r.status !== 0 || !FULL_HEX_SHA_RE.test(sha)) {
    throw httpError(400, `Ref "${ref}" does not resolve to a valid commit in "${repoRoot}".`);
  }
  return sha;
}

function resolveGitRefCommitOptional(repoRoot, ref) {
  if (!repoRoot || !ref || !existsSync(repoRoot)) return null;
  const r = spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const sha = (r.stdout || "").trim();
  return r.status === 0 && FULL_HEX_SHA_RE.test(sha) ? sha : null;
}

function resolveBranchBaseCommit(worktreeRoot, headSha, targetCommit, { repoRoot = null, baseRef = null } = {}) {
  const distinct = (sha) => (sha && FULL_HEX_SHA_RE.test(sha) && sha.toLowerCase() !== targetCommit.toLowerCase() ? sha : null);

  if (baseRef) {
    const fromWt = distinct(resolveGitRefCommitOptional(worktreeRoot, baseRef));
    if (fromWt) return fromWt;
    if (repoRoot) {
      const fromRepo = distinct(resolveGitRefCommitOptional(repoRoot, baseRef));
      if (fromRepo) return fromRepo;
    }
  }

  if (headSha.toLowerCase() !== targetCommit.toLowerCase()) {
    return headSha;
  }

  // headSha === targetCommit: resolve true base commit in order:
  // explicit baseRef (checked above) -> explicit repoRoot HEAD -> linked-worktree main repo HEAD -> merge-base
  if (repoRoot && path.resolve(repoRoot) !== path.resolve(worktreeRoot)) {
    const fromRepoHead = distinct(resolveGitRefCommitOptional(repoRoot, "HEAD"));
    if (fromRepoHead) return fromRepoHead;
  }

  const commonRes = spawnSync("git", ["-C", worktreeRoot, "rev-parse", "--git-common-dir"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const gitDirRes = spawnSync("git", ["-C", worktreeRoot, "rev-parse", "--git-dir"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (commonRes.status === 0 && gitDirRes.status === 0) {
    const commonRaw = (commonRes.stdout || "").trim();
    const gitDirRaw = (gitDirRes.stdout || "").trim();
    if (commonRaw && gitDirRaw) {
      const resolvedCommon = path.resolve(worktreeRoot, commonRaw);
      const resolvedGitDir = path.resolve(worktreeRoot, gitDirRaw);
      if (resolvedCommon !== resolvedGitDir) {
        if (path.basename(resolvedCommon).toLowerCase() === ".git") {
          const mainRoot = path.dirname(resolvedCommon);
          const fromMain = distinct(resolveGitRefCommitOptional(mainRoot, "HEAD"));
          if (fromMain) return fromMain;
        }
        const directRes = spawnSync("git", ["--git-dir", resolvedCommon, "rev-parse", "--verify", "HEAD^{commit}"], {
          shell: false,
          windowsHide: true,
          encoding: "utf8",
        });
        const directSha = (directRes.stdout || "").trim();
        const fromDirect = distinct(directRes.status === 0 ? directSha : null);
        if (fromDirect) return fromDirect;
      }
    }
  }

  for (const candRef of ["refs/heads/main", "refs/heads/master", "@{upstream}"]) {
    const mbRes = spawnSync("git", ["-C", worktreeRoot, "merge-base", candRef, targetCommit], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    const mbSha = (mbRes.stdout || "").trim();
    const fromMb = distinct(mbRes.status === 0 ? mbSha : null);
    if (fromMb) return fromMb;
  }

  return null;
}

function inspectWorktreeSymlinkTarget(worktreeRoot, relPath, protectedViolations) {
  const normRel = normalizeRelPath(relPath);
  if (!normRel) return;
  try {
    const absPath = path.resolve(worktreeRoot, normRel);
    const lst = lstatSync(absPath);
    if (!lst.isSymbolicLink()) return;
    const targetRaw = String(readlinkSync(absPath, "utf8") || "").trim();
    if (!targetRaw) return;
    const targetSlash = targetRaw.replaceAll("\\", "/");
    const resolvedRel = path.isAbsolute(targetRaw)
      ? path.relative(worktreeRoot, targetRaw).replaceAll("\\", "/")
      : path.posix.normalize(path.posix.join(path.posix.dirname(normRel), targetSlash));
    if (isUnsafeOrProtectedPath(targetSlash) || isUnsafeOrProtectedPath(resolvedRel)) {
      protectedViolations.push(`${normRel} -> symlink(${targetRaw})`);
    }
  } catch {
    // Missing or deleted worktree path; ignore ENOENT.
  }
}

export function captureCandidateGitState(worktreeRoot, targetBranch = null, { repoRoot = null, baseRef = null } = {}) {
  if (!worktreeRoot || !existsSync(path.join(worktreeRoot, ".git"))) {
    return {
      isGitRepo: false,
      freshGitVerifiedClean: false,
      commitSha: null,
      baseCommit: null,
      diffSha256: sha256Hex(""),
      diffExcerpt: "",
      gitTouched: [],
      protectedViolations: [],
      inspectedBranchDiff: false,
      inspectedWorktree: false,
    };
  }
  let headSha;
  try {
    headSha = resolveGitCommitShaStrict(worktreeRoot);
  } catch {
    return {
      isGitRepo: false,
      freshGitVerifiedClean: false,
      commitSha: null,
      baseCommit: null,
      diffSha256: sha256Hex(""),
      diffExcerpt: "",
      gitTouched: [],
      protectedViolations: [],
      inspectedBranchDiff: false,
      inspectedWorktree: false,
    };
  }

  const touched = [];
  const protectedViolations = [];
  let commitSha = headSha;
  let baseCommit = null;
  let inspectedBranchDiff = false;
  let inspectedWorktree = false;
  let brDiff = null;

  const isIsolatedWorktree = path.resolve(worktreeRoot) !== path.resolve(DEFAULT_REPO_ROOT);
  const brRes = spawnSync("git", ["-C", worktreeRoot, "branch", "--show-current"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const currentBranch = brRes.status === 0 ? (brRes.stdout || "").trim() : "";
  const isCandidateBranch = Boolean(targetBranch && currentBranch === targetBranch);

  if (targetBranch) {
    const refCheck = spawnSync("git", ["-C", worktreeRoot, "show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`], {
      shell: false,
      windowsHide: true,
    });
    if (refCheck.status === 0) {
      const targetCommit = resolveGitRefCommitStrict(worktreeRoot, `refs/heads/${targetBranch}`);
      commitSha = targetCommit;
      baseCommit = resolveBranchBaseCommit(worktreeRoot, headSha, targetCommit, { repoRoot, baseRef });
      if (baseCommit) {
        brDiff = inspectGitBranchDiff(worktreeRoot, baseCommit, targetCommit);
        inspectedBranchDiff = true;
        touched.push(...brDiff.touchedPaths);
        protectedViolations.push(...brDiff.protectedViolations);
      }
    }
  }

  let stStdout = "";
  let wtDiffText = "";
  let hasWorktreeChanges = false;
  const ranWorktreeCheck = isIsolatedWorktree || isCandidateBranch;

  if (ranWorktreeCheck) {
    const st = spawnSync("git", ["-C", worktreeRoot, "status", "--porcelain", "-z", "-uall"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const wtDiff = spawnSync("git", ["-C", worktreeRoot, "diff", "--binary", "-M", "HEAD"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const wtRaw = spawnSync("git", ["-C", worktreeRoot, "diff", "--raw", "-z", "-M", "HEAD"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    inspectedWorktree = st.status === 0 && wtDiff.status === 0 && wtRaw.status === 0;

    if (st.status === 0 && st.stdout) {
      stStdout = st.stdout;
      const entries = parsePorcelainZ(st.stdout);
      if (entries.length > 0) hasWorktreeChanges = true;
      for (const entry of entries) {
        for (const p of [entry.path, entry.oldPath].filter(Boolean)) {
          const norm = normalizeRelPath(p);
          if (norm) touched.push(norm);
          if (isUnsafeOrProtectedPath(p)) {
            protectedViolations.push(`${norm || p} (${entry.status})`);
          }
        }
        if (entry.path) {
          inspectWorktreeSymlinkTarget(worktreeRoot, entry.path, protectedViolations);
        }
      }
    }
    if (wtRaw.status === 0 && wtRaw.stdout) {
      const rawEntries = parseDiffRawZ(wtRaw.stdout);
      if (rawEntries.length > 0) hasWorktreeChanges = true;
      for (const e of rawEntries) {
        for (const p of [e.path, e.oldPath].filter(Boolean)) {
          const norm = normalizeRelPath(p);
          if (norm) touched.push(norm);
          if (isUnsafeOrProtectedPath(p)) {
            protectedViolations.push(`${norm || p} (${e.status}${e.isSymlink ? ",symlink" : ""})`);
          }
        }
        if (e.newMode === "120000" && e.path) {
          inspectWorktreeSymlinkTarget(worktreeRoot, e.path, protectedViolations);
          const showIdx = spawnSync("git", ["-C", worktreeRoot, "show", `:${e.path}`], {
            shell: false,
            windowsHide: true,
            encoding: "utf8",
          });
          if (showIdx.status === 0 && showIdx.stdout) {
            const targetRaw = showIdx.stdout.trim();
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(normalizeRelPath(e.path)), targetRaw));
            if (isUnsafeOrProtectedPath(targetRaw) || isUnsafeOrProtectedPath(resolved)) {
              protectedViolations.push(`${normalizeRelPath(e.path)} -> symlink(${targetRaw})`);
            }
          }
        }
      }
    }
    if (wtDiff.status === 0 && wtDiff.stdout) {
      wtDiffText = wtDiff.stdout;
      hasWorktreeChanges = true;
    }
  }

  let diffSha256;
  let diffExcerpt;
  if (brDiff && !hasWorktreeChanges) {
    diffSha256 = brDiff.diffSha256;
    diffExcerpt = brDiff.diffExcerpt;
  } else if (brDiff && hasWorktreeChanges) {
    const combinedRaw = [
      brDiff.patchText || "",
      stStdout ? `# Uncommitted worktree status\n${stStdout.replaceAll("\0", "\n")}` : "",
      wtDiffText ? `# Uncommitted worktree diff\n${wtDiffText}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    diffSha256 = sha256Hex(combinedRaw);
    diffExcerpt = redactPrivateSignals(combinedRaw).slice(0, MAX_AUDIT_DIFF_PROMPT_BYTES);
  } else {
    const rawDiff = [
      stStdout && !wtDiffText ? `# Uncommitted worktree status\n${stStdout.replaceAll("\0", "\n")}` : "",
      wtDiffText,
    ]
      .filter(Boolean)
      .join("\n");
    diffSha256 = sha256Hex(rawDiff);
    diffExcerpt = redactPrivateSignals(rawDiff).slice(0, MAX_AUDIT_DIFF_PROMPT_BYTES);
  }

  const freshGitVerifiedClean =
    (inspectedBranchDiff || inspectedWorktree) &&
    (!isCandidateBranch || inspectedBranchDiff) &&
    (!ranWorktreeCheck || inspectedWorktree) &&
    protectedViolations.length === 0;

  return {
    isGitRepo: true,
    freshGitVerifiedClean,
    commitSha,
    baseCommit,
    diffSha256,
    diffExcerpt,
    gitTouched: Array.from(new Set(touched)),
    protectedViolations: Array.from(new Set(protectedViolations)),
    inspectedBranchDiff,
    inspectedWorktree,
  };
}

function classifyCandidateTier(targetRepo, textForScan = "", { isOverdriveInternal = false } = {}) {
  const repoStr = String(targetRepo || "").trim();
  if (hasExternalRepoHint(textForScan) || hasExternalRepoHint(repoStr)) return "proposal_only";
  const repoNorm = repoStr.replaceAll("\\", "/").toLowerCase();
  const defaultRepoNorm = DEFAULT_REPO_ROOT.replaceAll("\\", "/").toLowerCase();
  const scratchPrefix = `${defaultScratchBase().replaceAll("\\", "/").toLowerCase()}/`;
  const wtPrefix = `${String(defaultWorktreeRoot()).replaceAll("\\", "/").toLowerCase()}/overdrive/`;
  const isOverdriveRepo =
    repoNorm === defaultRepoNorm ||
    repoNorm === "overdrive" ||
    repoNorm.endsWith("/overdrive") ||
    repoNorm.includes("/overdrive-v0-");
  const isSandboxTestFixture =
    repoNorm.startsWith(scratchPrefix) || repoNorm.startsWith(wtPrefix) || repoNorm.includes("/overdrive/tests/");
  if (isOverdriveInternal && (isOverdriveRepo || isSandboxTestFixture)) return "self_sandbox";
  return isOverdriveRepo ? "self_sandbox" : "proposal_only";
}

function pickCrossFamilyAuditor(proposerFamily = "google") {
  const fam = String(proposerFamily || "google").trim().toLowerCase();
  if (fam !== "openai") return { auditorFamily: "openai", auditorModel: "gpt-6-astra" };
  return { auditorFamily: "anthropic", auditorModel: "claude-opus-5-5" };
}

function hydrateCandidate(c) {
  if (!c) return null;
  return {
    id: c.id,
    category: c.category,
    targetRepo: c.targetRepo ?? c.target_repo,
    tier: c.tier,
    title: c.title,
    rationale: c.rationale,
    evidenceRefs: Array.isArray(c.evidenceRefs) ? c.evidenceRefs : [],
    status: c.status || "proposed",
    baselineScore: c.baselineScore ?? null,
    candidateScore: c.candidateScore ?? null,
    regressions: Number(c.regressions ?? 0),
    touchesHarness: Boolean(c.touchesHarness),
    humanApproved: Boolean(c.humanApproved),
    branchName: c.branchName || null,
    prePromoteCommit: c.prePromoteCommit || null,
    proposer: c.proposer || { family: "google", modelId: "gemini-4-carbon" },
    audit: c.audit || null,
    metadata: c.metadata || {},
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function buildValidatedCandidate(raw, { strictAudit = false } = {}) {
  const c = hydrateCandidate({
    ...raw,
    title: redactPrivateSignals(raw.title),
    rationale: redactPrivateSignals(raw.rationale),
    targetRepo: redactPrivateSignals(raw.targetRepo),
    evidenceRefs: (raw.evidenceRefs || []).map((r) => redactPrivateSignals(String(r))),
  });
  const check = validateRsiCandidate(c, { strictAudit });
  if (!check.ok) {
    throw httpError(400, `Invalid RSI candidate "${c.id}": ${check.errors.join("; ")}`);
  }
  return c;
}

function upsertPreservingLifecycle(store, candidate) {
  const existing = store.getRsiCandidate(candidate.id);
  if (existing && ["evaluated", "evaluated_pending_audit", "audited", "promoted", "rolled_back"].includes(existing.status)) {
    return existing;
  }
  return store.upsertRsiCandidate(candidate);
}

/** Build deterministic showcase RSI digest, benchmark, and candidate items when DB has no scan yet. */
export function buildShowcaseRsiSeed({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const now = "2026-11-18T00:12:15.000Z";
  const digest = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now,
    privacyMode: "strict_local",
    totalSessions: 48,
    cloudOffloadPct: 62.5,
    freePoolPct: 71.0,
    activeFocus: [
      {
        project: "overdrive",
        sessions: 14,
        totalTokens: 284000,
        costUsd: 0.42,
        harnesses: ["antigravity", "devin", "codex"],
        models: ["gemini-4-carbon", "swe-2-flash", "gpt-6-astra"],
        lastActiveAt: now,
        quietHours: 0.5,
        momentum: 166.9,
        signal: "active",
      },
      {
        project: "analytics-engine",
        sessions: 9,
        totalTokens: 192000,
        costUsd: 0.18,
        harnesses: ["claude", "devin"],
        models: ["claude-opus-5-5", "swe-2"],
        lastActiveAt: "2026-11-17T18:00:00.000Z",
        quietHours: 6.2,
        momentum: 116.0,
        signal: "active",
      },
    ],
    wentQuietQuestions: [
      {
        kind: "owner_question",
        autoDispatch: false,
        project: "search-core",
        quietHours: 96,
        lastActiveAt: "2026-11-14T00:12:15.000Z",
        recentSessions: 4,
        question: 'Project "search-core" had 4 session(s) recently and has been quiet for ~96h. Keep paused, archive, or resume with a targeted mission?',
      },
    ],
    frictionHotspots: [
      { kind: "tool_error", label: "Bash", count: 3, detail: "Local Windows quoting retries before spawn(shell:false) normalization" },
      { kind: "compaction", label: "compaction", count: 2, detail: "Long session context compactions mitigated by fast_pack" },
    ],
    driftAlerts: [
      { source: "devin", severity: "info", message: 'Source "devin" lacks local transcript parser (IDE state)' },
    ],
  };

  const benchmark = {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    score: 100,
    maxScore: 100,
    regressions: 0,
    partitionScore: 20,
    securityScore: 20,
    routingScore: 20,
    ratchetScore: 20,
    replayScore: 20,
    failures: [],
    measuredAt: now,
  };

  const candidates = [
    buildValidatedCandidate({
      id: "rsi-cloud-offload-swe2",
      category: "cloud-offload",
      targetRepo: repoRoot,
      tier: "self_sandbox",
      title: "Route fast/standard validation lanes to free Devin SWE-2 & aipc auto",
      rationale: "Reduces local workstation freeze risk while keeping free pool utilization above 70%.",
      evidenceRefs: ["ledger:free_pool", "benchmark:routing"],
      status: "audited",
      baselineScore: 98,
      candidateScore: 100,
      regressions: 0,
      touchesHarness: false,
      branchName: "rsi/cloud-offload-swe2",
      proposer: { family: "google", modelId: "gemini-4-carbon" },
      audit: {
        verdict: "approve",
        auditKind: "showcase_preview",
        modelExecuted: true,
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        auditedAt: now,
        notes: "Cross-family verification passed all 5 benchmark dimensions.",
      },
      metadata: { touchesFiles: ["src/routing.mjs"], isShowcase: true },
      createdAt: now,
      updatedAt: now,
    }),
    buildValidatedCandidate({
      id: "rsi-proposal-analytics-ratchet",
      category: "project-proposal",
      targetRepo: "analytics-engine",
      tier: "proposal_only",
      title: "Adopt coordinator-private holdout parity ratchet in analytics-engine",
      rationale: "Active focus project analytics-engine benefits from hidden holdout verification on parity 94.2% -> 96.8%.",
      evidenceRefs: ["ledger:active_focus:analytics-engine"],
      status: "proposed",
      baselineScore: 100,
      candidateScore: null,
      regressions: 0,
      touchesHarness: false,
      humanApproved: false,
      proposer: { family: "google", modelId: "gemini-4-carbon" },
      metadata: { touchesFiles: ["src/ratchet.mjs"], isShowcase: true },
      createdAt: now,
      updatedAt: now,
    }),
  ];

  const checkDigest = validateIntentionDigest(digest);
  if (!checkDigest.ok) throw new Error(`Showcase RSI digest invalid: ${checkDigest.errors.join("; ")}`);
  return { digest, benchmark, candidates };
}

/** Seed showcase RSI state only when the store has no RSI scan/candidates yet. */
export function seedShowcaseRsiIfEmpty(store, options = {}) {
  const existing = store.listRsiCandidates();
  const cachedDigest = store.getRsiKv("latest_digest");
  if (existing.length > 0 && cachedDigest) {
    return {
      seeded: false,
      digest: cachedDigest,
      benchmark: store.getRsiKv("latest_benchmark"),
      candidates: existing,
    };
  }
  const seed = buildShowcaseRsiSeed(options);
  store.tx(() => {
    if (!cachedDigest) store.setRsiKv("latest_digest", seed.digest);
    if (!store.getRsiKv("latest_benchmark")) store.setRsiKv("latest_benchmark", seed.benchmark);
    if (existing.length === 0) {
      for (const c of seed.candidates) store.upsertRsiCandidate(c);
    }
  });
  return {
    seeded: true,
    digest: store.getRsiKv("latest_digest"),
    benchmark: store.getRsiKv("latest_benchmark"),
    candidates: store.listRsiCandidates(),
  };
}

/**
 * Scan local intentions + Golden Benchmark + fleet readiness, synthesize ranked Tier A/Tier B
 * RSI candidates, persist to SQLite, and cache the latest digest & benchmark snapshots.
 */
export async function scanRsiOpportunities(
  store,
  { intentionsOpts = {}, benchmarkRoot = DEFAULT_REPO_ROOT, fleet = null, repoRoot = DEFAULT_REPO_ROOT, missionId = null } = {},
) {
  const digest = mineIntentionDigest(intentionsOpts);
  const benchmark = await runRsiBenchmark({ rootDir: benchmarkRoot });
  const detectedFleet = fleet || detectFleet();
  const now = iso();

  const candidates = [];
  const pushCandidate = (spec) => {
    const combinedText = `${spec.title} ${spec.rationale} ${(spec.evidenceRefs || []).join(" ")}`;
    const tier = classifyCandidateTier(spec.targetRepo, combinedText, {
      isOverdriveInternal: Boolean(spec.isOverdriveInternal),
    });
    const touchesHarness = touchesProtectedHarness(spec.metadata?.touchesFiles || []);
    candidates.push(
      buildValidatedCandidate({
        ...spec,
        tier,
        touchesHarness,
        status: "proposed",
        baselineScore: benchmark.score,
        candidateScore: null,
        regressions: 0,
        humanApproved: false,
        proposer: spec.proposer || { family: "google", modelId: "gemini-4-carbon" },
        createdAt: now,
        updatedAt: now,
      }),
    );
  };

  // 1. Self-modernize candidate from benchmark or Overdrive-relevant friction hotspots
  const isOverdriveRelevantFriction = (h) => {
    if (!h || typeof h !== "object") return false;
    const harness = String(h.harness || "").toLowerCase();
    const proj = String(h.project || "").trim().toLowerCase();
    const label = String(h.label || "").toLowerCase();
    if (proj && !proj.includes("overdrive")) return false;
    if (harness.includes("grok") && !proj.includes("overdrive")) return false;
    if (/^(?:x|web)\s*search\b|twitter/i.test(label) && !proj.includes("overdrive")) return false;
    return true;
  };
  const topFriction = (digest.frictionHotspots || []).find(isOverdriveRelevantFriction) || null;
  pushCandidate({
    id: "rsi-self-modernize-routing",
    category: "self-modernize",
    targetRepo: repoRoot,
    isOverdriveInternal: true,
    title:
      benchmark.regressions > 0
        ? `Repair ${benchmark.regressions} Golden Benchmark regression(s) in Overdrive`
        : topFriction
          ? `Reduce "${topFriction.label}" friction (${topFriction.count} events) in Overdrive orchestration`
          : "Modernize Overdrive v0.3 lane brief templates & telemetry normalization",
    rationale: topFriction
      ? `Observed ${topFriction.count} ${topFriction.kind} events (${topFriction.detail}); refine Overdrive sandbox heuristics without touching evaluator harness.`
      : `Golden Benchmark scored ${benchmark.score}/${benchmark.maxScore}; maintain zero-regression orchestration quality.`,
    evidenceRefs: [
      `benchmark:${benchmark.score}/${benchmark.maxScore}`,
      ...(topFriction ? [`ledger:friction:${topFriction.kind}:${topFriction.label}`] : ["ledger:sessions"]),
    ],
    branchName: "rsi/self-modernize-routing",
    metadata: { touchesFiles: ["src/routing.mjs"], priority: benchmark.regressions > 0 ? 100 : 72 },
  });

  // 2. Cloud-offload candidate
  if (digest.cloudOffloadPct < 60 || detectedFleet?.infra?.aipc?.ready) {
    pushCandidate({
      id: "rsi-cloud-offload-default",
      category: "cloud-offload",
      targetRepo: repoRoot,
      isOverdriveInternal: true,
      title: `Increase cloud/remote lane offload above ${Math.round(digest.cloudOffloadPct)}% using aipc & devin-vm`,
      rationale: `Recent cloud/subagent offload share is ${digest.cloudOffloadPct}%. Route heavy verification suites to aipc auto / devin-vm to protect interactive workstation responsiveness.`,
      evidenceRefs: [`ledger:cloud_offload_pct:${digest.cloudOffloadPct}`],
      branchName: "rsi/cloud-offload-default",
      metadata: { touchesFiles: ["src/routing.mjs", "src/worktree.mjs"], priority: digest.cloudOffloadPct < 40 ? 95 : 80 },
    });
  }

  // 3. Routing-efficiency candidate (free-first pool optimization)
  pushCandidate({
    id: "rsi-routing-efficiency-free-pool",
    category: "routing-efficiency",
    targetRepo: repoRoot,
    isOverdriveInternal: true,
    title: `Prioritize free swe-2 / Dots / Muse AI capacity (current free share ${digest.freePoolPct}%)`,
    rationale: `Observed free-pool share is ${digest.freePoolPct}%. Tune Overdrive playbook-auto worker selection for standard/fast lanes before spending paid quota.`,
    evidenceRefs: [`ledger:free_pool_pct:${digest.freePoolPct}`],
    branchName: "rsi/routing-efficiency-free-pool",
    metadata: { touchesFiles: ["src/routing.mjs"], priority: digest.freePoolPct < 60 ? 90 : 75 },
  });

  // 4. Skill-sync candidate (Overdrive local skill docs; never auto-edits CANONICAL_RULES.md!)
  if (digest.driftAlerts.length > 0 || digest.totalSessions >= 0) {
    pushCandidate({
      id: "rsi-skill-sync-overdrive",
      category: "skill-sync",
      targetRepo: repoRoot,
      isOverdriveInternal: true,
      title: "Synchronize Overdrive SKILL.md playbooks with verified v0.3 cloud-first workflows",
      rationale: `Detected ${digest.driftAlerts.length} coverage/drift notice(s) across local tools; keep Overdrive SKILL.md aligned with verified routing & ratchet contracts.`,
      evidenceRefs: ["skill:skills/overdrive/SKILL.md", ...digest.driftAlerts.slice(0, 2).map((d) => `drift:${d.source}`)],
      branchName: "rsi/skill-sync-overdrive",
      metadata: { touchesFiles: ["skills/overdrive/SKILL.md"], priority: 68 },
    });
  }

  // 5. External project proposals (strictly Tier B proposal_only!)
  const externalFocus = digest.activeFocus.filter((f) => !/overdrive/i.test(f.project)).slice(0, 3);
  for (const proj of externalFocus) {
    const slug = proj.project.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
    pushCandidate({
      id: `rsi-proposal-${slug}`,
      category: "project-proposal",
      targetRepo: proj.project,
      title: `Propose Overdrive v0.3 ratchet & cloud-first workflow for "${proj.project}"`,
      rationale: `External project "${proj.project}" has high recent momentum (${proj.sessions} sessions, ${proj.totalTokens ?? 0} tokens). Requires explicit human approval before dispatching work outside Overdrive.`,
      evidenceRefs: [`ledger:active_focus:${proj.project}`],
      branchName: `proposal/${slug}`,
      metadata: { touchesFiles: [], momentum: proj.momentum, priority: 78 },
    });
  }

  // 6. Always ensure external CANONICAL_RULES sync stays Tier B proposal_only if drift alerts reference external harnesses
  if (digest.driftAlerts.some((d) => d.severity === "warn")) {
    pushCandidate({
      id: "rsi-proposal-canonical-rules-audit",
      category: "project-proposal",
      targetRepo: "external-rules",
      title: "Review CANONICAL_RULES.md & local harness drift warnings with owner",
      rationale: "References CANONICAL_RULES.md outside Overdrive; strictly proposal_only until owner explicitly approves.",
      evidenceRefs: ["rules:CANONICAL_RULES.md"],
      branchName: "proposal/canonical-rules-audit",
      metadata: { touchesFiles: [], priority: 60 },
    });
  }

  candidates.sort((a, b) => Number(b.metadata?.priority || 0) - Number(a.metadata?.priority || 0));

  const quietProjects = new Set(
    [
      ...(Array.isArray(digest.quietProjects) ? digest.quietProjects : []),
      ...(digest.wentQuietQuestions || []).map((q) => q?.project),
    ]
      .map((p) => String(p || "").trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase())
      .filter(Boolean),
  );

  const saved = store.tx(() => {
    store.setRsiKv("latest_digest", digest);
    store.setRsiKv("latest_benchmark", benchmark);
    if (quietProjects.size > 0) {
      for (const prev of store.listRsiCandidates()) {
        if (prev.status === "promoted" || prev.status === "rolled_back") continue;
        const projKey = String(prev.targetRepo || "").trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
        const projBase = projKey ? path.posix.basename(projKey) : "";
        if (!quietProjects.has(projKey) && !(projBase && quietProjects.has(projBase))) continue;

        if (prev.status === "proposed") {
          store.deleteRsiCandidate?.(prev.id);
        } else if (["evaluated", "evaluated_pending_audit", "audited"].includes(prev.status)) {
          clearAuditChallenge(store, prev.id);
          const guardNote = `Rejected by quiet-project guard: target project "${prev.targetRepo}" has been quiet for >= 72h.`;
          const nextMeta = {
            ...(prev.metadata || {}),
            quietProjectGuard: true,
            quietProjectGuardNote: guardNote,
          };
          delete nextMeta.auditChallenge;
          const prevAudit = prev.audit && typeof prev.audit === "object" ? prev.audit : null;
          const nextAudit = {
            ...(prevAudit || { auditKind: "quiet_project_guard", modelExecuted: false }),
            verdict: "reject",
            notes: guardNote,
            reasons: Array.from(new Set([...(Array.isArray(prevAudit?.reasons) ? prevAudit.reasons : []), guardNote])),
            auditedAt: prevAudit?.auditedAt || now,
          };
          store.upsertRsiCandidate(
            buildValidatedCandidate({
              ...prev,
              status: "rejected",
              audit: nextAudit,
              metadata: nextMeta,
              updatedAt: now,
            }),
          );
        }
      }
    }
    const out = candidates.map((c) => upsertPreservingLifecycle(store, c));
    if (missionId) {
      const m = store.getMission(missionId);
      if (m && !m.isShowcase) {
        store.recordEvent(m.id, "coordinator", "rsi_scanned", {
          candidateCount: out.length,
          score: benchmark.score,
          maxScore: benchmark.maxScore,
        });
      }
    }
    return out;
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    digest,
    benchmark,
    candidates: saved,
  };
}

function connectAnythingAgentForFamily(family = "openai") {
  const f = String(family || "openai").toLowerCase();
  if (f === "openai") return "codex";
  if (f === "anthropic") return "claude";
  if (f === "devin") return "devin";
  return "codex";
}

function resolveLocalCrossFamilyCli(proposerFamily, preferredFamily, fleet) {
  const normProposer = String(proposerFamily || "").trim().toLowerCase();
  const normPreferred = String(preferredFamily || "").trim().toLowerCase();
  const harnesses = fleet?.harnesses || {};
  const candidates = [
    { id: "codex", family: "openai", model: "gpt-6-astra", bin: "codex", args: (prompt) => ["exec", "--sandbox", "read-only", prompt] },
    { id: "claude", family: "anthropic", model: "claude-opus-5-5", bin: "claude", args: (prompt) => ["-p", "--permission-mode", "plan", prompt] },
    { id: "devin", family: "devin", model: "swe-2", bin: "devin", args: (prompt) => ["-p", prompt] },
  ];
  const eligible = candidates.filter(
    (c) => c.family !== normProposer && harnesses[c.id]?.installed === true,
  );
  if (eligible.length === 0) return null;
  const picked = eligible.find((c) => c.family === normPreferred) || eligible[0];
  assertModelPolicy({ harness: picked.id, model: picked.model }, "antigravity");
  return picked;
}

/**
 * Strictly parse cross-family model audit output as JSON only.
 * Rejects unstructured prose, negated approvals (e.g. "Do not APPROVE"), and invalid verdicts.
 */
export function parseCrossFamilyAuditOutput(rawText, { expectedCommitSha = null, expectedNonce = null } = {}) {
  const txt = String(rawText || "").trim();
  if (!txt) return null;
  let candidateJson = null;
  if (txt.startsWith("{") && txt.endsWith("}")) {
    candidateJson = txt;
  } else {
    const fenced = txt.match(/^```(?:json)?\s*\r?\n?(\{[\s\S]*\})\r?\n?\s*```$/i);
    if (fenced) candidateJson = fenced[1];
  }
  if (!candidateJson) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidateJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const v = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
  if (v !== "approve" && v !== "reject") return null;

  let parsedCommit = null;
  if (parsed.commitSha !== undefined && parsed.commitSha !== null && String(parsed.commitSha).trim() !== "") {
    const cs = String(parsed.commitSha).trim();
    if (!HEX_SHA_RE.test(cs)) return null;
    if (expectedCommitSha) {
      const exp = String(expectedCommitSha).trim().toLowerCase();
      const got = cs.toLowerCase();
      if (got !== exp && !exp.startsWith(got)) return null;
    }
    parsedCommit = cs;
  }

  const parsedNonce = parsed.challengeNonce ?? parsed.nonce ?? null;
  if (parsedNonce !== null && expectedNonce) {
    if (String(parsedNonce).trim() !== String(expectedNonce).trim()) return null;
  }

  return {
    verdict: v,
    notes: typeof parsed.notes === "string" ? parsed.notes : typeof parsed.summary === "string" ? parsed.summary : "",
    reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String) : [],
    auditorModel: typeof parsed.auditorModel === "string" && parsed.auditorModel.trim() ? parsed.auditorModel.trim() : null,
    receiptRef: typeof parsed.receiptRef === "string" && parsed.receiptRef.trim() ? parsed.receiptRef.trim() : null,
    commitSha: parsedCommit,
    challengeNonce: parsedNonce ? String(parsedNonce) : null,
  };
}

/**
 * Evaluate a candidate in a verification cycle:
 * checks canonicalized git status & branch diffs for harness tampering, measures baseline vs
 * candidate benchmark, records `rsi_runs` receipt, issues a single-use HMAC-SHA256 audit challenge
 * when entering `evaluated_pending_audit`, or executes a diff-backed cross-family model audit
 * (`modelExecuted: true`) bound to commitSha + diffSha256 before allowing `audited` -> promotion.
 */
export async function runRsiVerificationCycle(
  store,
  candidateId,
  {
    evaluatorFn = null,
    crossFamilyAuditFn = null,
    runCrossFamilyAudit = false,
    auditRunner = null,
    localCliRunner = null,
    allowLocalCliFallback = true,
    fleet = null,
    connectAnythingPath = defaultConnectAnythingBin(),
    crossFamilyAgent = null,
    worktreeRoot = DEFAULT_REPO_ROOT,
    repoRoot = null,
    baseRef = null,
    sourceBranch = null,
    touchesFiles = [],
    proposerFamily = null,
    auditorFamily = null,
    auditorModel = null,
    challengeTtlMs = DEFAULT_AUDIT_CHALLENGE_TTL_MS,
    missionId = null,
  } = {},
) {
  const existing = store.getRsiCandidate(candidateId);
  if (!existing) throw httpError(404, `Unknown RSI candidate "${candidateId}".`);

  const targetBranch = sourceBranch || existing.branchName || null;
  const explicitFiles = Array.isArray(touchesFiles) && touchesFiles.length > 0 ? touchesFiles : [];
  const gitState = captureCandidateGitState(worktreeRoot, targetBranch, { repoRoot, baseRef });

  const baseFiles =
    explicitFiles.length > 0
      ? explicitFiles
      : Array.isArray(existing.metadata?.touchesFiles)
        ? existing.metadata.touchesFiles
        : [];
  const allTouchedRaw = [...baseFiles, ...gitState.gitTouched];
  const allTouched = Array.from(new Set(allTouchedRaw.map(normalizeRelPath).filter(Boolean)));
  const priorHarnessSticky = Boolean(existing.touchesHarness) && !(gitState.freshGitVerifiedClean && explicitFiles.length > 0);
  const harnessTouched =
    touchesProtectedHarness(allTouchedRaw) || gitState.protectedViolations.length > 0 || priorHarnessSticky;

  const cachedBench = store.getRsiKv("latest_benchmark");
  const baselineBench =
    cachedBench ||
    (Number.isFinite(existing.baselineScore) && typeof evaluatorFn === "function"
      ? { score: existing.baselineScore, maxScore: 100, regressions: 0 }
      : await runRsiBenchmark({ rootDir: worktreeRoot }));
  const baselineScore = existing.baselineScore ?? baselineBench.score;

  let evalOutcome;
  if (typeof evaluatorFn === "function") {
    evalOutcome = await evaluatorFn(existing, { store, worktreeRoot, baseline: baselineBench, touchesFiles: allTouched });
  } else {
    evalOutcome = await runRsiBenchmark({ rootDir: worktreeRoot });
  }

  const candidateScore = Number(evalOutcome?.candidateScore ?? evalOutcome?.score ?? 0);
  const regressions = Math.max(0, Math.trunc(Number(evalOutcome?.regressions ?? 0)));
  const finalTouchesHarness = harnessTouched || Boolean(evalOutcome?.touchesHarness);

  const pFamily = String(proposerFamily || existing.proposer?.family || "google").trim().toLowerCase();
  const proposer = {
    family: pFamily,
    modelId: existing.proposer?.modelId || "gemini-4-carbon",
  };

  const deterministicReasons = [];
  if (finalTouchesHarness) deterministicReasons.push("Candidate touches protected evaluator/harness paths.");
  if (regressions > 0) deterministicReasons.push(`Golden Benchmark reported ${regressions} regression(s).`);
  if (!Number.isFinite(candidateScore) || candidateScore < baselineScore) {
    deterministicReasons.push(`Candidate score (${candidateScore}) regressed below baseline (${baselineScore}).`);
  }
  const requestedAudFam = auditorFamily ? String(auditorFamily).trim().toLowerCase() : "";
  if (requestedAudFam && requestedAudFam === pFamily) {
    deterministicReasons.push("Cross-family audit requires auditorFamily !== proposer.family.");
  }
  const deterministicPassed = deterministicReasons.length === 0;
  const defaultAud = pickCrossFamilyAuditor(pFamily);
  const chosenFamily = requestedAudFam || defaultAud.auditorFamily;
  const chosenModel = auditorModel || defaultAud.auditorModel;

  const commitSha = gitState.commitSha;
  const diffSha256 = gitState.diffSha256;
  const challengeNonce = randomBytes(16).toString("hex");

  let audit;
  if (typeof crossFamilyAuditFn === "function") {
    const rawAudit = await crossFamilyAuditFn(existing, {
      baselineScore,
      candidateScore,
      regressions,
      touchesHarness: finalTouchesHarness,
      proposer,
      commitSha,
      diffSha256,
      diffExcerpt: gitState.diffExcerpt,
      challengeNonce,
    });
    const isDet = rawAudit?.auditKind === "deterministic_local_gate";
    const normFam = typeof rawAudit?.auditorFamily === "string" ? rawAudit.auditorFamily.trim().toLowerCase() : "";
    audit = {
      ...(rawAudit || {}),
      auditorFamily: normFam || null,
      auditKind: rawAudit?.auditKind || "cross_family_model",
      modelExecuted: isDet ? false : rawAudit?.modelExecuted === true,
      commitSha: rawAudit?.commitSha || commitSha,
      diffSha256: rawAudit?.diffSha256 || diffSha256,
      rawOutputDigest: rawAudit?.rawOutputDigest || sha256Hex(JSON.stringify(rawAudit || {})),
    };
  } else if (runCrossFamilyAudit === true && deterministicPassed) {
    const agentId = crossFamilyAgent || connectAnythingAgentForFamily(chosenFamily);
    const diffSection = gitState.diffExcerpt
      ? `\nUnified Git Diff (bounded, redacted):\n\`\`\`diff\n${gitState.diffExcerpt}\n\`\`\``
      : "\nUnified Git Diff: (empty working/branch diff)";
    const auditPrompt = [
      `Read-only Overdrive RSI cross-family audit for candidate "${existing.id}" (${existing.title}).`,
      `Commit SHA: ${commitSha || "unavailable"}`,
      `Diff SHA-256: ${diffSha256}`,
      `Challenge Nonce: ${challengeNonce}`,
      `Touched files: ${allTouched.join(", ") || "none"}`,
      `Benchmark: ${candidateScore} vs baseline ${baselineScore}, regressions=${regressions}.`,
      diffSection,
      `Reply strictly with one JSON object: {"verdict":"approve"|"reject","notes":"brief reason","commitSha":"${commitSha || ""}","challengeNonce":"${challengeNonce}"}.`,
    ].join("\n");

    let modelOut = null;
    let rawOutputDigest = null;
    let executedKind = "connect_anything_model";
    let executedFamily = chosenFamily;
    let executedModel = chosenModel;
    let executedAgent = agentId;
    let modelErr = null;

    if (!pFamily || !chosenFamily || chosenFamily === pFamily) {
      modelErr = "Cross-family audit requires non-empty auditorFamily !== proposer.family.";
    } else if (typeof auditRunner === "function") {
      const runnerRes = await auditRunner({
        agentId,
        auditorFamily: chosenFamily,
        auditorModel: chosenModel,
        prompt: auditPrompt,
        candidate: existing,
        worktreeRoot,
        commitSha,
        diffSha256,
        diffExcerpt: gitState.diffExcerpt,
        challengeNonce,
      });
      if (typeof runnerRes === "string") {
        rawOutputDigest = sha256Hex(runnerRes);
        modelOut = parseCrossFamilyAuditOutput(runnerRes, { expectedCommitSha: commitSha, expectedNonce: challengeNonce });
        if (!modelOut) modelErr = "auditRunner output was not a strict JSON approve/reject verdict";
      } else if (runnerRes && typeof runnerRes === "object") {
        const v = typeof runnerRes.verdict === "string" ? runnerRes.verdict.trim().toLowerCase() : "";
        if (v === "approve" || v === "reject") {
          if (runnerRes.commitSha && commitSha && String(runnerRes.commitSha).toLowerCase() !== commitSha.toLowerCase()) {
            modelErr = "auditRunner commitSha mismatch";
          } else if (runnerRes.challengeNonce && String(runnerRes.challengeNonce) !== challengeNonce) {
            modelErr = "auditRunner challengeNonce mismatch";
          } else {
            modelOut = {
              verdict: v,
              notes: String(runnerRes.notes || ""),
              reasons: Array.isArray(runnerRes.reasons) ? runnerRes.reasons.map(String) : [],
              auditorModel: runnerRes.auditorModel || null,
              receiptRef: runnerRes.receiptRef || null,
            };
            rawOutputDigest = runnerRes.rawOutputDigest || sha256Hex(JSON.stringify(runnerRes));
          }
        } else {
          modelErr = "auditRunner returned invalid verdict";
        }
      } else {
        modelErr = "auditRunner returned no verdict";
      }
    } else if (connectAnythingPath && existsSync(connectAnythingPath)) {
      const caRes = spawnSync(
        process.execPath,
        [connectAnythingPath, "ask", agentId, "--model", chosenModel, "--wait", "60", auditPrompt],
        {
          cwd: worktreeRoot || DEFAULT_REPO_ROOT,
          shell: false,
          windowsHide: true,
          encoding: "utf8",
          timeout: 90_000,
        },
      );
      if (caRes.status === 0 && caRes.stdout) {
        rawOutputDigest = sha256Hex(caRes.stdout);
        modelOut = parseCrossFamilyAuditOutput(caRes.stdout, { expectedCommitSha: commitSha, expectedNonce: challengeNonce });
        if (!modelOut) modelErr = "connect-anything output did not include a strict JSON approve/reject verdict";
      } else {
        modelErr = (caRes.stderr || caRes.stdout || `exit ${caRes.status}`).trim().slice(0, 200);
      }
    } else if (allowLocalCliFallback !== false) {
      const detectedFleet = fleet || detectFleet();
      const localCli = resolveLocalCrossFamilyCli(pFamily, chosenFamily, detectedFleet);
      if (localCli) {
        executedKind = "local_fleet_cli_model";
        executedFamily = localCli.family;
        executedModel = auditorModel || localCli.model;
        executedAgent = localCli.id;
        let cliRes;
        if (typeof localCliRunner === "function") {
          cliRes = await localCliRunner({
            cli: localCli,
            args: localCli.args(auditPrompt),
            prompt: auditPrompt,
            cwd: worktreeRoot || DEFAULT_REPO_ROOT,
            commitSha,
            diffSha256,
            challengeNonce,
          });
        } else {
          cliRes = spawnSync(localCli.bin, localCli.args(auditPrompt), {
            cwd: worktreeRoot || DEFAULT_REPO_ROOT,
            shell: false,
            windowsHide: true,
            encoding: "utf8",
            timeout: 90_000,
          });
        }
        if (cliRes && cliRes.status === 0 && cliRes.stdout) {
          rawOutputDigest = sha256Hex(String(cliRes.stdout));
          modelOut = parseCrossFamilyAuditOutput(String(cliRes.stdout), {
            expectedCommitSha: commitSha,
            expectedNonce: challengeNonce,
          });
          if (!modelOut) modelErr = `Local CLI (${localCli.id}) output did not include a strict JSON approve/reject verdict`;
        } else {
          modelErr = `Local CLI (${localCli.id}) failed: ${String(cliRes?.stderr || cliRes?.stdout || `exit ${cliRes?.status ?? -1}`).trim().slice(0, 200)}`;
        }
      } else {
        modelErr = connectAnythingPath
          ? `connect-anything not found at "${connectAnythingPath}" and no local cross-family fleet CLI detected`
          : "connect-anything not configured and no local cross-family fleet CLI detected";
      }
    } else {
      modelErr = connectAnythingPath
        ? `connect-anything binary not found at "${connectAnythingPath}"`
        : "connect-anything binary not configured (set OVERDRIVE_CONNECT_ANYTHING or ~/.overdrive/config.json)";
    }

    if (modelOut && (modelOut.verdict === "approve" || modelOut.verdict === "reject") && commitSha) {
      audit = {
        verdict: modelOut.verdict,
        auditKind: executedKind,
        modelExecuted: true,
        auditorFamily: executedFamily,
        auditorModel: modelOut.auditorModel || executedModel,
        agent: executedAgent,
        commitSha,
        diffSha256,
        rawOutputDigest: rawOutputDigest || sha256Hex(JSON.stringify(modelOut)),
        receiptRef: modelOut.receiptRef || `ca-${randomUUID().slice(0, 10)}`,
        auditedAt: iso(),
        notes: redactPrivateSignals(modelOut.notes || `Cross-family model audit executed via ${executedKind}.`),
        reasons: Array.isArray(modelOut.reasons) ? modelOut.reasons.map((r) => redactPrivateSignals(String(r))) : [],
      };
    } else {
      audit = {
        verdict: "pending_audit",
        auditKind: "deterministic_local_gate",
        modelExecuted: false,
        auditorFamily: null,
        auditorModel: null,
        recommendedAuditorFamily: chosenFamily,
        recommendedAuditorModel: chosenModel,
        commitSha,
        diffSha256,
        auditedAt: iso(),
        reasons: [],
        notes: redactPrivateSignals(
          `Deterministic checks passed, but live cross-family audit did not execute (${modelErr || (commitSha ? "unavailable" : "missing git commitSha")}); awaiting real audit receipt.`,
        ),
      };
    }
  } else {
    audit = {
      verdict: deterministicPassed ? "pending_audit" : "reject",
      auditKind: "deterministic_local_gate",
      modelExecuted: false,
      auditorFamily: null,
      auditorModel: null,
      recommendedAuditorFamily: chosenFamily !== pFamily ? chosenFamily : defaultAud.auditorFamily,
      recommendedAuditorModel: chosenFamily !== pFamily ? chosenModel : defaultAud.auditorModel,
      commitSha,
      diffSha256,
      auditedAt: iso(),
      reasons: deterministicReasons,
      notes: deterministicPassed
        ? `Deterministic local benchmark checks passed (${candidateScore} >= ${baselineScore}); no cross-family model executed yet.`
        : deterministicReasons.join(" "),
    };
  }

  const normAuditorFam = typeof audit?.auditorFamily === "string" ? audit.auditorFamily.trim().toLowerCase() : "";
  const missingFamily = !pFamily || !normAuditorFam;
  const sameFamily = Boolean(pFamily && normAuditorFam && normAuditorFam === pFamily);
  if ((sameFamily || (audit?.modelExecuted === true && missingFamily)) && audit?.verdict === "approve") {
    audit = {
      ...audit,
      verdict: "reject",
      reasons: [
        ...(Array.isArray(audit.reasons) ? audit.reasons : []),
        sameFamily
          ? "Cross-family audit requires auditorFamily !== proposer.family."
          : "Cross-family audit requires non-empty proposer.family and auditorFamily.",
      ],
    };
  }
  const hasRealModelAudit = Boolean(
    audit &&
      audit.modelExecuted === true &&
      audit.auditKind !== "deterministic_local_gate" &&
      !missingFamily &&
      !sameFamily &&
      HEX_SHA_RE.test(String(audit.commitSha || "")) &&
      SHA256_HEX_RE.test(String(audit.diffSha256 || "")) &&
      (!commitSha || String(audit.commitSha).toLowerCase() === commitSha.toLowerCase()) &&
      String(audit.diffSha256).toLowerCase() === diffSha256.toLowerCase(),
  );
  const passedAudit = deterministicPassed && hasRealModelAudit && audit?.verdict === "approve" && !sameFamily;
  const rejected = !deterministicPassed || audit?.verdict === "reject" || sameFamily;
  const nextStatus = rejected ? "rejected" : passedAudit ? "audited" : "evaluated_pending_audit";

  let auditChallenge = null;
  const updatedMetadata = {
    ...(existing.metadata || {}),
    touchesFiles: allTouched,
    verifiedCommitSha: commitSha,
    verifiedBaseCommit: gitState.baseCommit,
    verifiedDiffSha256: diffSha256,
    verifiedBranch: targetBranch,
    freshGitVerifiedClean: gitState.freshGitVerifiedClean,
    inspectedBranchDiff: gitState.inspectedBranchDiff,
    inspectedWorktree: gitState.inspectedWorktree,
  };
  delete updatedMetadata.auditChallenge;

  let updated;
  const run = {
    id: `rsi-run-${randomUUID().slice(0, 12)}`,
    candidateId: existing.id,
    kind: "verify_cycle",
    baselineScore,
    candidateScore,
    regressions,
    touchesHarness: finalTouchesHarness,
    metrics: evalOutcome?.metrics || {
      score: candidateScore,
      baselineScore,
      regressions,
      partitionScore: evalOutcome?.partitionScore ?? null,
      securityScore: evalOutcome?.securityScore ?? null,
      routingScore: evalOutcome?.routingScore ?? null,
      ratchetScore: evalOutcome?.ratchetScore ?? null,
      replayScore: evalOutcome?.replayScore ?? null,
    },
    audit,
    commitSha,
    note: passedAudit
      ? "Verification cycle and cross-family model audit passed."
      : nextStatus === "evaluated_pending_audit"
        ? "Deterministic benchmark passed; awaiting challenge-bound cross-family model audit."
        : (audit?.reasons || []).join(" ") || "Verification cycle rejected.",
    createdAt: iso(),
  };

  store.tx(() => {
    if (nextStatus === "evaluated_pending_audit" && commitSha) {
      auditChallenge = issueAuditChallenge(store, {
        candidateId: existing.id,
        commitSha,
        diffSha256,
        proposerFamily: pFamily,
        ttlMs: challengeTtlMs,
      });
      updatedMetadata.auditChallenge = {
        challengeId: auditChallenge.challengeId,
        commitSha: auditChallenge.commitSha,
        diffSha256: auditChallenge.diffSha256,
        proposerFamily: auditChallenge.proposerFamily,
        issuedAt: auditChallenge.issuedAt,
        expiresAt: auditChallenge.expiresAt,
      };
    } else {
      clearAuditChallenge(store, existing.id);
    }

    updated = buildValidatedCandidate({
      ...existing,
      status: nextStatus,
      baselineScore,
      candidateScore,
      regressions,
      touchesHarness: finalTouchesHarness,
      proposer,
      audit,
      metadata: updatedMetadata,
      updatedAt: iso(),
    });
    store.upsertRsiCandidate(updated);
    store.insertRsiRun(run);
    if (missionId) {
      const m = store.getMission(missionId);
      if (m && !m.isShowcase) {
        store.recordEvent(m.id, "verifier", "rsi_evaluated", {
          candidateId: updated.id,
          status: updated.status,
          baselineScore,
          candidateScore,
          regressions,
          modelExecuted: Boolean(audit?.modelExecuted),
          commitSha,
        });
      }
    }
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: !rejected,
    readyToPromote: passedAudit,
    freshGitVerifiedClean: gitState.freshGitVerifiedClean,
    inspectedBranchDiff: gitState.inspectedBranchDiff,
    inspectedWorktree: gitState.inspectedWorktree,
    candidate: updated,
    auditChallenge,
    run,
  };
}

/**
 * Record a challenge-bound, commit-bound cross-family model audit receipt for a candidate
 * currently in `evaluated_pending_audit` status.
 */
export async function submitRsiAuditReceipt(
  store,
  candidateId,
  {
    auditorFamily,
    auditorModel,
    verdict,
    notes = "",
    receiptRef = null,
    modelExecuted = false,
    auditKind = "external_model_receipt",
    challengeToken = null,
    commitSha = null,
    diffSha256 = null,
    rawOutputDigest = null,
    missionId = null,
  } = {},
) {
  const existing = store.getRsiCandidate(candidateId);
  if (!existing) throw httpError(404, `Unknown RSI candidate "${candidateId}".`);
  if (existing.metadata?.isShowcase === true) {
    throw httpError(400, `Candidate "${candidateId}" is a read-only showcase preview.`);
  }
  if (existing.status !== "evaluated_pending_audit") {
    throw httpError(
      400,
      `Candidate "${candidateId}" must be in "evaluated_pending_audit" state to accept an audit receipt (currently "${existing.status}").`,
    );
  }
  if (modelExecuted !== true || auditKind === "deterministic_local_gate") {
    throw httpError(400, "Audit receipt must come from an actually executed cross-family model (modelExecuted: true).");
  }
  const audFam = String(auditorFamily || "").trim().toLowerCase();
  const audMod = String(auditorModel || "").trim();
  const normVerdict = String(verdict || "").trim().toLowerCase();
  if (!audFam || !audMod) {
    throw httpError(400, "auditorFamily and auditorModel are required.");
  }
  if (normVerdict !== "approve" && normVerdict !== "reject") {
    throw httpError(400, `verdict must be "approve" or "reject"; got "${String(verdict)}".`);
  }

  const propFam = String(existing.proposer?.family || "").trim().toLowerCase();
  if (!propFam) {
    throw httpError(400, `Candidate "${candidateId}" is missing proposer.family.`);
  }
  if (audFam === propFam) {
    throw httpError(400, `Cross-family audit requires auditorFamily ("${audFam}") !== proposer.family ("${propFam}").`);
  }

  const normRawDigest = String(rawOutputDigest || "").trim().toLowerCase();
  if (!AUDIT_DIGEST_RE.test(normRawDigest)) {
    throw httpError(400, "Audit receipt requires a non-empty hex rawOutputDigest (32-128 hex chars).");
  }

  const challengeRecord = verifyAuditChallenge(store, {
    candidateId,
    challengeToken,
    commitSha,
    diffSha256,
    proposerFamily: propFam,
  });

  if (normVerdict === "approve") {
    if (existing.touchesHarness === true) {
      throw httpError(400, `Candidate "${candidateId}" touches protected evaluator/harness paths.`);
    }
    if ((existing.regressions ?? 0) > 0) {
      throw httpError(400, `Candidate "${candidateId}" has ${existing.regressions} regression(s).`);
    }
    if (
      !Number.isFinite(existing.baselineScore) ||
      !Number.isFinite(existing.candidateScore) ||
      existing.candidateScore < existing.baselineScore
    ) {
      throw httpError(400, `Candidate "${candidateId}" must pass deterministic benchmark before approving audit receipt.`);
    }
  }

  const boundCommitSha = String(commitSha).trim().toLowerCase();
  const boundDiffSha256 = String(diffSha256).trim().toLowerCase();

  const audit = {
    verdict: normVerdict,
    auditKind,
    modelExecuted: true,
    auditorFamily: audFam,
    auditorModel: audMod,
    commitSha: boundCommitSha,
    diffSha256: boundDiffSha256,
    rawOutputDigest: normRawDigest,
    challengeId: challengeRecord.challengeId,
    receiptRef: receiptRef ? redactPrivateSignals(String(receiptRef)) : `aud-${randomUUID().slice(0, 10)}`,
    notes: redactPrivateSignals(String(notes || "").trim()),
    auditedAt: iso(),
    reasons: normVerdict === "reject" && notes ? [redactPrivateSignals(String(notes))] : [],
  };

  const nextMeta = { ...(existing.metadata || {}) };
  delete nextMeta.auditChallenge;

  const updated = buildValidatedCandidate({
    ...existing,
    status: normVerdict === "approve" ? "audited" : "rejected",
    audit,
    metadata: nextMeta,
    updatedAt: iso(),
  });

  const run = {
    id: `rsi-run-${randomUUID().slice(0, 12)}`,
    candidateId: updated.id,
    kind: "audit_receipt",
    baselineScore: updated.baselineScore,
    candidateScore: updated.candidateScore,
    regressions: updated.regressions,
    touchesHarness: updated.touchesHarness,
    metrics: { baselineScore: updated.baselineScore, candidateScore: updated.candidateScore },
    audit,
    commitSha: boundCommitSha,
    note: `Recorded challenge-bound cross-family audit receipt from ${audFam}/${audMod}: ${normVerdict}.`,
    createdAt: iso(),
  };

  store.tx(() => {
    store.setRsiKv(auditChallengeKvKey(candidateId), {
      ...challengeRecord,
      consumed: true,
      consumedAt: iso(),
      verdict: normVerdict,
    });
    store.upsertRsiCandidate(updated);
    store.insertRsiRun(run);
    if (missionId) {
      const m = store.getMission(missionId);
      if (m && !m.isShowcase) {
        store.recordEvent(m.id, "verifier", "rsi_evaluated", {
          candidateId: updated.id,
          status: updated.status,
          auditorFamily: audFam,
          auditorModel: audMod,
          modelExecuted: true,
          commitSha: boundCommitSha,
        });
      }
    }
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: normVerdict === "approve",
    candidate: updated,
    run,
  };
}

/**
 * Promote an audited RSI candidate, failing closed on Tier B without human approval,
 * harness tampering (including committed edits/renames/deletions/symlinks on targetBranch),
 * missing trial benchmark harness files, regressions, score drop, re-promotion, caller-supplied
 * prePromoteCommit, or missing/same-family/stale-commit cross-family audit.
 * Persists `prePromoteCommit` BEFORE `git merge --ff-only` for crash-safe rollback.
 */
export async function promoteRsiCandidate(
  store,
  candidateId,
  {
    humanApproved = false,
    repoRoot = DEFAULT_REPO_ROOT,
    prePromoteCommit = undefined,
    applyGitMerge = false,
    sourceBranch = null,
    gitMergeFn = null,
    missionId = null,
  } = {},
) {
  if (prePromoteCommit !== undefined && prePromoteCommit !== null && String(prePromoteCommit).trim() !== "") {
    throw httpError(400, "Caller-supplied prePromoteCommit is forbidden; promotion always pins git HEAD from repoRoot.");
  }

  const existing = store.getRsiCandidate(candidateId);
  if (!existing) throw httpError(404, `Unknown RSI candidate "${candidateId}".`);
  if (existing.metadata?.isShowcase === true) {
    throw httpError(400, `Candidate "${candidateId}" is a read-only showcase preview; run an RSI scan and verification cycle first.`);
  }

  const approved = humanApproved === true || existing.humanApproved === true;
  if (existing.tier === "proposal_only" && !approved) {
    throw httpError(400, `Candidate "${candidateId}" is proposal_only and cannot auto-promote without humanApproved: true.`);
  }
  if (existing.touchesHarness === true) {
    throw httpError(400, `Candidate "${candidateId}" touches protected evaluator/harness paths and is blocked from promotion.`);
  }
  if ((existing.regressions ?? 0) > 0) {
    throw httpError(400, `Candidate "${candidateId}" has ${existing.regressions} regression(s) and cannot be promoted.`);
  }
  if (
    !Number.isFinite(existing.baselineScore) ||
    !Number.isFinite(existing.candidateScore) ||
    existing.candidateScore < existing.baselineScore
  ) {
    throw httpError(
      400,
      `Candidate "${candidateId}" did not meet or beat baselineScore (${existing.candidateScore ?? "null"} < ${existing.baselineScore ?? "null"}).`,
    );
  }
  if (!existing.audit || existing.audit.modelExecuted !== true || existing.audit.auditKind === "deterministic_local_gate") {
    throw httpError(
      400,
      `Candidate "${candidateId}" requires an executed cross-family model audit (audit.modelExecuted === true).`,
    );
  }
  if (existing.audit.verdict !== "approve") {
    throw httpError(400, `Candidate "${candidateId}" requires a passing cross-family audit (verdict === "approve").`);
  }
  const propFam = String(existing.proposer?.family || "").trim().toLowerCase();
  const audFam = String(existing.audit.auditorFamily || "").trim().toLowerCase();
  if (!propFam || !audFam) {
    throw httpError(400, `Candidate "${candidateId}" requires non-empty proposer.family and audit.auditorFamily.`);
  }
  if (audFam === propFam) {
    throw httpError(400, `Candidate "${candidateId}" failed cross-family requirement (auditorFamily === proposer.family).`);
  }
  if (!HEX_SHA_RE.test(String(existing.audit.commitSha || "")) || !SHA256_HEX_RE.test(String(existing.audit.diffSha256 || ""))) {
    throw httpError(400, `Candidate "${candidateId}" audit receipt is missing required commitSha/diffSha256 binding.`);
  }
  if (
    existing.metadata?.verifiedCommitSha &&
    String(existing.audit.commitSha).toLowerCase() !== String(existing.metadata.verifiedCommitSha).toLowerCase()
  ) {
    throw httpError(400, `Candidate "${candidateId}" audit commitSha does not match verifiedCommitSha.`);
  }
  if (
    existing.metadata?.verifiedDiffSha256 &&
    String(existing.audit.diffSha256).toLowerCase() !== String(existing.metadata.verifiedDiffSha256).toLowerCase()
  ) {
    throw httpError(400, `Candidate "${candidateId}" audit diffSha256 does not match verifiedDiffSha256.`);
  }
  if (existing.status !== "audited") {
    throw httpError(
      400,
      `Candidate "${candidateId}" must be in "audited" state before promotion (currently "${existing.status}").`,
    );
  }

  const commitSha = resolveGitCommitShaStrict(repoRoot);
  const targetBranch = sourceBranch || existing.branchName || null;
  let mergeState = "approved_only_no_git_merge";
  let mergedCommit = null;

  if (typeof gitMergeFn === "function") {
    const mergeOut = await gitMergeFn(existing, { repoRoot, prePromoteCommit: commitSha, sourceBranch: targetBranch });
    mergeState = mergeOut?.mergeState || "merged_ff_only";
    mergedCommit = mergeOut?.mergedCommit || resolveGitCommitShaStrict(repoRoot);
  } else if (applyGitMerge === true) {
    if (!repoRoot || !existsSync(path.join(repoRoot, ".git"))) {
      throw httpError(400, `applyGitMerge requires a valid git repository at repoRoot ("${repoRoot}").`);
    }
    if (!targetBranch) {
      throw httpError(400, "applyGitMerge requires sourceBranch or candidate.branchName.");
    }
    const dirtyRes = spawnSync("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (dirtyRes.status !== 0 || (dirtyRes.stdout || "").trim().length > 0) {
      throw httpError(400, `Refusing applyGitMerge: repoRoot "${repoRoot}" has uncommitted tracked changes.`);
    }
    const refRes = spawnSync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`], {
      shell: false,
      windowsHide: true,
    });
    if (refRes.status !== 0) {
      throw httpError(400, `Refusing applyGitMerge: branch "${targetBranch}" does not exist in "${repoRoot}".`);
    }
    const targetCommitOid = resolveGitRefCommitStrict(repoRoot, `refs/heads/${targetBranch}`);
    const ancRes = spawnSync("git", ["-C", repoRoot, "merge-base", "--is-ancestor", commitSha, targetCommitOid], {
      shell: false,
      windowsHide: true,
    });
    if (ancRes.status !== 0) {
      throw httpError(400, `Refusing applyGitMerge: HEAD is not an ancestor of "${targetBranch}" (fast-forward impossible).`);
    }

    // Fail-closed diff gate on pinned HEAD..targetCommitOid before creating any trial worktree.
    const branchDiff = inspectGitBranchDiff(repoRoot, commitSha, targetCommitOid);
    if (branchDiff.protectedViolations.length > 0) {
      throw httpError(
        400,
        `Refusing applyGitMerge: branch "${targetBranch}" touches protected evaluator/harness paths (${branchDiff.protectedViolations.join(", ")}).`,
      );
    }
    if (String(existing.audit.commitSha).toLowerCase() !== targetCommitOid.toLowerCase()) {
      throw httpError(
        400,
        `Refusing applyGitMerge: branch "${targetBranch}" tip (${targetCommitOid.slice(0, 12)}) does not match audited commitSha (${String(existing.audit.commitSha).slice(0, 12)}).`,
      );
    }
    if (String(existing.audit.diffSha256).toLowerCase() !== branchDiff.diffSha256.toLowerCase()) {
      throw httpError(400, `Refusing applyGitMerge: branch "${targetBranch}" diff digest does not match audited diffSha256.`);
    }

    const baselineHasHarness = REQUIRED_TRIAL_HARNESS_FILES.some((rel) => existsSync(path.join(repoRoot, rel)));
    const trialWt = path.join(worktreeRootBase(), "rsi-trial", `trial-${randomUUID().slice(0, 8)}`).replaceAll("\\", "/");
    mkdirSync(path.dirname(trialWt), { recursive: true });
    try {
      const addWt = spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", trialWt, targetCommitOid], {
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      });
      if (addWt.status !== 0) {
        throw httpError(400, `Trial worktree creation failed: ${(addWt.stderr || addWt.stdout || "").trim()}`);
      }
      if (baselineHasHarness) {
        const missingHarness = REQUIRED_TRIAL_HARNESS_FILES.filter((rel) => !existsSync(path.join(trialWt, rel)));
        if (missingHarness.length > 0) {
          throw httpError(
            400,
            `Trial worktree is missing required harness file(s) (${missingHarness.join(", ")}); refusing promotion.`,
          );
        }
        const trialBench = await runRsiBenchmark({ rootDir: trialWt });
        if (trialBench.regressions > 0 || trialBench.score < existing.baselineScore) {
          throw httpError(
            400,
            `Trial merge benchmark failed (${trialBench.score}/${trialBench.maxScore}, regressions=${trialBench.regressions}); repoRoot untouched.`,
          );
        }
      } else {
        const diffChk = spawnSync("git", ["-C", repoRoot, "diff", "--check", `${commitSha}..${targetCommitOid}`], {
          shell: false,
          windowsHide: true,
          encoding: "utf8",
        });
        if (diffChk.status !== 0) {
          throw httpError(400, `Trial merge git diff --check failed: ${(diffChk.stderr || diffChk.stdout || "").trim()}`);
        }
      }
    } finally {
      unmountAllJunctions(trialWt);
      spawnSync("git", ["-C", repoRoot, "worktree", "remove", "--force", trialWt], { shell: false, windowsHide: true });
      try {
        rmSync(trialWt, { recursive: true, force: true });
      } catch {}
    }

    // Persist prePromoteCommit recovery anchor BEFORE mutating git HEAD.
    store.tx(() => {
      const pendingAnchor = buildValidatedCandidate({
        ...existing,
        prePromoteCommit: commitSha,
        metadata: {
          ...(existing.metadata || {}),
          promotionPending: true,
          targetCommit: targetCommitOid,
        },
        updatedAt: iso(),
      });
      store.upsertRsiCandidate(pendingAnchor);
    });

    const mergeRes = spawnSync("git", ["-C", repoRoot, "merge", "--ff-only", targetCommitOid], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (mergeRes.status !== 0) {
      store.tx(() => {
        const revertedMeta = { ...(existing.metadata || {}) };
        delete revertedMeta.promotionPending;
        delete revertedMeta.targetCommit;
        store.upsertRsiCandidate(
          buildValidatedCandidate({
            ...existing,
            prePromoteCommit: existing.prePromoteCommit || null,
            metadata: revertedMeta,
            updatedAt: iso(),
          }),
        );
      });
      throw httpError(400, `git merge --ff-only "${targetCommitOid}" failed: ${(mergeRes.stderr || mergeRes.stdout || "").trim()}`);
    }
    mergeState = "merged_ff_only";
    mergedCommit = resolveGitCommitShaStrict(repoRoot);
  }

  const finalMetadata = {
    ...(existing.metadata || {}),
    mergeState,
    ...(mergedCommit ? { mergedCommit } : {}),
  };
  delete finalMetadata.promotionPending;
  delete finalMetadata.targetCommit;

  const promoted = buildValidatedCandidate(
    {
      ...existing,
      status: "promoted",
      humanApproved: approved,
      prePromoteCommit: commitSha,
      metadata: finalMetadata,
      updatedAt: iso(),
    },
    { strictAudit: true },
  );

  const run = {
    id: `rsi-run-${randomUUID().slice(0, 12)}`,
    candidateId: promoted.id,
    kind: "promote",
    baselineScore: promoted.baselineScore,
    candidateScore: promoted.candidateScore,
    regressions: promoted.regressions,
    touchesHarness: false,
    metrics: {
      baselineScore: promoted.baselineScore,
      candidateScore: promoted.candidateScore,
      mergeState,
      ...(mergedCommit ? { mergedCommit } : {}),
    },
    audit: promoted.audit,
    commitSha,
    note: `Promoted ${promoted.tier} candidate (${mergeState}, prePromoteCommit=${commitSha.slice(0, 8)}).`,
    createdAt: iso(),
  };

  try {
    store.tx(() => {
      store.upsertRsiCandidate(promoted);
      store.insertRsiRun(run);
      if (missionId) {
        const m = store.getMission(missionId);
        if (m && !m.isShowcase) {
          store.recordEvent(m.id, "coordinator", "rsi_promoted", {
            candidateId: promoted.id,
            prePromoteCommit: commitSha,
            tier: promoted.tier,
            mergeState,
            ...(mergedCommit ? { mergedCommit } : {}),
          });
        }
      }
    });
  } catch (err) {
    if (mergeState === "merged_ff_only") {
      spawnSync("git", ["-C", repoRoot, "reset", "--hard", commitSha], { shell: false, windowsHide: true });
    }
    throw err;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    mergeState,
    mergedCommit,
    candidate: promoted,
    run,
  };
}

/**
 * Roll back a promoted RSI candidate to `prePromoteCommit`, requiring `applyGitReset: true`
 * and exact `HEAD === mergedCommit` verification for `merged_ff_only` promotions.
 */
export async function rollbackRsiCandidate(
  store,
  candidateId,
  { gitResetFn = null, repoRoot = null, applyGitReset = false, missionId = null } = {},
) {
  const existing = store.getRsiCandidate(candidateId);
  if (!existing) throw httpError(404, `Unknown RSI candidate "${candidateId}".`);
  if (!["promoted", "rolled_back"].includes(existing.status) && existing.metadata?.promotionPending !== true) {
    throw httpError(
      400,
      `Candidate "${candidateId}" must be in "promoted" state to roll back (currently "${existing.status}").`,
    );
  }
  if (!existing.prePromoteCommit || !HEX_SHA_RE.test(String(existing.prePromoteCommit))) {
    throw httpError(400, `Candidate "${candidateId}" has no recorded prePromoteCommit SHA to roll back to.`);
  }

  const requiresGitReset = existing.metadata?.mergeState === "merged_ff_only" || Boolean(existing.metadata?.mergedCommit);
  if (requiresGitReset && typeof gitResetFn !== "function" && applyGitReset !== true) {
    throw httpError(
      400,
      `Candidate "${candidateId}" was merged via git (${existing.metadata?.mergeState}); rollback requires applyGitReset: true and repoRoot.`,
    );
  }

  let gitResult = "recorded";
  if (typeof gitResetFn === "function") {
    await gitResetFn(existing.prePromoteCommit, existing);
    gitResult = "gitResetFn";
  } else if (applyGitReset === true) {
    if (!repoRoot || !existsSync(path.join(repoRoot, ".git"))) {
      throw httpError(400, `applyGitReset requires a valid git repository at repoRoot ("${repoRoot || ""}").`);
    }
    const dirtyCheck = spawnSync("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (dirtyCheck.status !== 0 || (dirtyCheck.stdout || "").trim().length > 0) {
      throw httpError(400, `Refusing git reset --hard: repository "${repoRoot}" has uncommitted tracked changes.`);
    }
    const currentHead = resolveGitCommitShaStrict(repoRoot);
    if (existing.metadata?.mergedCommit) {
      if (currentHead.toLowerCase() !== String(existing.metadata.mergedCommit).toLowerCase()) {
        throw httpError(
          400,
          `Refusing git reset --hard: HEAD (${currentHead.slice(0, 12)}) does not match promoted mergedCommit (${String(existing.metadata.mergedCommit).slice(0, 12)}).`,
        );
      }
    }
    const ancestorCheck = spawnSync("git", ["-C", repoRoot, "merge-base", "--is-ancestor", existing.prePromoteCommit, "HEAD"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (ancestorCheck.status !== 0) {
      throw httpError(
        400,
        `Refusing git reset --hard: commit "${existing.prePromoteCommit}" is not an ancestor of HEAD in "${repoRoot}".`,
      );
    }
    const r = spawnSync("git", ["-C", repoRoot, "reset", "--hard", existing.prePromoteCommit], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (r.status !== 0) {
      throw httpError(400, `git reset --hard failed: ${(r.stderr || r.stdout || "").trim()}`);
    }
    gitResult = "git_reset_hard";
  }

  const nextMeta = { ...(existing.metadata || {}) };
  delete nextMeta.promotionPending;
  delete nextMeta.targetCommit;

  const rolledBack = buildValidatedCandidate({
    ...existing,
    status: "rolled_back",
    metadata: nextMeta,
    updatedAt: iso(),
  });

  const run = {
    id: `rsi-run-${randomUUID().slice(0, 12)}`,
    candidateId: rolledBack.id,
    kind: "rollback",
    baselineScore: rolledBack.baselineScore,
    candidateScore: rolledBack.candidateScore,
    regressions: rolledBack.regressions,
    touchesHarness: rolledBack.touchesHarness,
    metrics: { restoredCommit: rolledBack.prePromoteCommit, mode: gitResult },
    audit: rolledBack.audit,
    commitSha: rolledBack.prePromoteCommit,
    note: `Rolled back candidate to prePromoteCommit=${rolledBack.prePromoteCommit.slice(0, 8)} (${gitResult}).`,
    createdAt: iso(),
  };

  store.tx(() => {
    store.upsertRsiCandidate(rolledBack);
    store.insertRsiRun(run);
    if (missionId) {
      const m = store.getMission(missionId);
      if (m && !m.isShowcase) {
        store.recordEvent(m.id, "coordinator", "rsi_rolled_back", {
          candidateId: rolledBack.id,
          restoredCommit: rolledBack.prePromoteCommit,
        });
      }
    }
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    candidate: rolledBack,
    restoredCommit: rolledBack.prePromoteCommit,
    run,
  };
}

/** Return cached RSI digest, benchmark snapshot, candidates, and runs (auto-seeding showcase state if empty). */
export function getRsiOverview(store, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const seeded = seedShowcaseRsiIfEmpty(store, { repoRoot });
  const runs = store.listRsiRuns(null, 25);
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    digest: seeded.digest,
    benchmark: seeded.benchmark,
    candidates: seeded.candidates,
    runs,
  };
}

/** Lightweight read-only summary for GET /api/state without triggering heavy scans. */
export function getRsiSummary(store) {
  const candidates = store.listRsiCandidates();
  const digest = store.getRsiKv("latest_digest");
  const benchmark = store.getRsiKv("latest_benchmark");
  return {
    schemaVersion: SCHEMA_VERSION,
    candidateCount: candidates.length,
    pendingAuditCount: candidates.filter((c) => c.status === "evaluated_pending_audit").length,
    promotedCount: candidates.filter((c) => c.status === "promoted").length,
    auditedCount: candidates.filter((c) => c.status === "audited").length,
    selfSandboxCount: candidates.filter((c) => c.tier === "self_sandbox").length,
    proposalOnlyCount: candidates.filter((c) => c.tier === "proposal_only").length,
    latestScore: benchmark?.score ?? null,
    maxScore: benchmark?.maxScore ?? 100,
    totalSessions: digest?.totalSessions ?? 0,
    cloudOffloadPct: digest?.cloudOffloadPct ?? 0,
    freePoolPct: digest?.freePoolPct ?? 0,
    wentQuietCount: digest?.wentQuietQuestions?.length ?? 0,
  };
}
