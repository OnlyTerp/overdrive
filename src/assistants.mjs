import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { defaultAccountPoolPath, defaultAssistantMcpServer, defaultTeamCliPath } from "./paths.mjs";
import { ASSISTANT_IDS } from "./ui-contracts.mjs";

export { ASSISTANT_IDS };

export const DEFAULT_TEAM_CLI_PATH = defaultTeamCliPath();
export const DEFAULT_ACCOUNT_POOL_PATH = defaultAccountPoolPath();

const USABLE_STATUSES = new Set(["ok", "available", "low"]);
const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bdevin-session-token\$[^\s"']+/,
];

function parseIsoWithTz(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ISO_WITH_TZ_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function toNowMs(now) {
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (typeof now === "string") {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

const MAX_DATE_MS = 8.64e15;
const NUMERIC_EPOCH_RE = /^\d+(?:\.\d+)?$/;

/**
 * Normalize a team_cli brief timestamp (Unix seconds, Unix milliseconds, Date, or ISO-8601 with TZ)
 * and evaluate its freshness against `nowMs` without ever corrupting ms epochs into future dates.
 */
export function parseBriefTimestamp(rawAsOf, nowMs = Date.now(), { maxAgeSeconds = 86400 } = {}) {
  if (rawAsOf === null || rawAsOf === undefined || rawAsOf === "") {
    return { valid: false, fresh: false, reason: "brief_timestamp_missing", ms: null, iso: null, ageSeconds: null };
  }
  let ms = null;
  if (rawAsOf instanceof Date) {
    const t = rawAsOf.getTime();
    if (Number.isFinite(t)) ms = t;
  } else if (typeof rawAsOf === "number") {
    if (Number.isFinite(rawAsOf) && rawAsOf > 0) {
      ms = rawAsOf >= 1e11 ? rawAsOf : rawAsOf * 1000;
    }
  } else if (typeof rawAsOf === "string") {
    const trimmed = rawAsOf.trim();
    if (NUMERIC_EPOCH_RE.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        ms = num >= 1e11 ? num : num * 1000;
      }
    } else {
      ms = parseIsoWithTz(trimmed);
    }
  }
  if (ms === null || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > MAX_DATE_MS) {
    return { valid: false, fresh: false, reason: "brief_timestamp_invalid", ms: null, iso: null, ageSeconds: null };
  }
  const isoStr = new Date(ms).toISOString();
  const ageSeconds = (nowMs - ms) / 1000;
  if (ageSeconds < -300) {
    return { valid: true, fresh: false, reason: "brief_observation_in_future", ms, iso: isoStr, ageSeconds };
  }
  if (ageSeconds > maxAgeSeconds) {
    return { valid: true, fresh: false, reason: "brief_observation_stale", ms, iso: isoStr, ageSeconds };
  }
  return { valid: true, fresh: true, reason: null, ms, iso: isoStr, ageSeconds };
}

/**
 * Read the local assistant team brief (`team_cli.py brief`) in read-only mode.
 * Returns `{ available: false, reason }` cleanly if unavailable, never throwing.
 */
export function readTeamBrief({
  since,
  scriptPath = defaultTeamCliPath(),
  pythonExe = "python",
  runner,
  timeoutMs = 10_000,
} = {}) {
  try {
    if (!runner && (!scriptPath || !existsSync(scriptPath))) {
      return { available: false, reason: "team_cli_missing", scriptPath, untrusted: true };
    }
    const exec =
      typeof runner === "function"
        ? runner
        : (cmd, args, opts) => spawnSync(cmd, args, opts);
    const res = exec(pythonExe, [scriptPath, "brief"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (!res || res.error) {
      return {
        available: false,
        reason: res?.error?.message || "team_cli_spawn_failed",
        scriptPath,
        untrusted: true,
      };
    }
    const exitCode = res.status ?? res.exitCode ?? 0;
    if (exitCode !== 0) {
      return {
        available: false,
        reason: `team_cli_exit_${exitCode}`,
        stderrTail: String(res.stderr || res.stdout || "").slice(-500),
        scriptPath,
        untrusted: true,
      };
    }
    const parsed = JSON.parse(String(res.stdout || "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { available: false, reason: "team_brief_invalid_json", scriptPath, untrusted: true };
    }
    const sinceNum = since !== undefined && since !== null && Number.isFinite(Number(since)) ? Number(since) : null;
    const recentNotes = Array.isArray(parsed.recent_notes)
      ? (sinceNum !== null ? parsed.recent_notes.filter((n) => (n?.at || 0) > sinceNum) : parsed.recent_notes)
      : [];
    const team = Array.isArray(parsed.team) ? parsed.team : [];
    const members = Array.isArray(parsed.members)
      ? parsed.members
      : team.map((m) => ({ id: m.id, name: m.name, wake: m.can_be_woken ? "webhook" : "poll" }));

    const parsedTs = parseBriefTimestamp(parsed.as_of ?? null);
    return {
      available: true,
      untrusted: true,
      asOf: parsed.as_of ?? null,
      asOfIso: parsedTs.iso,
      filteredSince: sinceNum,
      members,
      team,
      work: parsed.work || { yours: [], others: [] },
      recentNotes,
      takeovers: parsed.takeovers || { latest: [], orders: [] },
      usage: parsed.resources?.usage || parsed.usage || null,
      raw: parsed,
    };
  } catch (err) {
    return {
      available: false,
      reason: String(err?.message || err || "team_brief_error"),
      scriptPath,
      untrusted: true,
    };
  }
}

/**
 * Evaluate one account entry strictly matching ACCOUNT_ROUTER.py rules plus 80% window avoidance.
 */
export function evaluateAccountEntry(account, pool, nowMs, { maxAgeSeconds = 86400, maxUsagePct = 80 } = {}) {
  if (!account || typeof account !== "object" || Array.isArray(account)) {
    return { eligible: false, reason: "account_missing" };
  }
  const status = String(account.status ?? "unknown").trim().toLowerCase();
  if (!USABLE_STATUSES.has(status)) {
    return { eligible: false, reason: `unavailable:${status}`, status };
  }
  const quota = account.quota_remaining;
  if (typeof quota === "boolean" || typeof quota !== "number" || !Number.isFinite(quota)) {
    return { eligible: false, reason: "quota_unknown", status };
  }
  if (quota <= 0) {
    return { eligible: false, reason: "quota_exhausted", status, quotaRemaining: quota };
  }
  const observedRaw = account.observed_at || account.updated_at || pool?.updated_at;
  const observedMs = parseIsoWithTz(observedRaw);
  if (observedMs === null) {
    return { eligible: false, reason: "observation_missing", status, quotaRemaining: quota };
  }
  const ageSeconds = (nowMs - observedMs) / 1000;
  if (ageSeconds < -300) {
    return {
      eligible: false,
      reason: "observation_in_future",
      status,
      quotaRemaining: quota,
      observedAt: observedRaw,
      ageSeconds,
    };
  }
  if (ageSeconds > maxAgeSeconds) {
    return {
      eligible: false,
      reason: "observation_stale",
      status,
      quotaRemaining: quota,
      observedAt: observedRaw,
      ageSeconds,
    };
  }
  const usedPercent = account.used_percent ?? account.usedPercent ?? null;
  if (typeof usedPercent === "number" && Number.isFinite(usedPercent) && usedPercent >= maxUsagePct) {
    return {
      eligible: false,
      reason: "window_usage_high",
      status,
      quotaRemaining: quota,
      usedPercent,
      observedAt: observedRaw,
      ageSeconds,
    };
  }

  return {
    eligible: true,
    reason: "available_from_reported_snapshot",
    status,
    quotaRemaining: quota,
    usedPercent: typeof usedPercent === "number" && Number.isFinite(usedPercent) ? usedPercent : null,
    observedAt: observedRaw,
    ageSeconds,
  };
}

/**
 * Evaluate an in-memory account_pool object using ACCOUNT_ROUTER.py freshness + 80% usage rules.
 */
export function evaluateAccountPool(poolObj, { now = new Date(), maxAgeSeconds = 86400, maxUsagePct = 80, poolPath = null } = {}) {
  const nowMs = toNowMs(now);
  if (!poolObj || typeof poolObj !== "object" || !poolObj.accounts || typeof poolObj.accounts !== "object" || Array.isArray(poolObj.accounts)) {
    return {
      available: false,
      reason: "pool_invalid",
      poolPath,
      checkedAt: new Date(nowMs).toISOString(),
      maxAgeSeconds,
      maxUsagePct,
      accounts: {},
      eligibleIds: [],
      ineligibleIds: [],
      lanes: {},
      summary: { total: 0, eligible: 0, ineligible: 0 },
    };
  }

  const evaluated = {};
  const eligibleIds = [];
  const ineligibleIds = [];
  for (const [id, acct] of Object.entries(poolObj.accounts)) {
    const res = evaluateAccountEntry(acct, poolObj, nowMs, { maxAgeSeconds, maxUsagePct });
    evaluated[id] = {
      accountId: id,
      provider: acct?.provider || null,
      plan: acct?.plan || null,
      id: acct?.id || null,
      ...(acct?.account ? { account: acct.account } : {}),
      ...(acct?.email ? { email: acct.email } : {}),
      ...(acct?.label ? { label: acct.label } : {}),
      ...(acct?.profile ? { profile: acct.profile } : {}),
      ...(acct?.route ? { route: acct.route } : {}),
      fallbackModel: acct?.fallback_model || null,
      role: acct?.role || null,
      ...res,
    };
    if (res.eligible) eligibleIds.push(id);
    else ineligibleIds.push(id);
  }

  return {
    available: true,
    source: "reported_snapshot_not_live_provider_probe",
    poolPath,
    updatedAt: poolObj.updated_at || null,
    checkedAt: new Date(nowMs).toISOString(),
    maxAgeSeconds,
    maxUsagePct,
    accounts: evaluated,
    eligibleIds,
    ineligibleIds,
    lanes: poolObj.lanes && typeof poolObj.lanes === "object" ? poolObj.lanes : {},
    summary: {
      total: eligibleIds.length + ineligibleIds.length,
      eligible: eligibleIds.length,
      ineligible: ineligibleIds.length,
    },
  };
}

/**
 * Read and evaluate `account_pool.json` strictly like `ACCOUNT_ROUTER.py` + 80% window avoidance.
 * Fails cleanly (`{ available: false, reason }`) when missing or unreadable.
 */
export function readAccountPool({
  poolPath = defaultAccountPoolPath(),
  now = new Date(),
  maxAgeSeconds = 86400,
  maxUsagePct = 80,
} = {}) {
  try {
    if (!poolPath || !existsSync(poolPath)) {
      return {
        available: false,
        reason: "pool_missing",
        poolPath,
        checkedAt: new Date(toNowMs(now)).toISOString(),
        maxAgeSeconds,
        maxUsagePct,
        accounts: {},
        eligibleIds: [],
        ineligibleIds: [],
        lanes: {},
        summary: { total: 0, eligible: 0, ineligible: 0 },
      };
    }
    const parsed = JSON.parse(readFileSync(poolPath, "utf8"));
    return evaluateAccountPool(parsed, { now, maxAgeSeconds, maxUsagePct, poolPath });
  } catch (err) {
    return {
      available: false,
      reason: `pool_read_error:${String(err?.message || err)}`,
      poolPath,
      checkedAt: new Date(toNowMs(now)).toISOString(),
      maxAgeSeconds,
      maxUsagePct,
      accounts: {},
      eligibleIds: [],
      ineligibleIds: [],
      lanes: {},
      summary: { total: 0, eligible: 0, ineligible: 0 },
    };
  }
}

const ASSISTANT_ACCOUNT_KEYS = {
  muse_ai: ["muse_ai", "muse-ai", "muse"],
  dot: ["dot", "dot_primary", "dot1", "chatgpt_500"],
  dot2: ["dot2", "dot_secondary", "chatgpt_200"],
  grokbot: ["grokbot", "grok"],
  duet: ["duet", "claude_duet"],
  devin: ["devin", "swe2", "devin_vm"],
};

const ASSISTANT_USAGE_PROVIDERS = {
  muse_ai: ["muse", "muse_ai"],
  dot: ["codex", "openai", "dot"],
  dot2: ["codex", "openai", "dot2"],
  grokbot: ["grok", "grokbot", "xai"],
  duet: ["claude_code", "anthropic", "duet"],
  devin: ["devin"],
};

function rolePreferenceOrder(role) {
  const r = String(role || "general").toLowerCase();
  if (/\b(x|twitter|web)[-_ ]?(search|research)?\b|grok/.test(r)) {
    return ["grokbot", "muse_ai", "dot", "dot2", "devin"];
  }
  if (/research|audit|review|summary|check|verify|second[-_ ]?opinion/.test(r)) {
    return ["muse_ai", "dot", "dot2", "grokbot", "devin"];
  }
  if (/astra|hard|plan|architect|chatgpt|codex|reason/.test(r)) {
    return ["dot", "dot2", "muse_ai", "duet", "devin"];
  }
  return ["muse_ai", "dot", "dot2", "devin", "grokbot", "duet"];
}

function findMatchingPoolEntries(assistantId, evaluatedPool) {
  if (!evaluatedPool?.accounts) return [];
  const aliases = ASSISTANT_ACCOUNT_KEYS[assistantId] || [assistantId];
  const out = [];
  for (const [key, entry] of Object.entries(evaluatedPool.accounts)) {
    const lk = key.toLowerCase();
    const lp = String(entry?.provider || "").toLowerCase();
    if (aliases.includes(lk) || (assistantId === "muse_ai" && lp === "muse") || (assistantId === "grokbot" && lp === "xai")) {
      out.push(entry);
    }
  }
  return out;
}

function parseUsageWindowRow(row) {
  if (!row || typeof row !== "object") return null;
  const rawProv = Array.isArray(row) ? row[0] : row.provider;
  const rawUsed = Array.isArray(row) ? row[2] : (row.used ?? row.used_percent ?? row.usedPercent);
  if (typeof rawUsed !== "number" || !Number.isFinite(rawUsed) || rawUsed < 0) return null;
  const provStr = String(rawProv || "").trim();
  if (!provStr) return null;
  const atIdx = provStr.indexOf("@");
  const baseProvider = (atIdx >= 0 ? provStr.slice(0, atIdx) : provStr).trim().toLowerCase();
  const qualifierFromProv = atIdx >= 0 ? provStr.slice(atIdx + 1).trim().toLowerCase() : null;
  const explicitAccount = Array.isArray(row)
    ? (typeof row[3] === "string" && row[3].trim() ? row[3].trim().toLowerCase() : null)
    : (row.account || row.account_id || row.accountId || row.email || row.label || row.profile || row.route || null);
  const accountKey = qualifierFromProv || (explicitAccount ? String(explicitAccount).trim().toLowerCase() : null);
  const pct = rawUsed <= 1 ? rawUsed * 100 : rawUsed;
  return { baseProvider, accountKey, pct };
}

function collectAccountIdentifiers(accountId, entry = null, assistantId = null) {
  const ids = new Set();
  const add = (val) => {
    if (typeof val !== "string") return;
    const norm = val.trim().toLowerCase();
    if (norm) ids.add(norm);
  };
  add(accountId);
  add(assistantId);
  if (assistantId && Array.isArray(ASSISTANT_ACCOUNT_KEYS[assistantId])) {
    for (const a of ASSISTANT_ACCOUNT_KEYS[assistantId]) add(a);
  }
  if (entry && typeof entry === "object") {
    add(entry.accountId);
    add(entry.id);
    add(entry.account);
    add(entry.email);
    add(entry.label);
    add(entry.name);
    add(entry.handle);
    add(entry.profile);
    add(entry.route);
  }
  // If accountId matches any known assistant alias group, include its sibling aliases (e.g. dot <-> chatgpt_500).
  const lowerId = typeof accountId === "string" ? accountId.trim().toLowerCase() : "";
  if (lowerId) {
    for (const [asstKey, aliases] of Object.entries(ASSISTANT_ACCOUNT_KEYS)) {
      if (asstKey === lowerId || aliases.includes(lowerId)) {
        add(asstKey);
        for (const a of aliases) add(a);
      }
    }
  }
  return ids;
}

/**
 * Resolve the rolling window usage percentage for a specific account/assistant from team_cli brief windows.
 * Uses exact per-account rows when present, falls back to unscoped provider rows only when no exact row
 * exists, and NEVER poisons an account with a sibling account's scoped usage row.
 */
function resolveBriefUsageForTarget(windows, providerAliases, accountIds) {
  if (!Array.isArray(windows) || windows.length === 0) {
    return { matched: false, scope: "none", pct: null };
  }
  const aliasSet = new Set((providerAliases || []).map((p) => String(p).toLowerCase()));
  const exactPcts = [];
  const unscopedPcts = [];
  let sawOtherAccount = false;

  for (const rawRow of windows) {
    const parsed = parseUsageWindowRow(rawRow);
    if (!parsed) continue;
    if (!aliasSet.has(parsed.baseProvider)) continue;
    if (parsed.accountKey !== null) {
      if (accountIds.has(parsed.accountKey)) {
        exactPcts.push(parsed.pct);
      } else {
        sawOtherAccount = true;
      }
    } else {
      unscopedPcts.push(parsed.pct);
    }
  }

  if (exactPcts.length > 0) {
    return { matched: true, scope: "account", pct: Math.max(...exactPcts) };
  }
  if (unscopedPcts.length > 0) {
    return { matched: true, scope: "provider_unscoped", pct: Math.max(...unscopedPcts) };
  }
  return { matched: false, scope: sawOtherAccount ? "other_account_only" : "none", pct: null };
}

function briefUsageExceedsCap(assistantId, teamBrief, maxUsagePct, accountEntry = null) {
  const windows = teamBrief?.usage?.windows || teamBrief?.raw?.resources?.usage?.windows;
  if (!Array.isArray(windows) || windows.length === 0) return false;
  const providers = ASSISTANT_USAGE_PROVIDERS[assistantId] || [assistantId];
  const accountIds = collectAccountIdentifiers(accountEntry?.accountId || assistantId, accountEntry, assistantId);
  const res = resolveBriefUsageForTarget(windows, providers, accountIds);
  return res.matched && res.pct >= maxUsagePct;
}

/**
 * Select the best eligible assistant for a role while enforcing account_pool freshness,
 * brief timestamp freshness (seconds or milliseconds epoch / ISO), per-account rolling usage caps,
 * and never assuming an unconnected assistant is verified.
 */
export function selectAssistantForRole(
  role = "research",
  { pool = null, teamBrief = null, now = undefined, maxAgeSeconds = 86400, maxUsagePct = 80 } = {},
) {
  const normPool =
    pool === null || pool === undefined
      ? null
      : pool.summary && pool.accounts && (pool.eligibleIds || pool.available === false)
        ? pool
        : evaluateAccountPool(pool, { ...(now !== undefined ? { now } : {}), maxAgeSeconds, maxUsagePct });

  const nowMs =
    now !== undefined
      ? toNowMs(now)
      : (parseIsoWithTz(normPool?.checkedAt) ?? Date.now());

  const briefAvailable = Boolean(teamBrief && teamBrief.available !== false);
  const briefTs = briefAvailable
    ? parseBriefTimestamp(teamBrief.asOf, nowMs, { maxAgeSeconds })
    : { valid: false, fresh: false, reason: "brief_unavailable", ms: null, iso: null, ageSeconds: null };
  const briefFresh = briefAvailable && briefTs.fresh;

  const briefMemberIds = new Set(
    briefAvailable
      ? [
          ...(Array.isArray(teamBrief.members) ? teamBrief.members.map((m) => m?.id) : []),
          ...(Array.isArray(teamBrief.team) ? teamBrief.team.map((m) => m?.id) : []),
        ]
          .filter(Boolean)
          .map((id) => String(id).toLowerCase())
      : [],
  );

  const order = rolePreferenceOrder(role);
  const evaluated = [];

  for (const assistantId of order) {
    const poolEntries = normPool ? findMatchingPoolEntries(assistantId, normPool) : [];
    const inBrief = briefMemberIds.has(assistantId);
    const verifiedInBrief = inBrief && briefFresh;

    if (normPool && !normPool.available && !inBrief) {
      evaluated.push({ assistant: assistantId, eligible: false, verified: false, reason: normPool.reason || "pool_unavailable" });
      continue;
    }

    if (poolEntries.length > 0) {
      const eligiblePoolEntries = poolEntries.filter((e) => e.eligible);
      if (eligiblePoolEntries.length === 0) {
        evaluated.push({
          assistant: assistantId,
          eligible: false,
          verified: verifiedInBrief,
          reason: poolEntries[0]?.reason || "pool_ineligible",
        });
        continue;
      }
      const unblockedEntry = briefFresh
        ? eligiblePoolEntries.find((e) => !briefUsageExceedsCap(assistantId, teamBrief, maxUsagePct, e))
        : eligiblePoolEntries[0];
      if (!unblockedEntry) {
        evaluated.push({
          assistant: assistantId,
          eligible: false,
          verified: verifiedInBrief,
          reason: "brief_window_usage_high",
        });
        continue;
      }
      const candidate = {
        assistant: assistantId,
        eligible: true,
        verified: verifiedInBrief,
        source: verifiedInBrief ? "account_pool+team_brief" : "account_pool",
        accountId: unblockedEntry.accountId,
        observedAt: unblockedEntry.observedAt,
        quotaRemaining: unblockedEntry.quotaRemaining,
        usedPercent: unblockedEntry.usedPercent,
        reason: unblockedEntry.reason,
      };
      evaluated.push(candidate);
      return {
        role,
        selected: assistantId,
        assistant: assistantId,
        verified: verifiedInBrief,
        noRoute: false,
        ...candidate,
        evaluated,
      };
    }

    if (inBrief) {
      if (!briefFresh) {
        evaluated.push({
          assistant: assistantId,
          eligible: false,
          verified: false,
          reason: briefTs.reason || "brief_observation_stale",
          ...(briefTs.iso ? { observedAt: briefTs.iso } : {}),
          ...(briefTs.ageSeconds !== null ? { ageSeconds: briefTs.ageSeconds } : {}),
        });
        continue;
      }
      if (briefUsageExceedsCap(assistantId, teamBrief, maxUsagePct)) {
        evaluated.push({ assistant: assistantId, eligible: false, verified: true, reason: "brief_window_usage_high" });
        continue;
      }
      const candidate = {
        assistant: assistantId,
        eligible: true,
        verified: true,
        source: "team_brief",
        observedAt: briefTs.iso,
        reason: "connected_in_team_brief",
      };
      evaluated.push(candidate);
      return {
        role,
        selected: assistantId,
        assistant: assistantId,
        verified: true,
        noRoute: false,
        ...candidate,
        evaluated,
      };
    }

    evaluated.push({ assistant: assistantId, eligible: false, verified: false, reason: "unconnected_or_unreported" });
  }

  return {
    role,
    selected: null,
    assistant: null,
    verified: false,
    noRoute: true,
    reason: "no_eligible_assistant",
    evaluated,
  };
}

/**
 * Validate an assistant assignment target and build a non-executing assignment descriptor.
 * Respects task authority: never auto-dispatches work.
 */
export function buildAssistantAssignment({ to, goal, folder = null, key = null } = {}) {
  const target = String(to || "").trim();
  if (!ASSISTANT_IDS.includes(target)) {
    throw new Error(`Invalid assistant "${to}". Expected one of: ${ASSISTANT_IDS.join(", ")}`);
  }
  const cleanGoal = typeof goal === "string" ? goal.trim() : "";
  if (!cleanGoal) {
    throw new Error("Assistant assignment requires a non-empty goal.");
  }
  for (const rx of SECRET_PATTERNS) {
    if (rx.test(cleanGoal)) {
      throw new Error("SECRET_REDACTION_FAILED: refusing to include credential/token material in assistant assignment.");
    }
  }
  const cleanFolder = folder ? String(folder).trim() : null;
  const cleanKey = key ? String(key).trim() : null;

  const teamCliScript = defaultTeamCliPath() || "team_cli.py";
  const cliArgs = [teamCliScript, "assign", "--to", target, "--goal", cleanGoal];
  if (cleanFolder) cliArgs.push("--folder", cleanFolder);
  if (cleanKey) cliArgs.push("--key", cleanKey);

  return {
    to: target,
    goal: cleanGoal,
    folder: cleanFolder,
    key: cleanKey,
    autoDispatched: false,
    executed: false,
    requiresExplicitAuthorization: true,
    cli: {
      command: "python",
      args: cliArgs,
    },
    mcp: {
      server: defaultAssistantMcpServer(),
      tool: "assistant_assign",
      arguments: {
        to: target,
        goal: cleanGoal,
        ...(cleanFolder ? { folder: cleanFolder } : {}),
        ...(cleanKey ? { key: cleanKey } : {}),
      },
    },
  };
}

const BRIEF_USAGE_PROVIDERS = {
  anthropic: ["claude_code", "anthropic", "claude"],
  openai: ["codex", "openai"],
  devin: ["devin"],
  muse: ["muse", "muse_ai"],
  xai: ["grok", "grokbot", "xai"],
};

const EXPLICIT_DENY_RE = /(?:402|403|retired|exhausted|denied|blocked|parked)/i;

function recomputePoolSummary(evaluatedPool, accountsMap) {
  const eligibleIds = [];
  const ineligibleIds = [];
  for (const [id, entry] of Object.entries(accountsMap)) {
    if (entry?.eligible) eligibleIds.push(id);
    else ineligibleIds.push(id);
  }
  return {
    ...evaluatedPool,
    accounts: accountsMap,
    eligibleIds,
    ineligibleIds,
    summary: {
      total: eligibleIds.length + ineligibleIds.length,
      eligible: eligibleIds.length,
      ineligible: ineligibleIds.length,
    },
  };
}

/**
 * Overlay fresh numeric usage windows reported by `team_cli.py brief` onto BOTH fresh and stale
 * `account_pool.json` entries (per-account so one saturated account never poisons healthy siblings),
 * enforcing the 80% rolling cap without ever overriding explicit denials (402/403/retired/0-quota)
 * or inventing timestamps when brief usage is "unmeasured".
 */
export function mergeTeamBriefIntoPool(evaluatedPool, teamBrief, { now = undefined, maxAgeSeconds = 86400, maxUsagePct = 80 } = {}) {
  if (!evaluatedPool || typeof evaluatedPool !== "object" || !evaluatedPool.accounts) return evaluatedPool;
  if (!teamBrief || teamBrief.available === false) return evaluatedPool;
  const windows = teamBrief.usage?.windows || teamBrief.raw?.resources?.usage?.windows;
  if (!Array.isArray(windows) || windows.length === 0) return evaluatedPool;

  const nowMs =
    now !== undefined
      ? toNowMs(now)
      : (parseIsoWithTz(evaluatedPool.checkedAt) ?? Date.now());
  const briefTs = parseBriefTimestamp(teamBrief.asOf, nowMs, { maxAgeSeconds });
  if (!briefTs.fresh) return evaluatedPool;

  const briefIso = briefTs.iso;
  const ageSeconds = briefTs.ageSeconds;
  const nextAccounts = { ...evaluatedPool.accounts };
  let updatedCount = 0;

  for (const [id, entry] of Object.entries(evaluatedPool.accounts)) {
    if (!entry || typeof entry !== "object") continue;
    const statusStr = String(entry.status || "");
    const explicitlyDenied =
      EXPLICIT_DENY_RE.test(statusStr) ||
      (typeof entry.quotaRemaining === "number" && entry.quotaRemaining <= 0) ||
      entry.reason === "quota_exhausted" ||
      entry.reason === "quota_unknown" ||
      String(entry.reason || "").startsWith("unavailable:");
    if (explicitlyDenied) continue;

    const prov = String(entry.provider || "").toLowerCase();
    const aliases = BRIEF_USAGE_PROVIDERS[prov] || (prov ? [prov] : [String(id).toLowerCase()]);
    const accountIds = collectAccountIdentifiers(id, entry);
    const usageMatch = resolveBriefUsageForTarget(windows, aliases, accountIds);
    if (!usageMatch.matched || usageMatch.pct === null) continue;

    const bestPct = usageMatch.pct;
    const roundedPct = Math.round(bestPct * 10) / 10;
    const isStaleOrMissing = entry.reason === "observation_stale" || entry.reason === "observation_missing";
    const entryObservedMs = parseIsoWithTz(entry.observedAt);
    const briefIsNewer = entryObservedMs === null || briefTs.ms > entryObservedMs;
    const briefAtLeastAsFresh = entryObservedMs === null || briefTs.ms >= entryObservedMs;

    if (isStaleOrMissing) {
      const ok = bestPct < maxUsagePct;
      nextAccounts[id] = {
        ...entry,
        usedPercent: roundedPct,
        observedAt: briefIso,
        ageSeconds,
        eligible: ok,
        reason: ok ? "available_from_team_brief_window" : "window_usage_high",
        source: "team_brief_usage_window",
        usageScope: usageMatch.scope,
      };
      updatedCount += 1;
      continue;
    }

    // Fresh pool entry: ALWAYS enforce live rolling usage cap (>= maxUsagePct), and refresh usage when brief is newer.
    if (bestPct >= maxUsagePct) {
      nextAccounts[id] = {
        ...entry,
        usedPercent: roundedPct,
        observedAt: briefAtLeastAsFresh ? briefIso : entry.observedAt,
        ageSeconds: briefAtLeastAsFresh ? ageSeconds : entry.ageSeconds,
        eligible: false,
        reason: "brief_window_usage_high",
        source: "team_brief_usage_window",
        usageScope: usageMatch.scope,
      };
      updatedCount += 1;
    } else if (entry.reason === "window_usage_high" || entry.reason === "brief_window_usage_high") {
      // Only clear a high-usage block if the live brief timestamp is strictly newer than the pool snapshot.
      if (briefIsNewer) {
        nextAccounts[id] = {
          ...entry,
          usedPercent: roundedPct,
          observedAt: briefIso,
          ageSeconds,
          eligible: true,
          reason: "available_from_team_brief_window",
          source: "team_brief_usage_window",
          usageScope: usageMatch.scope,
        };
        updatedCount += 1;
      }
    } else if (entry.eligible && briefAtLeastAsFresh) {
      nextAccounts[id] = {
        ...entry,
        usedPercent: roundedPct,
        observedAt: briefIso,
        ageSeconds,
        source: "account_pool+team_brief",
        usageScope: usageMatch.scope,
      };
      updatedCount += 1;
    }
  }

  if (updatedCount === 0) return evaluatedPool;
  return {
    ...recomputePoolSummary(evaluatedPool, nextAccounts),
    teamBriefOverlayCount: updatedCount,
    teamBriefAsOf: briefIso,
  };
}

/** Build structured degradedAccounts & human-readable routingWarnings from an evaluated pool. */
export function summarizeDegradedAccounts(pool) {
  const degradedAccounts = [];
  const routingWarnings = [];
  if (!pool || typeof pool !== "object") {
    return { degradedAccounts, routingWarnings: ["Account pool unavailable; routing fell back to defaults."] };
  }
  if (pool.available === false) {
    return {
      degradedAccounts,
      routingWarnings: [`Account pool unavailable (${pool.reason || "missing"}); paid cloud/CLI eligibility unknown.`],
    };
  }
  const accounts = pool.accounts && typeof pool.accounts === "object" ? pool.accounts : {};
  for (const [accountId, a] of Object.entries(accounts)) {
    if (!a || a.eligible) continue;
    degradedAccounts.push({
      accountId,
      provider: a.provider || null,
      status: a.status || null,
      reason: a.reason || "ineligible",
      quotaRemaining: a.quotaRemaining ?? null,
      usedPercent: a.usedPercent ?? null,
      observedAt: a.observedAt || pool.updatedAt || null,
      ageHours: typeof a.ageSeconds === "number" && Number.isFinite(a.ageSeconds) ? Math.round(a.ageSeconds / 360) / 10 : null,
    });
  }

  const total = pool.summary?.total ?? Object.keys(accounts).length;
  const eligible = pool.summary?.eligible ?? 0;
  if (total > 0 && eligible === 0) {
    const staleAges = degradedAccounts.map((d) => d.ageHours).filter((h) => typeof h === "number");
    const ageNote = staleAges.length > 0 ? ` (~${Math.max(...staleAges)}h old, limit 24h)` : "";
    const reasonSet = Array.from(new Set(degradedAccounts.map((d) => d.reason)));
    routingWarnings.push(
      `Account pool has 0/${total} eligible accounts${ageNote} (${reasonSet.join(", ")}). Refresh account_pool.json or live usage windows; paid cloud routes disabled cleanly.`,
    );
  } else if (degradedAccounts.length > 0) {
    const sample = degradedAccounts.slice(0, 4).map((d) => `${d.accountId}(${d.reason})`).join(", ");
    routingWarnings.push(
      `${degradedAccounts.length}/${total} account(s) degraded/excluded: ${sample}${degradedAccounts.length > 4 ? ", ..." : ""}`,
    );
  }

  return { degradedAccounts, routingWarnings };
}
