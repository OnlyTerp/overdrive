import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runRsiBenchmark } from "../checks/rsi-benchmark.mjs";
import { DEFAULT_LEDGER_PATH, mineIntentionDigest, redactPrivateSignals } from "../src/intentions.mjs";
import { createToolHandler } from "../src/mcp.mjs";
import {
  getRsiOverview,
  normalizeRelPath,
  parseCrossFamilyAuditOutput,
  promoteRsiCandidate,
  rollbackRsiCandidate,
  runRsiVerificationCycle,
  scanRsiOpportunities,
  submitRsiAuditReceipt,
  touchesProtectedHarness,
} from "../src/rsi.mjs";
import { startStudioServer } from "../src/server.mjs";
import { OverdriveStore } from "../src/store.mjs";
import { validateIntentionDigest, validateRatchetSpec, validateRsiCandidate } from "../src/ui-contracts.mjs";

import { defaultTestScratchBase } from "../src/paths.mjs";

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

function initTempGitRepo() {
  const repo = makeTempDir("rsi-git");
  const run = (...argv) => {
    const r = spawnSync("git", ["-C", repo, ...argv], { shell: false, windowsHide: true, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${argv.join(" ")} failed: ${r.stderr || r.stdout}`);
    return r;
  };
  run("init");
  run("config", "user.email", "rsi-test@example.com");
  run("config", "user.name", "RSI Test");
  run("config", "core.autocrlf", "false");
  writeFileSync(path.join(repo, "README.md"), "# Temp Overdrive Sandbox\n", "utf8");
  run("add", "-A");
  run("commit", "-m", "initial commit");
  const head = run("rev-parse", "HEAD").stdout.trim();
  return { repo, head, run };
}

function createMockIntentionFixtures(dir, nowDate = new Date("2026-11-18T12:00:00Z")) {
  const ledgerPath = path.join(dir, "ledger.sqlite");
  const memoryPath = path.join(dir, "unified_memory.db");
  const driftPath = path.join(dir, "drift.json");
  const arpdDir = path.join(dir, "arpd");
  mkdirSync(path.join(arpdDir, "mirror"), { recursive: true });

  const nowMs = nowDate.getTime();
  const isoAgo = (hours) => new Date(nowMs - hours * 3_600_000).toISOString();

  const db = new DatabaseSync(ledgerPath);
  db.exec(`
    CREATE TABLE sessions (
      uid TEXT PRIMARY KEY,
      harness TEXT,
      project TEXT,
      cwd TEXT,
      title TEXT,
      started_at TEXT,
      ended_at TEXT,
      models TEXT,
      n_llm INTEGER,
      n_tool INTEGER,
      tokens_in INTEGER,
      tokens_out INTEGER,
      cost_usd REAL,
      is_subagent INTEGER
    );
    CREATE TABLE llm_calls (
      session_uid TEXT,
      model TEXT,
      status TEXT,
      error_type TEXT,
      retries INTEGER
    );
    CREATE TABLE tool_calls (
      session_uid TEXT,
      tool TEXT,
      status TEXT,
      duplicate_of TEXT
    );
    CREATE TABLE marks (
      kind TEXT,
      value TEXT
    );
    CREATE TABLE sources (
      name TEXT,
      last_ts TEXT,
      parseable INTEGER,
      note TEXT
    );
  `);

  const insSess = db.prepare(
    "INSERT INTO sessions(uid, harness, project, cwd, title, started_at, ended_at, models, n_llm, n_tool, tokens_in, tokens_out, cost_usd, is_subagent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  // Active project (<72h): analytics-engine (4h ago) and overdrive (2h ago)
  insSess.run("s-active-1", "devin", "analytics-engine", "C:\\Users\\alice\\repos\\analytics-engine", "Fix token sk-secret1234567890abcdef", isoAgo(5), isoAgo(4), "swe-2-flash", 6, 12, 18000, 4200, 0, 1);
  insSess.run("s-active-2", "antigravity", "overdrive", "/workspace/overdrive", "Build RSI with alice@example.com", isoAgo(3), isoAgo(2), "gemini-4-carbon", 8, 10, 22000, 5000, 0.25, 0);
  // Quiet project (>=72h and <=14d): search-core (96h ago) -> MUST ONLY be owner_question with autoDispatch: false
  insSess.run("s-quiet-1", "claude", "search-core", "/Users/alice/work/search-core", "ghp_1234567890abcdefghijklmnop", isoAgo(98), isoAgo(96), "claude-opus-5-5", 4, 8, 12000, 3000, 0.45, 0);
  // Very old (>14d): legacy-app (400h ago) -> ignored from activeFocus & wentQuietQuestions
  insSess.run("s-old-1", "codex", "legacy-app", "/home/bob/legacy-app", "old work", isoAgo(402), isoAgo(400), "gpt-6.1-sol", 2, 3, 5000, 1000, 0.1, 0);

  const insLlm = db.prepare("INSERT INTO llm_calls(session_uid, model, status, error_type, retries) VALUES(?,?,?,?,?)");
  insLlm.run("s-active-1", "swe-2-flash", "ok", null, 0);
  insLlm.run("s-active-1", "swe-2", "ok", null, 0);
  insLlm.run("s-active-2", "gemini-4-carbon", "ok", null, 1);
  insLlm.run("s-quiet-1", "claude-opus-5-5", "error", "rate_limit", 2);

  const insTool = db.prepare("INSERT INTO tool_calls(session_uid, tool, status, duplicate_of) VALUES(?,?,?,?)");
  insTool.run("s-active-1", "Bash C:\\Users\\alice\\secret.sh", "error", null);
  insTool.run("s-active-2", "read_file", "ok", "prev-call-1");
  insTool.run("s-active-2", "edit_file", "ok", null);

  db.prepare("INSERT INTO marks(kind, value) VALUES(?,?)").run("compaction", "compact_boundary");
  db.prepare("INSERT INTO sources(name, last_ts, parseable, note) VALUES(?,?,?,?)").run("devin", isoAgo(10), 0, "C:\\Users\\alice\\.devin IDE state");
  db.close();

  const memDb = new DatabaseSync(memoryPath);
  memDb.exec("CREATE TABLE memory_facts (fact_id TEXT PRIMARY KEY, revision INTEGER, content TEXT, deleted INTEGER DEFAULT 0);");
  memDb.prepare("INSERT INTO memory_facts VALUES ('f1', 1, 'safe note', 0)").run();
  memDb.close();

  writeFileSync(
    driftPath,
    JSON.stringify({
      generated_at: isoAgo(2),
      ok: false,
      checks: [
        { check: "devin.files", ok: false, detail: "missing parser at C:\\Users\\alice\\.devin\\state" },
        { check: "claude.files", ok: true, detail: "ok" },
      ],
    }),
    "utf8",
  );
  writeFileSync(path.join(arpdDir, "mirror", "runs.json"), JSON.stringify({ exported_at: 1, runs: [{ project: "analytics-engine" }] }), "utf8");

  return { ledgerPath, memoryPath, driftPath, arpdDir, now: nowDate };
}

describe("Overdrive v0.3.0 strict_local intention miner & redaction", () => {
  it("redacts emails, home paths, tokens, private keys, and raw prompt excerpts", () => {
    const dirty = [
      "Contact alice@example.com or bob.smith+dev@sub.domain.org",
      "Win: C:\\Users\\alice\\.ssh\\id_rsa and D:/Users/bob/proj",
      "Posix: /Users/charlie/Desktop and /home/dave/.env",
      "Tokens: sk-1234567890abcdef ghp_abcdefghijklmnopqrstuvwxyz12 xoxb-1234567890-abcdef Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "rawPrompt: \"secret instruction here\"",
      "<USER_REQUEST>do secret thing</USER_REQUEST>",
    ].join("\n");
    const clean = redactPrivateSignals(dirty);
    assert.ok(!clean.includes("alice@example.com"));
    assert.ok(!clean.includes("bob.smith+dev@sub.domain.org"));
    assert.ok(!clean.includes("C:\\Users\\alice"));
    assert.ok(!clean.includes("D:/Users/bob"));
    assert.ok(!clean.includes("/Users/charlie"));
    assert.ok(!clean.includes("/home/dave"));
    assert.ok(!clean.includes("sk-1234567890abcdef"));
    assert.ok(!clean.includes("ghp_abcdefghijklmnopqrstuvwxyz12"));
    assert.ok(!clean.includes("xoxb-1234567890-abcdef"));
    assert.ok(!clean.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
    assert.ok(!clean.includes("BEGIN RSA PRIVATE KEY"));
    assert.ok(!clean.includes("secret instruction here"));
    assert.ok(!clean.includes("do secret thing"));
  });

  it("mines mocked ledger.sqlite with went_quiet >= 72h strictly as owner_question + autoDispatch:false", () => {
    const dir = makeTempDir("intentions-mock");
    const opts = createMockIntentionFixtures(dir);
    const digest = mineIntentionDigest(opts);

    assert.equal(validateIntentionDigest(digest).ok, true);
    assert.equal(digest.privacyMode, "strict_local");
    assert.equal(digest.totalSessions, 4);
    assert.ok(digest.cloudOffloadPct > 0);
    assert.ok(digest.freePoolPct >= 50);

    // Active projects (<72h): analytics-engine and overdrive, sorted by momentum
    assert.ok(digest.activeFocus.some((f) => f.project === "analytics-engine"));
    assert.ok(digest.activeFocus.some((f) => f.project === "overdrive"));
    assert.equal(digest.activeFocus.some((f) => f.project === "search-core"), false);
    assert.equal(digest.activeFocus.some((f) => f.project === "legacy-app"), false);

    // Quiet >= 72h & <= 14d: search-core ONLY in wentQuietQuestions with owner_question + autoDispatch:false
    assert.equal(digest.wentQuietQuestions.length, 1);
    assert.equal(digest.wentQuietQuestions[0].project, "search-core");
    assert.equal(digest.wentQuietQuestions[0].kind, "owner_question");
    assert.equal(digest.wentQuietQuestions[0].autoDispatch, false);
    assert.ok(digest.wentQuietQuestions[0].quietHours >= 72);

    assert.ok(digest.frictionHotspots.length >= 3);
    assert.ok(digest.driftAlerts.length >= 2);
  });

  it("handles missing or corrupt SQLite files gracefully without crashing", () => {
    const dir = makeTempDir("intentions-corrupt");
    const badLedger = path.join(dir, "corrupt.sqlite");
    writeFileSync(badLedger, "not a sqlite database at all", "utf8");

    const missingDigest = mineIntentionDigest({
      ledgerPath: path.join(dir, "does-not-exist.sqlite"),
      memoryPath: path.join(dir, "no-mem.db"),
      driftPath: path.join(dir, "no-drift.json"),
      arpdDir: path.join(dir, "no-arpd"),
    });
    assert.equal(validateIntentionDigest(missingDigest).ok, true);
    assert.equal(missingDigest.totalSessions, 0);

    const corruptDigest = mineIntentionDigest({
      ledgerPath: badLedger,
      memoryPath: null,
      driftPath: null,
      arpdDir: null,
    });
    assert.equal(validateIntentionDigest(corruptDigest).ok, true);
    assert.equal(corruptDigest.totalSessions, 0);
    assert.ok(corruptDigest.driftAlerts.some((d) => d.source === "ledger.sqlite"));
  });

  it("probes live configured ledger read-only without crashing or leaking PII if present", () => {
    if (!existsSync(DEFAULT_LEDGER_PATH)) return;
    const digest = mineIntentionDigest();
    assert.equal(validateIntentionDigest(digest).ok, true);
    assert.equal(digest.privacyMode, "strict_local");
    assert.ok(digest.totalSessions > 0);
  });
});

describe("Overdrive v0.3.0 Golden Benchmark, Ratcheted RSI & Rollback", () => {
  it("runs 5-dimension Golden Benchmark cleanly on the worktree with continuous operationalMetrics", async () => {
    const bench = await runRsiBenchmark({ rootDir: REPO_ROOT });
    assert.equal(bench.ok, true, bench.failures.join("\n"));
    assert.equal(bench.regressions, 0);
    assert.equal(bench.score, 100);
    assert.equal(bench.maxScore, 100);
    assert.equal(bench.partitionScore, 20);
    assert.equal(bench.securityScore, 20);
    assert.equal(bench.routingScore, 20);
    assert.equal(bench.ratchetScore, 20);
    assert.equal(bench.replayScore, 20);
    assert.ok(bench.operationalMetrics);
    assert.ok(typeof bench.operationalScore === "number" && bench.operationalScore > 0 && bench.operationalScore <= 100);
    assert.ok(typeof bench.compositeScore === "number" && bench.compositeScore > 0 && bench.compositeScore <= 100);
    assert.ok(bench.operationalMetrics.benchmarkDurationMs >= 1);
  });

  it("emits >48h stale ledger driftAlert, filters 30d friction window, and excludes Grok X search from Overdrive routing candidates", async () => {
    const dir = makeTempDir("intentions-stale");
    const ledgerPath = path.join(dir, "ledger.sqlite");
    const db = new DatabaseSync(ledgerPath);
    db.exec(`
      CREATE TABLE sessions (uid TEXT PRIMARY KEY, harness TEXT, project TEXT, cwd TEXT, title TEXT, started_at TEXT, ended_at TEXT, models TEXT, n_llm INTEGER, n_tool INTEGER, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL, is_subagent INTEGER);
      CREATE TABLE tool_calls (session_uid TEXT, tool TEXT, status TEXT, duplicate_of TEXT);
      CREATE TABLE llm_calls (session_uid TEXT, model TEXT, status TEXT, error_type TEXT, retries INTEGER);
      CREATE TABLE marks (session_uid TEXT, kind TEXT, value TEXT, ts TEXT);
      CREATE TABLE sources (name TEXT, last_ts TEXT, parseable INTEGER, note TEXT);
    `);
    const nowMs = new Date("2026-11-18T12:00:00Z").getTime();
    const isoDaysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();
    // Newest session 5 days ago (>48h), plus old session 45 days ago (>30d window)
    db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "s-grok", "grok", "grok-research", "/workspace/grok", "search", isoDaysAgo(6), isoDaysAgo(5), "grok", 5, 10, 1000, 500, 0, 0,
    );
    db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "s-old-45d", "claude", "overdrive", "/workspace/overdrive", "old work", isoDaysAgo(46), isoDaysAgo(45), "claude-opus-5-5", 2, 2, 1000, 500, 0, 0,
    );
    db.prepare("INSERT INTO tool_calls VALUES(?,?,?,?)").run("s-grok", "X search: crypto", "error", null);
    db.prepare("INSERT INTO tool_calls VALUES(?,?,?,?)").run("s-old-45d", "AncientTooOldTool", "error", null);
    db.close();

    const digest = mineIntentionDigest({
      ledgerPath,
      memoryPath: path.join(dir, "no-mem.db"),
      driftPath: path.join(dir, "no-drift.json"),
      arpdDir: path.join(dir, "no-arpd"),
      now: new Date(nowMs),
    });
    assert.ok(digest.sourcesSummary.ledgerStaleHours >= 119);
    assert.ok(digest.driftAlerts.some((a) => a.source === "ledger.sqlite" && a.severity === "warn" && /stale/i.test(a.message)));
    assert.equal(digest.frictionHotspots.some((h) => /AncientTooOldTool/i.test(h.label)), false);
    const grokHot = digest.frictionHotspots.find((h) => /X search/i.test(h.label));
    assert.ok(grokHot);
    assert.equal(grokHot.harness, "grok");

    const store = new OverdriveStore(makeTempDir("grok-filter-store"));
    cleanupFns.push(() => store.close());
    const scan = await scanRsiOpportunities(store, {
      intentionsOpts: { ledgerPath, memoryPath: null, driftPath: null, arpdDir: null, now: new Date(nowMs) },
      benchmarkRoot: REPO_ROOT,
      repoRoot: REPO_ROOT,
    });
    const modCand = scan.candidates.find((c) => c.id === "rsi-self-modernize-routing");
    assert.ok(modCand);
    assert.equal(modCand.title.includes("X search"), false);
  });

  it("enforces Tier A vs Tier B, regression blocking, harness protection, cross-family audit, and prePromoteCommit rollback", async () => {
    const fxDir = makeTempDir("rsi-fx");
    const intentionsOpts = createMockIntentionFixtures(fxDir);
    const { repo, head, run } = initTempGitRepo();
    const dataDir = makeTempDir("rsi-store");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const scan = await scanRsiOpportunities(store, {
      intentionsOpts,
      benchmarkRoot: REPO_ROOT,
      repoRoot: repo,
    });
    assert.equal(scan.ok, true);
    assert.ok(scan.candidates.length >= 4);

    const selfCand = scan.candidates.find((c) => c.tier === "self_sandbox");
    const propCand = scan.candidates.find((c) => c.tier === "proposal_only" && c.targetRepo === "analytics-engine");
    assert.ok(selfCand, "expected at least one self_sandbox candidate");
    assert.ok(propCand, "expected proposal_only candidate for external repo analytics-engine");

    // 1. Regression blocks promotion
    const regCycle = await runRsiVerificationCycle(store, selfCand.id, {
      worktreeRoot: REPO_ROOT,
      evaluatorFn: async () => ({ score: 85, regressions: 1 }),
    });
    assert.equal(regCycle.ok, false);
    assert.equal(regCycle.candidate.status, "rejected");
    await assert.rejects(() => promoteRsiCandidate(store, selfCand.id, { repoRoot: repo }), /regress/i);

    // 2. Protected harness tampering blocks promotion even with high score
    const tamperCycle = await runRsiVerificationCycle(store, selfCand.id, {
      worktreeRoot: REPO_ROOT,
      touchesFiles: ["checks/rsi-benchmark.mjs"],
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(tamperCycle.ok, false);
    assert.equal(tamperCycle.candidate.touchesHarness, true);
    assert.equal(tamperCycle.candidate.status, "rejected");
    await assert.rejects(() => promoteRsiCandidate(store, selfCand.id, { repoRoot: repo }), /harness/i);

    // 3. Same-family audit blocks promotion
    const sameFamCycle = await runRsiVerificationCycle(store, selfCand.id, {
      worktreeRoot: REPO_ROOT,
      touchesFiles: ["src/routing.mjs"],
      proposerFamily: "google",
      auditorFamily: "google",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(sameFamCycle.ok, false);
    assert.equal(sameFamCycle.candidate.status, "rejected");
    await assert.rejects(() => promoteRsiCandidate(store, selfCand.id, { repoRoot: repo }), /approve|cross-family/i);

    // 4. Default cycle without cross-family execution returns evaluated_pending_audit and blocks promote until real audit receipt!
    const detOnly = await runRsiVerificationCycle(store, selfCand.id, {
      worktreeRoot: REPO_ROOT,
      touchesFiles: ["src/routing.mjs"],
      proposerFamily: "google",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(detOnly.ok, true);
    assert.equal(detOnly.readyToPromote, false);
    assert.equal(detOnly.candidate.status, "evaluated_pending_audit");
    assert.equal(detOnly.candidate.audit.auditKind, "deterministic_local_gate");
    assert.equal(detOnly.candidate.audit.modelExecuted, false);
    await assert.rejects(() => promoteRsiCandidate(store, selfCand.id, { repoRoot: repo }), /executed cross-family model audit|audited/i);

    // 4b. Submitting real challenge-bound cross-family audit receipt moves candidate to audited -> promote records prePromoteCommit -> rollback restores
    assert.ok(detOnly.auditChallenge?.token, "expected single-use HMAC auditChallenge on evaluated_pending_audit");
    const auditRes = await submitRsiAuditReceipt(store, selfCand.id, {
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: detOnly.auditChallenge.token,
      commitSha: detOnly.auditChallenge.commitSha,
      diffSha256: detOnly.auditChallenge.diffSha256,
      rawOutputDigest: "a".repeat(64),
      notes: "Verified zero regressions in routing patch.",
      receiptRef: "test-receipt-1",
    });
    assert.equal(auditRes.ok, true);
    assert.equal(auditRes.candidate.status, "audited");
    assert.equal(auditRes.candidate.audit.modelExecuted, true);

    const promoted = await promoteRsiCandidate(store, selfCand.id, { repoRoot: repo });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.mergeState, "approved_only_no_git_merge");
    assert.equal(promoted.candidate.status, "promoted");
    assert.equal(promoted.candidate.prePromoteCommit, head);
    assert.equal(validateRsiCandidate(promoted.candidate, { strictAudit: true }).ok, true);

    // Advance temp git repo by one commit, then verify rollback resets back to prePromoteCommit!
    writeFileSync(path.join(repo, "README.md"), "# Promoted change\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "post-promote commit");
    const advancedHead = run("rev-parse", "HEAD").stdout.trim();
    assert.notEqual(advancedHead, head);

    const rolled = await rollbackRsiCandidate(store, selfCand.id, { repoRoot: repo, applyGitReset: true });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.candidate.status, "rolled_back");
    assert.equal(rolled.restoredCommit, head);
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), head);

    // 4c. runCrossFamilyAudit: true with injected auditRunner records connect_anything_model receipt,
    // and applyGitMerge: true verifies trial worktree benchmark + fast-forward merges candidate branch
    run("checkout", "-b", "rsi/real-merge-test");
    writeFileSync(path.join(repo, "NOTES.md"), "Clean RSI improvement\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "candidate commit on branch");
    const branchTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), head);

    let capturedPrompt = "";
    const liveAudCycle = await runRsiVerificationCycle(store, selfCand.id, {
      worktreeRoot: repo,
      sourceBranch: "rsi/real-merge-test",
      touchesFiles: ["NOTES.md"],
      proposerFamily: "google",
      runCrossFamilyAudit: true,
      auditRunner: async ({ prompt, commitSha }) => {
        capturedPrompt = prompt;
        return { verdict: "approve", notes: "Codex CLI approved.", receiptRef: "ca-live-1", commitSha };
      },
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.ok(capturedPrompt.includes(branchTip), "live auditPrompt must embed candidate commitSha");
    assert.ok(capturedPrompt.includes("Clean RSI improvement"), "live auditPrompt must embed unified git diff");
    assert.equal(liveAudCycle.readyToPromote, true);
    assert.equal(liveAudCycle.candidate.status, "audited");
    assert.equal(liveAudCycle.candidate.audit.auditKind, "connect_anything_model");
    assert.equal(liveAudCycle.candidate.audit.modelExecuted, true);
    assert.equal(liveAudCycle.candidate.audit.commitSha, branchTip);

    const mergedProm = await promoteRsiCandidate(store, selfCand.id, {
      repoRoot: repo,
      applyGitMerge: true,
      sourceBranch: "rsi/real-merge-test",
    });
    assert.equal(mergedProm.ok, true);
    assert.equal(mergedProm.mergeState, "merged_ff_only");
    assert.equal(mergedProm.mergedCommit, branchTip);
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), branchTip);
    // Rollback after ff-merge cleanly resets back to prePromoteCommit!
    const rolledMerged = await rollbackRsiCandidate(store, selfCand.id, { repoRoot: repo, applyGitReset: true });
    assert.equal(rolledMerged.restoredCommit, head);
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), head);

    // 5. Tier B proposal_only fails closed on missing cross-family audit AND on humanApproved: false
    const propCycle = await runRsiVerificationCycle(store, propCand.id, {
      worktreeRoot: REPO_ROOT,
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(propCycle.ok, true);
    assert.equal(propCycle.candidate.status, "evaluated_pending_audit");
    await submitRsiAuditReceipt(store, propCand.id, {
      auditorFamily: "anthropic",
      auditorModel: "claude-opus-5-5",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: propCycle.auditChallenge.token,
      commitSha: propCycle.auditChallenge.commitSha,
      diffSha256: propCycle.auditChallenge.diffSha256,
      rawOutputDigest: "b".repeat(64),
      receiptRef: "test-prop-audit",
    });
    await assert.rejects(
      () => promoteRsiCandidate(store, propCand.id, { humanApproved: false, repoRoot: repo }),
      /humanApproved/,
    );
    const propPromoted = await promoteRsiCandidate(store, propCand.id, { humanApproved: true, repoRoot: repo });
    assert.equal(propPromoted.ok, true);
    assert.equal(propPromoted.candidate.status, "promoted");
    assert.equal(propPromoted.candidate.humanApproved, true);

    const runs = store.listRsiRuns(selfCand.id, 20);
    assert.ok(runs.some((r) => r.kind === "verify_cycle"));
    assert.ok(runs.some((r) => r.kind === "audit_receipt"));
    assert.ok(runs.some((r) => r.kind === "promote" && r.commitSha === head));
    assert.ok(runs.some((r) => r.kind === "rollback" && r.commitSha === head));
  });

  it("persists ownedRegions, ignoreUntrackedGlobs, readOnlyMounts, and strips holdouts in OverdriveStore", async () => {
    const { repo } = initTempGitRepo();
    const dataDir = makeTempDir("v03-store");
    const store = new OverdriveStore(dataDir);
    cleanupFns.push(() => store.close());

    const m = store.createMission({ title: "v0.3 Contracts & Regions", goal: "Verify anti-leakage", repoRoot: repo });
    const planned = store.planMission(m.id, {
      sharedContracts: [{ path: "README.md", description: "Frozen doc" }],
      lanes: [
        {
          id: "core-a",
          title: "Core A",
          ownedGlobs: ["src/a/**"],
          ownedRegions: [{ path: "bin/app.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_A" }],
          ignoreUntrackedGlobs: ["target/**"],
          readOnlyMounts: [{ source: "/workspace/fixtures-data", target: "fixtures/data" }],
          offload: "devin-vm",
          ratchet: {
            metrics: [{ name: "parity", baseline: 94.2, target: 96.8, op: ">=", maxRegression: 0 }],
            holdoutCmd: "node secret_holdout.mjs",
            holdoutEnv: { SECRET: "top-secret" },
          },
          verifyCmd: "node -v",
        },
      ],
      gates: [
        {
          id: "g1",
          title: "Parity Gate",
          cmd: "node -v",
          offload: "aipc-gpu",
          ratchet: {
            metrics: [{ name: "parity", baseline: 94.2, op: ">=" }],
            holdoutCmd: "node secret_gate_holdout.mjs",
          },
        },
      ],
    });
    assert.equal(planned.ok, true);
    const hydrated = store.getMission(m.id);
    const lane = hydrated.lanes[0];
    assert.equal(lane.offload, "devin-vm");
    assert.deepEqual(lane.ownedRegions, [{ path: "bin/app.mjs", startAnchor: "// BEGIN_A", endAnchor: "// END_A", boundaryMode: "exclusive" }]);
    assert.deepEqual(lane.ignoreUntrackedGlobs, ["target/**"]);
    assert.deepEqual(lane.readOnlyMounts, [{ source: "/workspace/fixtures-data", target: "fixtures/data" }]);
    assert.equal(lane.ratchet.holdoutConfigured, true);
    assert.equal(lane.ratchet.holdoutCmd, undefined);
    assert.equal(lane.ratchet.holdoutEnv, undefined);
    assert.equal(validateRatchetSpec(lane.ratchet, { allowHoldout: false }).ok, true);

    const gate = hydrated.gates[0];
    assert.equal(gate.offload, "aipc-gpu");
    assert.equal(gate.ratchet.holdoutConfigured, true);
    assert.equal(gate.ratchet.holdoutCmd, undefined);

    // Ensure topology_planned replay checkpoint also stripped holdouts
    const planEv = store.listMissionEvents(m.id, { afterSeq: 0, limit: 20 }).events.find((e) => e.type === "topology_planned");
    assert.equal(planEv.replay.checkpoint.lanes["core-a"].ratchet.holdoutCmd, undefined);
    assert.equal(planEv.replay.checkpoint.lanes["core-a"].ratchet.holdoutConfigured, true);
    assert.equal(planEv.replay.checkpoint.gates.g1.ratchet.holdoutCmd, undefined);

    // Overview auto-seeds on empty DB and MCP handler wires all RSI tools
    const handler = createToolHandler(store);
    const ov = getRsiOverview(store, { repoRoot: REPO_ROOT });
    assert.equal(ov.ok, true);
    assert.ok(ov.candidates.length >= 1);

    // Showcase preview candidates must not be promoted directly without real verification
    await assert.rejects(() => promoteRsiCandidate(store, "rsi-cloud-offload-swe2", { repoRoot: repo }), /showcase/i);

    const mcpScan = await handler("overdrive_rsi_scan", {
      ...createMockIntentionFixtures(makeTempDir("mcp-fx")),
      benchmarkRoot: REPO_ROOT,
      repoRoot: repo,
    });
    assert.equal(mcpScan.ok, true);
    const candId = mcpScan.candidates.find((c) => c.tier === "self_sandbox").id;
    const mcpCycle = await handler("overdrive_rsi_cycle", { candidateId: candId, worktreeRoot: REPO_ROOT });
    assert.equal(mcpCycle.ok, true);
    assert.equal(mcpCycle.readyToPromote, false);
    assert.equal(mcpCycle.candidate.status, "evaluated_pending_audit");
    await assert.rejects(() => handler("overdrive_rsi_promote", { candidateId: candId, repoRoot: repo }), /audit/i);
    const mcpAudit = await handler("overdrive_rsi_audit", {
      candidateId: candId,
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: mcpCycle.auditChallenge.token,
      commitSha: mcpCycle.auditChallenge.commitSha,
      diffSha256: mcpCycle.auditChallenge.diffSha256,
      rawOutputDigest: "c".repeat(64),
      receiptRef: "mcp-audit-1",
    });
    assert.equal(mcpAudit.ok, true);
    assert.equal(mcpAudit.candidate.status, "audited");
    const mcpProm = await handler("overdrive_rsi_promote", { candidateId: candId, repoRoot: repo });
    assert.equal(mcpProm.ok, true);
    assert.equal(mcpProm.mergeState, "approved_only_no_git_merge");
    const mcpRoll = await handler("overdrive_rsi_rollback", { candidateId: candId });
    assert.equal(mcpRoll.ok, true);
    assert.equal(mcpRoll.candidate.status, "rolled_back");

    // String "false" for humanApproved on proposal_only must NOT coerce to true
    const extCand = mcpScan.candidates.find((c) => c.tier === "proposal_only");
    const extCycle = await handler("overdrive_rsi_cycle", { candidateId: extCand.id, worktreeRoot: REPO_ROOT });
    await handler("overdrive_rsi_audit", {
      candidateId: extCand.id,
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: extCycle.auditChallenge.token,
      commitSha: extCycle.auditChallenge.commitSha,
      diffSha256: extCycle.auditChallenge.diffSha256,
      rawOutputDigest: "d".repeat(64),
      receiptRef: "mcp-audit-ext",
    });
    await assert.rejects(
      () => handler("overdrive_rsi_promote", { candidateId: extCand.id, humanApproved: "false", repoRoot: repo }),
      /humanApproved/,
    );

    // Dirty tracked edit in repo blocks rollbackRsiCandidate git reset --hard
    writeFileSync(path.join(repo, "README.md"), "# Uncommitted dirty work\n", "utf8");
    await assert.rejects(
      () => handler("overdrive_rsi_rollback", { candidateId: candId, repoRoot: repo, applyGitReset: true }),
      /uncommitted tracked/i,
    );

    // Env assignment secret redaction check
    const scrubbedEnv = redactPrivateSignals("diagnostic API_TOKEN=supersecret_999 value");
    assert.equal(scrubbedEnv.includes("supersecret_999"), false);
  });
});

describe("Wave 1 RSI Hardening: Harness Diff Gates, Immutable Rollback & Challenge-Bound Audits (2b013a00 + a5542588)", () => {
  it("blocks canonical path evasion, committed harness edits/renames/deletions, missing trial harness, re-promotion, spoofed prePromoteCommit, and unsafe rollback", async () => {
    // 1. Canonical path evasion checks
    assert.equal(normalizeRelPath("././checks//rsi-benchmark.mjs"), "checks/rsi-benchmark.mjs");
    for (const evasive of [
      "././checks//rsi-benchmark.mjs",
      "src/../checks/rsi-benchmark.mjs",
      "CHECKS\\RSI-BENCHMARK.MJS",
      "UI/Contracts.JS",
      "SRC/Partition.MJS",
      "../checks/rsi-benchmark.mjs",
      "/etc/passwd",
    ]) {
      assert.equal(touchesProtectedHarness([evasive]), true, `expected protected harness match for "${evasive}"`);
    }
    assert.equal(touchesProtectedHarness(["src/routing.mjs"]), false);

    // 2. Setup a temp repo containing baseline harness files to test committed edits, renames, deletions, and trial worktree fail-closed
    const { repo, run } = initTempGitRepo();
    mkdirSync(path.join(repo, "checks"), { recursive: true });
    mkdirSync(path.join(repo, "src"), { recursive: true });
    mkdirSync(path.join(repo, "ui"), { recursive: true });
    writeFileSync(path.join(repo, "checks", "rsi-benchmark.mjs"), "export async function runRsiBenchmark() { return { score: 100, maxScore: 100, regressions: 0 }; }\n", "utf8");
    writeFileSync(path.join(repo, "src", "partition.mjs"), "export const OK = true;\n", "utf8");
    writeFileSync(path.join(repo, "ui", "contracts.js"), "export const SCHEMA_VERSION = 1;\n", "utf8");
    writeFileSync(path.join(repo, "src", "routing.mjs"), "export const ROUTE = 1;\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "baseline harness files");
    const baseHead = run("rev-parse", "HEAD").stdout.trim();

    const dataDir = makeTempDir("wave1-rsi-store");
    const store = new OverdriveStore(dataDir);
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });
    const handler = createToolHandler(store);

    const makeSeededCand = (id, branchName) =>
      store.upsertRsiCandidate({
        id,
        category: "self-modernize",
        targetRepo: repo,
        tier: "self_sandbox",
        title: `Candidate ${id}`,
        rationale: "Hardening test",
        evidenceRefs: ["test:wave1"],
        status: "proposed",
        baselineScore: 100,
        candidateScore: null,
        regressions: 0,
        touchesHarness: false,
        humanApproved: false,
        branchName,
        proposer: { family: "google", modelId: "gemini-4-carbon" },
        metadata: { touchesFiles: ["src/routing.mjs"] },
      });

    // 2a. Negative control: committed edit of src/partition.mjs on targetBranch fails closed and leaves HEAD untouched
    run("checkout", "-b", "rsi/tamper-edit");
    writeFileSync(path.join(repo, "src", "partition.mjs"), "export const OK = false;\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "sneaky edit to partition.mjs");
    const editTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");

    makeSeededCand("cand-tamper-edit", "rsi/tamper-edit");
    // Even if verification ran against branch, cycle detects protected harness edit via git diff --raw -z -M
    const tamperCycle = await runRsiVerificationCycle(store, "cand-tamper-edit", {
      worktreeRoot: repo,
      sourceBranch: "rsi/tamper-edit",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(tamperCycle.ok, false);
    assert.equal(tamperCycle.candidate.touchesHarness, true);
    assert.equal(tamperCycle.candidate.status, "rejected");

    // Force an audited DB row pointing at tamper-edit branch to prove promoteRsiCandidate's independent git diff gate rejects it!
    store.upsertRsiCandidate({
      ...store.getRsiCandidate("cand-tamper-edit"),
      status: "audited",
      touchesHarness: false,
      candidateScore: 100,
      regressions: 0,
      audit: {
        verdict: "approve",
        auditKind: "external_model_receipt",
        modelExecuted: true,
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        commitSha: editTip,
        diffSha256: "e".repeat(64),
      },
      metadata: { verifiedCommitSha: editTip, verifiedDiffSha256: "e".repeat(64) },
    });
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-tamper-edit", { repoRoot: repo, applyGitMerge: true, sourceBranch: "rsi/tamper-edit" }),
      /protected evaluator\/harness paths/i,
    );
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), baseHead);

    // 2b. Negative control: committed rename of checks/rsi-benchmark.mjs fails closed in promoteRsiCandidate
    run("checkout", "-b", "rsi/tamper-rename");
    run("mv", "checks/rsi-benchmark.mjs", "checks/renamed-bench.mjs");
    run("commit", "-m", "sneaky rename of benchmark");
    const renameTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");

    makeSeededCand("cand-tamper-rename", "rsi/tamper-rename");
    store.upsertRsiCandidate({
      ...store.getRsiCandidate("cand-tamper-rename"),
      status: "audited",
      touchesHarness: false,
      candidateScore: 100,
      regressions: 0,
      audit: {
        verdict: "approve",
        auditKind: "external_model_receipt",
        modelExecuted: true,
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        commitSha: renameTip,
        diffSha256: "f".repeat(64),
      },
      metadata: { verifiedCommitSha: renameTip, verifiedDiffSha256: "f".repeat(64) },
    });
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-tamper-rename", { repoRoot: repo, applyGitMerge: true, sourceBranch: "rsi/tamper-rename" }),
      /protected evaluator\/harness paths/i,
    );
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), baseHead);

    // 2c. Negative control: committed deletion of ui/contracts.js fails closed without falling back to git diff --check HEAD
    run("checkout", "-b", "rsi/tamper-delete");
    run("rm", "ui/contracts.js");
    run("commit", "-m", "delete ui/contracts.js");
    const deleteTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");

    makeSeededCand("cand-tamper-delete", "rsi/tamper-delete");
    store.upsertRsiCandidate({
      ...store.getRsiCandidate("cand-tamper-delete"),
      status: "audited",
      touchesHarness: false,
      candidateScore: 100,
      regressions: 0,
      audit: {
        verdict: "approve",
        auditKind: "external_model_receipt",
        modelExecuted: true,
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        commitSha: deleteTip,
        diffSha256: "0".repeat(64),
      },
      metadata: { verifiedCommitSha: deleteTip, verifiedDiffSha256: "0".repeat(64) },
    });
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-tamper-delete", { repoRoot: repo, applyGitMerge: true, sourceBranch: "rsi/tamper-delete" }),
      /protected evaluator\/harness paths|missing required harness/i,
    );
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), baseHead);

    // 2c-ii. Negative control: trial worktree missing ui/contracts.js when baseline has src/partition.mjs fails closed (no git diff --check fallback!)
    const partialHarnessRepo = initTempGitRepo();
    mkdirSync(path.join(partialHarnessRepo.repo, "src"), { recursive: true });
    writeFileSync(path.join(partialHarnessRepo.repo, "src", "partition.mjs"), "export const P = 1;\n", "utf8");
    writeFileSync(path.join(partialHarnessRepo.repo, "src", "routing.mjs"), "export const R = 1;\n", "utf8");
    partialHarnessRepo.run("add", "-A");
    partialHarnessRepo.run("commit", "-m", "partial harness baseline");
    const partialBase = partialHarnessRepo.run("rev-parse", "HEAD").stdout.trim();
    partialHarnessRepo.run("checkout", "-b", "rsi/partial-clean");
    writeFileSync(path.join(partialHarnessRepo.repo, "src", "routing.mjs"), "export const R = 2;\n", "utf8");
    partialHarnessRepo.run("add", "-A");
    partialHarnessRepo.run("commit", "-m", "clean routing edit");
    partialHarnessRepo.run("checkout", "-");

    store.upsertRsiCandidate({
      id: "cand-partial-harness",
      category: "self-modernize",
      targetRepo: partialHarnessRepo.repo,
      tier: "self_sandbox",
      title: "Partial harness fail-closed test",
      rationale: "Prove missing harness file never falls back to git diff --check",
      evidenceRefs: ["test:partial"],
      status: "proposed",
      baselineScore: 100,
      candidateScore: null,
      regressions: 0,
      touchesHarness: false,
      branchName: "rsi/partial-clean",
      proposer: { family: "google", modelId: "gemini-4-carbon" },
      metadata: { touchesFiles: ["src/routing.mjs"] },
    });
    const partCyc = await runRsiVerificationCycle(store, "cand-partial-harness", {
      worktreeRoot: partialHarnessRepo.repo,
      sourceBranch: "rsi/partial-clean",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    await submitRsiAuditReceipt(store, "cand-partial-harness", {
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: partCyc.auditChallenge.token,
      commitSha: partCyc.auditChallenge.commitSha,
      diffSha256: partCyc.auditChallenge.diffSha256,
      rawOutputDigest: "9".repeat(64),
    });
    await assert.rejects(
      () =>
        promoteRsiCandidate(store, "cand-partial-harness", {
          repoRoot: partialHarnessRepo.repo,
          applyGitMerge: true,
          sourceBranch: "rsi/partial-clean",
        }),
      /missing required harness file/i,
    );
    assert.equal(partialHarnessRepo.run("rev-parse", "HEAD").stdout.trim(), partialBase);

    // 2c-iii. Negative control: committed git symlink (mode 120000) pointing to checks/rsi-benchmark.mjs fails closed
    run("checkout", "-b", "rsi/tamper-symlink");
    const blobRes = spawnSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      input: "checks/rsi-benchmark.mjs",
    });
    assert.equal(blobRes.status, 0);
    run("update-index", "--add", "--cacheinfo", `120000,${blobRes.stdout.trim()},src/evil-link.mjs`);
    run("commit", "-m", "commit symlink pointing to protected harness");
    const symTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");
    makeSeededCand("cand-tamper-symlink", "rsi/tamper-symlink");
    const symCycle = await runRsiVerificationCycle(store, "cand-tamper-symlink", {
      worktreeRoot: repo,
      sourceBranch: "rsi/tamper-symlink",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(symCycle.ok, false);
    assert.equal(symCycle.candidate.touchesHarness, true);
    assert.equal(symCycle.candidate.status, "rejected");
    store.upsertRsiCandidate({
      ...store.getRsiCandidate("cand-tamper-symlink"),
      status: "audited",
      touchesHarness: false,
      candidateScore: 100,
      regressions: 0,
      audit: {
        verdict: "approve",
        auditKind: "external_model_receipt",
        modelExecuted: true,
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        commitSha: symTip,
        diffSha256: "8".repeat(64),
      },
      metadata: { verifiedCommitSha: symTip, verifiedDiffSha256: "8".repeat(64) },
    });
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-tamper-symlink", { repoRoot: repo, applyGitMerge: true, sourceBranch: "rsi/tamper-symlink" }),
      /protected evaluator\/harness paths/i,
    );
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), baseHead);

    // 2d. Clean branch -> TOCTOU move after audit fails closed; clean audit -> promote -> reject re-promotion & reject bad rollback
    run("checkout", "-b", "rsi/clean-branch");
    writeFileSync(path.join(repo, "src", "routing.mjs"), "export const ROUTE = 2;\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "clean routing upgrade");
    const cleanTip1 = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");

    makeSeededCand("cand-clean", "rsi/clean-branch");
    const cleanCyc = await runRsiVerificationCycle(store, "cand-clean", {
      worktreeRoot: repo,
      sourceBranch: "rsi/clean-branch",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(cleanCyc.candidate.status, "evaluated_pending_audit");
    assert.equal(cleanCyc.auditChallenge.commitSha, cleanTip1);

    await submitRsiAuditReceipt(store, "cand-clean", {
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: cleanCyc.auditChallenge.token,
      commitSha: cleanCyc.auditChallenge.commitSha,
      diffSha256: cleanCyc.auditChallenge.diffSha256,
      rawOutputDigest: "1".repeat(64),
    });

    // TOCTOU: move rsi/clean-branch to a new commit AFTER audit -> promote MUST reject commitSha mismatch!
    run("checkout", "rsi/clean-branch");
    writeFileSync(path.join(repo, "src", "routing.mjs"), "export const ROUTE = 999;\n", "utf8");
    run("add", "-A");
    run("commit", "-m", "post-audit mutation");
    const mutatedTip = run("rev-parse", "HEAD").stdout.trim();
    run("checkout", "-");
    assert.notEqual(mutatedTip, cleanTip1);

    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-clean", { repoRoot: repo, applyGitMerge: true, sourceBranch: "rsi/clean-branch" }),
      /does not match audited commitSha/i,
    );
    assert.equal(run("rev-parse", "HEAD").stdout.trim(), baseHead);

    // Reset branch back to audited cleanTip1, test caller-supplied prePromoteCommit rejection on JS, HTTP, and MCP, and invalid repoRoot rejection
    run("branch", "-f", "rsi/clean-branch", cleanTip1);
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-clean", { repoRoot: repo, prePromoteCommit: "deadbeef" }),
      /prePromoteCommit is forbidden/i,
    );
    await assert.rejects(
      () => handler("overdrive_rsi_promote", { candidateId: "cand-clean", repoRoot: repo, prePromoteCommit: "deadbeef" }),
      /prePromoteCommit is forbidden/i,
    );
    const httpPreProm = await fetch(`${srv.origin}/api/rsi/candidates/cand-clean/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token },
      body: JSON.stringify({ repoRoot: repo, prePromoteCommit: "deadbeef" }),
    });
    assert.equal(httpPreProm.status, 400);

    // Invalid non-git repoRoot MUST fail closed (no fallback to DEFAULT_REPO_ROOT or synthetic hash!)
    const nonGitDir = makeTempDir("non-git-dir");
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-clean", { repoRoot: nonGitDir }),
      /Cannot resolve git HEAD/i,
    );

    // Use a minimal git repo without benchmark harness to test real ff-merge + re-promotion rejection + rollback guards
    const minRepo = initTempGitRepo();
    minRepo.run("checkout", "-b", "rsi/min-clean");
    writeFileSync(path.join(minRepo.repo, "FEATURE.md"), "ok\n", "utf8");
    minRepo.run("add", "-A");
    minRepo.run("commit", "-m", "clean feature");
    const minTip = minRepo.run("rev-parse", "HEAD").stdout.trim();
    minRepo.run("checkout", "-");

    makeSeededCand("cand-min", "rsi/min-clean");
    const minCyc = await runRsiVerificationCycle(store, "cand-min", {
      worktreeRoot: minRepo.repo,
      sourceBranch: "rsi/min-clean",
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    await submitRsiAuditReceipt(store, "cand-min", {
      auditorFamily: "openai",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: minCyc.auditChallenge.token,
      commitSha: minCyc.auditChallenge.commitSha,
      diffSha256: minCyc.auditChallenge.diffSha256,
      rawOutputDigest: "2".repeat(64),
    });

    const minProm = await promoteRsiCandidate(store, "cand-min", {
      repoRoot: minRepo.repo,
      applyGitMerge: true,
      sourceBranch: "rsi/min-clean",
    });
    assert.equal(minProm.mergeState, "merged_ff_only");
    assert.equal(minProm.mergedCommit, minTip);

    // Re-promotion of already-promoted candidate MUST fail closed
    await assert.rejects(
      () => promoteRsiCandidate(store, "cand-min", { repoRoot: minRepo.repo }),
      /must be in "audited" state/i,
    );

    // Metadata-only rollback (applyGitReset: false) MUST be refused for merged_ff_only promotions
    await assert.rejects(
      () => rollbackRsiCandidate(store, "cand-min", { repoRoot: minRepo.repo, applyGitReset: false }),
      /applyGitReset: true/i,
    );

    // If another commit lands on HEAD after merge, HEAD !== mergedCommit MUST refuse git reset --hard
    writeFileSync(path.join(minRepo.repo, "EXTRA.md"), "extra commit after promote\n", "utf8");
    minRepo.run("add", "-A");
    minRepo.run("commit", "-m", "later unrelated commit");
    await assert.rejects(
      () => rollbackRsiCandidate(store, "cand-min", { repoRoot: minRepo.repo, applyGitReset: true }),
      /does not match promoted mergedCommit/i,
    );
  });

  it("enforces challenge-bound audit receipts, strict JSON verdict parsing, case-insensitive cross-family guards, and local fleet CLI fallback", async () => {
    // 1. Strict JSON-only parseCrossFamilyAuditOutput negative controls
    for (const badText of [
      "",
      "APPROVE",
      "REJECT",
      "Do not APPROVE",
      "Cannot APPROVE this patch",
      "I would never APPROVE this change.",
      '{"verdict":"maybe","notes":"uncertain"}',
      "Prose before {\"verdict\":\"approve\",\"notes\":\"hidden\"}",
    ]) {
      assert.equal(parseCrossFamilyAuditOutput(badText), null, `expected null for "${badText}"`);
    }
    const okJson = parseCrossFamilyAuditOutput('{"verdict":"approve","notes":"clean diff","commitSha":"abcdef1"}', {
      expectedCommitSha: "abcdef1234567890abcdef1234567890abcdef12",
    });
    assert.equal(okJson?.verdict, "approve");
    const okFenced = parseCrossFamilyAuditOutput('```json\n{"verdict":"reject","notes":"unsafe"}\n```');
    assert.equal(okFenced?.verdict, "reject");
    assert.equal(
      parseCrossFamilyAuditOutput('{"verdict":"approve","commitSha":"1111111"}', {
        expectedCommitSha: "2222222222222222222222222222222222222222",
      }),
      null,
    );

    // 2. validateRsiCandidate fail-closed checks (mixed-case same-family, missing auditorFamily, strictAudit omitted modelExecuted)
    const baseCand = {
      id: "c-strict",
      category: "routing",
      targetRepo: "overdrive",
      tier: "self_sandbox",
      title: "Strict audit test",
      rationale: "test",
      evidenceRefs: ["test"],
      status: "promoted",
      baselineScore: 100,
      candidateScore: 100,
      regressions: 0,
      touchesHarness: false,
      prePromoteCommit: "abcdef1234567890abcdef1234567890abcdef12",
      proposer: { family: "Google", modelId: "gemini-4-carbon" },
      audit: { verdict: "approve", auditorFamily: "google", auditorModel: "gemini-4-hydrogen", modelExecuted: true },
    };
    assert.equal(validateRsiCandidate(baseCand).ok, false, "mixed-case same-family must fail");
    assert.equal(
      validateRsiCandidate({ ...baseCand, audit: { verdict: "approve", modelExecuted: true } }).ok,
      false,
      "missing auditorFamily must fail",
    );
    assert.equal(
      validateRsiCandidate(
        {
          ...baseCand,
          proposer: { family: "google", modelId: "gemini-4-carbon" },
          audit: { verdict: "approve", auditorFamily: "openai", auditorModel: "gpt-6-astra" },
        },
        { strictAudit: true },
      ).ok,
      false,
      "strictAudit must fail when modelExecuted/commitSha/diffSha256 are omitted",
    );

    // 3. Challenge token bypass & replay negative controls across JS, HTTP, and MCP
    const { repo } = initTempGitRepo();
    const store = new OverdriveStore(makeTempDir("wave1-audit-store"));
    const srv = await startStudioServer(store, { port: 0, fixedPort: false });
    cleanupFns.push(async () => {
      await srv.close();
      store.close();
    });
    const handler = createToolHandler(store);

    store.upsertRsiCandidate({
      id: "cand-audit-sec",
      category: "routing",
      targetRepo: repo,
      tier: "self_sandbox",
      title: "Audit security candidate",
      rationale: "Verify challenge binding",
      evidenceRefs: ["test:audit"],
      status: "proposed",
      baselineScore: 100,
      candidateScore: null,
      regressions: 0,
      touchesHarness: false,
      proposer: { family: "google", modelId: "gemini-4-carbon" },
      metadata: { touchesFiles: ["README.md"] },
    });

    // Rejects audit submission while candidate is still "proposed" (non-pending state)
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: "v1.fake.fake.fake",
          commitSha: "a".repeat(40),
          diffSha256: "b".repeat(64),
          rawOutputDigest: "c".repeat(64),
        }),
      /evaluated_pending_audit/i,
    );

    const cyc = await runRsiVerificationCycle(store, "cand-audit-sec", {
      worktreeRoot: repo,
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    const ch = cyc.auditChallenge;
    assert.ok(ch && ch.token.startsWith("v1."));

    // Signing secret must never leak into candidate metadata or RSI overview
    const ovStr = JSON.stringify(getRsiOverview(store, { repoRoot: repo }));
    assert.equal(ovStr.includes(ch.token), false, "raw challenge token must not leak into overview metadata");

    // Omitted modelExecuted rejected on JS, HTTP, and MCP
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
          rawOutputDigest: "3".repeat(64),
        }),
      /modelExecuted: true/i,
    );
    await assert.rejects(
      () =>
        handler("overdrive_rsi_audit", {
          candidateId: "cand-audit-sec",
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
          rawOutputDigest: "3".repeat(64),
        }),
      /modelExecuted: true/i,
    );
    const httpNoModelExec = await fetch(`${srv.origin}/api/rsi/candidates/cand-audit-sec/audit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Overdrive-Token": srv.token },
      body: JSON.stringify({
        auditorFamily: "openai",
        auditorModel: "gpt-6-astra",
        verdict: "approve",
        challengeToken: ch.token,
        commitSha: ch.commitSha,
        diffSha256: ch.diffSha256,
        rawOutputDigest: "3".repeat(64),
      }),
    });
    assert.equal(httpNoModelExec.status, 400);

    // Forged challengeToken rejected
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: `${ch.token.slice(0, -4)}ffff`,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
          rawOutputDigest: "3".repeat(64),
        }),
      /challengeToken/i,
    );

    // Wrong commitSha & wrong diffSha256 rejected
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: ch.token,
          commitSha: "f".repeat(40),
          diffSha256: ch.diffSha256,
          rawOutputDigest: "3".repeat(64),
        }),
      /commitSha/i,
    );
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: "0".repeat(64),
          rawOutputDigest: "3".repeat(64),
        }),
      /diffSha256/i,
    );

    // Mixed-case same-family auditor rejected
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "GOOGLE",
          auditorModel: "gemini-4-hydrogen",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
          rawOutputDigest: "3".repeat(64),
        }),
      /Cross-family audit requires/i,
    );

    // Missing rawOutputDigest rejected
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
        }),
      /rawOutputDigest/i,
    );

    // Valid challenge-bound submission succeeds once, then REPLAY of same token MUST fail!
    const goodReceipt = await submitRsiAuditReceipt(store, "cand-audit-sec", {
      auditorFamily: "OpenAI",
      auditorModel: "gpt-6-astra",
      verdict: "approve",
      modelExecuted: true,
      challengeToken: ch.token,
      commitSha: ch.commitSha,
      diffSha256: ch.diffSha256,
      rawOutputDigest: "4".repeat(64),
    });
    assert.equal(goodReceipt.ok, true);
    assert.equal(goodReceipt.candidate.audit.auditorFamily, "openai");

    // Force status back to evaluated_pending_audit to prove consumed challenge cannot be replayed!
    store.upsertRsiCandidate({ ...store.getRsiCandidate("cand-audit-sec"), status: "evaluated_pending_audit" });
    await assert.rejects(
      () =>
        submitRsiAuditReceipt(store, "cand-audit-sec", {
          auditorFamily: "openai",
          auditorModel: "gpt-6-astra",
          verdict: "approve",
          modelExecuted: true,
          challengeToken: ch.token,
          commitSha: ch.commitSha,
          diffSha256: ch.diffSha256,
          rawOutputDigest: "4".repeat(64),
        }),
      /consumed|replayed/i,
    );

    // 4. Local cross-family fleet CLI fallback when connect-anything is absent + negated prose fails closed
    const negProseCycle = await runRsiVerificationCycle(store, "cand-audit-sec", {
      worktreeRoot: repo,
      runCrossFamilyAudit: true,
      connectAnythingPath: path.join(repo, "nonexistent-connect-anything.mjs"),
      fleet: { harnesses: { codex: { installed: true, family: "openai" } } },
      localCliRunner: async () => ({ status: 0, stdout: "Do not APPROVE this patch!", stderr: "" }),
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(negProseCycle.readyToPromote, false);
    assert.equal(negProseCycle.candidate.status, "evaluated_pending_audit");

    let localPromptSeen = "";
    const localCliCycle = await runRsiVerificationCycle(store, "cand-audit-sec", {
      worktreeRoot: repo,
      runCrossFamilyAudit: true,
      connectAnythingPath: path.join(repo, "nonexistent-connect-anything.mjs"),
      fleet: { harnesses: { codex: { installed: true, family: "openai" } } },
      localCliRunner: async ({ cli, prompt, commitSha, challengeNonce }) => {
        localPromptSeen = prompt;
        assert.equal(cli.id, "codex");
        return {
          status: 0,
          stdout: JSON.stringify({ verdict: "approve", notes: "Local codex CLI approved", commitSha, challengeNonce }),
          stderr: "",
        };
      },
      evaluatorFn: async () => ({ score: 100, regressions: 0 }),
    });
    assert.equal(localCliCycle.readyToPromote, true);
    assert.equal(localCliCycle.candidate.status, "audited");
    assert.equal(localCliCycle.candidate.audit.auditKind, "local_fleet_cli_model");
    assert.equal(localCliCycle.candidate.audit.auditorFamily, "openai");
    assert.ok(localPromptSeen.includes(localCliCycle.candidate.audit.commitSha));
    assert.ok(localPromptSeen.includes(localCliCycle.candidate.audit.diffSha256));
  });
});
