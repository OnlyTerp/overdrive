import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive } from "./compute.mjs";
import { parseNameStatusZ } from "./diff.mjs";
import { fileMatchesAnyGlob, normalizeRelPattern } from "./partition.mjs";
import {
  defaultCloudLedgerDir as resolveDefaultCloudLedgerDir,
  defaultConnectAnythingBin,
  defaultDevinVmBridge,
  defaultWorktreeRoot,
} from "./paths.mjs";
import { verifyLaneRegionContainment } from "./seam.mjs";
import { CLOUD_PROVIDERS } from "./ui-contracts.mjs";
import {
  classifyUntrackedPaths,
  DEFAULT_IGNORE_UNTRACKED_GLOBS,
  unmountAllJunctions,
} from "./worktree.mjs";

export const DEFAULT_CLAUDE_CLOUD_CAPS = Object.freeze({
  "claude-opus-5-5": 10,
  "claude-sonnet-5-5": 10,
  "fable-2": 20,
});

export const DEFAULT_CONNECT_ANYTHING_BIN = defaultConnectAnythingBin();
export const DEFAULT_DEVIN_VM_BRIDGE = defaultDevinVmBridge();

export function defaultCloudLedgerDir() {
  return resolveDefaultCloudLedgerDir();
}

export function defaultClaudeCloudScript() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, ".agents", "skills", "claude-cloud", "claude-cloud.ps1");
}

const SECRET_CHECK_PATTERNS = [
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?=$))/g },
  { name: "api_key_sk", re: /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g },
  { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "devin_token", re: /\bdevin-session-token\$[^\s"']+/g },
  {
    name: "url_credentials",
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@"'`]*:[^/\s@"'`]+@(?:localhost|\[[0-9a-f:]+\]|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9.-]+)(?::\d+)?/gi,
  },
  {
    name: "http_url_userinfo",
    re: /\b(?:https?|git\+https?):\/\/[^/\s@"'`]+@(?:localhost|\[[0-9a-f:]+\]|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9.-]+)(?::\d+)?/gi,
  },
  {
    name: "env_secret_assignment",
    re: /\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|OAUTH_TOKEN|PRIVATE_KEY|PASSWORD|SECRET|TOKEN)\s*=\s*['"]?[^\s'"`]{6,}['"]?/g,
  },
];

const DOTENV_FILE_RE = /(?:^|[\s"'`\\/])\.env(?:\.(?:local|production|prod|development|dev|staging|test))?(?=$|[\s"'`:,])/i;
const SENSITIVE_ATTACH_EXTS = new Set([".pem", ".key", ".p12", ".pfx"]);
const SENSITIVE_ATTACH_NAMES = new Set([
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "credentials.json",
]);
const SENSITIVE_PATH_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const ATTACH_SCAN_CHUNK_BYTES = 256 * 1024;
const ATTACH_SCAN_OVERLAP_BYTES = 8 * 1024;
const MAX_ATTACH_STREAM_SCAN_BYTES = 64 * 1024 * 1024;
const HTTP_USERINFO_SCHEMES = new Set(["http", "https", "git+http", "git+https", "ftp", "ftps"]);

function scanTextPatternsOnly(str) {
  const hits = [];
  for (const { name, re } of SECRET_CHECK_PATTERNS) {
    const rx = new RegExp(re.source, re.flags.replace("g", ""));
    if (rx.test(str)) hits.push(name);
  }
  return hits;
}

/** Detect embedded credentials/userinfo in a git remote or repository URL. */
export function detectRepoUrlCredentials(rawRepo) {
  const s = String(rawRepo || "").trim();
  if (!s) return [];
  const hits = [];
  const schemeMatch = s.match(/^([a-z][a-z0-9+.-]*):\/\/([^/\s]+)([/?#].*)?$/i);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const authority = schemeMatch[2];
    const atIdx = authority.lastIndexOf("@");
    if (atIdx !== -1) {
      const userinfo = authority.slice(0, atIdx);
      if (HTTP_USERINFO_SCHEMES.has(scheme)) {
        if (userinfo.length > 0) hits.push("repo_url_credentials");
      } else if (userinfo.includes(":") || scanTextPatternsOnly(userinfo).length > 0) {
        hits.push("repo_url_credentials");
      }
    }
  } else {
    const scpMatch = s.match(/^([^/\s@]+)@([^/\s:]+):(.+)$/);
    if (scpMatch) {
      const userinfo = scpMatch[1];
      if (userinfo.includes(":") || scanTextPatternsOnly(userinfo).length > 0) {
        hits.push("repo_url_credentials");
      }
    }
  }
  for (const h of scanTextPatternsOnly(s)) {
    hits.push(`repo_url_secret:${h}`);
  }
  return Array.from(new Set(hits));
}

/** Strip embedded URL userinfo/passwords from a repository URL while keeping safe host/path intact. */
export function stripRepoUrlCredentials(rawRepo) {
  const s = String(rawRepo || "").trim();
  if (!s) return s;
  const schemeMatch = s.match(/^([a-z][a-z0-9+.-]*):\/\/([^/\s]+)([/?#].*)?$/i);
  if (schemeMatch) {
    const schemeRaw = schemeMatch[1];
    const scheme = schemeRaw.toLowerCase();
    const authority = schemeMatch[2];
    const rest = schemeMatch[3] || "";
    const atIdx = authority.lastIndexOf("@");
    if (atIdx !== -1) {
      const userinfo = authority.slice(0, atIdx);
      const hostPort = authority.slice(atIdx + 1);
      if (HTTP_USERINFO_SCHEMES.has(scheme)) {
        return `${schemeRaw}://${hostPort}${rest}`;
      }
      const colonIdx = userinfo.indexOf(":");
      const userOnly = colonIdx === -1 ? userinfo : userinfo.slice(0, colonIdx);
      if (userOnly && scanTextPatternsOnly(userOnly).length === 0) {
        return `${schemeRaw}://${userOnly}@${hostPort}${rest}`;
      }
      return `${schemeRaw}://${hostPort}${rest}`;
    }
    return s;
  }
  const scpMatch = s.match(/^([^/\s@]+)@([^/\s:]+):(.+)$/);
  if (scpMatch) {
    const userinfo = scpMatch[1];
    const host = scpMatch[2];
    const rest = scpMatch[3];
    const colonIdx = userinfo.indexOf(":");
    const userOnly = colonIdx === -1 ? userinfo : userinfo.slice(0, colonIdx);
    if (userOnly && scanTextPatternsOnly(userOnly).length === 0) {
      return `${userOnly}@${host}:${rest}`;
    }
    return `${host}:${rest}`;
  }
  return s;
}

function sanitizeKeyPart(raw) {
  return String(raw || "unknown")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 48) || "unknown";
}

function attemptRecordPath(missionSlug, laneId, provider, ledgerDir) {
  const hash = createHash("sha256")
    .update(`${String(missionSlug)}\0${String(laneId)}\0${String(provider)}`)
    .digest("hex")
    .slice(0, 12);
  const file = `${sanitizeKeyPart(missionSlug)}__${sanitizeKeyPart(laneId)}__${sanitizeKeyPart(provider)}__${hash}.json`;
  return path.join(ledgerDir, file);
}

function sha256FileLocal(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function normalizeRelSafe(raw) {
  if (!raw || typeof raw !== "string") return "";
  try {
    return normalizeRelPattern(raw);
  } catch {
    return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  }
}

function writeJsonAtomic(filePath, data) {
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function makeAlreadyAttemptedError(key, recordPath, existingRecord = null) {
  let previous = existingRecord;
  if (!previous && recordPath && existsSync(recordPath)) {
    try {
      previous = JSON.parse(readFileSync(recordPath, "utf8"));
    } catch {
      previous = { key, status: "unknown" };
    }
  }
  const err = new Error(
    `CLOUD_SPAWN_ALREADY_ATTEMPTED: "${key}" already has ledger status "${previous?.status || "reserved"}" at ${recordPath}. Never auto-retried; pass forceRetry: true to explicitly override.`,
  );
  err.code = "CLOUD_SPAWN_ALREADY_ATTEMPTED";
  err.attemptKey = key;
  err.recordPath = recordPath;
  err.existingRecord = previous;
  return err;
}

function buildCanonicalLedgerKeys(missionKey, missionSlug, laneId, provider, resolvedLedgerDir) {
  const candidates = [String(missionKey)];
  if (missionSlug && String(missionSlug) !== String(missionKey)) {
    candidates.push(String(missionSlug));
  }
  const byPath = new Map();
  for (const k of candidates) {
    const recordPath = attemptRecordPath(k, laneId, provider, resolvedLedgerDir);
    if (!byPath.has(recordPath)) {
      byPath.set(recordPath, { missionKeyPart: k, recordPath, isPrimary: k === String(missionKey) });
    } else if (k === String(missionKey)) {
      byPath.get(recordPath).isPrimary = true;
    }
  }
  return Array.from(byPath.values()).sort((a, b) => a.recordPath.localeCompare(b.recordPath));
}

/** Scan outbound prompt/attachments for `.env` payloads, sensitive filenames, or unredacted private tokens. */
export function scanForSecrets(text, attachFiles = []) {
  const hits = [];
  const str = String(text || "");
  for (const { name, re } of SECRET_CHECK_PATTERNS) {
    const rx = new RegExp(re.source, re.flags.replace("g", ""));
    if (rx.test(str)) hits.push(name);
  }
  if (DOTENV_FILE_RE.test(str)) {
    hits.push("dotenv_reference");
  }
  for (const f of Array.isArray(attachFiles) ? attachFiles : []) {
    const rawPath = String(f || "").trim();
    if (!rawPath) continue;
    const base = path.basename(rawPath).toLowerCase();
    const ext = path.extname(base);
    const isDotenvFile =
      base === ".env" || (base.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(base));
    const isSensitiveName = SENSITIVE_ATTACH_EXTS.has(ext) || SENSITIVE_ATTACH_NAMES.has(base);
    if (isDotenvFile) {
      hits.push(`dotenv_file:${base}`);
    }
    if (isSensitiveName) {
      hits.push(`sensitive_file:${base}`);
    }

    let fd = null;
    try {
      fd = openSync(rawPath, "r");
      const st = fstatSync(fd);
      if (!st.isFile()) {
        hits.push(`attach_unreadable:${base || rawPath}`);
      } else if (st.size > MAX_ATTACH_STREAM_SCAN_BYTES) {
        hits.push(`attach_too_large_unscanned:${base || rawPath}`);
      } else if (st.size > 0) {
        const chunkBuf = Buffer.allocUnsafe(Math.min(st.size, ATTACH_SCAN_CHUNK_BYTES));
        let tailBuf = Buffer.alloc(0);
        let fileOffset = 0;
        const foundNames = new Set();
        let foundDotenv = false;
        while (fileOffset < st.size) {
          const toRead = Math.min(chunkBuf.length, st.size - fileOffset);
          let bytesRead = 0;
          while (bytesRead < toRead) {
            const n = readSync(fd, chunkBuf, bytesRead, toRead - bytesRead, fileOffset + bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
          if (bytesRead <= 0) break;
          const curSlice = chunkBuf.subarray(0, bytesRead);
          const windowBuf = tailBuf.length > 0 ? Buffer.concat([tailBuf, curSlice]) : curSlice;
          const content = windowBuf.toString("utf8");
          for (const { name, re } of SECRET_CHECK_PATTERNS) {
            if (foundNames.has(name)) continue;
            const rx = new RegExp(re.source, re.flags.replace("g", ""));
            if (rx.test(content)) {
              foundNames.add(name);
              hits.push(`attach_secret:${name}`);
            }
          }
          if (!foundDotenv && DOTENV_FILE_RE.test(content)) {
            foundDotenv = true;
            hits.push(`attach_dotenv:${base || "file"}`);
          }
          fileOffset += bytesRead;
          if (fileOffset < st.size) {
            const keepLen = Math.min(ATTACH_SCAN_OVERLAP_BYTES, windowBuf.length);
            tailBuf = Buffer.from(windowBuf.subarray(windowBuf.length - keepLen));
          }
        }
      }
    } catch (err) {
      const looksSensitive =
        isDotenvFile ||
        isSensitiveName ||
        rawPath
          .replaceAll("\\", "/")
          .toLowerCase()
          .split("/")
          .some((seg) => SENSITIVE_PATH_SEGMENTS.has(seg) || seg.includes("secret") || seg.includes("credential"));
      if (err?.code !== "ENOENT" || looksSensitive) {
        hits.push(`attach_unreadable:${base || rawPath}`);
      }
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
  }
  return Array.from(new Set(hits));
}

/** Redact recognized credential patterns from outbound text. */
export function redactSecrets(text) {
  let out = String(text || "");
  for (const { re } of SECRET_CHECK_PATTERNS) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    out = out.replace(new RegExp(re.source, flags), "<redacted>");
  }
  return out;
}

function resolveClaudeCap(model, explicitCap) {
  if (typeof explicitCap === "number" && Number.isFinite(explicitCap) && explicitCap > 0) {
    return explicitCap;
  }
  const m = String(model || "claude-opus-5-5").toLowerCase();
  if (m.includes("fable")) return DEFAULT_CLAUDE_CLOUD_CAPS["fable-2"];
  if (m.includes("sonnet")) return DEFAULT_CLAUDE_CLOUD_CAPS["claude-sonnet-5-5"];
  return DEFAULT_CLAUDE_CLOUD_CAPS["claude-opus-5-5"];
}

function normalizeClaudeModelArg(model) {
  const m = String(model || "claude-opus-5-5").trim();
  const lower = m.toLowerCase();
  if (lower === "fable" || lower === "fable-2") return "fable";
  if (lower === "opus" || lower === "claude-opus-5-5") return "opus";
  if (lower === "sonnet" || lower === "claude-sonnet-5-5") return "sonnet";
  return m;
}

function defaultRunner(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: opts.timeout ?? 180_000,
    ...opts,
  });
}

function tryGitRemoteUrl(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) return null;
  const r = spawnSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (r.status !== 0) return null;
  const url = String(r.stdout || "").trim();
  return url || null;
}

function parseJsonSafe(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const lines = s.split(/\r?\n/).reverse();
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith("{") && t.endsWith("}")) {
        try {
          return JSON.parse(t);
        } catch {}
      }
    }
    return null;
  }
}

function acquireLedgerLock(recordPath, key, { lockedStatus = "dispatch_locked" } = {}) {
  const lockPath = `${recordPath}.lock`;
  const reclaimLockPath = `${recordPath}.reclaim.lock`;
  const lockToken = randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  const lockPayload = JSON.stringify({ pid: process.pid, key, token: lockToken, at: now });
  const tryAcquireLock = () => {
    writeFileSync(lockPath, lockPayload, {
      encoding: "utf8",
      flag: "wx",
    });
  };
  try {
    tryAcquireLock();
  } catch (err) {
    if (err?.code === "EEXIST") {
      let reclaimed = false;
      let reclaimHeld = false;
      try {
        // Serialize stale-lock inspection + replacement under an exclusive reclaim lock so
        // concurrent callers inspecting the same dead lock can NEVER displace a live winner.
        writeFileSync(reclaimLockPath, JSON.stringify({ pid: process.pid, key, token: lockToken, at: now }), {
          encoding: "utf8",
          flag: "wx",
        });
        reclaimHeld = true;
        try {
          const existingLock = JSON.parse(readFileSync(lockPath, "utf8"));
          const ownerPid = Number(existingLock?.pid);
          if (Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid !== process.pid && !isPidAlive(ownerPid)) {
            try {
              unlinkSync(lockPath);
            } catch {}
            tryAcquireLock();
            reclaimed = true;
          }
        } catch {}
      } catch (reclaimErr) {
        if (reclaimErr?.code === "EEXIST") {
          try {
            const existingReclaim = JSON.parse(readFileSync(reclaimLockPath, "utf8"));
            const rPid = Number(existingReclaim?.pid);
            if (Number.isInteger(rPid) && rPid > 0 && rPid !== process.pid && !isPidAlive(rPid)) {
              try {
                unlinkSync(reclaimLockPath);
              } catch {}
            }
          } catch {}
        }
      } finally {
        if (reclaimHeld) {
          try {
            const cur = JSON.parse(readFileSync(reclaimLockPath, "utf8"));
            if (cur?.token === lockToken) unlinkSync(reclaimLockPath);
          } catch {}
        }
      }
      if (!reclaimed) {
        throw makeAlreadyAttemptedError(key, recordPath, { key, status: lockedStatus });
      }
    } else {
      throw err;
    }
  }
  let lockHeld = true;
  const release = () => {
    if (!lockHeld) return;
    lockHeld = false;
    try {
      const cur = JSON.parse(readFileSync(lockPath, "utf8"));
      if (cur?.token === lockToken) {
        unlinkSync(lockPath);
      }
    } catch {}
  };
  return { lockPath, lockToken, release };
}

/**
 * Atomically claim a single-attempt idempotency record (`reserved`) on disk BEFORE spawning a billed cloud turn.
 * Always serializes through `${recordPath}.lock` (both initial and `forceRetry: true`) so concurrent retries
 * can never race an in-flight initial dispatch. Throws `CLOUD_SPAWN_ALREADY_ATTEMPTED` on duplicate claim unless `forceRetry: true`.
 */
export function claimSingleAttemptKey(
  missionSlug,
  laneId,
  provider,
  ledgerDir = defaultCloudLedgerDir(),
  { forceRetry = false, holdLock = false, metadata = {} } = {},
) {
  if (!missionSlug || !laneId || !provider) {
    throw new Error("claimSingleAttemptKey requires missionSlug, laneId, and provider.");
  }
  const resolvedDir = path.resolve(ledgerDir || defaultCloudLedgerDir());
  mkdirSync(resolvedDir, { recursive: true });
  const recordPath = attemptRecordPath(missionSlug, laneId, provider, resolvedDir);
  const key = `${missionSlug}:${laneId}:${provider}`;
  const now = new Date().toISOString();

  const lock = acquireLedgerLock(recordPath, key, {
    lockedStatus: forceRetry ? "force_retry_locked" : "dispatch_locked",
  });
  let record;
  try {
    if (!forceRetry) {
      record = {
        key,
        missionSlug: String(missionSlug),
        laneId: String(laneId),
        provider: String(provider),
        status: "reserved",
        retryCount: 0,
        forcedRetry: false,
        createdAt: now,
        updatedAt: now,
        ...metadata,
      };
      try {
        writeFileSync(recordPath, JSON.stringify(record, null, 2), {
          encoding: "utf8",
          flag: "wx",
        });
      } catch (err) {
        if (err?.code === "EEXIST") {
          throw makeAlreadyAttemptedError(key, recordPath);
        }
        throw err;
      }
    } else {
      let previous = null;
      if (existsSync(recordPath)) {
        try {
          previous = JSON.parse(readFileSync(recordPath, "utf8"));
        } catch {
          previous = { key, status: "unknown" };
        }
      }
      record = {
        key,
        missionSlug: String(missionSlug),
        laneId: String(laneId),
        provider: String(provider),
        status: "reserved",
        retryCount: previous ? Number(previous.retryCount || 0) + 1 : 0,
        forcedRetry: Boolean(previous),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
        ...metadata,
      };
      writeJsonAtomic(recordPath, record);
    }
  } catch (err) {
    lock.release();
    throw err;
  }
  if (!holdLock) {
    lock.release();
  }

  const update = (patch = {}) => {
    const next = {
      ...record,
      ...patch,
      key,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(recordPath, next);
    Object.assign(record, next);
    return next;
  };

  return {
    ok: true,
    claimed: true,
    key,
    attemptKey: key,
    status: record.status,
    recordPath,
    record,
    update,
    release: lock.release,
  };
}

function buildDevinVmSpawnPayload({ platform = "linux", mode = undefined, repo = "" } = {}) {
  const payload = { platform };
  const cleanRepo = String(repo || "").trim();
  if (/^https?:|^git@/.test(cleanRepo)) {
    payload.repo = cleanRepo;
  }
  if (mode) {
    payload.mode = mode;
  }
  return payload;
}

/**
 * Dispatch a cloud worker for one lane with hard no-double-spend ledger protection,
 * `cloud/<slug>-<lane>` branch instruction binding, and strict secret redaction checks.
 */
export function dispatchCloudWorker(
  store,
  missionId,
  laneId,
  {
    provider = "claude-cloud",
    branchName,
    outputBranch,
    account,
    model,
    prompt,
    repo,
    attachFiles = [],
    cap,
    forceRetry = false,
    dryRun = false,
    redactSecrets: allowRedact = false,
    ledgerDir = defaultCloudLedgerDir(),
    runner,
    scriptPath,
    connectAnythingPath = defaultConnectAnythingBin() || "connect-anything",
    bridgePath = defaultDevinVmBridge(),
    command = undefined,
    cwd = undefined,
    platform = "linux",
    mode = "acp-idle",
    keepAlive = false,
    timeoutMs = 180_000,
  } = {},
) {
  if (!CLOUD_PROVIDERS.includes(provider)) {
    throw new Error(`Unsupported cloud provider "${provider}". Expected one of: ${CLOUD_PROVIDERS.join(", ")}`);
  }
  const mission = store?.getMission ? store.getMission(missionId) : null;
  const lane = mission?.lanes?.find((l) => l.id === laneId) || null;
  const slug = mission?.slug || sanitizeKeyPart(missionId);
  const missionKey = mission?.id || missionId;
  if (!missionKey || !laneId) {
    throw new Error("dispatchCloudWorker requires missionId and laneId.");
  }

  const targetOutputBranch =
    outputBranch ||
    (branchName && String(branchName).startsWith("cloud/") ? String(branchName) : `cloud/${slug}-${laneId}`);
  const baseBranch = branchName && !String(branchName).startsWith("cloud/") ? String(branchName) : "main";

  const rawCommand = command !== undefined && command !== null ? String(command) : undefined;
  const basePrompt =
    String(prompt || "").trim() ||
    String(lane?.brief || "").trim() ||
    String(lane?.title || "").trim() ||
    (provider === "devin-vm" && rawCommand ? `Execute in Devin VM: ${rawCommand}` : "");
  if (!basePrompt) {
    throw new Error(`dispatchCloudWorker requires a non-empty prompt for lane "${laneId}".`);
  }

  const rawRepoTarget = repo || tryGitRemoteUrl(mission?.repoRoot) || mission?.repoRoot || "local-repo";
  const textHits = scanForSecrets(`${basePrompt}\n${rawCommand || ""}`, []);
  const attachHits = scanForSecrets("", attachFiles);
  const repoHits = detectRepoUrlCredentials(rawRepoTarget);
  const secretHits = Array.from(new Set([...textHits, ...attachHits, ...repoHits]));
  if (secretHits.length > 0 && !allowRedact) {
    const err = new Error(
      `CLOUD_SECRET_REDACTION_BLOCKED: refusing to forward secret/dotenv/credential material (${secretHits.join(", ")}) to cloud provider "${provider}".`,
    );
    err.code = "CLOUD_SECRET_REDACTION_BLOCKED";
    err.hits = secretHits;
    throw err;
  }
  if (allowRedact && attachHits.length > 0) {
    const err = new Error(
      `CLOUD_SECRET_REDACTION_BLOCKED: refusing to forward attached files containing secrets or sensitive filenames (${attachHits.join(", ")}) because raw attachments cannot be redacted in place.`,
    );
    err.code = "CLOUD_SECRET_REDACTION_BLOCKED";
    err.hits = secretHits;
    throw err;
  }
  if (allowRedact && secretHits.some((h) => h.startsWith("dotenv"))) {
    const err = new Error(
      `CLOUD_SECRET_REDACTION_BLOCKED: refusing to forward .env file or dotenv reference to cloud provider "${provider}".`,
    );
    err.code = "CLOUD_SECRET_REDACTION_BLOCKED";
    err.hits = secretHits;
    throw err;
  }

  const repoTarget = allowRedact ? stripRepoUrlCredentials(rawRepoTarget) : rawRepoTarget;
  if (allowRedact) {
    const remainingRepoHits = detectRepoUrlCredentials(repoTarget);
    if (remainingRepoHits.length > 0) {
      const err = new Error(
        `CLOUD_SECRET_REDACTION_BLOCKED: repository target still contains unredacted secret material (${remainingRepoHits.join(", ")}) after stripping URL credentials.`,
      );
      err.code = "CLOUD_SECRET_REDACTION_BLOCKED";
      err.hits = remainingRepoHits;
      throw err;
    }
  }

  const safePrompt = allowRedact ? redactSecrets(basePrompt) : basePrompt;
  const safeCommand = rawCommand !== undefined ? (allowRedact ? redactSecrets(rawCommand) : rawCommand) : undefined;
  const ownershipText = lane?.ownedGlobs?.length
    ? `\n- Owned files ONLY: ${lane.ownedGlobs.join(", ")}. Never edit frozen shared contracts.`
    : "\n- Stay strictly inside your assigned ownedGlobs and never modify frozen shared contracts.";
  const boundPrompt =
    `${safePrompt}\n\n---\nOVERDRIVE CLOUD WORKER INSTRUCTIONS:\n` +
    `- Push your completed changes ONLY to a new branch named \`${targetOutputBranch}\` (never push or merge to main/master).` +
    ownershipText +
    `\n- End with changed files and exact verification command output.`;

  const resolvedLedgerDir = path.resolve(ledgerDir || defaultCloudLedgerDir());
  const canonicalKeys = buildCanonicalLedgerKeys(missionKey, mission?.slug, laneId, provider, resolvedLedgerDir);
  const expectedPath = (canonicalKeys.find((k) => k.isPrimary) || canonicalKeys[0]).recordPath;

  const resolvedModel = model || lane?.worker?.model || (provider === "claude-cloud" ? "claude-opus-5-5" : undefined);
  const resolvedCap = provider === "claude-cloud" ? resolveClaudeCap(resolvedModel, cap) : null;
  const claudeScript = scriptPath || defaultClaudeCloudScript();
  const useClaudeScript = provider === "claude-cloud" && (Boolean(scriptPath) || existsSync(claudeScript));

  let cmd;
  let args;
  const vmSpawnPayload = provider === "devin-vm" ? buildDevinVmSpawnPayload({ platform, mode, repo: repoTarget }) : null;
  if (provider === "devin-vm") {
    cmd = process.execPath;
    args = [bridgePath || "devin-vm", "call", "vm_spawn", "--json", JSON.stringify(vmSpawnPayload)];
  } else if (useClaudeScript) {
    const psExe = process.platform === "win32" ? "powershell.exe" : "pwsh";
    args = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      claudeScript,
      "spawn",
      "-Repo",
      repoTarget,
      "-Branch",
      baseBranch,
      "-Model",
      normalizeClaudeModelArg(resolvedModel),
      "-Prompt",
      boundPrompt,
      "-Name",
      `${slug}-${laneId}`.slice(0, 48),
      "-Cap",
      String(resolvedCap),
    ];
    if (account) args.push("-Route", String(account));
    cmd = psExe;
  } else {
    cmd = process.execPath;
    args = [connectAnythingPath, "spawn", provider];
    if (repoTarget && repoTarget !== "local-repo") args.push("--repo", String(repoTarget));
    if (baseBranch) args.push("--branch", baseBranch);
    if (resolvedModel) args.push("--model", String(resolvedModel));
    if (account) args.push("--account", String(account));
    args.push("--wait", "0", "--", boundPrompt);
  }

  if (dryRun) {
    if (!forceRetry) {
      for (const entry of canonicalKeys) {
        if (existsSync(entry.recordPath)) {
          throw makeAlreadyAttemptedError(`${entry.missionKeyPart}:${laneId}:${provider}`, entry.recordPath);
        }
      }
    }
    return {
      ok: true,
      dryRun: true,
      wouldSpawn: true,
      attemptKey: `${missionKey}:${laneId}:${provider}`,
      ledgerPath: expectedPath,
      ledgerWritten: false,
      provider,
      model: resolvedModel || null,
      cap: resolvedCap,
      account: account || null,
      outputBranch: targetOutputBranch,
      baseBranch,
      repo: repoTarget,
      secretHits,
      commandPreview: {
        cmd,
        args,
        argsCount: args.length,
        ...(vmSpawnPayload ? { payload: vmSpawnPayload } : {}),
        runnerKind: provider === "devin-vm" ? "devin-vm" : useClaudeScript ? "claude-cloud.ps1" : "connect-anything",
      },
      boundPrompt,
    };
  }

  // Fail closed on empty devin-vm commands when keepAlive is false BEFORE runner checks or ledger writes
  // so no billed idle VM is ever spawned and no ledger entry blocks a follow-up call.
  if (provider === "devin-vm" && !keepAlive && (!safeCommand || !safeCommand.trim())) {
    const err = new Error(
      `DEVIN_VM_COMMAND_REQUIRED: devin-vm dispatch for lane "${laneId}" requires a non-empty command when keepAlive is false.`,
    );
    err.code = "DEVIN_VM_COMMAND_REQUIRED";
    throw err;
  }

  // Validate required local runner binaries BEFORE claiming any single-attempt ledger key.
  if (!runner) {
    if (provider === "devin-vm") {
      if (!bridgePath || !existsSync(bridgePath)) {
        const err = new Error(
          bridgePath
            ? `Devin VM bridge not found at "${bridgePath}".`
            : "Devin VM bridge not configured (set OVERDRIVE_DEVIN_VM_BRIDGE or ~/.overdrive/config.json).",
        );
        err.code = "CLOUD_RUNNER_MISSING";
        throw err;
      }
    } else if (useClaudeScript) {
      if (!claudeScript || !existsSync(claudeScript)) {
        const err = new Error(`Claude cloud script not found at "${claudeScript}".`);
        err.code = "CLOUD_RUNNER_MISSING";
        throw err;
      }
    } else {
      if (!connectAnythingPath || !existsSync(connectAnythingPath)) {
        const err = new Error(`Cloud runner not found at "${connectAnythingPath}".`);
        err.code = "CLOUD_RUNNER_MISSING";
        throw err;
      }
    }
  }

  // Two-phase atomic ledger locking across missionKey and distinct mission.slug in canonical sorted order.
  // Phase 1 acquires ALL `.lock` files BEFORE touching any ledger JSON (for BOTH initial dispatches and forceRetry)
  // so partial lock failure NEVER corrupts dual-key ledger files and concurrent forceRetry NEVER races an initial dispatch.
  mkdirSync(resolvedLedgerDir, { recursive: true });
  const acquiredLocks = [];
  const releaseAllClaimLocks = () => {
    for (let i = acquiredLocks.length - 1; i >= 0; i--) {
      try {
        acquiredLocks[i].lock.release();
      } catch {}
    }
  };
  try {
    for (const entry of canonicalKeys) {
      const entryKey = `${entry.missionKeyPart}:${laneId}:${provider}`;
      const lock = acquireLedgerLock(entry.recordPath, entryKey, {
        lockedStatus: forceRetry ? "force_retry_locked" : "dispatch_locked",
      });
      acquiredLocks.push({ ...entry, key: entryKey, lock });
    }
  } catch (err) {
    releaseAllClaimLocks();
    throw err;
  }

  // Phase 2 validates non-existence (when !forceRetry) and writes `reserved` records across all locked keys atomically.
  const acquiredClaims = [];
  const rollbackBackups = [];
  try {
    if (!forceRetry) {
      for (const item of acquiredLocks) {
        if (existsSync(item.recordPath)) {
          throw makeAlreadyAttemptedError(item.key, item.recordPath);
        }
      }
    }
    const now = new Date().toISOString();
    for (const item of acquiredLocks) {
      const prevRaw = existsSync(item.recordPath) ? readFileSync(item.recordPath, "utf8") : null;
      rollbackBackups.push({ recordPath: item.recordPath, prevRaw });
      let previous = null;
      if (prevRaw !== null) {
        try {
          previous = JSON.parse(prevRaw);
        } catch {
          previous = { key: item.key, status: "unknown" };
        }
      }
      const record = {
        key: item.key,
        missionSlug: slug,
        laneId: String(laneId),
        provider: String(provider),
        status: "reserved",
        retryCount: forceRetry && previous ? Number(previous.retryCount || 0) + 1 : 0,
        forcedRetry: Boolean(forceRetry && previous),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
        canonicalMissionKey: String(missionKey),
        ...(item.isPrimary ? {} : { aliasOf: String(missionKey) }),
        outputBranch: targetOutputBranch,
        baseBranch,
        model: resolvedModel || null,
        account: account || null,
        cap: resolvedCap,
      };
      if (!forceRetry) {
        writeFileSync(item.recordPath, JSON.stringify(record, null, 2), { encoding: "utf8", flag: "wx" });
      } else {
        writeJsonAtomic(item.recordPath, record);
      }
      const update = (patch = {}) => {
        const next = {
          ...record,
          ...patch,
          key: item.key,
          updatedAt: new Date().toISOString(),
        };
        writeJsonAtomic(item.recordPath, next);
        Object.assign(record, next);
        return next;
      };
      acquiredClaims.push({
        ...item,
        claim: {
          ok: true,
          claimed: true,
          key: item.key,
          attemptKey: item.key,
          status: record.status,
          recordPath: item.recordPath,
          record,
          update,
          release: item.lock.release,
        },
      });
    }
  } catch (err) {
    for (let i = rollbackBackups.length - 1; i >= 0; i--) {
      const b = rollbackBackups[i];
      try {
        if (b.prevRaw === null) {
          if (existsSync(b.recordPath)) unlinkSync(b.recordPath);
        } else {
          const tmpRb = `${b.recordPath}.rb-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
          writeFileSync(tmpRb, b.prevRaw, { encoding: "utf8", flag: "wx" });
          renameSync(tmpRb, b.recordPath);
        }
      } catch {}
    }
    releaseAllClaimLocks();
    throw err;
  }

  const primaryClaimEntry = acquiredClaims.find((ac) => ac.isPrimary) || acquiredClaims[0];
  const claim = {
    ...primaryClaimEntry.claim,
    update(patch = {}) {
      let primaryUpdated = null;
      for (const ac of acquiredClaims) {
        const updated = ac.claim.update(patch);
        if (ac === primaryClaimEntry) primaryUpdated = updated;
      }
      return primaryUpdated;
    },
  };

  try {
    if (provider === "devin-vm") {
      let vmSession = null;
      let execOut = null;
      let vmArchived = false;
      try {
        vmSession = spawnDevinSandbox({
          platform,
          mode,
          repo: vmSpawnPayload?.repo || "",
          bridgePath,
          runner,
          timeoutMs,
        });
        const sessionId = vmSession?.session_id || vmSession?.id;
        if (!sessionId) {
          throw new Error(`devin-vm vm_spawn did not return session_id: ${JSON.stringify(vmSession)}`);
        }
        if (safeCommand && safeCommand.trim()) {
          execOut = execInDevinSandbox(sessionId, safeCommand, {
            cwd,
            bridgePath,
            runner,
            timeoutMs,
          });
        }
        const execExit = execOut?.exit_code ?? execOut?.exitCode;
        if (execOut && Number.isInteger(execExit) && execExit !== 0) {
          throw new Error(`devin-vm command exited with ${execExit}: ${(execOut.stderr || execOut.stdout || "").slice(-500)}`);
        }
        if (!keepAlive) {
          archiveDevinSandbox(sessionId, { bridgePath, runner, timeoutMs: 60_000 });
          vmArchived = true;
        }
        const jobRef = {
          provider: "devin-vm",
          sessionId,
          mode,
          platform,
          vmArchived,
          outputBranch: targetOutputBranch,
          scriptPath: bridgePath,
        };
        const finalRecord = claim.update({
          status: "dispatched",
          dispatchedAt: new Date().toISOString(),
          jobRef,
        });
        if (store?.recordEvent && mission) {
          store.recordEvent(
            mission.id,
            "coordinator",
            "cloud_dispatched",
            {
              laneId,
              provider: "devin-vm",
              model: resolvedModel || "devin-vm",
              branchName: targetOutputBranch,
              attemptKey: claim.attemptKey,
              jobRef,
              status: lane?.status || "active",
            },
            {
              laneId,
              actor: `devin-vm/${mode}`,
              summary: `Executed devin-vm sandbox ${sessionId} for lane ${laneId}`,
            },
          );
        }
        return {
          ok: true,
          attemptKey: claim.attemptKey,
          ledgerPath: claim.recordPath,
          status: finalRecord.status,
          provider: "devin-vm",
          model: resolvedModel || "devin-vm",
          cap: null,
          outputBranch: targetOutputBranch,
          boundPrompt,
          jobRef,
          vmSession,
          vmExec: execOut,
          vmArchived,
          stdout: execOut?.stdout || "",
          raw: execOut || vmSession,
        };
      } catch (err) {
        const sid = vmSession?.session_id || vmSession?.id;
        if (sid && !vmArchived && !keepAlive) {
          try {
            archiveDevinSandbox(sid, { bridgePath, runner, timeoutMs: 60_000 });
            vmArchived = true;
          } catch {}
        }
        claim.update({ status: "failed_no_retry", error: String(err?.message || err).slice(0, 1500), vmArchived });
        const wrapped = new Error(`Cloud spawn failed for devin-vm (${laneId}) [no auto-retry]: ${err?.message || err}`);
        wrapped.code = "CLOUD_SPAWN_FAILED_NO_RETRY";
        wrapped.ledgerPath = claim.recordPath;
        wrapped.vmArchived = vmArchived;
        throw wrapped;
      }
    }

    const exec = typeof runner === "function" ? runner : defaultRunner;

    let res;
    try {
      res = exec(cmd, args, {
        cwd: lane?.worktreePath && existsSync(lane.worktreePath) ? lane.worktreePath : mission?.repoRoot || process.cwd(),
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        timeout: timeoutMs,
      });
    } catch (err) {
      claim.update({ status: "failed_no_retry", error: String(err?.message || err) });
      throw err;
    }

    const exitCode = res?.status ?? res?.exitCode ?? (res?.error ? 1 : 0);
    const stdout = String(res?.stdout || "");
    const stderr = String(res?.stderr || "");
    const parsed = parseJsonSafe(stdout);

    if (res?.error || exitCode !== 0 || (parsed && ["error", "no_route", "run_failed"].includes(parsed.status))) {
      const reason = parsed?.error || parsed?.status || res?.error?.message || stderr.trim() || stdout.trim() || `exit ${exitCode}`;
      claim.update({ status: "failed_no_retry", exitCode, error: String(reason).slice(0, 1500), rawResponse: parsed || null });
      const err = new Error(`Cloud spawn failed for ${provider} (${laneId}) [no auto-retry]: ${reason}`);
      err.code = "CLOUD_SPAWN_FAILED_NO_RETRY";
      err.ledgerPath = claim.recordPath;
      throw err;
    }

    const groupIdMatch = stdout.match(/\b(g-[A-Za-z0-9-]+)\b/);
    const urlMatch = stdout.match(/https:\/\/\S+/);
    const jobRef = {
      provider,
      jobId: parsed?.jobId || parsed?.id || groupIdMatch?.[1] || null,
      triggerId: parsed?.trigger_id || parsed?.triggerId || null,
      sessionId: parsed?.session_id || parsed?.sessionId || null,
      route: parsed?.route || account || null,
      account: parsed?.account || account || null,
      url: parsed?.link || parsed?.url || urlMatch?.[0] || null,
      model: parsed?.model || resolvedModel || null,
      cap: resolvedCap,
      outputBranch: targetOutputBranch,
      scriptPath: useClaudeScript ? claudeScript : connectAnythingPath,
    };

    const finalRecord = claim.update({
      status: "dispatched",
      dispatchedAt: new Date().toISOString(),
      jobRef,
    });

    if (store?.recordEvent && mission) {
      store.recordEvent(
        mission.id,
        "coordinator",
        "cloud_dispatched",
        {
          laneId,
          provider,
          model: jobRef.model,
          cap: jobRef.cap,
          branchName: targetOutputBranch,
          attemptKey: claim.attemptKey,
          jobRef,
          status: lane?.status || "active",
        },
        {
          laneId,
          actor: `${provider}/${jobRef.model || "default"}`,
          summary: `Dispatched cloud lane ${laneId} via ${provider} -> ${targetOutputBranch}`,
        },
      );
    }

    return {
      ok: true,
      attemptKey: claim.attemptKey,
      ledgerPath: claim.recordPath,
      status: finalRecord.status,
      provider,
      model: jobRef.model,
      cap: resolvedCap,
      outputBranch: targetOutputBranch,
      boundPrompt,
      jobRef,
      raw: parsed || stdout.trim(),
    };
  } finally {
    releaseAllClaimLocks();
  }
}

/**
 * Poll a running cloud worker job (claude-cloud.ps1 status, devin-vm bridge, or connect-anything job).
 */
export function pollCloudJob(
  jobRef,
  { runner, scriptPath, bridgePath, connectAnythingPath, timeoutMs = 60_000 } = {},
) {
  const ref = typeof jobRef === "string" ? { jobId: jobRef } : { ...(jobRef || {}) };
  const provider = ref.provider || (ref.triggerId || ref.trigger_id ? "claude-cloud" : "connect-anything");
  const triggerId = ref.triggerId || ref.trigger_id || null;
  const sessionId = ref.sessionId || ref.session_id || null;
  const jobId = ref.jobId || ref.id || null;
  const route = ref.route || ref.account || null;

  const exec = typeof runner === "function" ? runner : defaultRunner;
  const claudeScript = scriptPath || ref.scriptPath || defaultClaudeCloudScript();

  if (provider === "claude-cloud" && triggerId && (runner || existsSync(claudeScript))) {
    const psExe = process.platform === "win32" ? "powershell.exe" : "pwsh";
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", claudeScript, "status", triggerId];
    if (route) args.push("-Route", String(route));
    const res = exec(psExe, args, { shell: false, windowsHide: true, encoding: "utf8", timeout: timeoutMs });
    const exitCode = res?.status ?? res?.exitCode ?? (res?.error ? 1 : 0);
    const parsed = parseJsonSafe(res?.stdout);
    if (res?.error || exitCode !== 0 || parsed?.status === "error") {
      return {
        ok: false,
        provider,
        status: "failed",
        triggerId,
        sessionId,
        error: parsed?.error || res?.error?.message || String(res?.stderr || res?.stdout || "").trim(),
        raw: parsed || String(res?.stdout || ""),
      };
    }
    const firstRun = Array.isArray(parsed?.runs) ? parsed.runs[0] : null;
    const trig = parsed?.trigger || {};
    const done = Boolean(firstRun?.done || ["completed", "succeeded", "done"].includes(String(trig.last_run_status || "").toLowerCase()));
    const failed = Boolean(trig.failure_reason || ["failed", "error", "cancelled"].includes(String(firstRun?.status || trig.last_run_status || "").toLowerCase()));
    return {
      ok: true,
      provider,
      status: failed ? "failed" : done ? "done" : "running",
      triggerId,
      sessionId: firstRun?.session_id || trig.last_run_session || sessionId,
      url: firstRun?.link || ref.url || null,
      costUsd: firstRun?.cost_usd ?? null,
      error: trig.failure_reason || null,
      runs: parsed?.runs || [],
      raw: parsed,
    };
  }

  if (provider === "devin-vm") {
    const targetSessionId = sessionId || jobId;
    if (ref.vmArchived === true) {
      return {
        ok: true,
        provider: "devin-vm",
        status: "done",
        sessionId: targetSessionId,
        vmArchived: true,
        url: ref.url || null,
        raw: ref,
      };
    }
    if (!targetSessionId) {
      throw new Error("pollCloudJob for devin-vm requires sessionId.");
    }
    const devinBridge = bridgePath || scriptPath || ref.scriptPath || defaultDevinVmBridge();
    if (!runner && (!devinBridge || !existsSync(devinBridge))) {
      return {
        ok: false,
        provider: "devin-vm",
        status: "failed",
        sessionId: targetSessionId,
        error: devinBridge
          ? `Devin VM bridge not found at "${devinBridge}".`
          : "Devin VM bridge not configured (set OVERDRIVE_DEVIN_VM_BRIDGE or ~/.overdrive/config.json).",
        raw: null,
      };
    }
    const res = exec(
      process.execPath,
      [devinBridge || "devin-vm", "call", "vm_status", "--json", JSON.stringify({ session_id: targetSessionId })],
      {
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        timeout: timeoutMs,
      },
    );
    const exitCode = res?.status ?? res?.exitCode ?? (res?.error ? 1 : 0);
    const parsed = parseJsonSafe(res?.stdout);
    if (res?.error || exitCode !== 0 || parsed?.status === "error") {
      return {
        ok: false,
        provider: "devin-vm",
        status: "failed",
        sessionId: targetSessionId,
        error: parsed?.error || res?.error?.message || String(res?.stderr || res?.stdout || "").trim(),
        raw: parsed || String(res?.stdout || ""),
      };
    }
    const matched = Array.isArray(parsed?.sessions)
      ? parsed.sessions.find((s) => s?.session_id === targetSessionId || s?.id === targetSessionId) || parsed
      : parsed || {};
    const rawStatus = String(matched?.status || "").toLowerCase();
    const isArchived = Boolean(matched?.is_archived || matched?.vmArchived || rawStatus === "archived");
    const isFailed = ["failed", "error", "cancelled", "crashed"].includes(rawStatus);
    const isDone = isArchived || ["completed", "succeeded", "done", "finished", "stopped", "suspended", "exit"].includes(rawStatus);
    return {
      ok: true,
      provider: "devin-vm",
      status: isFailed ? "failed" : isDone ? "done" : "running",
      sessionId: matched?.session_id || matched?.id || targetSessionId,
      vmArchived: isArchived,
      url: matched?.url || ref.url || null,
      error: matched?.error || null,
      raw: parsed || String(res?.stdout || "").trim(),
    };
  }

  const targetId = jobId || sessionId || triggerId;
  if (!targetId) {
    throw new Error("pollCloudJob requires a jobId, triggerId, or sessionId.");
  }
  const resolvedConnectAnything =
    connectAnythingPath || scriptPath || ref.scriptPath || defaultConnectAnythingBin() || "connect-anything";
  const res = exec(process.execPath, [resolvedConnectAnything, "job", targetId, "--json"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const exitCode = res?.status ?? res?.exitCode ?? (res?.error ? 1 : 0);
  const parsed = parseJsonSafe(res?.stdout);
  if (res?.error || exitCode !== 0) {
    return {
      ok: false,
      provider,
      status: "failed",
      jobId: targetId,
      error: res?.error?.message || String(res?.stderr || res?.stdout || "").trim(),
      raw: parsed || String(res?.stdout || ""),
    };
  }
  if (parsed && typeof parsed === "object") {
    return {
      ok: true,
      provider,
      status: parsed.status || "running",
      jobId: parsed.id || targetId,
      url: parsed.url || ref.url || null,
      result: parsed.result ?? null,
      error: parsed.error ?? null,
      members: parsed.members || null,
      raw: parsed,
    };
  }
  return {
    ok: true,
    provider,
    status: /\bdone\b/i.test(String(res?.stdout || "")) ? "done" : "running",
    jobId: targetId,
    raw: String(res?.stdout || "").trim(),
  };
}

function parseRawDiffZ(rawBuf) {
  const text = Buffer.isBuffer(rawBuf) ? rawBuf.toString("utf8") : String(rawBuf || "");
  if (!text) return [];
  const tokens = text.split("\0");
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i++];
    if (!header || !header.startsWith(":")) continue;
    const parts = header.slice(1).trim().split(/\s+/);
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldSha, newSha, rawStatus] = parts;
    const code = rawStatus[0];
    if (code === "R" || code === "C") {
      const oldPath = normalizeRelSafe(tokens[i++] || "");
      const newPath = normalizeRelSafe(tokens[i++] || "");
      if (newPath) {
        out.push({ oldMode, newMode, oldSha, newSha, rawStatus, path: newPath, oldPath: oldPath || null });
      }
    } else {
      const filePath = normalizeRelSafe(tokens[i++] || "");
      if (filePath) {
        out.push({ oldMode, newMode, oldSha, newSha, rawStatus, path: filePath, oldPath: null });
      }
    }
  }
  return out;
}

function stripCloudRefPrefix(cleanRef, remote) {
  const prefixes = [
    "refs/heads/",
    `refs/remotes/${remote}/`,
    `remotes/${remote}/`,
    `${remote}/`,
  ];
  for (const prefix of prefixes) {
    if (cleanRef.startsWith(prefix)) {
      return cleanRef.slice(prefix.length);
    }
  }
  return cleanRef;
}

function assertNoSharedContractMutation(touchedFiles, contracts = [], sourceDesc = "artifact") {
  if (!Array.isArray(contracts) || contracts.length === 0) return;
  const contractPaths = new Set(contracts.map((c) => normalizeRelSafe(c.path)).filter(Boolean));
  const violations = touchedFiles.filter((f) => contractPaths.has(normalizeRelSafe(f)));
  if (violations.length > 0) {
    const err = new Error(
      `CONTRACT_TAMPERED: ${sourceDesc} attempts to modify frozen sharedContract(s): ${violations.join(", ")}`,
    );
    err.code = "CONTRACT_TAMPERED";
    err.contracts = violations;
    throw err;
  }
}

function auditStagedIngestTree({
  stagingDir,
  mode,
  laneHead,
  baseCommit,
  mission,
  lane,
  sourceDesc,
  exec,
}) {
  const gitOpts = { shell: false, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  const auditBase = baseCommit || laneHead;
  const nameStatusEntries = [];
  const rawEntries = [];

  if (mode === "patch") {
    const nsCached = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--cached", "--name-status", "-z", "-M", auditBase], gitOpts);
    if ((nsCached?.status ?? 0) !== 0) {
      throw new Error(`git diff --cached --name-status failed in staging: ${nsCached?.stderr || nsCached?.stdout}`);
    }
    const nsWork = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--name-status", "-z", "-M", auditBase], gitOpts);
    if ((nsWork?.status ?? 0) !== 0) {
      throw new Error(`git diff --name-status failed in staging: ${nsWork?.stderr || nsWork?.stdout}`);
    }
    const rawCached = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--cached", "--raw", "-z", auditBase], gitOpts);
    if ((rawCached?.status ?? 0) !== 0) {
      throw new Error(`git diff --cached --raw failed in staging: ${rawCached?.stderr || rawCached?.stdout}`);
    }
    const rawWork = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--raw", "-z", auditBase], gitOpts);
    if ((rawWork?.status ?? 0) !== 0) {
      throw new Error(`git diff --raw failed in staging: ${rawWork?.stderr || rawWork?.stdout}`);
    }
    nameStatusEntries.push(...parseNameStatusZ(nsCached?.stdout), ...parseNameStatusZ(nsWork?.stdout));
    rawEntries.push(...parseRawDiffZ(rawCached?.stdout), ...parseRawDiffZ(rawWork?.stdout));
  } else {
    const nsBranch = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--name-status", "-z", "-M", auditBase, "HEAD"], gitOpts);
    if ((nsBranch?.status ?? 0) !== 0) {
      throw new Error(`git diff --name-status failed in staging: ${nsBranch?.stderr || nsBranch?.stdout}`);
    }
    const rawBranch = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--raw", "-z", auditBase, "HEAD"], gitOpts);
    if ((rawBranch?.status ?? 0) !== 0) {
      throw new Error(`git diff --raw failed in staging: ${rawBranch?.stderr || rawBranch?.stdout}`);
    }
    // Also inspect index + working-tree diffs against auditBase so mirrored dirty tracked edits from targetDir
    // (tampered contracts, out-of-scope edits, mode 120000 symlinks) are always audited before promoting.
    const nsCached = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--cached", "--name-status", "-z", "-M", auditBase], gitOpts);
    if ((nsCached?.status ?? 0) !== 0) {
      throw new Error(`git diff --cached --name-status failed in staging: ${nsCached?.stderr || nsCached?.stdout}`);
    }
    const nsWork = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--name-status", "-z", "-M", auditBase], gitOpts);
    if ((nsWork?.status ?? 0) !== 0) {
      throw new Error(`git diff --name-status (worktree) failed in staging: ${nsWork?.stderr || nsWork?.stdout}`);
    }
    const rawCached = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--cached", "--raw", "-z", auditBase], gitOpts);
    if ((rawCached?.status ?? 0) !== 0) {
      throw new Error(`git diff --cached --raw failed in staging: ${rawCached?.stderr || rawCached?.stdout}`);
    }
    const rawWork = exec("git", ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--raw", "-z", auditBase], gitOpts);
    if ((rawWork?.status ?? 0) !== 0) {
      throw new Error(`git diff --raw (worktree) failed in staging: ${rawWork?.stderr || rawWork?.stdout}`);
    }
    nameStatusEntries.push(
      ...parseNameStatusZ(nsBranch?.stdout),
      ...parseNameStatusZ(nsCached?.stdout),
      ...parseNameStatusZ(nsWork?.stdout),
    );
    rawEntries.push(
      ...parseRawDiffZ(rawBranch?.stdout),
      ...parseRawDiffZ(rawCached?.stdout),
      ...parseRawDiffZ(rawWork?.stdout),
    );
  }

  const untrackedRes = exec("git", ["-C", stagingDir, "ls-files", "--others", "--exclude-standard", "-z"], gitOpts);
  if ((untrackedRes?.status ?? 0) !== 0) {
    throw new Error(`git ls-files --others failed in staging: ${untrackedRes?.stderr || untrackedRes?.stdout}`);
  }
  const rawUntrackedPaths = String(untrackedRes?.stdout || "")
    .split("\0")
    .map((s) => normalizeRelSafe(s))
    .filter(Boolean);
  const ignoreGlobs = [
    ...DEFAULT_IGNORE_UNTRACKED_GLOBS,
    ...(Array.isArray(lane?.ignoreUntrackedGlobs) ? lane.ignoreUntrackedGlobs : []),
  ];
  const { activeUntrackedPaths: untrackedPaths } = classifyUntrackedPaths(
    stagingDir,
    rawUntrackedPaths,
    Array.isArray(lane?.readOnlyMounts) ? lane.readOnlyMounts : [],
    ignoreGlobs,
  );

  const touchedFiles = Array.from(
    new Set([...nameStatusEntries.map((e) => e.path), ...rawEntries.map((e) => e.path), ...untrackedPaths]),
  );
  const allTouchedPaths = Array.from(
    new Set([
      ...nameStatusEntries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path])),
      ...rawEntries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path])),
      ...untrackedPaths,
    ]),
  );

  // 1. Frozen sharedContract path and SHA-256 verification.
  const contracts = mission?.contracts || [];
  assertNoSharedContractMutation(allTouchedPaths, contracts, sourceDesc);
  const tamperedContracts = [];
  for (const c of contracts) {
    const rel = normalizeRelSafe(c.path);
    if (!rel) continue;
    const full = path.join(stagingDir, rel);
    let lst = null;
    try {
      lst = lstatSync(full);
    } catch {}
    if (!lst) {
      tamperedContracts.push({ path: rel, reason: "missing" });
      continue;
    }
    if (lst.isSymbolicLink()) {
      tamperedContracts.push({ path: rel, reason: "symlink" });
      continue;
    }
    if (c.sha256) {
      const actual = sha256FileLocal(full);
      if (actual !== c.sha256) {
        tamperedContracts.push({ path: rel, expected: c.sha256, actual });
      }
    }
  }
  if (tamperedContracts.length > 0) {
    const err = new Error(
      `CONTRACT_TAMPERED: ${sourceDesc} altered frozen sharedContract(s): ${tamperedContracts.map((t) => t.path).join(", ")}`,
    );
    err.code = "CONTRACT_TAMPERED";
    err.contracts = tamperedContracts;
    throw err;
  }

  // 2. Reject any mode 120000 symlink creation or modification.
  const symlinkPaths = new Set();
  for (const entry of rawEntries) {
    if (entry.newMode === "120000") {
      symlinkPaths.add(entry.path);
    }
  }
  for (const rel of allTouchedPaths) {
    const full = path.join(stagingDir, rel);
    try {
      if (lstatSync(full).isSymbolicLink()) {
        symlinkPaths.add(rel);
      }
    } catch {}
  }
  if (symlinkPaths.size > 0) {
    const list = Array.from(symlinkPaths);
    const err = new Error(`SYMLINK_FORBIDDEN: ${sourceDesc} creates or modifies mode 120000 symlink(s): ${list.join(", ")}`);
    err.code = "SYMLINK_FORBIDDEN";
    err.paths = list;
    throw err;
  }

  // 3. Enforce lane ownedGlobs + ownedRegions containment.
  const ownedGlobs = Array.isArray(lane?.ownedGlobs) ? lane.ownedGlobs : [];
  const ownedRegions = Array.isArray(lane?.ownedRegions) ? lane.ownedRegions : [];
  const trackedEntriesByPath = new Map();
  for (const e of nameStatusEntries) {
    if (!trackedEntriesByPath.has(e.path)) trackedEntriesByPath.set(e.path, []);
    trackedEntriesByPath.get(e.path).push(e);
  }
  const outOfScopeFiles = [];
  const regionViolations = [];

  for (const touched of allTouchedPaths) {
    if (fileMatchesAnyGlob(touched, ownedGlobs)) continue;
    const fileRegions = ownedRegions.filter((r) => normalizeRelSafe(r.path) === touched);
    if (fileRegions.length === 0) {
      outOfScopeFiles.push(touched);
      continue;
    }

    const trackedEntries = trackedEntriesByPath.get(touched) || [];
    if (trackedEntries.some((te) => te.status === "deleted" || te.status === "renamed" || te.oldPath)) {
      outOfScopeFiles.push(touched);
      regionViolations.push({
        path: touched,
        code: "REGION_OUTSIDE_EDIT",
        error: `Cannot delete or rename shared ownedRegions file "${touched}"`,
      });
      continue;
    }

    const baseRes = exec("git", ["-C", stagingDir, "show", `${baseCommit}:${touched}`], gitOpts);
    const stagedFull = path.join(stagingDir, touched);
    if ((baseRes?.status ?? 1) !== 0 || !existsSync(stagedFull)) {
      outOfScopeFiles.push(touched);
      regionViolations.push({
        path: touched,
        code: "ANCHOR_MISSING",
        error: `Missing base or staged file for ownedRegions "${touched}"`,
      });
      continue;
    }

    const stagedText = readFileSync(stagedFull, "utf8");
    const baseText = String(baseRes.stdout || "");
    let containment = verifyLaneRegionContainment(baseText, stagedText, fileRegions);
    if (!containment.ok && !baseText.includes("\r\n") && stagedText.includes("\r\n")) {
      const normalized = verifyLaneRegionContainment(baseText, stagedText.replace(/\r\n/g, "\n"), fileRegions);
      if (normalized.ok) containment = normalized;
    }
    if (!containment.ok) {
      outOfScopeFiles.push(touched);
      regionViolations.push({
        path: touched,
        code: containment.code,
        error: containment.error,
      });
    }
  }

  if (outOfScopeFiles.length > 0) {
    const detail =
      regionViolations.length > 0
        ? regionViolations.map((rv) => `${rv.path} (${rv.error})`).join("; ")
        : outOfScopeFiles.join(", ");
    const err = new Error(
      `SCOPE_VIOLATION: ${sourceDesc} touches path(s) outside lane "${lane?.id || "unknown"}" ownership: ${detail}`,
    );
    err.code = "SCOPE_VIOLATION";
    err.outOfScopeFiles = outOfScopeFiles;
    if (regionViolations.length > 0) err.regionViolations = regionViolations;
    throw err;
  }

  return { touchedFiles, allTouchedPaths };
}

function assertNoSymlinkPathInStaging(stagingDir, relPath) {
  const realRoot = realpathSync(stagingDir);
  const segs = normalizeRelSafe(relPath).split("/").filter(Boolean);
  let cur = stagingDir;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let lst = null;
    try {
      lst = lstatSync(cur);
    } catch {
      break;
    }
    if (lst.isSymbolicLink()) {
      const err = new Error(
        `SYMLINK_FORBIDDEN: staging path "${relPath}" traverses symlink component "${seg}"`,
      );
      err.code = "SYMLINK_FORBIDDEN";
      err.paths = [relPath];
      throw err;
    }
  }
  const dstDir = path.dirname(path.join(stagingDir, relPath));
  let checkDir = dstDir;
  while (checkDir && !existsSync(checkDir)) {
    const parent = path.dirname(checkDir);
    if (parent === checkDir) break;
    checkDir = parent;
  }
  if (checkDir && existsSync(checkDir)) {
    const realParent = realpathSync(checkDir);
    const relToRoot = path.relative(realRoot, realParent);
    if (relToRoot === ".." || relToRoot.startsWith(`..${path.sep}`) || relToRoot.startsWith("../") || path.isAbsolute(relToRoot)) {
      const err = new Error(
        `SYMLINK_FORBIDDEN: staging target "${relPath}" resolves outside staging root`,
      );
      err.code = "SYMLINK_FORBIDDEN";
      err.paths = [relPath];
      throw err;
    }
  }
}

function mirrorTargetWorktreeIntoStaging({
  targetDir,
  stagingDir,
  lane,
  contracts = [],
  sourceDesc = "target worktree",
  mode = "patch",
  exec,
  gitOpts,
}) {
  // Inspect staged index diffs first so staged-only mode 120000 symlinks, frozen contract mutations,
  // or out-of-scope staged edits in targetDir can never evade diff-against-worktree checks.
  const cachedRawRes = exec(
    "git",
    ["-C", targetDir, "-c", "core.autocrlf=false", "diff", "--cached", "--raw", "-z", "HEAD"],
    gitOpts,
  );
  const cachedRawEntries = (cachedRawRes?.status ?? 1) === 0 ? parseRawDiffZ(cachedRawRes?.stdout) : [];
  const stagedSymlinks = cachedRawEntries.filter((e) => e.newMode === "120000").map((e) => e.path);
  if (stagedSymlinks.length > 0) {
    const err = new Error(
      `SYMLINK_FORBIDDEN: lane worktree stages mode 120000 symlink(s): ${stagedSymlinks.join(", ")}`,
    );
    err.code = "SYMLINK_FORBIDDEN";
    err.paths = stagedSymlinks;
    throw err;
  }
  if (cachedRawEntries.length > 0) {
    const stagedPaths = cachedRawEntries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path]));
    assertNoSharedContractMutation(stagedPaths, contracts, sourceDesc);
    if (mode === "patch") {
      const ownedGlobs = Array.isArray(lane?.ownedGlobs) ? lane.ownedGlobs : [];
      const ownedRegionPaths = new Set((Array.isArray(lane?.ownedRegions) ? lane.ownedRegions : []).map((r) => normalizeRelSafe(r.path)));
      const oosStaged = stagedPaths.filter((p) => !fileMatchesAnyGlob(p, ownedGlobs) && !ownedRegionPaths.has(p));
      if (oosStaged.length > 0) {
        const err = new Error(
          `SCOPE_VIOLATION: lane "${lane?.id || "unknown"}" has staged out-of-scope path(s): ${oosStaged.join(", ")}`,
        );
        err.code = "SCOPE_VIOLATION";
        err.outOfScopeFiles = oosStaged;
        throw err;
      }
    }
  }

  // Mirror any existing dirty tracked diffs from targetDir into stagingDir.
  // In patch mode, mirror the target working copy cleanly with `apply --index` so partially staged
  // files do not desync staging index vs worktree before applying the incoming patch (while the staged
  // index itself was audited independently above). In branch mode, mirror both staged and working diffs.
  const cachedDiffRes =
    mode === "branch" && cachedRawEntries.length > 0
      ? exec("git", ["-C", targetDir, "-c", "core.autocrlf=false", "diff", "--cached", "--binary", "HEAD"], gitOpts)
      : null;
  const cachedDiffText = cachedDiffRes && (cachedDiffRes?.status ?? 1) === 0 ? String(cachedDiffRes.stdout || "") : "";

  if (mode === "branch" && cachedDiffText.length > 0) {
    const replayCachedRes = exec(
      "git",
      ["-C", stagingDir, "-c", "core.autocrlf=false", "apply", "--cached", "--whitespace=nowarn", "-"],
      { ...gitOpts, input: cachedDiffText },
    );
    if ((replayCachedRes?.status ?? 0) !== 0) {
      throw new Error(
        `Failed to mirror staged target worktree diff into staging: ${replayCachedRes?.stderr || replayCachedRes?.stdout}`,
      );
    }
  }

  const priorDiffRes = exec(
    "git",
    ["-C", targetDir, "-c", "core.autocrlf=false", "diff", "--binary", "HEAD"],
    gitOpts,
  );
  if ((priorDiffRes?.status ?? 0) === 0 && String(priorDiffRes?.stdout || "").length > 0) {
    const applyArgs =
      mode === "branch" && cachedDiffText.length > 0
        ? ["-C", stagingDir, "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"]
        : ["-C", stagingDir, "-c", "core.autocrlf=false", "apply", "--index", "--whitespace=nowarn", "-"];
    const replayPriorRes = exec("git", applyArgs, { ...gitOpts, input: String(priorDiffRes.stdout) });
    if ((replayPriorRes?.status ?? 0) !== 0) {
      // Check if dirty tracked edits in targetDir touched frozen sharedContracts before reporting generic apply conflict.
      const dirtyNamesRes = exec(
        "git",
        ["-C", targetDir, "-c", "core.autocrlf=false", "diff", "--name-only", "-z", "HEAD"],
        gitOpts,
      );
      if ((dirtyNamesRes?.status ?? 1) === 0) {
        const dirtyNames = String(dirtyNamesRes.stdout || "")
          .split("\0")
          .map((s) => normalizeRelSafe(s))
          .filter(Boolean);
        assertNoSharedContractMutation(dirtyNames, contracts, sourceDesc);
      }
      throw new Error(
        `Failed to mirror dirty target worktree diff into staging: ${replayPriorRes?.stderr || replayPriorRes?.stdout}`,
      );
    }
  }

  const targetUntrackedRes = exec("git", ["-C", targetDir, "ls-files", "--others", "--exclude-standard", "-z"], gitOpts);
  if ((targetUntrackedRes?.status ?? 0) === 0) {
    const rawTargetUntracked = String(targetUntrackedRes?.stdout || "")
      .split("\0")
      .map((s) => normalizeRelSafe(s))
      .filter(Boolean);
    const ignoreGlobs = [
      ...DEFAULT_IGNORE_UNTRACKED_GLOBS,
      ...(Array.isArray(lane?.ignoreUntrackedGlobs) ? lane.ignoreUntrackedGlobs : []),
    ];
    const { activeUntrackedPaths } = classifyUntrackedPaths(
      targetDir,
      rawTargetUntracked,
      Array.isArray(lane?.readOnlyMounts) ? lane.readOnlyMounts : [],
      ignoreGlobs,
    );
    for (const rel of activeUntrackedPaths) {
      const srcAbs = path.join(targetDir, rel);
      let lst = null;
      try {
        lst = lstatSync(srcAbs);
      } catch {}
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        const err = new Error(`SYMLINK_FORBIDDEN: lane worktree contains untracked symlink "${rel}"`);
        err.code = "SYMLINK_FORBIDDEN";
        err.paths = [rel];
        throw err;
      }
      if (lst.isFile()) {
        // Guard against symlinked parent directories introduced in stagingDir before creating/writing files.
        assertNoSymlinkPathInStaging(stagingDir, rel);
        const dstAbs = path.join(stagingDir, rel);
        if (mode === "branch" && existsSync(dstAbs)) {
          assertNoSharedContractMutation([rel], contracts, sourceDesc);
          const err = new Error(
            `MERGE_CONFLICT: untracked file "${rel}" in target worktree conflicts with incoming ${sourceDesc}.`,
          );
          err.code = "MERGE_CONFLICT";
          throw err;
        }
        mkdirSync(path.dirname(dstAbs), { recursive: true });
        assertNoSymlinkPathInStaging(stagingDir, rel);
        writeFileSync(dstAbs, readFileSync(srcAbs));
      }
    }
  }
}

/**
 * Ingest either a SHA-256 verified `.patch` artifact OR a `cloud/*` git branch into `lane.worktreePath`
 * via an isolated detached staging worktree audit. Rejects tampered frozen `sharedContracts`,
 * mode `120000` symlinks, and out-of-scope edits before touching `lane.worktreePath`.
 */
export function ingestCloudArtifact(
  store,
  missionId,
  laneId,
  { branchRef, patchPath, patchText, expectedSha256, runner, remote = "origin" } = {},
) {
  const mission = store?.getMission ? store.getMission(missionId) : null;
  const lane = mission?.lanes?.find((l) => l.id === laneId) || null;
  if (store && !mission) {
    throw new Error(`Unknown mission "${missionId}".`);
  }
  if (mission && !lane) {
    throw new Error(`Unknown lane "${laneId}" in mission "${mission.id}".`);
  }
  if (!lane?.worktreePath || !existsSync(lane.worktreePath)) {
    const err = new Error(
      `WORKTREE_REQUIRED: lane "${laneId}" has no provisioned worktreePath; provision worktrees before ingesting cloud artifacts.`,
    );
    err.code = "WORKTREE_REQUIRED";
    throw err;
  }

  const targetDir = lane.worktreePath;
  const repoRoot = mission?.repoRoot && existsSync(mission.repoRoot) ? mission.repoRoot : targetDir;
  const exec = typeof runner === "function" ? runner : defaultRunner;
  const isPatchMode = patchPath !== undefined || patchText !== undefined;
  if (!isPatchMode && !branchRef) {
    throw new Error("ingestCloudArtifact requires either patchText/patchPath with expectedSha256, or branchRef.");
  }

  let patchStr = null;
  let actualSha256 = null;
  let cleanRef = null;
  let bareBranch = null;

  if (isPatchMode) {
    let patchBuf;
    if (patchText !== undefined && patchText !== null) {
      patchBuf = Buffer.isBuffer(patchText) ? patchText : Buffer.from(String(patchText), "utf8");
    } else {
      if (!patchPath || !existsSync(patchPath)) {
        throw new Error(`Patch artifact not found: "${patchPath}"`);
      }
      patchBuf = readFileSync(patchPath);
    }

    actualSha256 = createHash("sha256").update(patchBuf).digest("hex");
    if (!expectedSha256 || typeof expectedSha256 !== "string") {
      const err = new Error("PATCH_SHA_MISMATCH: expectedSha256 is mandatory for patch artifact ingestion.");
      err.code = "PATCH_SHA_MISMATCH";
      err.actualSha256 = actualSha256;
      throw err;
    }
    const cleanExpected = expectedSha256.trim().toLowerCase();
    if (actualSha256 !== cleanExpected) {
      const err = new Error(`PATCH_SHA_MISMATCH: expected ${cleanExpected}, got ${actualSha256}`);
      err.code = "PATCH_SHA_MISMATCH";
      err.expectedSha256 = cleanExpected;
      err.actualSha256 = actualSha256;
      throw err;
    }
    patchStr = patchBuf.toString("utf8");
  } else {
    const cleanRemote = String(remote || "origin").trim();
    if (!cleanRemote || cleanRemote.startsWith("-") || /\s/.test(cleanRemote)) {
      throw new Error(`Invalid git remote "${remote}".`);
    }
    cleanRef = String(branchRef).trim();
    if (!cleanRef || cleanRef.startsWith("-") || /\s/.test(cleanRef)) {
      throw new Error(`Invalid cloud branchRef "${branchRef}".`);
    }
    bareBranch = stripCloudRefPrefix(cleanRef, cleanRemote);
    if (!bareBranch.startsWith("cloud/") || bareBranch.length <= "cloud/".length) {
      throw new Error(`Cloud branch ingest requires a cloud/* ref; got "${branchRef}".`);
    }
  }

  const gitOpts = { shell: false, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  const laneHeadRes = exec("git", ["-C", targetDir, "rev-parse", "HEAD"], gitOpts);
  if ((laneHeadRes?.status ?? 1) !== 0) {
    throw new Error(`git rev-parse HEAD failed in "${targetDir}": ${laneHeadRes?.stderr || laneHeadRes?.stdout}`);
  }
  const laneHead = String(laneHeadRes.stdout || "").trim();
  const baseCommit = mission?.freezeCommit || laneHead;

  const stagingBase = path.join(path.resolve(defaultWorktreeRoot()), ".ingest-staging");
  mkdirSync(stagingBase, { recursive: true });
  const stagingDir = path
    .join(
      stagingBase,
      `${sanitizeKeyPart(mission?.slug || missionId)}-${sanitizeKeyPart(laneId)}-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
    )
    .replaceAll("\\", "/");

  let stagingCreated = false;
  try {
    const addWtRes = exec(
      "git",
      ["-C", repoRoot, "-c", "core.autocrlf=false", "worktree", "add", "--detach", stagingDir, laneHead],
      gitOpts,
    );
    if ((addWtRes?.status ?? 1) !== 0) {
      throw new Error(
        `Failed to provision staging worktree at "${stagingDir}": ${addWtRes?.stderr || addWtRes?.stdout}`,
      );
    }
    stagingCreated = true;

    if (isPatchMode) {
      mirrorTargetWorktreeIntoStaging({
        targetDir,
        stagingDir,
        lane,
        contracts: mission?.contracts || [],
        sourceDesc: `patch "${patchPath || "inline"}"`,
        mode: "patch",
        exec,
        gitOpts,
      });

      const applyStageRes = exec(
        "git",
        ["-C", stagingDir, "-c", "core.autocrlf=false", "apply", "--index", "--whitespace=nowarn", "-"],
        { ...gitOpts, input: patchStr },
      );
      const applyStageCode = applyStageRes?.status ?? applyStageRes?.exitCode ?? (applyStageRes?.error ? 1 : 0);
      if (applyStageRes?.error || applyStageCode !== 0) {
        throw new Error(
          `git apply failed in staging worktree: ${applyStageRes?.error?.message || applyStageRes?.stderr || applyStageRes?.stdout || `exit ${applyStageCode}`}`,
        );
      }

      const { touchedFiles } = auditStagedIngestTree({
        stagingDir,
        mode: "patch",
        laneHead,
        baseCommit,
        mission,
        lane,
        sourceDesc: `patch "${patchPath || "inline"}"`,
        exec,
      });

      const promoteRes = exec(
        "git",
        ["-C", targetDir, "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"],
        { ...gitOpts, input: patchStr },
      );
      const promoteCode = promoteRes?.status ?? promoteRes?.exitCode ?? (promoteRes?.error ? 1 : 0);
      if (promoteRes?.error || promoteCode !== 0) {
        throw new Error(
          `git apply failed in "${targetDir}": ${promoteRes?.error?.message || promoteRes?.stderr || promoteRes?.stdout || `exit ${promoteCode}`}`,
        );
      }

      if (store?.invalidateLaneVerification && mission) {
        store.invalidateLaneVerification(mission.id, laneId, {
          reason: "cloud_patch_ingested",
          headSha: laneHead,
        });
      }

      if (store?.recordEvent && mission) {
        store.recordEvent(
          mission.id,
          "coordinator",
          "cloud_ingested",
          {
            laneId,
            mode: "patch",
            patchPath: patchPath || null,
            sha256: actualSha256,
            touchedFiles,
            worktreePath: targetDir,
            status: "active",
          },
          {
            laneId,
            summary: `Ingested SHA-256 verified cloud patch into lane ${laneId} (${touchedFiles.length} file(s))`,
          },
        );
      }

      return {
        ok: true,
        mode: "patch",
        missionId: mission?.id || missionId,
        laneId,
        sha256: actualSha256,
        touchedFiles,
        targetDir,
      };
    }

    // Branch mode inside staging worktree: ALWAYS fetch fresh remote ref when the remote is configured
    // so stale local refs can never shadow newer cloud worker commits.
    const cleanRemote = String(remote || "origin").trim();
    const isExplicitRemoteRef =
      cleanRef.startsWith(`refs/remotes/${cleanRemote}/`) ||
      cleanRef.startsWith(`remotes/${cleanRemote}/`) ||
      cleanRef.startsWith(`${cleanRemote}/`);
    let mergeTargetRef = cleanRef;
    if (!runner) {
      const remoteCheck = exec("git", ["-C", stagingDir, "remote", "get-url", cleanRemote], gitOpts);
      const hasConfiguredRemote = (remoteCheck?.status ?? 1) === 0 && String(remoteCheck?.stdout || "").trim().length > 0;
      if (hasConfiguredRemote) {
        const refspec = `+refs/heads/${bareBranch}:refs/remotes/${cleanRemote}/${bareBranch}`;
        const fetchRes = exec("git", ["-C", stagingDir, "fetch", "--no-tags", cleanRemote, refspec], gitOpts);
        if ((fetchRes?.status ?? 1) === 0) {
          mergeTargetRef = "FETCH_HEAD";
        } else {
          const errText = String(fetchRes?.stderr || fetchRes?.stdout || "");
          const missingOnRemote = /couldn't find remote ref/i.test(errText);
          if (!isExplicitRemoteRef && missingOnRemote) {
            const checkLocal = exec("git", ["-C", stagingDir, "rev-parse", "--verify", cleanRef], gitOpts);
            if ((checkLocal?.status ?? 1) !== 0) {
              throw new Error(`git fetch ${cleanRemote} ${bareBranch} failed: ${errText.trim()}`);
            }
          } else {
            throw new Error(`git fetch ${cleanRemote} ${bareBranch} failed: ${errText.trim()}`);
          }
        }
      } else {
        const checkLocal = exec("git", ["-C", stagingDir, "rev-parse", "--verify", cleanRef], gitOpts);
        if ((checkLocal?.status ?? 1) !== 0) {
          throw new Error(`Cloud branch ref "${cleanRef}" not found locally and remote "${cleanRemote}" is not configured.`);
        }
      }
    }

    const shaRes = exec("git", ["-C", stagingDir, "rev-parse", "--verify", mergeTargetRef], gitOpts);
    const mergeSha = (shaRes?.status ?? 1) === 0 ? String(shaRes.stdout || "").trim() : mergeTargetRef;

    const stageMergeRes = exec(
      "git",
      ["-C", stagingDir, "-c", "core.autocrlf=false", "-c", "user.name=Overdrive", "-c", "user.email=overdrive@local", "merge", "--no-ff", "--no-edit", mergeSha],
      gitOpts,
    );
    const stageMergeCode = stageMergeRes?.status ?? stageMergeRes?.exitCode ?? (stageMergeRes?.error ? 1 : 0);
    if (stageMergeRes?.error || stageMergeCode !== 0) {
      exec("git", ["-C", stagingDir, "merge", "--abort"], gitOpts);
      const err = new Error(
        `MERGE_CONFLICT: git merge ${cleanRef} failed in staging worktree: ${stageMergeRes?.error?.message || stageMergeRes?.stderr || stageMergeRes?.stdout}`,
      );
      err.code = "MERGE_CONFLICT";
      throw err;
    }

    // Reject any mode 120000 symlink introduced by the untrusted cloud branch BEFORE mirroring
    // targetDir untracked files into stagingDir, so a symlinked parent dir can never redirect writes outside staging.
    const branchRawPreCheck = exec(
      "git",
      ["-C", stagingDir, "-c", "core.autocrlf=false", "diff", "--raw", "-z", baseCommit || laneHead, "HEAD"],
      gitOpts,
    );
    if ((branchRawPreCheck?.status ?? 1) === 0) {
      const branchSymlinks = parseRawDiffZ(branchRawPreCheck.stdout)
        .filter((e) => e.newMode === "120000")
        .map((e) => e.path);
      if (branchSymlinks.length > 0) {
        const err = new Error(
          `SYMLINK_FORBIDDEN: cloud branch "${cleanRef}" creates or modifies mode 120000 symlink(s): ${branchSymlinks.join(", ")}`,
        );
        err.code = "SYMLINK_FORBIDDEN";
        err.paths = branchSymlinks;
        throw err;
      }
    }

    // Mirror dirty tracked diffs & active untracked files from targetDir into post-merge stagingDir
    // so pre-existing tampered contracts, out-of-scope edits, or untracked symlinks cannot bypass branch-mode audit.
    mirrorTargetWorktreeIntoStaging({
      targetDir,
      stagingDir,
      lane,
      contracts: mission?.contracts || [],
      sourceDesc: `cloud branch "${cleanRef}"`,
      mode: "branch",
      exec,
      gitOpts,
    });

    const { touchedFiles } = auditStagedIngestTree({
      stagingDir,
      mode: "branch",
      laneHead,
      baseCommit,
      mission,
      lane,
      sourceDesc: `cloud branch "${cleanRef}"`,
      exec,
    });

    // Promote verified merge into lane worktree (abort cleanly on unexpected local dirty conflict).
    const promoteMergeRes = exec(
      "git",
      ["-C", targetDir, "-c", "core.autocrlf=false", "-c", "user.name=Overdrive", "-c", "user.email=overdrive@local", "merge", "--no-ff", "--no-edit", mergeSha],
      gitOpts,
    );
    const promoteMergeCode = promoteMergeRes?.status ?? promoteMergeRes?.exitCode ?? (promoteMergeRes?.error ? 1 : 0);
    if (promoteMergeRes?.error || promoteMergeCode !== 0) {
      exec("git", ["-C", targetDir, "merge", "--abort"], gitOpts);
      throw new Error(
        `git merge ${cleanRef} failed in "${targetDir}": ${promoteMergeRes?.error?.message || promoteMergeRes?.stderr || promoteMergeRes?.stdout}`,
      );
    }

    const postMergeHeadRes = exec("git", ["-C", targetDir, "rev-parse", "HEAD"], gitOpts);
    const postMergeHead = (postMergeHeadRes?.status ?? 1) === 0 ? String(postMergeHeadRes.stdout || "").trim() : laneHead;

    if (store?.invalidateLaneVerification && mission) {
      store.invalidateLaneVerification(mission.id, laneId, {
        reason: "cloud_branch_ingested",
        headSha: postMergeHead,
      });
    }

    if (store?.recordEvent && mission) {
      store.recordEvent(
        mission.id,
        "coordinator",
        "cloud_ingested",
        {
          laneId,
          mode: "branch",
          branchRef: cleanRef,
          touchedFiles,
          worktreePath: targetDir,
          status: "active",
        },
        {
          laneId,
          summary: `Ingested cloud branch ${cleanRef} into lane ${laneId} (${touchedFiles.length} file(s))`,
        },
      );
    }

    return {
      ok: true,
      mode: "branch",
      missionId: mission?.id || missionId,
      laneId,
      branchRef: cleanRef,
      touchedFiles,
      targetDir,
    };
  } finally {
    if (stagingCreated) {
      try {
        if (existsSync(stagingDir)) {
          unmountAllJunctions(stagingDir);
        }
      } catch {}
      exec("git", ["-C", repoRoot, "worktree", "remove", "--force", stagingDir], gitOpts);
      if (existsSync(stagingDir)) {
        try {
          rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {}
      }
      exec("git", ["-C", repoRoot, "worktree", "prune"], gitOpts);
    }
  }
}

function invokeDevinBridge(toolName, payload, { bridgePath = defaultDevinVmBridge(), nodeExe = process.execPath, runner, timeoutMs = 120_000 } = {}) {
  if (!runner && (!bridgePath || !existsSync(bridgePath))) {
    throw new Error(
      bridgePath
        ? `Devin VM bridge not found at "${bridgePath}".`
        : "Devin VM bridge not configured (set OVERDRIVE_DEVIN_VM_BRIDGE or ~/.overdrive/config.json).",
    );
  }
  const exec = typeof runner === "function" ? runner : defaultRunner;
  const args = [bridgePath, "call", toolName, "--json", JSON.stringify(payload)];
  const res = exec(nodeExe, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const exitCode = res?.status ?? res?.exitCode ?? (res?.error ? 1 : 0);
  if (res?.error || exitCode !== 0) {
    throw new Error(`Devin VM bridge ${toolName} failed: ${res?.error?.message || res?.stderr || res?.stdout || `exit ${exitCode}`}`);
  }
  const parsed = parseJsonSafe(res?.stdout);
  if (!parsed) {
    throw new Error(`Devin VM bridge ${toolName} returned non-JSON output: ${String(res?.stdout || "").slice(0, 300)}`);
  }
  return parsed;
}

/** Spawn an idle/sandbox Devin Cloud VM (0.0 ACU LLM burn) via the configured Devin VM bridge. */
export function spawnDevinSandbox({
  platform = "linux",
  repo = "",
  mode,
  bridgePath = defaultDevinVmBridge(),
  nodeExe = process.execPath,
  runner,
  timeoutMs = 120_000,
} = {}) {
  const payload = buildDevinVmSpawnPayload({ platform, mode, repo });
  return invokeDevinBridge("vm_spawn", payload, { bridgePath, nodeExe, runner, timeoutMs });
}

/** Execute a shell command inside a Devin Cloud VM via the configured Devin VM bridge. */
export function execInDevinSandbox(sessionIdOrOpts, maybeCommand, maybeOpts = {}) {
  const opts = typeof sessionIdOrOpts === "object" && sessionIdOrOpts !== null ? sessionIdOrOpts : { ...maybeOpts, sessionId: sessionIdOrOpts, command: maybeCommand };
  const sessionId = opts.session_id || opts.sessionId;
  const command = opts.command;
  if (!sessionId || !command) {
    throw new Error("execInDevinSandbox requires sessionId and command.");
  }
  const payload = { session_id: sessionId, command };
  if (opts.cwd) payload.cwd = opts.cwd;
  if (opts.timeoutSec !== undefined) payload.timeout_sec = opts.timeoutSec;
  if (opts.timeout_sec !== undefined) payload.timeout_sec = opts.timeout_sec;
  if (opts.transport) payload.transport = opts.transport;
  if (opts.stdin !== undefined) payload.stdin = opts.stdin;
  return invokeDevinBridge("vm_exec", payload, {
    bridgePath: opts.bridgePath,
    nodeExe: opts.nodeExe,
    runner: opts.runner,
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
}

/** Archive (tear down) one or more Devin Cloud VMs via the configured Devin VM bridge. */
export function archiveDevinSandbox(sessionIdOrOpts, maybeOpts = {}) {
  let payload;
  let bridgeOpts = maybeOpts;
  if (Array.isArray(sessionIdOrOpts)) {
    payload = { session_ids: sessionIdOrOpts };
  } else if (typeof sessionIdOrOpts === "object" && sessionIdOrOpts !== null) {
    bridgeOpts = sessionIdOrOpts;
    if (Array.isArray(sessionIdOrOpts.session_ids || sessionIdOrOpts.sessionIds)) {
      payload = { session_ids: sessionIdOrOpts.session_ids || sessionIdOrOpts.sessionIds };
    } else {
      const sid = sessionIdOrOpts.session_id || sessionIdOrOpts.sessionId;
      if (!sid) throw new Error("archiveDevinSandbox requires sessionId or sessionIds.");
      payload = { session_id: sid };
    }
  } else {
    if (!sessionIdOrOpts) throw new Error("archiveDevinSandbox requires sessionId.");
    payload = { session_id: String(sessionIdOrOpts) };
  }
  return invokeDevinBridge("vm_archive", payload, {
    bridgePath: bridgeOpts.bridgePath,
    nodeExe: bridgeOpts.nodeExe,
    runner: bridgeOpts.runner,
    timeoutMs: bridgeOpts.timeoutMs ?? 60_000,
  });
}
