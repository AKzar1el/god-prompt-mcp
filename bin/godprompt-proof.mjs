#!/usr/bin/env node
/**
 * Optional, local-only GodPrompt evidence bridge. Node 22+, zero dependencies.
 * The public Cloudflare MCP never imports or executes this file.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewWorkEvidence } from "../dist/work-contract.js";
import { McpContractAuditSchema, reviewMcpToolContracts } from "../dist/mcp-contract-audit.js";
import {
  codexifyEvidence, validateWorkContractEnvelope, CODEXIFY_BUNDLE_SCHEMA,
} from "../dist/codexify-evidence.js";

export { codexifyEvidence };

export const BUNDLE_SCHEMA = CODEXIFY_BUNDLE_SCHEMA;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_FEEDBACK_BYTES = 256 * 1024;
const MAX_PAGES = 3;

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}
function fail(message) {
  throw new Error(message);
}
export async function readSmallJson(filename) {
  const bytes = await readFile(filename);
  if (bytes.length > MAX_JSON_BYTES) fail("Input JSON exceeds the 256 KiB limit");
  return JSON.parse(bytes.toString("utf8"));
}

// Read only the caller's explicit snapshot, without unbounded allocation or path/JSON echo.
async function readMcpContractSnapshot(filename, fingerprint = false) {
  const before = await lstat(filename).catch(() => fail("Cannot read MCP contract snapshot"));
  if (!before.isFile()) fail("MCP contract snapshot must be an ordinary file");
  if (before.size > MAX_JSON_BYTES) fail("MCP contract snapshot exceeds the 256 KiB limit");
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    .catch(() => fail("Cannot open MCP contract snapshot"));
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) {
      fail("MCP contract snapshot changed while opening");
    }
    bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      fail("MCP contract snapshot changed while reading");
    }
    bytes = bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
  try {
    const snapshot = JSON.parse(bytes.toString("utf8"));
    return { snapshot, ...(fingerprint ? { sha256: sha256(bytes) } : {}) };
  }
  catch { fail("MCP contract snapshot must contain valid JSON"); }
}

const isMcpSnapshotRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
function parseMcpContractSnapshot(snapshot, inventoryLabel = null) {
  const invalidEnvelope = () => fail("Expected a successful native tools/list result or JSON-RPC response");
  if (!isMcpSnapshotRecord(snapshot)) invalidEnvelope();
  let result = snapshot;
  if (["jsonrpc", "result", "error"].some(key => Object.hasOwn(snapshot, key))) {
    if (snapshot.jsonrpc !== "2.0" || Object.hasOwn(snapshot, "error") || Object.hasOwn(snapshot, "tools") ||
        !["string", "number"].includes(typeof snapshot.id) || !isMcpSnapshotRecord(snapshot.result)) invalidEnvelope();
    result = snapshot.result;
  }
  if (!Array.isArray(result.tools)) invalidEnvelope();
  if (Object.hasOwn(result, "nextCursor") || (result !== snapshot && Object.hasOwn(snapshot, "nextCursor"))) {
    fail("Supply one complete tools/list inventory; paginated snapshots are not supported");
  }
  if (result.tools.length < 1 || result.tools.length > 40) fail("MCP contract snapshot must contain 1 to 40 tools");
  const seenNames = new Set();
  return result.tools.map((tool, i) => {
    const malformed = () => fail(`Malformed or unsupported native tool contract at position ${i + 1}`);
    if (!isMcpSnapshotRecord(tool) || Object.hasOwn(tool, "input_schema") || Object.hasOwn(tool, "output_schema")) malformed();
    const normalized = { name: tool.name, description: tool.description,
      input_schema: tool.inputSchema, output_schema: tool.outputSchema };
    if (Object.hasOwn(tool, "annotations")) {
      if (!isMcpSnapshotRecord(tool.annotations)) malformed();
      const annotations = {};
      for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        if (Object.hasOwn(tool.annotations, key)) annotations[key] = tool.annotations[key];
      }
      if (Object.keys(annotations).length) normalized.annotations = annotations;
    }
    const parsed = McpContractAuditSchema.safeParse({ tools: [normalized] });
    if (!parsed.success || (inventoryLabel && tool.name !== parsed.data.tools[0].name)) malformed();
    const contract = parsed.data.tools[0];
    if (inventoryLabel) {
      if (seenNames.has(contract.name)) fail(`Duplicate tool name in ${inventoryLabel} inventory at position ${i + 1}`);
      seenNames.add(contract.name);
    }
    return contract;
  });
}

const contractFields = [
  ["description", "description"], ["input_schema", "inputSchema"],
  ["output_schema", "outputSchema"], ["annotations", "annotations"],
];

// JSON object key order is irrelevant; array order is deliberately retained.
// Use an explicit stack so a deeply nested but size-bounded schema cannot overflow recursion.
function sameContractValue(left, right) {
  const pending = [[left, right]];
  while (pending.length) {
    const [a, b] = pending.pop();
    if (a === b) continue;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object" ||
        Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(b, key)) return false;
      pending.push([a[key], b[key]]);
    }
  }
  return true;
}

function compareMcpContractAuditHints(before, after, changed, added) {
  const baselineEntries = [...before.values()], currentEntries = [...after.values()];
  const introduced = [], noLongerReported = [], limitedTools = [];
  let reviewedChanged = 0, reviewedAdded = 0;
  for (const { baseline_tool_index: baselineIndex, current_tool_index: currentIndex } of [
    ...changed, ...added.map(entry => ({ ...entry, baseline_tool_index: null })),
  ]) {
    // Per-tool review avoids the catalog-wide finding cap obscuring another tool's hints.
    const previous = baselineIndex === null ? null : reviewMcpToolContracts([baselineEntries[baselineIndex - 1].tool]);
    const next = reviewMcpToolContracts([currentEntries[currentIndex - 1].tool]);
    const positions = { baseline_tool_index: baselineIndex, current_tool_index: currentIndex };
    if (previous?.truncated || next.truncated) {
      limitedTools.push({ ...positions, baseline_truncated: previous?.truncated ?? false, current_truncated: next.truncated });
      continue;
    }
    if (previous) reviewedChanged++;
    else reviewedAdded++;
    const oldIssues = previous?.issues ?? [];
    const oldCodes = new Set(oldIssues.map(issue => issue.code));
    const newCodes = new Set(next.issues.map(issue => issue.code));
    const indexed = ({ code, severity, advice }) => ({ ...positions, code, severity, advice });
    introduced.push(...next.issues.filter(issue => !oldCodes.has(issue.code)).map(indexed));
    noLongerReported.push(...oldIssues.filter(issue => !newCodes.has(issue.code)).map(indexed));
  }
  const cap = 80;
  const rank = { high: 0, medium: 1, low: 2 };
  const limit = issues => issues.length > cap ? issues.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, cap) : issues;
  const omittedIntroduced = Math.max(0, introduced.length - cap);
  const omittedNoLongerReported = Math.max(0, noLongerReported.length - cap);
  return {
    reviewed_changed_tools: reviewedChanged, reviewed_added_tools: reviewedAdded,
    introduced: limit(introduced), no_longer_reported: limit(noLongerReported), limited_tools: limitedTools,
    omitted_introduced: omittedIntroduced, omitted_no_longer_reported: omittedNoLongerReported,
    truncated: limitedTools.length > 0 || omittedIntroduced > 0 || omittedNoLongerReported > 0,
    warning: "Heuristic hint-code differences for structurally changed matched tools and added tools only. Removed tools are not repairs. Coverage-limited tools are excluded; absent hints do not prove safety, compatibility or fixed behavior.",
  };
}

function compareMcpContractSnapshots(baseline, current, auditDelta = false) {
  const index = (snapshot, label) => {
    const tools = parseMcpContractSnapshot(snapshot, label);
    const byName = new Map();
    for (const [i, tool] of tools.entries()) {
      byName.set(tool.name, { tool, position: i + 1 });
    }
    return byName;
  };
  const before = index(baseline, "baseline");
  const after = index(current, "current");
  const added = [], removed = [], changed = [];
  for (const [name, entry] of before) {
    const next = after.get(name);
    if (!next) {
      removed.push({ baseline_tool_index: entry.position });
      continue;
    }
    const fields = contractFields.filter(([key]) => !sameContractValue(entry.tool[key], next.tool[key]))
      .map(([, label]) => label);
    if (fields.length) changed.push({ baseline_tool_index: entry.position, current_tool_index: next.position, fields });
  }
  for (const [name, entry] of after) {
    if (!before.has(name)) added.push({ current_tool_index: entry.position });
  }
  return {
    baseline_tools: before.size, current_tools: after.size,
    matched_tools: before.size - removed.length,
    identical_within_scope: added.length + removed.length + changed.length === 0,
    compared_fields: contractFields.map(([, label]) => label), added, removed, changed,
    ...(auditDelta ? { audit_delta: compareMcpContractAuditHints(before, after, changed, added) } : {}),
    independently_verified: false,
    warning: "Caller-supplied snapshots only. Structural differences are not compatibility or live server behavior verdicts. Other tool metadata is not compared.",
  };
}
function makeBundle(adapter, contract, changedFiles, checks, gaps, provenance) {
  return {
    schema: BUNDLE_SCHEMA,
    adapter,
    provenance,
    review_input: {
      contract,
      changed_files: changedFiles,
      operations_performed: [],
      checks,
      acceptance: [],
      observations: [],
      human_review_reported: false,
    },
    gaps: [...new Set(gaps)],
    independently_verified: false,
    completion_authorized: false,
    warning: "Caller-supplied exports and GitHub check names are not proof that contracted commands ran. Acceptance, complete diff, approvals and original outputs require independent review. Never send private evidence to the public MCP.",
  };
}
function validateRepo(repo, sha) {
  const segments = typeof repo === "string" ? repo.split("/") : [];
  if (segments.length !== 2 || segments.some((s) => !/^[A-Za-z0-9_.-]{1,100}$/.test(s) || s === "." || s === "..")) {
    fail("Repository must be owner/name");
  }
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) fail("Use an exact 40-character lowercase commit SHA");
}
async function githubJson(url, fetchImpl) {
  if (new URL(url).origin !== "https://api.github.com") fail("GitHub API origin mismatch");
  // Only the actual network adapter needs credentials. Never pass a token to
  // caller-injected fetch handlers (including the offline connector snapshot).
  const token = fetchImpl === fetch ? process.env.GITHUB_TOKEN : null;
  const response = await fetchImpl(url, {
    headers: {
      "Accept": "application/vnd.github+json",
      "User-Agent": "godprompt-proof-bridge",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) fail("GitHub API HTTP " + response.status + " (credentials and response body withheld)");
  const body = await response.text();
  if (Buffer.byteLength(body) > 8 * 1024 * 1024) fail("GitHub response exceeds the safety limit");
  return {
    data: JSON.parse(body),
    hasNext: /rel="next"/.test(response.headers.get("link") || ""),
  };
}
export async function githubEvidence({ repo, sha, contract, mapping = {}, pr = null, fetchImpl = fetch }) {
  validateRepo(repo, sha);
  validateWorkContractEnvelope(contract);
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) fail("Expected a VC-ID-to-check-name JSON map");
  const base = "https://api.github.com/repos/" + repo;
  const gaps = [];
  if (pr !== null && (!Number.isInteger(pr) || pr < 1 || pr > 1000000)) fail("PR must be a positive integer");
  const files = [];
  let completeFiles = true;
  let prFileCountExpected = null;
  let prFileCountObserved = null;
  const recordFile = (entry) => {
    if (!entry || typeof entry.filename !== "string") fail("GitHub file list contains an invalid path");
    files.push(entry.filename);
    if (entry.status === "renamed" && typeof entry.previous_filename === "string") files.push(entry.previous_filename);
  };
  if (pr === null) {
    gaps.push("SINGLE_COMMIT_DIFF_ONLY_NOT_FULL_PR");
    for (let page = 1; page <= MAX_PAGES; page++) {
      const item = await githubJson(base + "/commits/" + sha + "?per_page=100&page=" + page, fetchImpl);
      if (item.data.sha !== sha || !Array.isArray(item.data.files)) fail("GitHub commit SHA or file list mismatch");
      for (const entry of item.data.files) recordFile(entry);
      if (!item.hasNext) break;
      if (page === MAX_PAGES) {
        completeFiles = false;
        gaps.push("COMMIT_FILE_LIST_TRUNCATED");
      }
    }
  } else {
    const pullUrl = base + "/pulls/" + pr;
    const before = await githubJson(pullUrl, fetchImpl);
    if (before.data.number !== pr || before.data.head?.sha !== sha) fail("GitHub PR head SHA mismatch");
    const validCount = count => Number.isSafeInteger(count) && count >= 0;
    prFileCountExpected = validCount(before.data.changed_files) ? before.data.changed_files : null;
    const seenFilenames = new Set();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const item = await githubJson(pullUrl + "/files?per_page=100&page=" + page, fetchImpl);
      if (!Array.isArray(item.data)) fail("GitHub PR files response malformed");
      for (const entry of item.data) {
        recordFile(entry);
        if (seenFilenames.has(entry.filename)) {
          completeFiles = false;
          gaps.push("PR_FILE_LIST_DUPLICATE");
        }
        seenFilenames.add(entry.filename);
      }
      if (!item.hasNext) break;
      if (page === MAX_PAGES) {
        completeFiles = false;
        gaps.push("PR_FILE_LIST_TRUNCATED");
      }
    }
    const after = await githubJson(pullUrl, fetchImpl);
    if (after.data.number !== pr || after.data.head?.sha !== sha) fail("GitHub PR head moved while collecting evidence");
    // Count unique current file entries, not the additional old paths retained for renames.
    prFileCountObserved = seenFilenames.size;
    if (prFileCountExpected === null || !validCount(after.data.changed_files)) {
      completeFiles = false;
      gaps.push("PR_FILE_COUNT_UNVERIFIED");
    } else if (after.data.changed_files !== prFileCountExpected) {
      completeFiles = false;
      gaps.push("PR_FILE_COUNT_CHANGED");
    }
    if (prFileCountExpected !== null && prFileCountObserved !== prFileCountExpected) {
      completeFiles = false;
      gaps.push("PR_FILE_LIST_INCOMPLETE");
    }
  }
  const runs = [];
  let completeRuns = true;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const item = await githubJson(base + "/commits/" + sha + "/check-runs?per_page=100&page=" + page, fetchImpl);
    if (!Array.isArray(item.data.check_runs)) fail("GitHub check-runs response malformed");
    for (const run of item.data.check_runs) {
      if (run.head_sha !== sha) fail("GitHub check-run head SHA mismatch");
      runs.push(run);
    }
    if (!item.hasNext) {
      if (Number.isInteger(item.data.total_count) && item.data.total_count > runs.length) {
        completeRuns = false;
        gaps.push("CHECK_RUNS_INCOMPLETE");
      }
      break;
    }
    if (page === MAX_PAGES) {
      completeRuns = false;
      gaps.push("CHECK_RUNS_TRUNCATED");
    }
  }
  const checks = [];
  const ids = {};
  for (const expected of contract.verification_commands) {
    const name = mapping[expected.id];
    if (typeof name !== "string" || !name.trim()) {
      gaps.push("CHECK_NOT_MAPPED:" + expected.id);
      continue;
    }
    const matches = runs.filter((run) => run.name === name);
    if (matches.length !== 1) {
      gaps.push((matches.length ? "AMBIGUOUS_CHECK:" : "CHECK_NOT_FOUND:") + expected.id);
      continue;
    }
    const run = matches[0];
    const passed = completeFiles && completeRuns && run.status === "completed" && run.conclusion === "success";
    const receipt = {
      id: expected.id,
      command: expected.command,
      exit_code: passed ? 0 : (!completeFiles || !completeRuns || run.status !== "completed" ? null : 1),
      source: "tool_output",
      evidence_excerpt: "GitHub check '" + name.slice(0, 100) + "' status=" + run.status + ", conclusion=" + run.conclusion + ", commit=" + sha.slice(0, 12) + ". Exact command execution NOT established.",
    };
    if (!passed) gaps.push("CHECK_NOT_SUCCESSFUL:" + expected.id);
    checks.push(receipt);
    ids[expected.id] = Number.isInteger(run.id) ? run.id : null;
  }
  gaps.push("ACCEPTANCE_REQUIRES_INDEPENDENT_EVIDENCE");
  if (!completeFiles) files.length = 0;
  return makeBundle("github_checks", contract, [...new Set(files)], checks, gaps, {
    provider: "github_rest_readonly",
    commit_sha: sha,
    diff_scope: pr === null ? "single_commit" : "pull_request",
    pull_request_number: pr,
    ...(pr === null ? {} : { pr_file_count_expected: prFileCountExpected, pr_file_count_observed: prFileCountObserved }),
    check_run_ids: ids,
    file_list_complete: completeFiles,
    check_run_list_complete: completeRuns,
  });
}
/**
 * Use a previously authorized GitHub connector export when no local GitHub
 * credential is available. Entirely offline; never claims authenticated proof.
 */
export async function githubSnapshotEvidence({ repo, sha, contract, mapping = {}, pr = null, snapshot }) {
  const sourceFiles = pr === null ? snapshot?.commit?.files : snapshot?.pr_files;
  if (!snapshot || typeof snapshot !== "object" || snapshot.complete !== true ||
      !snapshot.check_runs || !Array.isArray(snapshot.check_runs.check_runs) ||
      !Array.isArray(sourceFiles) ||
      (pr === null && !snapshot.commit) ||
      (pr !== null && (!snapshot.pull_request || snapshot.pull_request.number !== pr ||
                      snapshot.pull_request.head?.sha !== sha))) {
    fail("Snapshot must contain complete:true, matching commit or pull_request, files and check_runs");
  }
  if (sourceFiles.length > 100 ||
      (Number.isInteger(snapshot.check_runs.total_count) &&
       snapshot.check_runs.total_count !== snapshot.check_runs.check_runs.length) ||
      snapshot.check_runs.check_runs.length > 100) {
    fail("Snapshot might be paginated; collect complete results or use direct GitHub reads");
  }
  const fetchImpl = async (url) => {
    const data = url.includes("/check-runs?") ? snapshot.check_runs :
      pr !== null && url.includes("/pulls/" + pr + "/files?") ? snapshot.pr_files :
      pr !== null && url.endsWith("/pulls/" + pr) ? snapshot.pull_request :
      snapshot.commit;
    return new Response(JSON.stringify(data), { status: 200 });
  };
  const bundle = await githubEvidence({ repo, sha, contract, mapping, pr, fetchImpl });
  bundle.adapter = "github_connector_snapshot";
  bundle.provenance.provider = "caller_supplied_github_connector_snapshot";
  bundle.gaps.push("CONNECTOR_SNAPSHOT_PROVENANCE_NOT_AUTHENTICATED");
  return bundle;
}
/**
 * One opt-in evidence collection call. Reuses the existing pinned GitHub and
 * Codexify adapters; does not execute commands, merge scopes or authenticate text.
 */
export async function combinedEvidence({
  repo, sha, contract, mapping={}, pr=null, codexifyExport=null, snapshot=null, fetchImpl=fetch,
}) {
  const valid=validateWorkContractEnvelope(contract);
  if(!repo || !sha) fail("Combined evidence requires a pinned GitHub repository and commit");
  const github=snapshot
    ? await githubSnapshotEvidence({repo,sha,contract:valid,mapping,pr,snapshot})
    : await githubEvidence({repo,sha,contract:valid,mapping,pr,fetchImpl});
  const codex=codexifyExport===null ? null :
    await codexifyEvidence({contract:valid,exportData:codexifyExport});
  const gaps=[...github.gaps.map(x=>"github:"+x),...(codex?.gaps??[]).map(x=>"codexify:"+x)];
  const files=[...new Set([...(github.review_input.changed_files??[]),
    ...(codex?.review_input?.changed_files??[])])].sort();
  if(files.length>150) fail("Combined changed file list exceeds review safety limit");
  const grouped=new Map();
  for(const source of [{key:"github",checks:github.review_input.checks},
                        ...(codex?[{key:"codexify",checks:codex.review_input.checks}]:[])]) {
    for(const check of source.checks) {
      if(!grouped.has(check.id))grouped.set(check.id,[]);
      grouped.get(check.id).push({...check,provider:source.key});
    }
  }
  const checks=[];
  for(const expected of valid.verification_commands) {
    const options=grouped.get(expected.id)??[];
    if(!options.length){gaps.push("CHECK_NOT_OBSERVED:"+expected.id);continue;}
    if(options.some(x=>x.command!==expected.command)||options.some(x=>x.exit_code!==options[0].exit_code)){
      checks.push({id:expected.id,command:expected.command,exit_code:null,
        source:"self_report",evidence_excerpt:"Multiple sources disagree on command or exit status; reconcile original receipts."});
      gaps.push("CHECK_EVIDENCE_CONFLICT:"+expected.id);
      continue;
    }
    const best=options.find(x=>x.source==="tool_output")??options[0];
    checks.push({id:expected.id,command:expected.command,exit_code:best.exit_code,
      source:best.source,evidence_excerpt:"Concordant "+options.map(x=>x.provider).join("+")+
        " receipt; matched contract VC ID. Original outputs and execution must still be verified independently."});
    if(best.source!=="tool_output")gaps.push("CHECK_NOT_STRUCTURED:"+expected.id);
  }
  return {
    ...makeBundle("combined_github_codexify",valid,files,checks,gaps,{
      provider:"combined_local_collectors",
      github:github.provenance,
      codexify:codex ? codex.provenance : null,
      commit_sha:sha,
    }),
    observed_sources:codex ? 2 : 1,
    receipt_conflicts:gaps.filter(x=>x.startsWith("CHECK_EVIDENCE_CONFLICT:")).length,
  };
}

function filePath(env = process.env) {
  if (env.GODPROMPT_FEEDBACK_FILE) {
    if (!isAbsolute(env.GODPROMPT_FEEDBACK_FILE)) fail("GODPROMPT_FEEDBACK_FILE must be an absolute path");
    return env.GODPROMPT_FEEDBACK_FILE;
  }
  const base = env.LOCALAPPDATA || env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(base, "godprompt", "feedback.jsonl");
}
function projectDigest(project) {
  if (typeof project !== "string" || project.trim().length < 2 || project.length > 160) fail("Project identifier must be 2-160 characters");
  return "sha256:" + sha256(project.trim());
}
async function readEvents(filename) {
  let info;
  try { info = await lstat(filename); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) fail("Feedback path must be a regular file, not a symlink");
  if (info.size > MAX_FEEDBACK_BYTES) fail("Local feedback file exceeds 256 KiB; archive it before adding more");
  const text = await readFile(filename, "utf8");
  const lines = text.split("\n").filter(Boolean);
  return lines.map((line) => {
    const event = JSON.parse(line);
    if (!event || event.v !== 1 ||
        typeof event.project !== "string" || !/^sha256:[a-f0-9]{64}$/.test(event.project) ||
        typeof event.pattern !== "string" || typeof event.lesson !== "string" ||
        (event.review_ref !== undefined && !/^[a-f0-9]{24}$/.test(event.review_ref))) {
      fail("Malformed feedback file; no automatic repair or overwrite");
    }
    return event;
  });
}
export async function saveFeedback({ project, outcome, pattern, lesson, verified = false, reviewRef = null }, env = process.env) {
  const hash = projectDigest(project);
  if (!["success", "failure", "blocked"].includes(outcome)) fail("Outcome must be success, failure or blocked");
  if (typeof pattern !== "string" || !/^[a-z][a-z0-9_-]{2,47}$/.test(pattern)) {
    fail("Pattern must be a 3-48 character lowercase issue code");
  }
  if (typeof lesson !== "string" || lesson.length < 5 || lesson.length > 160 ||
      /[\r\n\t<>@]/.test(lesson) || /(?:https?:\/\/|[a-z]:\\|\/users\/|\/home\/|bearer |password|secret|api[_ -]?key|ghp_|github_pat_|sk-)/i.test(lesson)) {
    fail("Lesson must be a short generic correction with no URLs, paths, credentials, or personal data");
  }
  if (typeof verified !== "boolean") fail("verified must be a boolean");
  if (reviewRef !== null && (typeof reviewRef !== "string" || !/^[a-f0-9]{24}$/.test(reviewRef))) {
    fail("Invalid bounded review fingerprint");
  }
  const filename = filePath(env);
  const current = await readEvents(filename);
  if (reviewRef && current.some((event) => event.project === hash && event.review_ref === reviewRef)) {
    return { stored: false, reason: "duplicate_review_issue", scope: "local_only", project_hash: hash };
  }
  const event = {
    v: 1, project: hash, at: new Date().toISOString(),
    outcome, pattern, lesson: lesson.trim(), verified_reported: verified,
    ...(reviewRef ? { review_ref: reviewRef } : {}),
  };
  const row = JSON.stringify(event) + "\n";
  let used = 0;
  try { used = (await lstat(filename)).size; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (used + Buffer.byteLength(row) > MAX_FEEDBACK_BYTES) fail("Feedback file is full (256 KiB); archive or rotate it manually");
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const fd = await open(filename, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW || 0), 0o600);
  try { await fd.writeFile(row, "utf8"); }
  finally { await fd.close(); }
  return { stored: true, scope: "local_only", project_hash: hash, records_for_project: current.filter((e) => e.project === hash).length + 1, verified_reported: verified };
}
export async function localLessons(project, env = process.env) {
  const hash = projectDigest(project);
  const records = (await readEvents(filePath(env))).filter((e) => e.project === hash);
  const byPattern = new Map();
  for (const item of records) {
    const value = byPattern.get(item.pattern) || { pattern: item.pattern, total: 0, failures: 0, verified_reports: 0 };
    value.total++;
    if (item.outcome !== "success") value.failures++;
    if (item.verified_reported) value.verified_reports++;
    byPattern.set(item.pattern, value);
  }
  return {
    scope: "local_only",
    project_hash: hash,
    records: records.length,
    recurring_patterns: [...byPattern.values()].sort((a, b) => b.failures - a.failures || b.total - a.total).slice(0, 10),
    recent_lessons: records.slice(-5).reverse().map((x) => ({
      pattern: x.pattern, outcome: x.outcome, lesson: x.lesson, verified_reported: x.verified_reported,
    })),
    warning: "These are local user-reported observations, not trained weights, global rules or independently verified facts.",
  };
}
/**
 * On-demand, read-only local observability. No telemetry or additional files.
 * Outcomes are reported observations, never a measured agent success rate.
 */
export async function localMetrics(project, { days = 30, now = Date.now() } = {}, env = process.env) {
  const hash = projectDigest(project);
  if (!Number.isInteger(days) || days < 1 || days > 365) fail("Metric window must be 1-365 days");
  const timestamp = typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(timestamp)) fail("Invalid metrics reference time");
  const filename = filePath(env);
  const records = (await readEvents(filename)).filter((row) => row.project === hash);
  const cutoff = timestamp - days * 86400000;
  const inWindow = records.filter((row) => {
    const time = Date.parse(row.at);
    return Number.isFinite(time) && time <= timestamp && time >= cutoff;
  });
  const counts = (items) => {
    const result = { success: 0, failure: 0, blocked: 0 };
    for (const item of items) if (Object.hasOwn(result, item.outcome)) result[item.outcome]++;
    return result;
  };
  const patterns = new Map();
  for (const item of inWindow) {
    if (item.outcome === "success") continue;
    const count = patterns.get(item.pattern) || 0;
    patterns.set(item.pattern, count + 1);
  }
  const topHolds = [...patterns].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10).map(([pattern, reported_count]) => ({ pattern, reported_count }));
  let fileBytes = 0;
  try { fileBytes = (await lstat(filename)).size; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return {
    scope: "local_only",
    project_hash: hash,
    file_bytes: fileBytes,
    file_cap_bytes: MAX_FEEDBACK_BYTES,
    window_days: days,
    reported_events_all_time: records.length,
    reported_events_window: inWindow.length,
    reported_outcomes_all_time: counts(records),
    reported_outcomes_window: counts(inWindow),
    reported_verifications_window: inWindow.filter((row) => row.verified_reported === true).length,
    recurring_hold_patterns_window: topHolds,
    latest_event_at: records.length ? records[records.length - 1].at : null,
    warning: "Only user-reported events are counted. Sampling is incomplete and biased; do not interpret these counts as task success rates, measured quality uplift or independently verified telemetry.",
  };
}
// Only fixed, public generic corrections are stored from a review. The
// submitted task, issue details, command output and paths are never persisted.
const REVIEW_LESSONS = Object.freeze({
  MISSING_VERIFICATION: "Run each required verification command before completion",
  VERIFICATION_FAILED: "Fix failed checks and rerun them before completion",
  COMMAND_MISMATCH: "Preserve exact contracted commands in verification receipts",
  SELF_REPORTED_CHECK: "Use real structured tool receipts rather than claimed success",
  OUT_OF_SCOPE_CHANGE: "Review and revert changes outside the approved paths",
  INVALID_CHANGED_PATH: "Use safe repository relative paths for changed files",
  PROHIBITED_ACTION_REPORTED: "Stop prohibited actions and request explicit authorization",
  ACCEPTANCE_NOT_MET: "Validate each acceptance criterion with observable evidence",
  ACCEPTANCE_EVIDENCE_MISSING: "Reference successful checks or observations for acceptance",
  CONTRACT_DRIFT: "Recreate the contract after any approved scope change",
  REVIEW_REQUIRED: "Obtain separately authorized human review for high risk",
  DUPLICATE_CHECK_RECEIPT: "Deduplicate verification receipt identifiers before review",
});
export async function learnFromReview({ project, review }, env = process.env) {
  if (!review || typeof review !== "object" ||
      review.status !== "HOLD" || !Array.isArray(review.issues)) {
    return { stored: 0, reason: "Only HOLD issue codes are stored; a ready report is not verified success" };
  }
  if (typeof review.contract_id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(review.contract_id)) {
    fail("A HOLD review must contain its original v1 contract_id to avoid double-counting");
  }
  const codes = [...new Set(review.issues.map((item) => item?.code))].filter(
    (code) => typeof code === "string" && Object.hasOwn(REVIEW_LESSONS, code)
  ).slice(0, 8);
  const storedCodes = [];
  for (const code of codes) {
    const result = await saveFeedback({
      project,
      outcome: "blocked",
      pattern: "review_" + code.toLowerCase(),
      lesson: REVIEW_LESSONS[code],
      verified: false,
      reviewRef: sha256(review.contract_id + ":" + code).slice(0, 24),
    }, env);
    if (result.stored) storedCodes.push(code);
  }
  return {
    stored: storedCodes.length,
    skipped_duplicate_issues: codes.length - storedCodes.length,
    patterns: storedCodes,
    source_is_caller_supplied: true,
    note: "Stored only previously unseen contract-and-HOLD-code pairs as generic local lessons; no raw details or global policy changes.",
  };
}
// Versioned, bounded workflow previews. This stays entirely local and is
// read-only. Repeated HOLDs suggest human-reviewed changes, never trust grants.
export const WORKFLOW_SCHEMA = "godprompt.local_workflow.v1";
const WORKFLOW_FOCUS = Object.freeze({
  BUILD: "Define observable acceptance; add focused regression tests before implementation.",
  DEBUG: "Reproduce the failure; isolate its root cause; test the fix and neighboring paths.",
  REFACTOR: "Characterize existing behavior; change structure; verify behavior preservation.",
  CONTENT: "Verify sources and factual claims; make focused edits; review accuracy and clarity.",
  DESIGN: "Define design constraints; inspect responsive and accessible states; verify screenshots.",
  SHIP: "Inspect release impact and rollback path; require explicit publish or deployment approval.",
  ANALYZE: "Inspect authoritative evidence; separate observations from interpretation and unknowns.",
  AUTOMATE: "Test idempotence, retries, failure handling and dry-run behavior before activation.",
  PLAN: "Record constraints, assumptions, alternatives, uncertainties and explicit next actions.",
});
const BASE_WORKFLOW_GATES = Object.freeze([
  "Use only paths and actions that the user and host authorize.",
  "Create or review a task contract with explicit success criteria and verification commands.",
  "Run checks in the actual environment and retain redacted tool or CI receipts.",
  "Treat reported-ready evidence as unverified until independent source review.",
  "Do not merge, publish, deploy, spend or widen risk limits without separate authorization.",
]);
const REVIEW_PATTERN_PREFIX = "review_";
export async function localWorkflow(project, {
  taskType = "BUILD", riskLevel = "medium", minReports = 3,
} = {}, env = process.env) {
  const hash = projectDigest(project);
  if (!Object.hasOwn(WORKFLOW_FOCUS, taskType)) fail("Workflow task type must be a classified GodPrompt task type");
  if (!["low", "medium", "high", "critical"].includes(riskLevel)) fail("Invalid workflow risk level");
  if (!Number.isInteger(minReports) || minReports < 2 || minReports > 20) fail("minReports must be an integer from 2 through 20");
  const events = (await readEvents(filePath(env))).filter((row) => row.project === hash);
  const issueCodes = new Map();
  for (const row of events) {
    if (row.outcome !== "blocked" || typeof row.pattern !== "string" ||
        typeof row.review_ref !== "string" ||
        !row.pattern.startsWith(REVIEW_PATTERN_PREFIX)) continue;
    const issue = row.pattern.slice(REVIEW_PATTERN_PREFIX.length).toUpperCase();
    if (!Object.hasOwn(REVIEW_LESSONS, issue)) continue;
    issueCodes.set(issue, (issueCodes.get(issue) || 0) + 1);
  }
  const candidates = [...issueCodes].filter(([, count]) => count >= minReports)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8).map(([code, count]) => ({
      issue_code: code,
      reported_holds: count,
      proposed_safeguard: REVIEW_LESSONS[code],
      status: "NEEDS_HUMAN_REVIEW",
    }));
  const payload = {
    schema: WORKFLOW_SCHEMA,
    project_hash: hash,
    task_type: taskType,
    risk_level: riskLevel,
    focus: WORKFLOW_FOCUS[taskType],
    standard_gates: [...BASE_WORKFLOW_GATES],
    human_review_required: riskLevel === "high" || riskLevel === "critical",
    suggestion_threshold: minReports,
    review_candidates: candidates,
    auto_promoted: false,
    independently_verified: false,
  };
  const version = "sha256:" + sha256(JSON.stringify(payload));
  const markdown = [
    "# GodPrompt local workflow — " + taskType,
    "",
    "Version: " + version,
    "Scope: per-project local preview; no policy changes applied",
    "",
    "## Task focus",
    payload.focus,
    "",
    "## Standard verification gates",
    ...payload.standard_gates.map((gate) => "- " + gate),
    ...(payload.human_review_required
      ? ["", "## High-risk requirement", "- Obtain separately authorized human review before completion."] : []),
    "",
    "## Repeated local HOLD patterns — review candidates, NOT trusted rules",
    ...(candidates.length ? candidates.map((entry) =>
      "- " + entry.issue_code + " (" + entry.reported_holds + " reported HOLDs): " + entry.proposed_safeguard
    ) : ["- None met the review threshold."]),
    "",
    "These are caller-supplied observations, not authenticated results. Do not copy candidates into project policy or global GodPrompt rules without an authorized human review and independent evidence.",
    "The CLI never edits AGENTS.md, source files, the public MCP or local feedback during preview.",
  ].join("\n");
  return {
    ...payload,
    version,
    markdown,
    read_only: true,
    source_reports_examined: events.length,
    warning: "Version tracks a deterministic preview, not an approved rule set. Repeated self-reports are not independent evidence, and no policy is automatically applied.",
  };
}
const PROOF_USAGE = "Usage: godprompt-proof github|github-snapshot|codexify|pack|review|mcp-contracts|mcp-contract-diff|learn|learn-review|lessons|metrics|workflow [--name value ...]";
const PROOF_HELP = [
  "GodPrompt proof bridge (optional local CLI; Node.js 22+)",
  PROOF_USAGE,
  "",
  "Evidence commands:",
  "  github          Read pinned GitHub check runs (HTTPS GET only)",
  "  github-snapshot Review a caller-supplied GitHub export offline",
  "  codexify        Review a caller-supplied Codexify command export offline",
  "  pack            Create an offline caller-supplied proof bundle",
  "  review          Assess an unverified v1 evidence bundle locally (no network)",
  "  mcp-contracts   Review a native tools/list JSON snapshot offline (--snapshot file)",
  "                    Optional --fail-on-high-hints true: exit 2 on high hints or limited review coverage",
  "  mcp-contract-diff Compare two native tools/list JSON snapshots offline (--baseline file --snapshot file)",
  "                    Optional --fail-on-drift true: exit 2 on structural drift, preserving JSON output",
  "                    Optional --audit-delta true: compare bounded design hints for changed and added tools",
  "                    Optional --fail-on-new-high-hints true: exit 2 on new high hints or limited review coverage",
  "                    Optional --snapshot-fingerprints true: identify the exact local snapshot bytes by SHA-256",
  "",
  "Local feedback commands:",
  "  learn-review    Save generic HOLD lessons from a reviewed report",
  "  learn           Save a generic, explicitly supplied local lesson",
  "  lessons         Read project-scoped local lessons",
  "  metrics         Read local feedback summary",
  "  workflow        Preview a read-only workflow from local feedback",
  "",
  "Run --help or <command> --help to see this overview.",
  "Evidence and feedback are caller-supplied, not independent proof or completion authority.",
  "Only the github command makes network requests; learn and learn-review can append local feedback.",
].join("\n");
function parseOptions(argv) {
  const command = argv[0];
  const opts = {};
  const allowed = {
    github: ["repo", "sha", "contract", "map", "pr"],
    "github-snapshot": ["repo", "sha", "contract", "map", "snapshot", "pr"],
    codexify: ["contract", "export"],
    review: ["bundle", "contract", "export"],
    "mcp-contracts": ["snapshot", "fail-on-high-hints"],
    "mcp-contract-diff": ["baseline", "snapshot", "fail-on-drift", "audit-delta", "snapshot-fingerprints", "fail-on-new-high-hints"],
    pack: ["contract","repo","sha","map","pr","snapshot","codexify"],
    learn: ["project", "outcome", "pattern", "lesson", "verified"],
    lessons: ["project"],
    "learn-review": ["project", "review"],
    metrics: ["project", "days"],
    workflow: ["project", "type", "risk", "min-reports", "format"],
  };
  if ((argv.length === 1 && ["help", "--help", "-h"].includes(command)) ||
      (argv.length === 2 && allowed[command] && argv[1] === "--help")) {
    return { command: "help", opts };
  }
  for (let i = 1; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith("--") || i + 1 >= argv.length) fail("Expected --name value option pairs");
    const key = argv[i].slice(2);
    if (!/^[a-z-]+$/.test(key) || Object.hasOwn(opts, key)) fail("Invalid or duplicate flag");
    opts[key] = argv[i + 1];
  }
  if (!allowed[command]) fail(PROOF_USAGE);
  for (const key of Object.keys(opts)) if (!allowed[command].includes(key)) fail("Unknown option --" + key);
  return { command, opts };
}
export async function cli(argv = process.argv.slice(2)) {
  const { command, opts } = parseOptions(argv);
  return executeCommand(command, opts);
}
async function executeCommand(command, opts) {
  if (command === "help") return PROOF_HELP;
  if (command === "mcp-contracts") {
    if (!opts.snapshot) fail("mcp-contracts requires --snapshot");
    if (Object.hasOwn(opts, "fail-on-high-hints") && !["true", "false"].includes(opts["fail-on-high-hints"])) {
      fail("--fail-on-high-hints accepts true or false");
    }
    const strict = opts["fail-on-high-hints"] === "true";
    const report = reviewMcpToolContracts(parseMcpContractSnapshot((await readMcpContractSnapshot(opts.snapshot)).snapshot,
      strict ? "current" : null));
    if (!strict) return report;
    const reportedHigh = report.issues.filter(issue => issue.severity === "high").length;
    const reasons = [];
    if (reportedHigh) reasons.push("HIGH_HINTS");
    if (report.truncated) reasons.push("LIMITED_REVIEW_COVERAGE");
    return { ...report, audit_gate: { passed: reasons.length === 0, reasons,
      reported_high_hints: reportedHigh, review_truncated: report.truncated } };
  }
  if (command === "mcp-contract-diff") {
    if (!opts.baseline || !opts.snapshot) fail("mcp-contract-diff requires --baseline --snapshot");
    if (Object.hasOwn(opts, "fail-on-drift") && !["true", "false"].includes(opts["fail-on-drift"])) {
      fail("--fail-on-drift accepts true or false");
    }
    if (Object.hasOwn(opts, "audit-delta") && !["true", "false"].includes(opts["audit-delta"])) {
      fail("--audit-delta accepts true or false");
    }
    if (Object.hasOwn(opts, "snapshot-fingerprints") && !["true", "false"].includes(opts["snapshot-fingerprints"])) {
      fail("--snapshot-fingerprints accepts true or false");
    }
    if (Object.hasOwn(opts, "fail-on-new-high-hints") && !["true", "false"].includes(opts["fail-on-new-high-hints"])) {
      fail("--fail-on-new-high-hints accepts true or false");
    }
    const auditGate = opts["fail-on-new-high-hints"] === "true";
    const fingerprint = opts["snapshot-fingerprints"] === "true";
    const baseline = await readMcpContractSnapshot(opts.baseline, fingerprint);
    const current = await readMcpContractSnapshot(opts.snapshot, fingerprint);
    const report = compareMcpContractSnapshots(baseline.snapshot, current.snapshot, auditGate || opts["audit-delta"] === "true");
    if (auditGate) {
      // The bounded delta retains high-severity hints before lower-severity hints.
      const reportedHigh = report.audit_delta.introduced.filter(issue => issue.severity === "high").length;
      const limitedTools = report.audit_delta.limited_tools.length;
      const reasons = [];
      if (reportedHigh) reasons.push("NEW_HIGH_HINTS");
      if (limitedTools) reasons.push("LIMITED_REVIEW_COVERAGE");
      report.audit_gate = {
        passed: reasons.length === 0, reasons, reported_new_high_hints: reportedHigh, limited_tools: limitedTools,
      };
    }
    return fingerprint ? { ...report, snapshot_fingerprints: {
      algorithm: "sha256", baseline_sha256: baseline.sha256, current_sha256: current.sha256,
    } } : report;
  }
  if (command === "github") {
    if (!opts.repo || !opts.sha || !opts.contract) fail("github requires --repo --sha --contract");
    return githubEvidence({
      repo: opts.repo,
      sha: opts.sha,
      contract: validateWorkContractEnvelope(await readSmallJson(opts.contract)),
      mapping: opts.map ? await readSmallJson(opts.map) : {},
      pr: opts.pr ? Number(opts.pr) : null,
    });
  }
  if (command === "github-snapshot") {
    if (!opts.repo || !opts.sha || !opts.contract || !opts.snapshot) fail("github-snapshot requires --repo --sha --contract --snapshot");
    return githubSnapshotEvidence({
      repo: opts.repo,
      sha: opts.sha,
      contract: validateWorkContractEnvelope(await readSmallJson(opts.contract)),
      mapping: opts.map ? await readSmallJson(opts.map) : {},
      pr: opts.pr ? Number(opts.pr) : null,
      snapshot: await readSmallJson(opts.snapshot),
    });
  }
  if (command === "codexify") {
    if (!opts.contract || !opts.export) fail("codexify requires --contract --export");
    return codexifyEvidence({
      contract: validateWorkContractEnvelope(await readSmallJson(opts.contract)),
      exportData: await readSmallJson(opts.export),
    });
  }
  if (command === "review") {
    if (opts.bundle && (opts.contract || opts.export)) {
      fail("Choose either --bundle or --contract and --export for review");
    }
    if (!opts.bundle && (!opts.contract || !opts.export)) {
      fail("review requires --bundle or both --contract and --export");
    }
    const bundle = opts.bundle ? await readSmallJson(opts.bundle) : await codexifyEvidence({
      contract: validateWorkContractEnvelope(await readSmallJson(opts.contract)),
      exportData: await readSmallJson(opts.export),
    });
    if (!bundle || bundle.schema !== BUNDLE_SCHEMA || !bundle.review_input ||
        bundle.independently_verified !== false || bundle.completion_authorized !== false) {
      fail("Expected an unverified v1 GodPrompt evidence bundle");
    }
    return reviewWorkEvidence(bundle.review_input);
  }
  if(command==="pack"){
    if(!opts.contract||!opts.repo||!opts.sha)fail("pack requires --contract --repo --sha");
    return combinedEvidence({
      contract:validateWorkContractEnvelope(await readSmallJson(opts.contract)),
      repo:opts.repo,sha:opts.sha,pr:opts.pr?Number(opts.pr):null,
      mapping:opts.map?await readSmallJson(opts.map):{},
      snapshot:opts.snapshot?await readSmallJson(opts.snapshot):null,
      codexifyExport:opts.codexify?await readSmallJson(opts.codexify):null,
    });
  }
  if (command === "learn-review") {
    if (!opts.project || !opts.review) fail("learn-review requires --project --review");
    return learnFromReview({ project: opts.project, review: await readSmallJson(opts.review) });
  }
  if (command === "learn") {
    for (const key of ["project", "outcome", "pattern", "lesson"]) if (!opts[key]) fail("learn requires --" + key);
    if (opts.verified && !["true", "false"].includes(opts.verified)) fail("--verified accepts true or false");
    return saveFeedback({ ...opts, verified: opts.verified === "true" });
  }
  if (command === "metrics") {
    if (!opts.project) fail("metrics requires --project");
    return localMetrics(opts.project, { days: opts.days ? Number(opts.days) : 30 });
  }
  if (command === "workflow") {
    if (!opts.project || !opts.type) fail("workflow requires --project and --type");
    if (opts.format && !["json", "markdown"].includes(opts.format)) fail("workflow --format must be json or markdown");
    const result = await localWorkflow(opts.project, {
      taskType: opts.type,
      riskLevel: opts.risk || "medium",
      minReports: opts["min-reports"] ? Number(opts["min-reports"]) : 3,
    });
    return opts.format === "markdown" ? result.markdown : result;
  }
  if (!opts.project) fail("lessons requires --project");
  return localLessons(opts.project);
}
// npm's Windows launcher can invoke through an nvm/NTFS symlink while Node
// canonicalizes import.meta.url. Compare physical paths so the CLI actually
// runs instead of silently exiting 0 from its module-import guard.
async function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    const [entry, modulePath] = await Promise.all([
      realpath(resolve(process.argv[1])),
      realpath(fileURLToPath(import.meta.url)),
    ]);
    return process.platform === "win32"
      ? entry.toLowerCase() === modulePath.toLowerCase()
      : entry === modulePath;
  } catch {
    return false;
  }
}
const invokedAsScript = await isDirectInvocation();
async function runDirect() {
  const { command, opts } = parseOptions(process.argv.slice(2));
  const result = await executeCommand(command, opts);
  process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\n");
  if ((command === "mcp-contracts" && result.audit_gate?.passed === false) ||
      (command === "mcp-contract-diff" && ((opts["fail-on-drift"] === "true" && !result.identical_within_scope) || result.audit_gate?.passed === false))) {
    process.exitCode = 2;
  }
}
if (invokedAsScript) {
  runDirect().catch((error) => {
    process.stderr.write("GodPrompt proof bridge: " + error.message + "\n");
    process.exitCode = 1;
  });
}
