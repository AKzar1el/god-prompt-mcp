import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
const example = name => fileURLToPath(new URL(`../docs/examples/mcp-contract-${name}.json`, import.meta.url));
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function run(expectedExit, ...args) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  assert.equal(result.status, expectedExit, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("documented synthetic catalogs exercise offline audit, indexed drift and review gates", () => {
  const before = example("before");
  const after = example("after");
  const baseline = run(0, "mcp-contracts", "--snapshot", before, "--fail-on-high-hints", "true");
  assert.equal(baseline.audit_gate.passed, true);
  const candidate = run(2, "mcp-contracts", "--snapshot", after, "--fail-on-high-hints", "true");
  assert.deepEqual(candidate.audit_gate.reasons, ["HIGH_HINTS"]);
  const expectedCodes = ["DESTRUCTIVE_BEHAVIOR_CONTRADICTION", "READONLY_BEHAVIOR_CONTRADICTION"];
  assert.deepEqual(candidate.issues.filter(issue => issue.severity === "high").map(issue => {
    assert.equal(issue.tool_index, 1);
    return issue.code;
  }).sort(), expectedCodes);

  const diff = run(2, "mcp-contract-diff", "--baseline", before, "--snapshot", after,
    "--fail-on-new-high-hints", "true", "--snapshot-fingerprints", "true");
  assert.deepEqual(diff.added, [{ current_tool_index: 1 }]);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, [{ baseline_tool_index: 1, current_tool_index: 2, fields: ["inputSchema"] }]);
  assert.deepEqual(diff.audit_gate.reasons, ["NEW_HIGH_HINTS"]);
  assert.deepEqual(diff.audit_delta.introduced.filter(issue => issue.severity === "high").map(issue => {
    assert.equal(issue.baseline_tool_index, null);
    assert.equal(issue.current_tool_index, 1);
    return issue.code;
  }).sort(), expectedCodes);
  assert.deepEqual(diff.snapshot_fingerprints, {
    algorithm: "sha256", baseline_sha256: digest(before), current_sha256: digest(after),
  });
  assert.equal(diff.independently_verified, false);
});
