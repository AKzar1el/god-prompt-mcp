import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const entry = realpathSync(process.argv[2]);
assert.ok(entry.endsWith(`${sep}node_modules${sep}god-prompt-mcp${sep}bin${sep}godprompt-proof.mjs`), "expected installed CLI, not source");
const example = name => fileURLToPath(new URL(`../docs/examples/mcp-contract-${name}.json`, import.meta.url));
const before = example("before");
const after = example("after");
function run(status, ...args) {
  const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  if (status === 1) {
    assert.equal(result.stdout, "");
    return;
  }
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.independently_verified, false);
  return report;
}
const root = mkdtempSync(join(tmpdir(), "godprompt-installed-contracts-"));
try {
  assert.equal(run(0, "mcp-contracts", "--snapshot", before, "--fail-on-high-hints", "true").audit_gate.passed, true);
  assert.deepEqual(run(2, "mcp-contracts", "--snapshot", after, "--fail-on-high-hints", "true").audit_gate.reasons, ["HIGH_HINTS"]);
  assert.equal(run(0, "mcp-contract-diff", "--baseline", before, "--snapshot", before, "--fail-on-drift", "true").identical_within_scope, true);
  const changed = run(2, "mcp-contract-diff", "--baseline", before, "--snapshot", after, "--fail-on-drift", "true");
  assert.equal(changed.identical_within_scope, false);
  assert.deepEqual(changed.added, [{ current_tool_index: 1 }]);
  assert.deepEqual(changed.changed, [{ baseline_tool_index: 1, current_tool_index: 2, fields: ["inputSchema"] }]);
  const gate = run(2, "mcp-contract-diff", "--baseline", before, "--snapshot", after,
    "--fail-on-new-high-hints", "true", "--snapshot-fingerprints", "true");
  assert.deepEqual(gate.audit_gate.reasons, ["NEW_HIGH_HINTS"]);
  assert.match(gate.snapshot_fingerprints.baseline_sha256, /^[a-f0-9]{64}$/);
  assert.match(gate.snapshot_fingerprints.current_sha256, /^[a-f0-9]{64}$/);
  const invalid = join(root, "partial.json");
  writeFileSync(invalid, JSON.stringify({ tools: [], nextCursor: "synthetic-page" }));
  run(1, "mcp-contracts", "--snapshot", invalid);
  console.log("Installed GodPrompt CLI: offline audit, equal/different catalogs, strict high-hint gates, fingerprints and invalid input verified.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
