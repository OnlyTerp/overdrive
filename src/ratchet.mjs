import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultPrivateDir } from "./paths.mjs";
import { toPublicRatchetSpec, validateRatchetResult, validateRatchetSpec } from "./ui-contracts.mjs";

export { toPublicRatchetSpec };

export const PRIVATE_HOLDOUT_REF_RE = /^pod-extract-[a-zA-Z0-9_-]+$/;

export function makeExtractedHoldoutRef(rawId) {
  const cleaned = String(rawId || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    throw new Error("makeExtractedHoldoutRef requires a non-empty identifier.");
  }
  if (PRIVATE_HOLDOUT_REF_RE.test(cleaned)) return cleaned;
  return `pod-extract-${cleaned}`;
}

const METRIC_LINE_RE = /^OVERDRIVE_METRICS_JSON:(?:\[nonce=([a-zA-Z0-9_-]+)\]:)?\s*(\{.*\})\s*$/;
const METRIC_PREFIX_RE = /^OVERDRIVE_METRICS_JSON:(?:\[nonce=([a-zA-Z0-9_-]+)\]:)?\s*(.*)$/;
const METRIC_KEY_RE = /^[a-zA-Z0-9_.-]+$/;
const RATCHET_OPS = new Set([">=", "<=", "==", "delta>=", "delta<="]);

const FORBIDDEN_PRIVATE_KEYS = Object.freeze([
  "holdoutCmd",
  "holdoutEnv",
  "holdoutCwd",
  "holdoutMetrics",
  "holdoutMetricsSpec",
  "holdoutStdout",
  "holdoutStderr",
  "holdoutRawOutput",
]);

/** Remove all coordinator-private holdout fields, including holdoutMetricsSpec aliases. */
export function stripPrivateRatchetFields(spec) {
  const pub = toPublicRatchetSpec(spec);
  if (pub && typeof pub === "object" && !Array.isArray(pub)) {
    for (const k of FORBIDDEN_PRIVATE_KEYS) {
      delete pub[k];
    }
    pub.holdoutConfigured = Boolean(
      spec?.holdoutCmd ||
        spec?.holdoutConfigured ||
        spec?.holdoutMetrics !== undefined ||
        spec?.holdoutMetricsSpec !== undefined,
    );
  }
  return pub;
}

/** Extract only coordinator-private holdout fields from a raw ratchet spec (or null if none). */
export function extractPrivateHoldoutFields(spec) {
  if (!isPlainObject(spec)) return null;
  const priv = {};
  for (const k of ["holdoutCmd", "holdoutEnv", "holdoutCwd", "holdoutMetrics", "holdoutMetricsSpec"]) {
    if (spec[k] !== undefined) priv[k] = spec[k];
  }
  return Object.keys(priv).length > 0 ? priv : null;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function validateMetricsObject(obj, requiredKeys = []) {
  if (!isPlainObject(obj)) {
    return { ok: false, code: "METRICS_INVALID_JSON", error: "METRICS_INVALID_JSON: metrics payload must be a plain JSON object" };
  }
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!isFiniteNum(v)) {
      return {
        ok: false,
        code: "METRICS_NON_FINITE",
        error: `METRICS_NON_FINITE: metric "${k}" must be a finite number, got ${String(v)}`,
      };
    }
    clean[k] = v;
  }
  for (const reqKey of requiredKeys || []) {
    if (!Object.hasOwn(clean, reqKey)) {
      return {
        ok: false,
        code: "METRICS_MISSING_KEY",
        error: `METRICS_MISSING_KEY: missing required metric "${reqKey}"`,
      };
    }
  }
  return { ok: true, metrics: clean };
}

/**
 * Scan stdout line-by-line for exactly one OVERDRIVE_METRICS_JSON line.
 * Rejects missing lines, duplicate emits, non-object/null/array JSON, non-finite numbers,
 * nonce mismatches, and missing requiredKeys.
 */
export function extractOverdriveMetrics(stdout, { expectedNonce = null, requiredKeys = [] } = {}) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  const strictMatches = [];
  const prefixMatches = [];

  for (const line of lines) {
    const strict = line.match(METRIC_LINE_RE);
    if (strict) {
      strictMatches.push({ line, nonce: strict[1] ?? null, jsonText: strict[2] });
      prefixMatches.push(line);
      continue;
    }
    if (METRIC_PREFIX_RE.test(line)) {
      prefixMatches.push(line);
    }
  }

  if (prefixMatches.length > 1 || strictMatches.length > 1) {
    return {
      ok: false,
      code: "METRICS_AMBIGUOUS_MULTI_EMIT",
      error: `METRICS_AMBIGUOUS_MULTI_EMIT: expected 1 OVERDRIVE_METRICS_JSON line, found ${Math.max(strictMatches.length, prefixMatches.length)}`,
      metrics: null,
      nonce: null,
    };
  }

  if (strictMatches.length === 0) {
    if (prefixMatches.length === 1) {
      const m = prefixMatches[0].match(METRIC_PREFIX_RE);
      const rawPayload = (m?.[2] ?? "").trim();
      return {
        ok: false,
        code: "METRICS_INVALID_JSON",
        error: `METRICS_INVALID_JSON: OVERDRIVE_METRICS_JSON payload must be a JSON object, got "${rawPayload.slice(0, 80)}"`,
        metrics: null,
        nonce: m?.[1] ?? null,
      };
    }
    return {
      ok: false,
      code: "METRICS_MISSING",
      error: "METRICS_MISSING: no OVERDRIVE_METRICS_JSON line found in stdout",
      metrics: null,
      nonce: null,
    };
  }

  const matched = strictMatches[0];
  if (expectedNonce !== null && expectedNonce !== undefined && expectedNonce !== "") {
    if (matched.nonce !== String(expectedNonce)) {
      return {
        ok: false,
        code: "METRICS_NONCE_MISMATCH",
        error: `METRICS_NONCE_MISMATCH: expected nonce "${expectedNonce}", got "${matched.nonce ?? "none"}"`,
        metrics: null,
        nonce: matched.nonce,
      };
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(matched.jsonText);
  } catch (err) {
    return {
      ok: false,
      code: "METRICS_INVALID_JSON",
      error: `METRICS_INVALID_JSON: failed to parse JSON (${err.message})`,
      metrics: null,
      nonce: matched.nonce,
    };
  }

  const check = validateMetricsObject(parsed, requiredKeys);
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      error: check.error,
      metrics: null,
      nonce: matched.nonce,
    };
  }

  return {
    ok: true,
    code: null,
    error: null,
    metrics: check.metrics,
    nonce: matched.nonce,
  };
}

function compareMetricRule(rule, actual, scopeLabel = "") {
  const op = rule.op ?? (rule.direction === "lower" ? "<=" : ">=");
  const baseVal = rule.baseline !== undefined ? rule.baseline : rule.target;
  const threshold = rule.target !== undefined ? rule.target : rule.baseline;
  const slack = rule.maxRegression ?? rule.tolerance ?? 0;
  const delta = actual - baseVal;
  const prefix = scopeLabel ? `${scopeLabel} ` : "";

  let passed = false;
  switch (op) {
    case ">=":
      passed = actual >= threshold - slack;
      if (passed && rule.baseline !== undefined && rule.maxRegression !== undefined) {
        passed = actual >= rule.baseline - rule.maxRegression;
      }
      break;
    case "<=":
      passed = actual <= threshold + slack;
      if (passed && rule.baseline !== undefined && rule.maxRegression !== undefined) {
        passed = actual <= rule.baseline + rule.maxRegression;
      }
      break;
    case "==":
      passed = Math.abs(actual - threshold) <= (rule.tolerance ?? rule.maxRegression ?? 0);
      break;
    case "delta>=": {
      const reqDelta = rule.target !== undefined ? rule.target : 0;
      const dBase = rule.baseline !== undefined ? actual - rule.baseline : actual;
      passed = dBase >= reqDelta - slack;
      break;
    }
    case "delta<=": {
      const reqDelta = rule.target !== undefined ? rule.target : 0;
      const dBase = rule.baseline !== undefined ? actual - rule.baseline : actual;
      passed = dBase <= reqDelta + slack;
      break;
    }
    default:
      return {
        passed: false,
        baseVal,
        delta,
        violation: `METRIC_REGRESSION: ${prefix}unsupported op "${op}" on "${rule.name}"`,
      };
  }

  return {
    passed,
    baseVal,
    delta,
    violation: passed
      ? null
      : `METRIC_REGRESSION: ${prefix}${rule.name}=${actual} failed ${op} ${threshold} (baseline=${baseVal}, delta=${Number(delta.toFixed(6))}, tolerance=${slack})`,
  };
}

function validateMetricRuleEntry(rule, label, seen) {
  const errors = [];
  if (!isPlainObject(rule)) {
    return { ok: false, errors: [`HOLDOUT_SPEC_INVALID: ${label} must be a plain object`], rule: null };
  }
  if (typeof rule.name !== "string" || !rule.name.trim() || !METRIC_KEY_RE.test(rule.name)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.name invalid`);
  } else if (seen.has(rule.name)) {
    errors.push(`HOLDOUT_SPEC_INVALID: duplicate holdout metric "${rule.name}"`);
  } else {
    seen.add(rule.name);
  }
  const op = rule.op ?? (rule.direction === "lower" ? "<=" : ">=");
  if (!RATCHET_OPS.has(op)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.op invalid: ${String(op)}`);
  }
  if (rule.direction !== undefined && rule.direction !== "higher" && rule.direction !== "lower") {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.direction must be "higher" or "lower"`);
  }
  if (rule.baseline !== undefined && !isFiniteNum(rule.baseline)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.baseline must be a finite number`);
  }
  if (rule.target !== undefined && !isFiniteNum(rule.target)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.target must be a finite number`);
  }
  if (rule.baseline === undefined && rule.target === undefined) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label} requires finite baseline or target`);
  }
  if (rule.tolerance !== undefined && (!isFiniteNum(rule.tolerance) || rule.tolerance < 0)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.tolerance must be a finite number >= 0`);
  }
  if (rule.maxRegression !== undefined && (!isFiniteNum(rule.maxRegression) || rule.maxRegression < 0)) {
    errors.push(`HOLDOUT_SPEC_INVALID: ${label}.maxRegression must be a finite number >= 0`);
  }
  return { ok: errors.length === 0, errors, rule: errors.length === 0 ? { ...rule, op } : null };
}

function normalizeAndValidateHoldoutSpec(spec) {
  if (!isPlainObject(spec)) {
    return {
      ok: false,
      errors: ["HOLDOUT_SPEC_INVALID: ratchet spec must be a plain object"],
      rules: [],
      hasExplicitRules: false,
    };
  }
  const errors = [];
  const rules = [];
  const seen = new Set();
  let hasExplicitRules = false;

  if (spec.holdoutCmd !== undefined && (typeof spec.holdoutCmd !== "string" || !spec.holdoutCmd.trim())) {
    errors.push("HOLDOUT_SPEC_INVALID: holdoutCmd must be a non-empty string when set");
  }
  if (spec.holdoutEnv !== undefined) {
    if (!isPlainObject(spec.holdoutEnv)) {
      errors.push("HOLDOUT_SPEC_INVALID: holdoutEnv must be a plain object");
    } else {
      for (const [k, v] of Object.entries(spec.holdoutEnv)) {
        if (!k || typeof k !== "string") {
          errors.push("HOLDOUT_SPEC_INVALID: holdoutEnv keys must be non-empty strings");
        } else if (v === null || v === undefined || typeof v === "object") {
          errors.push(`HOLDOUT_SPEC_INVALID: holdoutEnv.${k} must be a primitive value`);
        }
      }
    }
  }
  if (spec.holdoutCwd !== undefined && (typeof spec.holdoutCwd !== "string" || !spec.holdoutCwd.trim())) {
    errors.push("HOLDOUT_SPEC_INVALID: holdoutCwd must be a non-empty string when set");
  }

  for (const [fieldName, raw] of [
    ["holdoutMetrics", spec.holdoutMetrics],
    ["holdoutMetricsSpec", spec.holdoutMetricsSpec],
  ]) {
    if (raw === undefined) continue;
    hasExplicitRules = true;
    if (Array.isArray(raw)) {
      if (raw.length === 0) {
        errors.push(`HOLDOUT_SPEC_INVALID: ${fieldName} array must be non-empty when set`);
        continue;
      }
      raw.forEach((entry, idx) => {
        const res = validateMetricRuleEntry(entry, `${fieldName}[${idx}]`, seen);
        if (res.ok) rules.push(res.rule);
        else errors.push(...res.errors);
      });
    } else if (isPlainObject(raw)) {
      const entries = Object.entries(raw);
      if (entries.length === 0) {
        errors.push(`HOLDOUT_SPEC_INVALID: ${fieldName} object must be non-empty when set`);
        continue;
      }
      for (const [k, val] of entries) {
        if (!k || !METRIC_KEY_RE.test(k)) {
          errors.push(`HOLDOUT_SPEC_INVALID: ${fieldName} metric key "${k}" invalid`);
          continue;
        }
        if (isFiniteNum(val)) {
          if (seen.has(k)) {
            errors.push(`HOLDOUT_SPEC_INVALID: duplicate holdout metric "${k}"`);
          } else {
            seen.add(k);
            rules.push({ name: k, target: val, baseline: val, op: ">=" });
          }
        } else if (isPlainObject(val)) {
          const candidate = { ...val, name: val.name !== undefined ? val.name : k };
          const res = validateMetricRuleEntry(candidate, `${fieldName}.${k}`, seen);
          if (res.ok) rules.push(res.rule);
          else errors.push(...res.errors);
        } else {
          errors.push(
            `HOLDOUT_SPEC_INVALID: ${fieldName}.${k} threshold must be a finite number or rule object, got ${typeof val === "string" ? JSON.stringify(val) : String(val)}`,
          );
        }
      }
    } else {
      errors.push(
        `HOLDOUT_SPEC_INVALID: ${fieldName} must be an array or plain object, got ${raw === null ? "null" : typeof raw}`,
      );
    }
  }

  return { ok: errors.length === 0, errors, rules, hasExplicitRules };
}

export function validateHoldoutSpec(spec) {
  return normalizeAndValidateHoldoutSpec(spec);
}

export function evaluateHoldoutChecks(spec, holdoutExitCode, holdoutMetrics, violations = []) {
  let holdoutPassed = true;
  const specCheck = normalizeAndValidateHoldoutSpec(spec);

  if (!specCheck.ok) {
    holdoutPassed = false;
    violations.push(...specCheck.errors);
  }

  if (holdoutExitCode !== null && holdoutExitCode !== undefined) {
    if (!Number.isInteger(holdoutExitCode) || holdoutExitCode !== 0) {
      holdoutPassed = false;
      violations.push(`HOLDOUT_FAILED: holdout command exited with ${holdoutExitCode}`);
    }
  }

  if (!specCheck.ok) {
    return false;
  }

  if (holdoutMetrics === null || holdoutMetrics === undefined) {
    if (
      specCheck.hasExplicitRules &&
      (holdoutExitCode === 0 || holdoutExitCode === null || holdoutExitCode === undefined)
    ) {
      holdoutPassed = false;
      violations.push("METRICS_MISSING: holdout exited 0 without emitting OVERDRIVE_METRICS_JSON for holdoutMetrics");
    }
    return holdoutPassed;
  }

  const check = validateMetricsObject(holdoutMetrics, []);
  if (!check.ok) {
    holdoutPassed = false;
    violations.push(check.error);
    return false;
  }
  const hm = check.metrics;

  if (specCheck.hasExplicitRules) {
    for (const rule of specCheck.rules) {
      if (!Object.hasOwn(hm, rule.name)) {
        holdoutPassed = false;
        violations.push(`METRICS_MISSING_KEY: holdout missing metric "${rule.name}"`);
        continue;
      }
      const cmp = compareMetricRule(rule, hm[rule.name], "holdout");
      if (!cmp.passed) {
        holdoutPassed = false;
        violations.push(cmp.violation);
      }
    }
  } else if (Array.isArray(spec?.metrics) && spec.metrics.length > 0) {
    for (const rule of spec.metrics) {
      if (!Object.hasOwn(hm, rule.name)) continue;
      const cmp = compareMetricRule(rule, hm[rule.name], "holdout");
      if (!cmp.passed) {
        holdoutPassed = false;
        violations.push(cmp.violation);
      }
    }
  }

  return holdoutPassed;
}

/**
 * Evaluate a ratchet contract against stdout/metrics + exitCode + optional private holdout inputs.
 * Fails closed on non-zero exit, missing/spoofed metrics, coverageFloor violations,
 * metric regressions, or holdout failures (including holdout-only specs). Strips all private keys before returning.
 */
export function evaluateRatchet(
  spec,
  {
    stdout = "",
    exitCode = 0,
    metrics = null,
    holdoutMetrics = null,
    holdoutExitCode = null,
    expectedNonce = null,
    deferHoldoutEvaluation = false,
  } = {},
) {
  const publicSpec = stripPrivateRatchetFields(spec);
  const publicMetricsRules = Array.isArray(spec?.metrics) ? spec.metrics : [];
  const hasPublicMetrics = publicMetricsRules.length > 0;
  const hasHoldoutSpecFields = Boolean(
    spec?.holdoutCmd !== undefined ||
      spec?.holdoutMetrics !== undefined ||
      spec?.holdoutMetricsSpec !== undefined,
  );
  const isDeferredHoldoutOnlyMarker =
    Boolean(deferHoldoutEvaluation) &&
    !hasHoldoutSpecFields &&
    spec?.holdoutConfigured === true &&
    (spec?.metrics === undefined || (Array.isArray(spec.metrics) && spec.metrics.length === 0));
  const isHoldoutOnlySpec =
    (hasHoldoutSpecFields || isDeferredHoldoutOnlyMarker) &&
    (spec?.metrics === undefined || (Array.isArray(spec.metrics) && spec.metrics.length === 0));

  const rawSpecCheck = validateRatchetSpec(spec, { allowHoldout: !isDeferredHoldoutOnlyMarker });
  const baseSpecErrors = (rawSpecCheck.errors || []).filter(
    (e) => !(isHoldoutOnlySpec && e === "ratchet.metrics must be a non-empty array"),
  );
  const holdoutSpecCheck = normalizeAndValidateHoldoutSpec(spec);
  const specErrors = [...baseSpecErrors, ...holdoutSpecCheck.errors];

  const holdoutConfigured = Boolean(
    hasHoldoutSpecFields ||
      spec?.holdoutConfigured ||
      holdoutExitCode !== null ||
      holdoutMetrics !== null,
  );
  const normalizedExitCode = Number.isInteger(exitCode) ? exitCode : -1;
  const violations = [];
  const baselineOut = {};
  const deltasOut = {};

  if (specErrors.length > 0) {
    violations.push(`RATCHET_SPEC_INVALID: ${specErrors.join("; ")}`);
    const out = {
      ok: false,
      exitCode: normalizedExitCode,
      metrics: {},
      baseline: baselineOut,
      deltas: deltasOut,
      violations,
      violation: violations[0],
      coveragePassed: false,
      holdoutConfigured,
      holdoutPassed: holdoutConfigured ? false : null,
      nonce: null,
      spec: publicSpec,
    };
    return out;
  }

  for (const rule of publicMetricsRules) {
    baselineOut[rule.name] = rule.baseline !== undefined ? rule.baseline : rule.target;
  }

  if (normalizedExitCode !== 0) {
    violations.push(`EXIT_NONZERO: command exited with status ${normalizedExitCode}`);
  }

  const requiredKeys = Array.from(
    new Set([
      ...publicMetricsRules.map((m) => m.name),
      ...(spec.coverageFloor?.countMetric ? [spec.coverageFloor.countMetric] : []),
    ]),
  );

  let resolvedMetrics = {};
  let nonce = null;

  if (normalizedExitCode === 0) {
    if (hasPublicMetrics || spec.coverageFloor) {
      if (metrics !== null && metrics !== undefined) {
        const check = validateMetricsObject(metrics, requiredKeys);
        if (!check.ok) {
          violations.push(check.error);
        } else {
          resolvedMetrics = check.metrics;
        }
      } else {
        const extracted = extractOverdriveMetrics(stdout, { expectedNonce, requiredKeys });
        nonce = extracted.nonce;
        if (!extracted.ok) {
          violations.push(extracted.error);
        } else {
          resolvedMetrics = extracted.metrics;
        }
      }
    } else if (metrics !== null && metrics !== undefined) {
      const check = validateMetricsObject(metrics, []);
      if (!check.ok) {
        violations.push(check.error);
      } else {
        resolvedMetrics = check.metrics;
      }
    } else if (String(stdout || "").trim()) {
      const extracted = extractOverdriveMetrics(stdout, { expectedNonce, requiredKeys: [] });
      if (extracted.ok) {
        nonce = extracted.nonce;
        resolvedMetrics = extracted.metrics;
      } else if (extracted.code !== "METRICS_MISSING") {
        violations.push(extracted.error);
      }
    }
  }

  let coveragePassed = true;
  if (spec.coverageFloor) {
    const { countMetric, minValue } = spec.coverageFloor;
    if (Object.hasOwn(resolvedMetrics, countMetric)) {
      if (resolvedMetrics[countMetric] < minValue) {
        coveragePassed = false;
        violations.push(
          `COVERAGE_FLOOR_VIOLATION: ${countMetric}=${resolvedMetrics[countMetric]} < minValue=${minValue}`,
        );
      }
    } else if (normalizedExitCode === 0 && Object.keys(resolvedMetrics).length > 0) {
      coveragePassed = false;
      violations.push(`METRICS_MISSING_KEY: coverage metric "${countMetric}" missing`);
    } else {
      coveragePassed = false;
    }
  }

  if (normalizedExitCode === 0 && hasPublicMetrics && Object.keys(resolvedMetrics).length > 0) {
    for (const rule of publicMetricsRules) {
      if (!Object.hasOwn(resolvedMetrics, rule.name)) continue;
      const actual = resolvedMetrics[rule.name];
      const cmp = compareMetricRule(rule, actual);
      deltasOut[rule.name] = cmp.delta;
      if (!cmp.passed) {
        violations.push(cmp.violation);
      }
    }
  }

  let holdoutPassed = null;
  if (holdoutConfigured) {
    if (holdoutExitCode !== null || holdoutMetrics !== null) {
      holdoutPassed = evaluateHoldoutChecks(spec, holdoutExitCode, holdoutMetrics, violations);
    } else if (!hasPublicMetrics && !isDeferredHoldoutOnlyMarker) {
      holdoutPassed = false;
      violations.push("HOLDOUT_FAILED: holdout-only spec requires holdout execution result");
    } else {
      holdoutPassed = null;
    }
  }

  const ok = violations.length === 0 && normalizedExitCode === 0 && (!holdoutConfigured || holdoutPassed !== false);

  const result = {
    ok,
    exitCode: normalizedExitCode,
    metrics: resolvedMetrics,
    baseline: baselineOut,
    deltas: deltasOut,
    violations,
    violation: violations.length > 0 ? violations.join("; ") : null,
    coveragePassed,
    holdoutConfigured,
    holdoutPassed,
    nonce,
    spec: publicSpec,
  };

  for (const key of FORBIDDEN_PRIVATE_KEYS) {
    delete result[key];
  }

  const contractCheck = validateRatchetResult(result);
  if (!contractCheck.ok) {
    result.ok = false;
    result.violations.push(`CONTRACT_INVALID: ${contractCheck.errors.join("; ")}`);
    result.violation = result.violations.join("; ");
  }

  return result;
}

function findEnclosingGitDir(dirPath) {
  let cur = path.resolve(dirPath);
  while (true) {
    if (path.basename(cur).toLowerCase() === ".git" || existsSync(path.join(cur, ".git"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function findNearestExistingAncestor(dirPath) {
  let cur = path.resolve(dirPath);
  while (true) {
    if (existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function privateRootDir(baseDir = null) {
  const resolved = path.resolve(baseDir || defaultPrivateDir());
  const directGitRoot = findEnclosingGitDir(resolved);
  if (directGitRoot) {
    const err = new Error(
      `PRIVATE_DIR_IN_GIT_REPO: private holdout directory "${resolved}" is inside git repository/worktree "${directGitRoot}" and is forbidden.`,
    );
    err.code = "PRIVATE_DIR_IN_GIT_REPO";
    throw err;
  }
  const existingAncestor = findNearestExistingAncestor(resolved);
  if (existingAncestor) {
    try {
      const realAncestor = realpathSync(existingAncestor);
      if (realAncestor !== existingAncestor) {
        const realGitRoot = findEnclosingGitDir(realAncestor);
        if (realGitRoot) {
          const err = new Error(
            `PRIVATE_DIR_IN_GIT_REPO: private holdout directory "${resolved}" resolves inside git repository/worktree "${realGitRoot}" and is forbidden.`,
          );
          err.code = "PRIVATE_DIR_IN_GIT_REPO";
          throw err;
        }
      }
    } catch (err) {
      if (err?.code === "PRIVATE_DIR_IN_GIT_REPO") throw err;
    }
  }
  return resolved;
}

function safeMissionFilename(missionId) {
  const safe = String(missionId || "").replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`Invalid missionId for private holdout storage: "${missionId}"`);
  }
  return `${safe}.holdouts.json`;
}

/** Return the coordinator-private holdout file path outside any git repository/worktree. */
export function privateHoldoutPath(missionId, baseDir = null) {
  return path.join(privateRootDir(baseDir), safeMissionFilename(missionId)).replaceAll("\\", "/");
}

function writePrivateHoldoutMapAtomic(filePath, holdoutMap) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(holdoutMap, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return filePath;
}

/** Remove coordinator-private holdouts file for a mission (no-op if absent). */
export function clearPrivateHoldouts(missionId, baseDir = null) {
  const filePath = privateHoldoutPath(missionId, baseDir);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
    return true;
  }
  return false;
}

/** Atomically replace (or clear when empty) the full private holdout map for a mission. */
export function replacePrivateHoldouts(missionId, holdoutMap, baseDir = null) {
  if (holdoutMap !== null && holdoutMap !== undefined && !isPlainObject(holdoutMap)) {
    throw new Error("replacePrivateHoldouts requires a plain object holdoutMap (or null/empty to clear).");
  }
  const entries = isPlainObject(holdoutMap)
    ? Object.entries(holdoutMap).filter(([k, v]) => typeof k === "string" && k.trim() && isPlainObject(v))
    : [];
  if (entries.length === 0) {
    clearPrivateHoldouts(missionId, baseDir);
    return null;
  }
  const filePath = privateHoldoutPath(missionId, baseDir);
  return writePrivateHoldoutMapAtomic(filePath, Object.fromEntries(entries));
}

/** Persist a coordinator-private holdout spec under OVERDRIVE_PRIVATE_DIR (never in repo/worktree). */
export function savePrivateHoldout(missionId, key, holdoutSpec, baseDir = null) {
  if (!key || typeof key !== "string") {
    throw new Error("savePrivateHoldout requires a non-empty string key.");
  }
  const filePath = privateHoldoutPath(missionId, baseDir);

  let storeMap = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (isPlainObject(parsed)) storeMap = parsed;
    } catch {
      storeMap = {};
    }
  }
  storeMap[key] = holdoutSpec;
  return writePrivateHoldoutMapAtomic(filePath, storeMap);
}

/** Load a coordinator-private holdout spec (or full map when key is null/undefined). */
export function loadPrivateHoldout(missionId, key = null, baseDir = null) {
  const filePath = privateHoldoutPath(missionId, baseDir);
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  if (!isPlainObject(parsed)) return null;
  if (key === null || key === undefined) return parsed;
  return Object.hasOwn(parsed, key) ? parsed[key] : null;
}
