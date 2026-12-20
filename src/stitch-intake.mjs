// Autonomous Stitch RSI Intake -> Disjoint Overdrive Mission Topology & 1-Click Approval Manifest.
// Pure Node >= 24 stdlib; zero external npm dependencies.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_SLOT_LIMITS } from "./compute.mjs";
import { fileMatchesGlob, globOverlaps, normalizeRelPattern, validateTopology } from "./partition.mjs";
import { defaultAipcScript } from "./paths.mjs";
import { detectFleet, resolveMissionRouting, ROUTING_MODES } from "./routing.mjs";
import { PROTECTED_HARNESS_PATHS } from "./rsi.mjs";
import { SCHEMA_VERSION } from "./ui-contracts.mjs";

const execFileAsync = promisify(execFile);

export const STITCH_INTAKE_SCHEMA_VERSION = 1;

export const PRIORITY_RANK = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  UNKNOWN: 9,
});

export const ALTITUDE_RANK = Object.freeze({
  HIGH: 0,
  MEDIUM: 1,
  LOW: 2,
  UNKNOWN: 9,
});

const SOURCE_SPECIFICITY_RANK = Object.freeze({
  boss_fight_receipt: 0,
  stitch_insight: 1,
  pulse_promote_candidate: 2,
  stitch_pr_harvest: 3,
  pulse_backlog_summary: 4,
});

const CLOSED_STATES = new Set(["DISMISSED", "RESOLVED", "COMPLETED", "MERGED", "CLOSED", "CANCELLED"]);

export const STITCH_GLOBAL_BANLIST_RULES = Object.freeze([
  {
    id: "wcag_a11y_noise",
    label: "WCAG / a11y / 320px / forced-colors noise",
    regex:
      /\b(wcag(?:\s*2\.[0-9])?|aria-[a-z0-9-]+|skip[- ]link|screen[- ]reader|color[- ]contrast|forced-colors|prefers-reduced-motion|320\s*px|mobile[- ]reflow|keyboard[- ]focus[- ]ring|a11y\s+audit)\b/i,
  },
  {
    id: "lint_unused_churn",
    label: "Unused imports / deprecated typing / cosmetic lint churn",
    regex:
      /\b(unused[- ]imports?|deprecated[- ]typing[- ]alias(?:es)?|dead[- ]imports?|cosmetic[- ]helper|lint[- ]churn|formatting[- ]nitpick|trailing[- ]whitespace)\b/i,
  },
  {
    id: "infra_envy_clone",
    label: "Temporal / Buildkite / Airflow infra feature envy",
    regex:
      /\b(buildkite|temporal(?:\.io)?\s+(?:workflow|cluster|server|orchestrat)|airflow\s+dag|github[- ]actions[- ]clone)\b/i,
  },
  {
    id: "lora_gradient_leak",
    label: "LoRA / QLoRA gradient training fallback",
    regex: /\b(q?lora|peft\s+adapter)\b/i,
  },
]);

export const STITCH_WORKSPACE_BANLIST_RULES = Object.freeze({
  shardmap: Object.freeze([
    {
      id: "shardmap_gradient_training",
      label: "Gradient/SGD/fine-tuning fallback (violates zero-gradient law)",
      regex:
        /\b(sgd|adamw|backprop(?:agation)?|fine[- ]?tun(?:e|ed|ing)|gradient[- ]descent|sft[- ]training|supervised\s+fine[- ]tuning)\b/i,
    },
    {
      id: "shardmap_infra_envy",
      label: "Temporal / Buildkite / Ray / GitHub Actions infra feature envy",
      regex: /\b(temporal|buildkite|ray\s+cluster|github\s+actions\s+parity)\b/i,
    },
    {
      id: "shardmap_rate_limit_nitpick",
      label: "P3 rate-limit nitpick",
      regex: /\b(rate[- ]limit\s+nitpick)\b/i,
    },
  ]),
  "terp-code": Object.freeze([
    {
      id: "terpcode_deleted_wgpu",
      label: "Deleted wgpu architecture reference",
      regex: /\b(wgpu|webgpu)\b/i,
    },
    {
      id: "terpcode_fake_data",
      label: "Placeholder / fake telemetry metric",
      regex: /\b(placeholder\s+metrics?|mock\s+telemetry|synthetic\s+dummy\s+data)\b/i,
    },
    {
      id: "terpcode_external_db_write",
      label: "Writing directly into external harness SQLite DB",
      regex: /\b(write\s+directly\s+to\s+(?:claude|codex|omp)\s+sqlite|mutate\s+external\s+harness\s+db)\b/i,
    },
  ]),
  "fast-re": Object.freeze([
    {
      id: "fastre_per_binary_hardcoding",
      label: "Per-binary special-casing / hardcoding",
      regex: /\b(hardcod(?:e|ed|ing)\s+per[- ]binary|binary[- ]specific\s+special[- ]cas(?:e|es|ing))\b/i,
    },
    {
      id: "fastre_ir_only_verify",
      label: "IR-only self-verification without native/Z3 oracle",
      regex: /\b(ir[- ]only\s+verif(?:ication|y)|skip\s+ground[- ]truth\s+oracle)\b/i,
    },
  ]),
  "terp-lang": Object.freeze([
    {
      id: "terplang_unverified_opt",
      label: "Unverified optimization or syntax bloat",
      regex: /\b(cosmetic\s+syntax\s+sugar|unverified\s+optimization\s+pass)\b/i,
    },
  ]),
  "adhd-overdrive": Object.freeze([
    {
      id: "overdrive_npm_dep",
      label: "Adding external npm runtime dependency to Overdrive",
      regex: /\b(add\s+(?:an?\s+)?(?:external\s+)?npm\s+(?:runtime\s+)?dependenc(?:y|ies)|npm\s+install\s+(?:express|lodash|axios|zod|chalk|ws))\b/i,
    },
    {
      id: "adhd_tool_pause",
      label: "Interrupting/pausing tool-free ADHD thinkers",
      regex: /\b(pause\s+thinkers?\s+for\s+tools?|enable\s+tools?\s+on\s+thinker)\b/i,
    },
  ]),
});

const PROTECTED_GLOBS = Object.freeze(
  Array.from(
    new Set([
      ...PROTECTED_HARNESS_PATHS,
      ".github/workflows/**",
      "package.json",
      "package-lock.json",
    ]),
  ),
);

export function defaultStitchPulsePath() {
  if (process.env.OVERDRIVE_STITCH_PULSE) return path.resolve(process.env.OVERDRIVE_STITCH_PULSE);
  if (process.platform === "win32") return "U:\\scratch\\stitch-rsi\\pulses\\latest.json";
  return path.join(os.homedir(), ".overdrive", "stitch-rsi", "latest.json");
}

export function defaultStitchManifestPath() {
  if (process.env.OVERDRIVE_STITCH_MANIFEST) return path.resolve(process.env.OVERDRIVE_STITCH_MANIFEST);
  return path.join(os.homedir(), ".gemini", "config", "plugins", "stitch", "rsi", "workspaces.json");
}

function cmpAscii(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function sanitizeIdPart(raw, maxLen = 36) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, maxLen);
  return cleaned || "lane";
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((x) => canonicalStringify(x)).join(",")}]`;
  const keys = Object.keys(value).sort(cmpAscii);
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  }
  return `{${parts.join(",")}}`;
}

function writeJsonAtomic(filePath, data) {
  const abs = path.resolve(filePath);
  mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, abs);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {}
    throw err;
  }
  return abs;
}

function decodeJsonBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return "";
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  return buf.toString("utf8");
}

function readJsonFileStrict(filePath, label) {
  const abs = path.resolve(String(filePath || ""));
  if (!filePath || !existsSync(abs)) {
    const err = new Error(`STITCH_INTAKE_MISSING_FILE: ${label} not found at "${filePath}".`);
    err.code = "STITCH_INTAKE_MISSING_FILE";
    throw err;
  }
  try {
    return { path: abs, data: JSON.parse(decodeJsonBuffer(readFileSync(abs))) };
  } catch (err) {
    const wrapped = new Error(`STITCH_INTAKE_INVALID_JSON: failed to parse ${label} at "${abs}": ${err.message}`);
    wrapped.code = "STITCH_INTAKE_INVALID_JSON";
    throw wrapped;
  }
}

/** Scan text against global + workspace-specific Stitch banlist rules. */
export function scanStitchBanlist(text, workspaceSlug = "", extraRules = []) {
  const str = String(text || "");
  if (!str.trim()) return [];
  const rules = [
    ...STITCH_GLOBAL_BANLIST_RULES,
    ...(STITCH_WORKSPACE_BANLIST_RULES[String(workspaceSlug || "").toLowerCase()] || []),
    ...(Array.isArray(extraRules) ? extraRules : []),
  ];
  const hits = [];
  for (const rule of rules) {
    if (!rule || !(rule.regex instanceof RegExp)) continue;
    const m = str.match(rule.regex);
    if (m) {
      hits.push({
        ruleId: String(rule.id || "custom_banlist"),
        label: String(rule.label || rule.id || "banlist"),
        matched: m[0],
      });
    }
  }
  return hits;
}

function normalizeAutonomyLevel(...values) {
  const norm = values
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => v.trim().toUpperCase());
  // Fail-safe: if ANY source marks the workspace CREATE_SUGGESTIONS, enforce CREATE_SUGGESTIONS.
  if (norm.includes("CREATE_SUGGESTIONS")) return "CREATE_SUGGESTIONS";
  if (norm.includes("CREATE_ASSETS")) return "CREATE_ASSETS";
  return "CREATE_SUGGESTIONS";
}

function extractWorkspaceUuidFromResourceName(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.match(/workspaces\/([0-9a-fA-F-]{8,64})\b/);
  return m ? m[1] : null;
}

function extractFileHintsFromText(text) {
  const str = String(text || "");
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s(`"'])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|c|cc|cpp|h|hpp|json|toml|yaml|yml|md|sh|ps1|css|html))(?=$|[\s)`"',:;])/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const raw = m[1];
    try {
      const norm = normalizeRelPattern(raw);
      if (!seen.has(norm)) {
        seen.add(norm);
        found.push(norm);
      }
    } catch {}
  }
  return found;
}

function inferVerifyCmdForWorkspace(slug, repo) {
  const s = String(slug || "").toLowerCase();
  const r = String(repo || "").toLowerCase();
  if (s === "adhd-overdrive" || r.endsWith("/overdrive") || r.endsWith("/adhd")) return "npm test";
  if (s === "shardmap" || r.endsWith("/shardmap")) return "python -m unittest discover -s tests";
  if (s === "terp-lang" || r.endsWith("/terp-lang")) return "cargo test";
  if (s === "fast-re" || r.endsWith("/fast-re")) return "node --test";
  if (s === "terp-code" || r.endsWith("/terp-code")) return "cargo test --workspace";
  return "node --test";
}

function buildWorkspaceIndex(pulseData, manifestData) {
  const bySlug = new Map();
  const byId = new Map();
  const byRepo = new Map();
  const byRepoAll = new Map();

  const register = (raw, sourceKind) => {
    if (!raw || typeof raw !== "object") return;
    const slug = String(raw.slug || raw.displayName || raw.display_name || raw.id || raw.workspace_id || "").trim();
    if (!slug) return;
    const id = String(raw.id || raw.workspace_id || "").trim() || null;
    const existing = bySlug.get(slug) || {
      slug,
      workspaceId: id,
      displayName: String(raw.displayName || raw.display_name || slug),
      repos: [],
      manifestRepos: [],
      autonomy: null,
      manifestAutonomy: null,
      pulseAutonomy: null,
      customSkillId: null,
      loops: [],
      pulseEntry: null,
      manifestEntry: null,
      ratchetMetrics: null,
      notes: null,
    };
    if (id && !existing.workspaceId) existing.workspaceId = id;
    const repos = Array.isArray(raw.repos) ? raw.repos.map((r) => String(r).trim()).filter(Boolean) : [];
    if (sourceKind === "manifest") {
      for (const r of repos) {
        if (!existing.manifestRepos.includes(r)) existing.manifestRepos.push(r);
        if (!existing.repos.includes(r)) existing.repos.push(r);
      }
      existing.manifestEntry = raw;
      existing.manifestAutonomy = raw.autonomyLevel || raw.autonomy || existing.manifestAutonomy;
      existing.customSkillId = raw.customSkillId || existing.customSkillId;
      if (raw.notes) existing.notes = raw.notes;
    } else {
      // Never allow an untrusted pulse payload to expand a workspace's manifest-declared repo ownership.
      if (existing.manifestRepos.length === 0) {
        for (const r of repos) {
          if (!existing.repos.includes(r)) existing.repos.push(r);
        }
      }
      existing.pulseEntry = raw;
      existing.pulseAutonomy = raw.autonomy || raw.autonomyLevel || existing.pulseAutonomy;
      if (!existing.customSkillId && Array.isArray(raw.custom_skills) && raw.custom_skills[0]) {
        existing.customSkillId = raw.custom_skills[0];
      }
    }
    existing.autonomy = normalizeAutonomyLevel(existing.manifestAutonomy, existing.pulseAutonomy);
    if (Array.isArray(raw.loops) && raw.loops.length > 0 && existing.loops.length === 0) {
      existing.loops = raw.loops;
    }
    if (raw.ratchet_metrics && !existing.ratchetMetrics) {
      existing.ratchetMetrics = raw.ratchet_metrics;
    }
    bySlug.set(slug, existing);
    if (existing.workspaceId) byId.set(existing.workspaceId, existing);
    const ownedRepos = existing.manifestRepos.length > 0 ? existing.manifestRepos : existing.repos;
    for (const r of ownedRepos) {
      const key = r.toLowerCase();
      if (!byRepo.has(key)) byRepo.set(key, existing);
      if (!byRepoAll.has(key)) byRepoAll.set(key, []);
      if (!byRepoAll.get(key).includes(existing)) byRepoAll.get(key).push(existing);
    }
  };

  for (const w of Array.isArray(manifestData?.workspaces) ? manifestData.workspaces : []) {
    register(w, "manifest");
  }
  for (const w of Array.isArray(pulseData?.workspaces) ? pulseData.workspaces : []) {
    register(w, "pulse");
  }
  return { bySlug, byId, byRepo, byRepoAll };
}

function loadBossFightRecords({ bossFightsDir = null, bossFights = null } = {}) {
  const records = [];
  if (Array.isArray(bossFights)) {
    bossFights.forEach((item, idx) => {
      if (item && typeof item === "object") {
        records.push({ sourceFile: `inline:${idx}`, raw: item });
      }
    });
  }
  if (bossFightsDir) {
    const absDir = path.resolve(String(bossFightsDir));
    if (!existsSync(absDir)) {
      const err = new Error(`STITCH_INTAKE_MISSING_DIR: bossFightsDir not found at "${bossFightsDir}".`);
      err.code = "STITCH_INTAKE_MISSING_DIR";
      throw err;
    }
    const entries = readdirSync(absDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".json"))
      .map((d) => d.name)
      .sort(cmpAscii);
    for (const name of entries) {
      const full = path.join(absDir, name);
      const parsed = JSON.parse(decodeJsonBuffer(readFileSync(full)));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") records.push({ sourceFile: name, raw: item });
        }
      } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.candidates)) {
        for (const item of parsed.candidates) {
          if (item && typeof item === "object") records.push({ sourceFile: name, raw: item });
        }
      } else if (parsed && typeof parsed === "object") {
        records.push({ sourceFile: name, raw: parsed });
      }
    }
  }
  return records;
}

function normalizeCandidateGlobs(rawGlobs, fallbackGlob) {
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const g of Array.isArray(rawGlobs) ? rawGlobs : []) {
    if (typeof g !== "string" || !g.trim()) continue;
    try {
      const norm = normalizeRelPattern(g);
      if (!seen.has(norm)) {
        seen.add(norm);
        valid.push(norm);
      }
    } catch (err) {
      invalid.push({ raw: g, error: err.message });
    }
  }
  if (valid.length > 0) {
    return { ownedGlobs: valid, invalidGlobs: invalid, scopeInferred: false };
  }
  return {
    ownedGlobs: [normalizeRelPattern(fallbackGlob)],
    invalidGlobs: invalid,
    scopeInferred: true,
  };
}

function touchesProtectedPaths(ownedGlobs = []) {
  const hits = [];
  for (const g of ownedGlobs) {
    for (const p of PROTECTED_GLOBS) {
      try {
        if (globOverlaps(g, p)) {
          hits.push({ glob: g, protectedPattern: p });
        }
      } catch {}
    }
  }
  return hits;
}

function resolveWorkspaceForRecord(rec, wsIndex) {
  const explicitSlug = rec.workspaceSlug || rec.workspace || rec.slug || null;
  const slugKey = explicitSlug ? String(explicitSlug).trim() : null;
  const wsBySlug = slugKey && wsIndex.bySlug.has(slugKey) ? wsIndex.bySlug.get(slugKey) : null;

  const explicitId =
    rec.workspaceId ||
    rec.workspace_id ||
    extractWorkspaceUuidFromResourceName(rec.name) ||
    (Array.isArray(rec.goals) ? extractWorkspaceUuidFromResourceName(rec.goals[0]) : null) ||
    (Array.isArray(rec.priorities) ? extractWorkspaceUuidFromResourceName(rec.priorities[0]) : null);
  const wsById = explicitId && wsIndex.byId.has(explicitId) ? wsIndex.byId.get(explicitId) : null;

  if (wsBySlug && wsById && wsBySlug !== wsById) {
    return { ws: wsBySlug, identityConflict: true };
  }
  if (wsBySlug) return { ws: wsBySlug, identityConflict: false };
  if (wsById) return { ws: wsById, identityConflict: false };
  // Never silently rebind an explicit unknown workspace slug to another workspace via rec.repo.
  if (slugKey || explicitId) {
    return { ws: null, identityConflict: false };
  }
  if (rec.repo) {
    const repoKey = String(rec.repo).trim().toLowerCase();
    const owners = wsIndex.byRepoAll?.get(repoKey) || [];
    if (owners.length === 1) return { ws: owners[0], identityConflict: false };
    if (owners.length > 1) return { ws: owners[0], identityConflict: false };
  }
  return { ws: null, identityConflict: false };
}

/**
 * Verify repository ownership and fail-closed effective autonomy against the workspace manifest index.
 * Blocks untrusted records from targeting restricted (`CREATE_SUGGESTIONS`), foreign-workspace,
 * or unregistered repositories under a permissive `CREATE_ASSETS` workspace.
 */
function resolveRepoOwnershipAndAutonomy({
  rawRepo,
  ws,
  wsIndex,
  identityConflict = false,
  extraAutonomyValues = [],
}) {
  const explicitRepo = rawRepo !== undefined && rawRepo !== null ? String(rawRepo).trim() : "";
  const wsOwnedList = ws ? (ws.manifestRepos?.length > 0 ? ws.manifestRepos : ws.repos || []) : [];
  const wsOwnedSet = new Set(wsOwnedList.map((r) => String(r).trim().toLowerCase()));
  const resolvedRepo = explicitRepo || wsOwnedList[0] || ws?.slug || "unassigned";
  const repoKey = resolvedRepo.toLowerCase();
  const repoOwners = wsIndex.byRepoAll?.get(repoKey) || [];

  const reasons = [];
  let forceSuggestions = false;

  if (identityConflict) {
    reasons.push("workspace_identity_conflict");
    forceSuggestions = true;
  }
  if (!ws) {
    reasons.push("unregistered_workspace");
    forceSuggestions = true;
  }

  if (repoOwners.length === 0) {
    if (explicitRepo || wsOwnedList.length === 0) {
      reasons.push("unregistered_repo");
      forceSuggestions = true;
    }
  } else if (ws && !wsOwnedSet.has(repoKey)) {
    reasons.push("repo_outside_workspace_ownership");
    forceSuggestions = true;
  }

  const ownerAutonomies = repoOwners.map((o) => o.autonomy);
  const autonomy = forceSuggestions
    ? "CREATE_SUGGESTIONS"
    : normalizeAutonomyLevel(ws?.autonomy, ...ownerAutonomies, ...extraAutonomyValues);

  return {
    repo: resolvedRepo,
    autonomy,
    ownershipReasons: reasons,
  };
}

/**
 * Bounded, non-blocking probe of `aipc` + local Overdrive fleet readiness.
 * Accepts an injectable `aipcProbe` seam for deterministic tests and gracefully reports
 * `offline`, `disabled`, or `unmeasured` whenever `aipc` is unreachable.
 */
export async function probeStitchFleetReadiness({
  fleet = null,
  aipcProbe = null,
  aipcTimeoutMs = 2500,
  skipAipcProbe = false,
  aipcScript = undefined,
} = {}) {
  const detectedFleet = fleet || detectFleet({ ...(aipcScript !== undefined ? { aipcBin: aipcScript } : {}) });
  const aipcDisabled = process.env.OVERDRIVE_DISABLE_AIPC === "1" || Boolean(detectedFleet?.infra?.aipc?.disabled);
  const resolvedAipcPath = aipcScript ?? detectedFleet?.infra?.aipc?.path ?? defaultAipcScript();

  let aipcReadiness;
  if (aipcDisabled) {
    aipcReadiness = {
      status: "disabled",
      reachable: false,
      ready: false,
      measured: false,
      path: resolvedAipcPath || null,
      reason: "OVERDRIVE_DISABLE_AIPC=1",
    };
  } else if (typeof aipcProbe === "function") {
    const t0 = Date.now();
    try {
      const custom = await aipcProbe({ aipcScript: resolvedAipcPath, timeoutMs: aipcTimeoutMs });
      const reachable = Boolean(custom?.reachable ?? custom?.ready ?? custom?.ok);
      aipcReadiness = {
        status: custom?.status || (reachable ? "online" : "offline"),
        reachable,
        ready: reachable,
        measured: custom?.measured !== false,
        path: resolvedAipcPath || null,
        latencyMs: custom?.latencyMs ?? Math.max(0, Date.now() - t0),
        ...(custom?.reason ? { reason: String(custom.reason) } : {}),
        ...(custom?.summary ? { summary: String(custom.summary) } : {}),
      };
    } catch (err) {
      aipcReadiness = {
        status: "offline",
        reachable: false,
        ready: false,
        measured: true,
        path: resolvedAipcPath || null,
        latencyMs: Math.max(0, Date.now() - t0),
        reason: String(err?.message || err || "aipc_probe_error"),
      };
    }
  } else if (skipAipcProbe) {
    aipcReadiness = {
      status: "unmeasured",
      reachable: false,
      ready: false,
      measured: false,
      path: resolvedAipcPath || null,
      reason: "aipc_probe_skipped",
    };
  } else if (!resolvedAipcPath || !detectedFleet?.infra?.aipc?.ready) {
    aipcReadiness = {
      status: "unmeasured",
      reachable: false,
      ready: false,
      measured: false,
      path: resolvedAipcPath || null,
      reason: "aipc_not_configured",
    };
  } else {
    const t0 = Date.now();
    const boundedTimeout = Math.max(250, Math.min(5000, Math.trunc(Number(aipcTimeoutMs) || 2500)));
    const isPy = String(resolvedAipcPath).toLowerCase().endsWith(".py");
    const cmd = isPy ? "python" : String(resolvedAipcPath);
    const argv = isPy ? [String(resolvedAipcPath), "status"] : ["status"];
    try {
      const { stdout } = await execFileAsync(cmd, argv, {
        windowsHide: true,
        timeout: boundedTimeout,
        maxBuffer: 256 * 1024,
      });
      aipcReadiness = {
        status: "online",
        reachable: true,
        ready: true,
        measured: true,
        path: resolvedAipcPath,
        latencyMs: Math.max(0, Date.now() - t0),
        summary: String(stdout || "").trim().slice(0, 240) || "aipc status OK",
      };
    } catch (err) {
      const reason =
        err?.killed || err?.signal === "SIGTERM"
          ? `aipc_probe_timeout_${boundedTimeout}ms`
          : String(err?.stderr || err?.message || "aipc_unreachable").trim().slice(0, 200);
      aipcReadiness = {
        status: "offline",
        reachable: false,
        ready: false,
        measured: true,
        path: resolvedAipcPath,
        latencyMs: Math.max(0, Date.now() - t0),
        reason,
      };
    }
  }

  const effectiveFleet = {
    ...detectedFleet,
    infra: {
      ...(detectedFleet?.infra || {}),
      aipc: {
        ...(detectedFleet?.infra?.aipc || {}),
        ready: Boolean(aipcReadiness.ready),
        reachable: Boolean(aipcReadiness.reachable),
        status: aipcReadiness.status,
      },
    },
  };

  const installedHarnesses = Object.values(effectiveFleet?.harnesses || {})
    .filter((h) => h && h.installed)
    .map((h) => ({ id: h.id, family: h.family || "unknown", costTier: h.costTier || "included" }))
    .sort((a, b) => cmpAscii(a.id, b.id));

  return {
    fleet: effectiveFleet,
    readiness: {
      aipc: aipcReadiness,
      harnesses: installedHarnesses,
      routingWarnings: Array.isArray(effectiveFleet?.routingWarnings) ? [...effectiveFleet.routingWarnings] : [],
      degradedAccounts: Array.isArray(effectiveFleet?.degradedAccounts) ? [...effectiveFleet.degradedAccounts] : [],
      slotLimits: { ...DEFAULT_SLOT_LIMITS },
    },
  };
}

/** Deterministically rank Stitch Boss-Fight candidates (P0 > P1 > HIGH > specificity > CREATE_ASSETS > tie-breaks). */
export function rankStitchCandidates(candidates = []) {
  return [...candidates].sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? PRIORITY_RANK.UNKNOWN;
    const pb = PRIORITY_RANK[b.priority] ?? PRIORITY_RANK.UNKNOWN;
    if (pa !== pb) return pa - pb;

    const aa = ALTITUDE_RANK[a.altitude] ?? ALTITUDE_RANK.UNKNOWN;
    const ab = ALTITUDE_RANK[b.altitude] ?? ALTITUDE_RANK.UNKNOWN;
    if (aa !== ab) return aa - ab;

    const sa = SOURCE_SPECIFICITY_RANK[a.sourceKind] ?? 9;
    const sb = SOURCE_SPECIFICITY_RANK[b.sourceKind] ?? 9;
    if (sa !== sb) return sa - sb;

    const autA = a.autonomy === "CREATE_ASSETS" ? 0 : 1;
    const autB = b.autonomy === "CREATE_ASSETS" ? 0 : 1;
    if (autA !== autB) return autA - autB;

    const wsCmp = cmpAscii(a.workspaceSlug, b.workspaceSlug);
    if (wsCmp !== 0) return wsCmp;

    const idCmp = cmpAscii(a.candidateId, b.candidateId);
    if (idCmp !== 0) return idCmp;

    return cmpAscii(a.title, b.title);
  });
}

function makeUniqueLaneId(baseId, usedIds) {
  const cleanBase = sanitizeIdPart(baseId, 42);
  if (!usedIds.has(cleanBase)) {
    usedIds.add(cleanBase);
    return cleanBase;
  }
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const cand = `${cleanBase.slice(0, 48 - suffix.length)}${suffix}`;
    if (!usedIds.has(cand)) {
      usedIds.add(cand);
      return cand;
    }
  }
  const fallback = `${cleanBase.slice(0, 36)}-${randomBytes(4).toString("hex")}`;
  usedIds.add(fallback);
  return fallback;
}

/**
 * Partition ranked candidates into disjoint parallel execution waves using Overdrive's
 * own `partition.mjs` (`globOverlaps`, `fileMatchesGlob`, `validateTopology`).
 * Overlapping lanes are ALWAYS flagged in `serializedConflicts` and deferred to a later wave;
 * they are NEVER emitted as colliding parallel lanes in the same wave.
 */
function scheduleDisjointWaves(candidates, sharedContracts, gates) {
  const normContracts = (Array.isArray(sharedContracts) ? sharedContracts : []).map((c) => {
    const rawPath = typeof c === "string" ? c : c?.path;
    return {
      path: normalizeRelPattern(rawPath),
      description: typeof c === "object" && c?.description ? String(c.description) : "",
      ...(typeof c === "object" && c?.repo ? { repo: String(c.repo).trim() } : {}),
    };
  });

  const waves = []; // Array of { wave, lanes: [] }
  const serializedConflicts = [];
  const contractBlocked = [];

  for (const cand of candidates) {
    const candRepoKey = String(cand.repo || "").trim().toLowerCase();

    // 1. Check frozen sharedContracts overlap first (scoped by repo when contract specifies repo).
    const contractHits = [];
    for (const c of normContracts) {
      if (c.repo && c.repo.toLowerCase() !== candRepoKey) continue;
      for (const g of cand.ownedGlobs) {
        if (fileMatchesGlob(c.path, g) || g.startsWith(`${c.path}/`)) {
          contractHits.push({
            kind: "contract_lane_overlap",
            contract: c.path,
            laneId: cand.laneId,
            glob: g,
            repo: cand.repo,
            message: `Candidate lane "${cand.laneId}" glob "${g}" overlaps frozen sharedContract "${c.path}".`,
          });
        }
      }
    }
    if (contractHits.length > 0) {
      serializedConflicts.push(...contractHits);
      contractBlocked.push({ ...cand, contractHits });
      continue;
    }

    // 2. Greedy placement into earliest wave with ZERO pairwise glob overlaps within the same repository.
    let targetWaveIdx = 0;
    const blockingLaneIds = [];
    while (true) {
      const existingWave = waves[targetWaveIdx];
      if (!existingWave) break;
      const overlapsInWave = [];
      for (const other of existingWave.lanes) {
        const otherRepoKey = String(other.repo || "").trim().toLowerCase();
        if (otherRepoKey !== candRepoKey) continue;
        for (const ga of other.ownedGlobs) {
          for (const gb of cand.ownedGlobs) {
            if (globOverlaps(ga, gb)) {
              overlapsInWave.push({
                kind: "lane_lane_overlap",
                wave: targetWaveIdx + 1,
                blockingLaneId: other.id,
                deferredLaneId: cand.laneId,
                globA: ga,
                globB: gb,
                workspaceSlug: cand.workspaceSlug,
                repo: cand.repo,
                message: `Lane "${cand.laneId}" (${gb}) overlaps higher-ranked lane "${other.id}" (${ga}) in repo "${cand.repo}"; serialized to wave ${targetWaveIdx + 1}.`,
              });
            }
          }
        }
      }
      if (overlapsInWave.length === 0) break;
      for (const ov of overlapsInWave) {
        serializedConflicts.push(ov);
        if (!blockingLaneIds.includes(ov.blockingLaneId)) {
          blockingLaneIds.push(ov.blockingLaneId);
        }
      }
      targetWaveIdx += 1;
    }

    if (!waves[targetWaveIdx]) {
      waves[targetWaveIdx] = { wave: targetWaveIdx, lanes: [] };
    }

    const baseApprovalReasons = [...cand.approvalReasons];
    const laneSpec = {
      id: cand.laneId,
      title: cand.title,
      brief: cand.brief,
      complexity: cand.complexity,
      ownedGlobs: cand.ownedGlobs,
      verifyCmd: cand.verifyCmd,
      offload: cand.offload,
      workspaceSlug: cand.workspaceSlug,
      repo: cand.repo,
      priority: cand.priority,
      altitude: cand.altitude,
      autonomy: cand.autonomy,
      candidateId: cand.candidateId,
      sourceKind: cand.sourceKind,
      scopeInferred: cand.scopeInferred,
      protectedHits: cand.protectedHits,
      baseRequiresHumanApproval: cand.requiresHumanApproval,
      baseApprovalReasons,
      requiresHumanApproval: cand.requiresHumanApproval || targetWaveIdx > 0,
      approvalReasons: [
        ...baseApprovalReasons,
        ...(targetWaveIdx > 0 ? [`serialized_overlap_wave_${targetWaveIdx}`] : []),
      ],
      dependsOn: blockingLaneIds,
      wave: targetWaveIdx,
    };

    waves[targetWaveIdx].lanes.push(laneSpec);
  }

  // Mechanically validate EVERY wave PER REPOSITORY via Overdrive's validateTopology().
  const validatedWaves = waves.map((w) => {
    const byRepo = new Map();
    for (const l of w.lanes) {
      const rKey = String(l.repo || "").trim().toLowerCase();
      if (!byRepo.has(rKey)) byRepo.set(rKey, []);
      byRepo.get(rKey).push(l);
    }
    for (const [rKey, repoLanes] of byRepo.entries()) {
      const repoContracts = normContracts.filter((c) => !c.repo || c.repo.toLowerCase() === rKey);
      const topoLanes = repoLanes.map((l) => ({
        id: l.id,
        title: l.title,
        brief: l.brief,
        complexity: l.complexity,
        ownedGlobs: l.ownedGlobs,
        verifyCmd: l.verifyCmd,
        offload: l.offload,
      }));
      const validation = validateTopology({
        sharedContracts: repoContracts,
        lanes: topoLanes,
        gates,
      });
      if (!validation.ok) {
        const detail = [...validation.errors, ...validation.collisions.map((c) => c.message)].join("; ");
        throw new Error(`STITCH_INTAKE_TOPOLOGY_INVALID: wave ${w.wave} (${repoLanes[0]?.repo || rKey}) failed validateTopology: ${detail}`);
      }
    }
    return {
      wave: w.wave,
      parallel: true,
      laneCount: w.lanes.length,
      validation: { ok: true, errors: [], collisions: [] },
      lanes: w.lanes,
    };
  });

  return {
    sharedContracts: normContracts,
    waves: validatedWaves,
    serializedConflicts,
    contractBlocked,
  };
}

/**
 * Run Autonomous Stitch Intake:
 * 1. Reads Stitch RSI pulse JSON + workspace manifest + optional Boss-Fight receipts dir.
 * 2. Filters banlist leaks and low-signal noise, enforcing CREATE_ASSETS vs CREATE_SUGGESTIONS autonomy.
 * 3. Deterministically ranks P0/P1/HIGH Boss-Fight candidates.
 * 4. Verifies disjoint scopes via `src/partition.mjs`, serializing overlaps into follow-up waves.
 * 5. Probes `aipc`/local fleet readiness (bounded, non-blocking, mockable) and resolves routing.
 * 6. Emits a validated, crash-resumable Overdrive mission topology JSON + 1-click approval manifest.
 */
export async function runStitchIntake({
  pulsePath = null,
  manifestPath = null,
  bossFightsDir = null,
  pulse = null,
  manifest = null,
  bossFights = null,
  workspaceFilter = null,
  routingMode = "playbook-auto",
  activeHarness = "antigravity",
  maxLanes = 12,
  includePrHarvests = false,
  includeLowPriority = false,
  sharedContracts = [],
  extraBanlistRules = [],
  fleet = null,
  aipcProbe = null,
  aipcTimeoutMs = 2500,
  skipAipcProbe = false,
  aipcScript = undefined,
  outPath = null,
  resumePath = null,
  now = null,
} = {}) {
  const resolvedPulsePath = pulse ? null : (pulsePath || defaultStitchPulsePath());
  const resolvedManifestPath = manifest ? null : (manifestPath || defaultStitchManifestPath());

  const pulseObj = pulse || readJsonFileStrict(resolvedPulsePath, "Stitch RSI pulse JSON").data;
  const manifestObj = manifest || readJsonFileStrict(resolvedManifestPath, "Stitch workspaces manifest JSON").data;
  if (!pulseObj || typeof pulseObj !== "object") {
    throw new Error("STITCH_INTAKE_INVALID_PULSE: pulse payload must be a JSON object.");
  }
  if (!manifestObj || typeof manifestObj !== "object") {
    throw new Error("STITCH_INTAKE_INVALID_MANIFEST: manifest payload must be a JSON object.");
  }

  const wsIndex = buildWorkspaceIndex(pulseObj, manifestObj);
  const filterSlugs = workspaceFilter
    ? new Set(
        String(workspaceFilter)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
    : null;

  const activeWorkspaces = [...wsIndex.bySlug.values()]
    .filter((w) => !filterSlugs || filterSlugs.has(w.slug.toLowerCase()))
    .sort((a, b) => cmpAscii(a.slug, b.slug));

  const bossFightRecords = loadBossFightRecords({ bossFightsDir, bossFights });

  const rawCandidates = [];
  const filteredBanlist = [];
  const filteredLowPriority = [];
  const filteredResolved = [];
  const seenCandidateKeys = new Set();
  const workspacesWithConcreteCandidates = new Set();

  const pushCandidate = (cand) => {
    const dedupKey = `${cand.workspaceSlug}:${cand.candidateId}`;
    if (seenCandidateKeys.has(dedupKey)) return;
    seenCandidateKeys.add(dedupKey);

    if (CLOSED_STATES.has(cand.state)) {
      filteredResolved.push({
        candidateId: cand.candidateId,
        workspaceSlug: cand.workspaceSlug,
        title: cand.title,
        state: cand.state,
        reason: `state_${cand.state.toLowerCase()}`,
      });
      return;
    }

    const textHits = scanStitchBanlist(`${cand.title}\n${cand.description}`, cand.workspaceSlug, extraBanlistRules);
    const preFlagged = Array.isArray(cand.preBanlistHits) ? cand.preBanlistHits.filter(Boolean) : [];
    const allBanlistRuleIds = Array.from(new Set([...preFlagged, ...textHits.map((h) => h.ruleId)]));
    if (allBanlistRuleIds.length > 0) {
      filteredBanlist.push({
        candidateId: cand.candidateId,
        workspaceSlug: cand.workspaceSlug,
        repo: cand.repo,
        title: cand.title,
        priority: cand.priority,
        altitude: cand.altitude,
        ruleIds: allBanlistRuleIds,
        matched: textHits.map((h) => h.matched),
        reason: `banlist_blocked:${allBanlistRuleIds.join(",")}`,
      });
      return;
    }

    const isBossFightTier =
      cand.priority === "P0" ||
      cand.priority === "P1" ||
      cand.altitude === "HIGH" ||
      cand.sourceKind === "stitch_pr_harvest";
    if (!isBossFightTier && !includeLowPriority) {
      filteredLowPriority.push({
        candidateId: cand.candidateId,
        workspaceSlug: cand.workspaceSlug,
        title: cand.title,
        priority: cand.priority,
        altitude: cand.altitude,
        reason: "below_p0_p1_high_threshold",
      });
      return;
    }

    rawCandidates.push(cand);
  };

  // 1. Ingest Boss-Fight receipts / cached insight JSONs from bossFightsDir or inline bossFights.
  for (const { sourceFile, raw } of bossFightRecords) {
    const rec = raw?.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : raw;
    if (!rec || typeof rec !== "object") continue;

    const { ws, identityConflict } = resolveWorkspaceForRecord(rec, wsIndex);
    const workspaceSlug = ws?.slug || String(rec.workspaceSlug || rec.workspace || rec.slug || "unassigned").trim();
    if (filterSlugs && !filterSlugs.has(workspaceSlug.toLowerCase())) continue;

    // Fail closed on unregistered workspaces, identity conflicts, unregistered repos, and foreign-workspace repos.
    const { repo, autonomy, ownershipReasons } = resolveRepoOwnershipAndAutonomy({
      rawRepo: rec.repo,
      ws,
      wsIndex,
      identityConflict,
      extraAutonomyValues: [rec.autonomyLevel, rec.autonomy],
    });
    const candidateId = String(rec.id || rec.insightId || rec.insight_id || rec.receiptId || sourceFile.replace(/\.json$/i, "")).trim();
    const title = String(rec.title || candidateId).trim();
    const description = String(rec.description || rec.summary || rec.rationale || "").trim();
    const state = String(rec.state || rec.status || "ACTIVE").trim().toUpperCase();
    const priority = String(rec.priority || "UNKNOWN").trim().toUpperCase();
    const altitude = String(rec.altitude || "UNKNOWN").trim().toUpperCase();
    const isReceipt = Boolean(rec.receiptId || rec.verdict || rec.ownedGlobs || rec.targetFiles || rec.touchedFiles);
    const sourceKind = isReceipt ? "boss_fight_receipt" : "stitch_insight";

    const explicitGlobs =
      rec.ownedGlobs || rec.targetFiles || rec.files || rec.touchedFiles || rec.paths || [];
    const textHints = explicitGlobs.length > 0 ? [] : extractFileHintsFromText(`${title}\n${description}`);
    const fallbackGlob = `workspaces/${sanitizeIdPart(workspaceSlug, 24)}/${sanitizeIdPart(candidateId, 20)}/**`;
    const { ownedGlobs, invalidGlobs, scopeInferred } = normalizeCandidateGlobs(
      explicitGlobs.length > 0 ? explicitGlobs : textHints,
      fallbackGlob,
    );

    const inferredVerifyCmd = inferVerifyCmdForWorkspace(workspaceSlug, repo);
    const rawVerifyCmd = rec.verifyCmd !== undefined && rec.verifyCmd !== null ? String(rec.verifyCmd).trim() : "";
    const hasCustomVerifyCmd = Boolean(rawVerifyCmd && rawVerifyCmd !== inferredVerifyCmd);
    const verifyCmd = rawVerifyCmd || inferredVerifyCmd;

    const protectedHits = touchesProtectedPaths(ownedGlobs);
    const approvalReasons = [...ownershipReasons];
    if (autonomy !== "CREATE_ASSETS") approvalReasons.push("workspace_autonomy_create_suggestions");
    if (protectedHits.length > 0) approvalReasons.push("touches_protected_files");
    if (invalidGlobs.length > 0) approvalReasons.push("invalid_glob_sanitized");
    if (hasCustomVerifyCmd) approvalReasons.push("custom_verify_cmd");
    if (rec.requiresHumanApproval === true || rec.approvalRequired === true) {
      approvalReasons.push("explicitly_approval_gated");
    }

    workspacesWithConcreteCandidates.add(workspaceSlug);
    pushCandidate({
      candidateId,
      workspaceSlug,
      workspaceId: ws?.workspaceId || null,
      repo,
      autonomy,
      title,
      description,
      state,
      priority: Object.hasOwn(PRIORITY_RANK, priority) ? priority : "UNKNOWN",
      altitude: Object.hasOwn(ALTITUDE_RANK, altitude) ? altitude : "UNKNOWN",
      sourceKind,
      sourceFile,
      ownedGlobs,
      invalidGlobs,
      scopeInferred,
      protectedHits,
      complexity: rec.complexity || (priority === "P0" ? "hard" : priority === "P1" ? "hard" : "standard"),
      offload: rec.offload || "auto",
      verifyCmd,
      brief: description ? `${title}\n\n${description}` : title,
      preBanlistHits: rec.banlist_hits || rec.banlistHits || [],
      requiresHumanApproval: approvalReasons.length > 0,
      approvalReasons,
    });
  }

  // 2. Ingest pulse recommended_actions.promote_to_solution + optional inline pulse insights + PR harvests + P0/P1 backlog summaries.
  const pulseOperationalActions = [];
  for (const ws of activeWorkspaces) {
    const pws = ws.pulseEntry || {};
    const recActions = pws.recommended_actions || {};
    const repo = ws.repos[0] || ws.slug;

    // Track pulse operational actions (Meta-RSI custom skill tightening, wave triggers, auto-dismiss, open PR verification).
    if (recActions.meta_rsi_skill_tighten?.needed) {
      pulseOperationalActions.push({
        actionId: `meta-rsi:${ws.slug}`,
        kind: "meta_rsi_skill_tighten",
        workspaceSlug: ws.slug,
        workspaceId: ws.workspaceId,
        autonomy: ws.autonomy,
        requiresHumanApproval: true,
        targetCustomSkill: recActions.meta_rsi_skill_tighten.target_custom_skill || ws.customSkillId || null,
        reasons: recActions.meta_rsi_skill_tighten.reasons || [],
        action: recActions.meta_rsi_skill_tighten.action || null,
        guardrail: "Custom workspace skill ONLY; NEVER patch built-in Stitch server skills.",
      });
    }
    for (const wave of Array.isArray(recActions.trigger_insight_wave) ? recActions.trigger_insight_wave : []) {
      pulseOperationalActions.push({
        actionId: `wave-trigger:${ws.slug}:${wave.loop_id}`,
        kind: "trigger_insight_wave",
        workspaceSlug: ws.slug,
        workspaceId: ws.workspaceId,
        autonomy: ws.autonomy,
        requiresHumanApproval: true,
        loopId: wave.loop_id,
        title: wave.title || wave.loop_id,
        reason: wave.reason || "stale_or_empty_loop",
        command: wave.command || null,
      });
    }
    for (const dis of Array.isArray(recActions.auto_dismiss) ? recActions.auto_dismiss : []) {
      pulseOperationalActions.push({
        actionId: `dismiss:${ws.slug}:${dis.insight_id}`,
        kind: "auto_dismiss_noise",
        workspaceSlug: ws.slug,
        workspaceId: ws.workspaceId,
        autonomy: ws.autonomy,
        requiresHumanApproval: true,
        insightId: dis.insight_id,
        title: dis.title || dis.insight_id,
        reason: dis.reason || "banlist_or_low_signal",
        command: dis.command || null,
      });
    }
    for (const pr of Array.isArray(recActions.verify_open_prs) ? recActions.verify_open_prs : []) {
      pulseOperationalActions.push({
        actionId: `verify-pr:${pr.repo || repo}#${pr.number}`,
        kind: "verify_open_pr",
        workspaceSlug: ws.slug,
        workspaceId: ws.workspaceId,
        repo: pr.repo || repo,
        autonomy: ws.autonomy,
        requiresHumanApproval: true,
        prNumber: pr.number,
        title: pr.title || `PR #${pr.number}`,
        url: pr.url || null,
        guardrail: "Read-only inspection first; never auto-merge without human/CI gate.",
      });
    }

    // Pulse-level promote_to_solution candidates.
    const promoteList = Array.isArray(recActions.promote_to_solution) ? recActions.promote_to_solution : [];
    for (const item of promoteList) {
      const candidateId = String(item.insight_id || item.id || "").trim();
      if (!candidateId) continue;
      const title = String(item.title || candidateId).trim();
      const description = String(item.description || item.command || "").trim();
      const priority = String(item.priority || "P1").trim().toUpperCase();
      const altitude = String(item.altitude || "HIGH").trim().toUpperCase();
      const explicitGlobs = item.ownedGlobs || item.targetFiles || item.files || [];
      const textHints = explicitGlobs.length > 0 ? [] : extractFileHintsFromText(`${title}\n${description}`);
      const fallbackGlob = `workspaces/${sanitizeIdPart(ws.slug, 24)}/${sanitizeIdPart(candidateId, 20)}/**`;
      const { ownedGlobs, invalidGlobs, scopeInferred } = normalizeCandidateGlobs(
        explicitGlobs.length > 0 ? explicitGlobs : textHints,
        fallbackGlob,
      );
      const { repo: itemRepo, autonomy: itemAutonomy, ownershipReasons } = resolveRepoOwnershipAndAutonomy({
        rawRepo: item.repo,
        ws,
        wsIndex,
        extraAutonomyValues: [item.autonomyLevel, item.autonomy],
      });
      const inferredVerifyCmd = inferVerifyCmdForWorkspace(ws.slug, itemRepo);
      const rawVerifyCmd = item.verifyCmd !== undefined && item.verifyCmd !== null ? String(item.verifyCmd).trim() : "";
      const hasCustomVerifyCmd = Boolean(rawVerifyCmd && rawVerifyCmd !== inferredVerifyCmd);
      const verifyCmd = rawVerifyCmd || inferredVerifyCmd;

      const protectedHits = touchesProtectedPaths(ownedGlobs);
      const approvalReasons = [...ownershipReasons];
      if (itemAutonomy !== "CREATE_ASSETS") approvalReasons.push("workspace_autonomy_create_suggestions");
      if (protectedHits.length > 0) approvalReasons.push("touches_protected_files");
      if (invalidGlobs.length > 0) approvalReasons.push("invalid_glob_sanitized");
      if (hasCustomVerifyCmd) approvalReasons.push("custom_verify_cmd");
      if (item.requiresHumanApproval === true || item.approvalRequired === true) {
        approvalReasons.push("explicitly_approval_gated");
      }

      workspacesWithConcreteCandidates.add(ws.slug);
      pushCandidate({
        candidateId,
        workspaceSlug: ws.slug,
        workspaceId: ws.workspaceId,
        repo: itemRepo,
        autonomy: itemAutonomy,
        title,
        description,
        state: "ACTIVE",
        priority: Object.hasOwn(PRIORITY_RANK, priority) ? priority : "UNKNOWN",
        altitude: Object.hasOwn(ALTITUDE_RANK, altitude) ? altitude : "UNKNOWN",
        sourceKind: "pulse_promote_candidate",
        sourceFile: "pulse:promote_to_solution",
        ownedGlobs,
        invalidGlobs,
        scopeInferred,
        protectedHits,
        complexity: priority === "P0" ? "hard" : "standard",
        offload: "auto",
        verifyCmd,
        brief: description ? `${title}\n\n${description}` : title,
        preBanlistHits: item.banlist_hits || [],
        requiresHumanApproval: approvalReasons.length > 0,
        approvalReasons,
      });
    }

    // Optional open PR harvest lanes if caller enables includePrHarvests.
    if (includePrHarvests) {
      const prs = Array.isArray(pws.open_prs_sample) ? pws.open_prs_sample : [];
      for (const pr of prs.slice(0, 3)) {
        const candidateId = `pr-${pr.number}`;
        const title = String(pr.title || `Verify PR #${pr.number}`).trim();
        const fallbackGlob = `workspaces/${sanitizeIdPart(ws.slug, 24)}/pr-${pr.number}/**`;
        const { ownedGlobs, invalidGlobs, scopeInferred } = normalizeCandidateGlobs(
          pr.files || extractFileHintsFromText(title),
          fallbackGlob,
        );
        const { repo: prRepo, autonomy: prAutonomy, ownershipReasons: prOwnershipReasons } =
          resolveRepoOwnershipAndAutonomy({
            rawRepo: pr.repo,
            ws,
            wsIndex,
          });
        const approvalReasons = ["pr_harvest_requires_review", ...prOwnershipReasons];
        if (prAutonomy !== "CREATE_ASSETS") approvalReasons.push("workspace_autonomy_create_suggestions");
        pushCandidate({
          candidateId,
          workspaceSlug: ws.slug,
          workspaceId: ws.workspaceId,
          repo: prRepo,
          autonomy: prAutonomy,
          title,
          description: `Open Stitch PR #${pr.number} (${pr.url || pr.branch || ""})`,
          state: "ACTIVE",
          priority: "P1",
          altitude: "MEDIUM",
          sourceKind: "stitch_pr_harvest",
          sourceFile: "pulse:open_prs_sample",
          ownedGlobs,
          invalidGlobs,
          scopeInferred,
          protectedHits: touchesProtectedPaths(ownedGlobs),
          complexity: "standard",
          offload: "auto",
          verifyCmd: inferVerifyCmdForWorkspace(ws.slug, prRepo),
          brief: `Inspect and verify Stitch PR #${pr.number}: ${title}`,
          preBanlistHits: pr.banlist_hits || [],
          requiresHumanApproval: true,
          approvalReasons,
        });
      }
    }

    // If pulse shows active P0/P1 counts for this workspace and no concrete insight/receipt files were supplied,
    // synthesize deterministic workspace priority intake slots so live pulse intake is immediately actionable.
    if (!workspacesWithConcreteCandidates.has(ws.slug)) {
      const pdist = pws.priority_dist || {};
      const adist = pws.altitude_dist || {};
      const hasHighAlt = Number(adist.HIGH || 0) > 0;
      const tiers = [];
      if (Number(pdist.P0 || 0) > 0) {
        tiers.push({
          priority: "P0",
          count: Number(pdist.P0),
          altitude: hasHighAlt ? "HIGH" : "MEDIUM",
        });
      }
      if (Number(pdist.P1 || 0) > 0) {
        tiers.push({
          priority: "P1",
          count: Number(pdist.P1),
          altitude: hasHighAlt ? "HIGH" : "MEDIUM",
        });
      }
      for (const t of tiers) {
        const candidateId = `${ws.slug}-${t.priority.toLowerCase()}-wave`;
        const title = `${ws.displayName}: ${t.count} active ${t.priority} Stitch Boss-Fight insight(s)`;
        const fallbackGlob = `workspaces/${sanitizeIdPart(ws.slug, 24)}/${t.priority.toLowerCase()}/**`;
        const approvalReasons = [];
        if (ws.autonomy !== "CREATE_ASSETS") approvalReasons.push("workspace_autonomy_create_suggestions");
        pushCandidate({
          candidateId,
          workspaceSlug: ws.slug,
          workspaceId: ws.workspaceId,
          repo,
          autonomy: ws.autonomy,
          title,
          description: `Active ${t.priority} insights=${t.count} (SNR=${pws.signal_to_noise_ratio ?? "N/A"}%, autonomy=${ws.autonomy}).`,
          state: "ACTIVE",
          priority: t.priority,
          altitude: t.altitude,
          sourceKind: "pulse_backlog_summary",
          sourceFile: "pulse:priority_dist",
          ownedGlobs: [normalizeRelPattern(fallbackGlob)],
          invalidGlobs: [],
          scopeInferred: true,
          protectedHits: [],
          complexity: t.priority === "P0" ? "hard" : "standard",
          offload: "auto",
          verifyCmd: inferVerifyCmdForWorkspace(ws.slug, repo),
          brief: `${title}. Autonomy=${ws.autonomy}; repo=${repo}.`,
          preBanlistHits: [],
          requiresHumanApproval: approvalReasons.length > 0,
          approvalReasons,
        });
      }
    }
  }

  // 3. Deterministic ranking & bounded lane selection.
  const rankedAll = rankStitchCandidates(rawCandidates);
  const safeMaxLanes = Math.max(1, Math.min(64, Math.trunc(Number(maxLanes) || 12)));
  const selectedRanked = rankedAll.slice(0, safeMaxLanes);

  const usedLaneIds = new Set();
  const preparedCandidates = selectedRanked.map((c, idx) => ({
    ...c,
    rank: idx + 1,
    laneId: makeUniqueLaneId(`${c.workspaceSlug}-${c.priority.toLowerCase()}-${c.candidateId}`, usedLaneIds),
  }));

  // 4. Probe aipc & local fleet readiness (bounded, non-blocking).
  const { fleet: effectiveFleet, readiness: fleetReadiness } = await probeStitchFleetReadiness({
    fleet,
    aipcProbe,
    aipcTimeoutMs,
    skipAipcProbe,
    aipcScript,
  });

  // 5. Disjoint scope verification & overlap serialization via src/partition.mjs.
  const defaultGates = [
    {
      id: "stitch-intake-verify",
      title: "Verify Stitch Intake Mission Suite",
      cmd: "npm test",
      offload: fleetReadiness.aipc.ready ? "aipc" : "local",
      required: true,
    },
  ];
  const scheduled = scheduleDisjointWaves(preparedCandidates, sharedContracts, defaultGates);

  // 6. Resolve Overdrive routing (worker, cross-family verifier, effectiveOffload) per wave.
  const normRoutingMode = ROUTING_MODES.includes(routingMode) ? routingMode : "playbook-auto";
  const normHarness = String(activeHarness || "antigravity").trim().toLowerCase() || "antigravity";

  const routedWaves = scheduled.waves.map((w) => {
    const routed = resolveMissionRouting(
      { routingMode: normRoutingMode, activeHarness: normHarness },
      w.lanes,
      effectiveFleet,
    );
    return {
      ...w,
      routingWarnings: routed.routingWarnings,
      lanes: routed.lanes,
    };
  });

  // 7. Build deterministic crash-resumable intakeId & load checkpoint BEFORE projecting executable waves/topologies.
  const generatedAt = now instanceof Date ? now.toISOString() : typeof now === "string" ? now : new Date().toISOString();
  const deterministicSeed = {
    pulseCycle: pulseObj.cycle ?? null,
    pulseTimestamp: pulseObj.timestamp ?? null,
    pulseEntryHash: pulseObj.entry_hash ?? null,
    workspaces: activeWorkspaces.map((w) => ({ slug: w.slug, autonomy: w.autonomy })),
    rankedIds: preparedCandidates.map((c) => ({
      id: c.candidateId,
      ws: c.workspaceSlug,
      repo: String(c.repo || "").trim().toLowerCase(),
      laneId: c.laneId,
      globs: c.ownedGlobs,
    })),
  };
  const deterministicSeedHash = createHash("sha256").update(canonicalStringify(deterministicSeed), "utf8").digest("hex");
  const intakeId = `stitch-intake-${deterministicSeedHash.slice(0, 12)}`;
  const legacySeed = {
    pulseCycle: pulseObj.cycle ?? null,
    pulseTimestamp: pulseObj.timestamp ?? null,
    pulseEntryHash: pulseObj.entry_hash ?? null,
    workspaces: activeWorkspaces.map((w) => ({ slug: w.slug, autonomy: w.autonomy })),
    rankedIds: preparedCandidates.map((c) => ({ id: c.candidateId, ws: c.workspaceSlug, laneId: c.laneId, globs: c.ownedGlobs })),
  };
  const legacyIntakeId = `stitch-intake-${createHash("sha256").update(canonicalStringify(legacySeed), "utf8").digest("hex").slice(0, 12)}`;

  let priorResume = null;
  let migratedLegacyCompleted = null;
  const candidateResumePath = resumePath || (outPath && existsSync(outPath) ? outPath : null);
  if (candidateResumePath && existsSync(candidateResumePath)) {
    try {
      const prev = JSON.parse(readFileSync(candidateResumePath, "utf8"));
      if (prev?.resumeState?.intakeId === intakeId) {
        priorResume = prev.resumeState;
      } else if (
        prev?.resumeState?.intakeId === legacyIntakeId &&
        (prev?.resumeState?.checkpointVersion ?? 1) === 1
      ) {
        // Migrate legacy v1 checkpoint progress ONLY for completed lanes whose saved repository
        // matches the current candidate's normalized repository (preventing retargeted repo skips).
        const savedRepoByLaneId = new Map();
        for (const w of Array.isArray(prev?.waves) ? prev.waves : []) {
          for (const l of Array.isArray(w?.lanes) ? w.lanes : []) {
            if (l?.id && l?.repo) savedRepoByLaneId.set(l.id, String(l.repo).trim().toLowerCase());
          }
        }
        for (const rc of Array.isArray(prev?.rankedCandidates) ? prev.rankedCandidates : []) {
          if (rc?.laneId && rc?.repo && !savedRepoByLaneId.has(rc.laneId)) {
            savedRepoByLaneId.set(rc.laneId, String(rc.repo).trim().toLowerCase());
          }
        }
        const currentRepoByLaneId = new Map(
          preparedCandidates.map((c) => [c.laneId, String(c.repo || "").trim().toLowerCase()]),
        );
        const prevCompleted = Array.isArray(prev.resumeState.completedLaneIds) ? prev.resumeState.completedLaneIds : [];
        const verifiedCompleted = prevCompleted.filter((lid) => {
          const savedRepo = savedRepoByLaneId.get(lid);
          const curRepo = currentRepoByLaneId.get(lid);
          return Boolean(savedRepo && curRepo && savedRepo === curRepo);
        });
        if (verifiedCompleted.length > 0 || prevCompleted.length === 0) {
          priorResume = prev.resumeState;
          migratedLegacyCompleted = verifiedCompleted;
        }
      }
    } catch {}
  }
  const completedLaneIds = Array.isArray(migratedLegacyCompleted)
    ? migratedLegacyCompleted
    : Array.isArray(priorResume?.completedLaneIds)
      ? [...priorResume.completedLaneIds]
      : [];
  const completedSet = new Set(completedLaneIds);
  const lowestUncompletedWave =
    routedWaves.find((w) => w.lanes.some((l) => !completedSet.has(l.id)))?.wave ?? routedWaves.length;

  // 8. Build 1-click approval manifest using per-lane dependency readiness & pairwise per-repo
  //    overlap checks (never stalling ready Wave 1+ lanes behind unrelated/gated Wave 0 lanes),
  //    excluding already-completed lanes on resume.
  const autoExecutableLanes = [];
  const approvalGatedActions = [];
  const activeExecutableRawLanes = [];
  const activeGlobsByRepo = new Map(); // lowerRepo -> Array<{ laneId, ownedGlobs }>

  for (const w of routedWaves) {
    for (const lane of w.lanes) {
      if (completedSet.has(lane.id)) continue;

      const unmetDeps = (lane.dependsOn || []).filter((depId) => !completedSet.has(depId));
      const baseRequiresHumanApproval =
        lane.baseRequiresHumanApproval !== undefined ? Boolean(lane.baseRequiresHumanApproval) : Boolean(lane.requiresHumanApproval);
      const baseReasons = Array.isArray(lane.baseApprovalReasons) ? [...lane.baseApprovalReasons] : [...(lane.approvalReasons || [])];

      const laneRepoKey = String(lane.repo || lane.workspaceSlug || "unknown").trim().toLowerCase();
      const activeInRepo = activeGlobsByRepo.get(laneRepoKey) || [];
      const activeOverlapIds = [];
      for (const act of activeInRepo) {
        const overlaps = act.ownedGlobs.some((ga) => lane.ownedGlobs.some((gb) => globOverlaps(ga, gb)));
        if (overlaps && !activeOverlapIds.includes(act.laneId)) {
          activeOverlapIds.push(act.laneId);
        }
      }

      const isAutoSafe =
        unmetDeps.length === 0 &&
        activeOverlapIds.length === 0 &&
        lane.autonomy === "CREATE_ASSETS" &&
        !baseRequiresHumanApproval &&
        lane.protectedHits.length === 0;

      if (isAutoSafe) {
        if (!activeGlobsByRepo.has(laneRepoKey)) activeGlobsByRepo.set(laneRepoKey, []);
        activeGlobsByRepo.get(laneRepoKey).push({ laneId: lane.id, ownedGlobs: lane.ownedGlobs });
        activeExecutableRawLanes.push(lane);
        autoExecutableLanes.push({
          laneId: lane.id,
          candidateId: lane.candidateId,
          workspaceSlug: lane.workspaceSlug,
          repo: lane.repo,
          priority: lane.priority,
          altitude: lane.altitude,
          autonomy: lane.autonomy,
          wave: w.wave,
          ownedGlobs: lane.ownedGlobs,
          verifyCmd: lane.verifyCmd,
          worker: lane.worker,
          verifier: lane.verifier,
          effectiveOffload: lane.effectiveOffload,
          executionClass: "auto_executable",
          requiresHumanApproval: false,
        });
      } else {
        const reasons = [...baseReasons];
        const isSerializedBlocked = unmetDeps.length > 0 || activeOverlapIds.length > 0;
        if (isSerializedBlocked && w.wave > 0 && !reasons.includes(`serialized_overlap_wave_${w.wave}`)) {
          reasons.push(`serialized_overlap_wave_${w.wave}`);
        }
        if (unmetDeps.length > 0 && !reasons.includes("unmet_wave_dependencies")) {
          reasons.push("unmet_wave_dependencies");
        }
        if (activeOverlapIds.length > 0 && !reasons.includes("active_batch_overlap")) {
          reasons.push("active_batch_overlap");
        }
        approvalGatedActions.push({
          actionId: `lane:${lane.id}`,
          kind: isSerializedBlocked ? "serialized_lane" : "gated_lane",
          laneId: lane.id,
          candidateId: lane.candidateId,
          workspaceSlug: lane.workspaceSlug,
          repo: lane.repo,
          title: lane.title,
          priority: lane.priority,
          altitude: lane.altitude,
          autonomy: lane.autonomy,
          wave: w.wave,
          dependsOn: lane.dependsOn,
          ...(activeOverlapIds.length > 0 ? { activeOverlapIds } : {}),
          ownedGlobs: lane.ownedGlobs,
          verifyCmd: lane.verifyCmd,
          executionClass: "approval_gated",
          requiresHumanApproval: true,
          reasons: reasons.length > 0 ? reasons : ["human_approval_required"],
        });
      }
    }
  }

  const firstPendingWave =
    activeExecutableRawLanes.length > 0
      ? Math.min(...activeExecutableRawLanes.map((l) => l.wave))
      : lowestUncompletedWave;

  for (const blocked of scheduled.contractBlocked) {
    approvalGatedActions.push({
      actionId: `contract-blocked:${blocked.laneId}`,
      kind: "contract_overlap_blocked",
      laneId: blocked.laneId,
      candidateId: blocked.candidateId,
      workspaceSlug: blocked.workspaceSlug,
      repo: blocked.repo,
      title: blocked.title,
      priority: blocked.priority,
      altitude: blocked.altitude,
      autonomy: blocked.autonomy,
      ownedGlobs: blocked.ownedGlobs,
      executionClass: "approval_gated",
      requiresHumanApproval: true,
      reasons: ["overlaps_frozen_shared_contract"],
      contractHits: blocked.contractHits,
    });
  }

  for (const op of pulseOperationalActions) {
    approvalGatedActions.push({
      ...op,
      executionClass: "approval_gated",
      requiresHumanApproval: true,
    });
  }

  // 9. Project ONLY auto-safe, non-completed lanes from firstPendingWave into per-repository missionTopologies.
  const repoGroups = new Map(); // lowerRepo -> { repo, lanes: [] }
  for (const l of activeExecutableRawLanes) {
    const rawRepo = String(l.repo || l.workspaceSlug || "unknown").trim();
    const repoKey = rawRepo.toLowerCase();
    if (!repoGroups.has(repoKey)) {
      repoGroups.set(repoKey, { repo: rawRepo, lanes: [] });
    }
    repoGroups.get(repoKey).lanes.push({
      id: l.id,
      title: l.title,
      brief: l.brief,
      complexity: l.complexity,
      ownedGlobs: l.ownedGlobs,
      verifyCmd: l.verifyCmd,
      offload: l.offload,
      repo: rawRepo,
      workspaceSlug: l.workspaceSlug,
      autonomy: l.autonomy,
      requiresHumanApproval: false,
      worker: l.worker,
      verifier: l.verifier,
      effectiveOffload: l.effectiveOffload,
    });
  }

  const sortedRepoGroups = [...repoGroups.values()].sort((a, b) => cmpAscii(a.repo, b.repo));
  const missionTopologies = {};
  for (const grp of sortedRepoGroups) {
    const rKey = grp.repo.toLowerCase();
    const repoContracts = scheduled.sharedContracts.filter((c) => !c.repo || c.repo.toLowerCase() === rKey);
    const repoValidation = validateTopology({
      sharedContracts: repoContracts,
      lanes: grp.lanes,
      gates: defaultGates,
    });
    if (!repoValidation.ok) {
      const detail = [
        ...repoValidation.errors,
        ...repoValidation.collisions.map((c) => c.message),
      ].join("; ");
      throw new Error(`STITCH_INTAKE_TOPOLOGY_INVALID (${grp.repo}): ${detail}`);
    }
    const workspaceSlugs = Array.from(new Set(grp.lanes.map((l) => l.workspaceSlug))).sort(cmpAscii);
    missionTopologies[grp.repo] = {
      title: `Stitch Autonomous Intake (${intakeId}) [${grp.repo}]`,
      goal: `Execute Wave ${firstPendingWave} auto-safe disjoint Boss-Fight lanes for ${grp.repo} from Stitch RSI Cycle #${pulseObj.cycle ?? "?"}`,
      repo: grp.repo,
      workspaceSlugs,
      wave: firstPendingWave,
      routingMode: normRoutingMode,
      activeHarness: normHarness,
      sharedContracts: repoContracts,
      lanes: grp.lanes,
      gates: defaultGates,
      validation: {
        ok: true,
        errors: [],
        collisions: [],
      },
    };
  }

  const executableRepos = Object.keys(missionTopologies);
  let missionTopology;
  if (executableRepos.length === 1) {
    const onlyRepo = executableRepos[0];
    const onlyTopo = missionTopologies[onlyRepo];
    missionTopology = {
      title: `Stitch Autonomous Intake (${intakeId})`,
      goal: `Execute Wave ${firstPendingWave} auto-safe disjoint Boss-Fight lanes for ${onlyRepo} from Stitch RSI Cycle #${pulseObj.cycle ?? "?"}`,
      repo: onlyRepo,
      wave: firstPendingWave,
      multiRepo: false,
      routingMode: normRoutingMode,
      activeHarness: normHarness,
      sharedContracts: onlyTopo.sharedContracts,
      lanes: onlyTopo.lanes,
      gates: defaultGates,
      validation: {
        ok: true,
        errors: [],
        collisions: [],
      },
    };
  } else if (executableRepos.length > 1) {
    missionTopology = {
      title: `Stitch Autonomous Intake (${intakeId})`,
      goal: `Multiple repositories (${executableRepos.join(", ")}) have executable lanes in Wave ${firstPendingWave}; run each entry in missionTopologies[repo] independently.`,
      wave: firstPendingWave,
      multiRepo: true,
      repos: executableRepos,
      note: `Top-level missionTopology.lanes is intentionally empty because ${executableRepos.length} repositories (${executableRepos.join(", ")}) have active auto-safe lanes; execute per-repository topologies from missionTopologies.`,
      routingMode: normRoutingMode,
      activeHarness: normHarness,
      sharedContracts: scheduled.sharedContracts,
      lanes: [],
      gates: defaultGates,
      validation: {
        ok: true,
        errors: [],
        collisions: [],
      },
    };
  } else {
    missionTopology = {
      title: `Stitch Autonomous Intake (${intakeId})`,
      goal:
        firstPendingWave >= routedWaves.length
          ? `All scheduled waves from Stitch RSI Cycle #${pulseObj.cycle ?? "?"} are completed in the resume checkpoint.`
          : `No auto-executable lanes remain in Wave ${firstPendingWave}; remaining actions require human approval.`,
      wave: firstPendingWave,
      multiRepo: false,
      note:
        firstPendingWave >= routedWaves.length
          ? "All scheduled lanes are already completed in resumeState.completedLaneIds."
          : "No auto-executable lanes remain in the active pending wave; inspect approvalManifest.approvalGatedActions.",
      routingMode: normRoutingMode,
      activeHarness: normHarness,
      sharedContracts: scheduled.sharedContracts,
      lanes: [],
      gates: defaultGates,
      validation: {
        ok: true,
        errors: [],
        collisions: [],
      },
    };
  }

  const result = {
    schemaVersion: SCHEMA_VERSION,
    intakeSchemaVersion: STITCH_INTAKE_SCHEMA_VERSION,
    ok: true,
    intakeId,
    generatedAt,
    sources: {
      pulsePath: resolvedPulsePath ? path.resolve(resolvedPulsePath) : "inline",
      manifestPath: resolvedManifestPath ? path.resolve(resolvedManifestPath) : "inline",
      bossFightsDir: bossFightsDir ? path.resolve(bossFightsDir) : null,
      pulseCycle: pulseObj.cycle ?? null,
      pulseTimestamp: pulseObj.timestamp ?? null,
      pulseEntryHash: pulseObj.entry_hash ?? null,
      weightedSnrPct: pulseObj.totals?.weighted_snr_pct ?? null,
    },
    fleetReadiness,
    summary: {
      workspacesScanned: activeWorkspaces.length,
      candidatesConsidered: rawCandidates.length + filteredBanlist.length + filteredLowPriority.length + filteredResolved.length,
      candidatesRanked: preparedCandidates.length,
      banlistFiltered: filteredBanlist.length,
      lowPriorityFiltered: filteredLowPriority.length,
      resolvedFiltered: filteredResolved.length,
      parallelWave0Lanes: activeExecutableRawLanes.length,
      pendingWave: firstPendingWave,
      reposWithExecutableLanes: executableRepos.length,
      totalWaves: routedWaves.length,
      serializedWaves: Math.max(0, routedWaves.length - 1),
      overlapConflictsSerialized: scheduled.serializedConflicts.filter((c) => c.kind === "lane_lane_overlap").length,
      contractConflictsBlocked: scheduled.contractBlocked.length,
      autoExecutableCount: autoExecutableLanes.length,
      approvalGatedCount: approvalGatedActions.length,
    },
    rankedCandidates: preparedCandidates.map((c) => ({
      rank: c.rank,
      laneId: c.laneId,
      candidateId: c.candidateId,
      workspaceSlug: c.workspaceSlug,
      repo: c.repo,
      autonomy: c.autonomy,
      priority: c.priority,
      altitude: c.altitude,
      sourceKind: c.sourceKind,
      title: c.title,
      ownedGlobs: c.ownedGlobs,
      scopeInferred: c.scopeInferred,
      requiresHumanApproval: c.requiresHumanApproval,
      approvalReasons: c.approvalReasons,
    })),
    filteredOut: {
      banlist: filteredBanlist,
      lowPriority: filteredLowPriority,
      alreadyResolved: filteredResolved,
    },
    serializedConflicts: scheduled.serializedConflicts,
    waves: routedWaves,
    missionTopologies,
    missionTopology,
    resumeState: {
      resumable: true,
      intakeId,
      checkpointVersion: 2,
      deterministicSeedHash,
      completedLaneIds,
      pendingWave: firstPendingWave,
      wavesTotal: routedWaves.length,
      restoredFromCheckpoint: Boolean(priorResume),
      outputPath: outPath ? path.resolve(outPath) : null,
    },
    approvalManifest: {
      schemaVersion: STITCH_INTAKE_SCHEMA_VERSION,
      intakeId,
      generatedAt,
      autoExecutableLanes,
      approvalGatedActions,
      blockedByBanlist: filteredBanlist,
      oneClickCommands: {
        validateTopology: outPath
          ? `node bin/overdrive.mjs validate "${path.resolve(outPath)}"`
          : "overdrive validate <mission-topology.json>",
        autoSafeLaneIds: autoExecutableLanes.map((l) => l.laneId),
        approvalGatedActionIds: approvalGatedActions.map((a) => a.actionId),
      },
    },
  };

  if (outPath) {
    const writtenPath = writeJsonAtomic(outPath, result);
    result.writtenPath = writtenPath;
  }

  return result;
}
