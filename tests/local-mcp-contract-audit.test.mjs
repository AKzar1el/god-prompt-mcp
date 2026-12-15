import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../bin/godprompt-proof.mjs";
import { reviewMcpToolContracts } from "../dist/mcp-contract-audit.js";

const privateMarker = "PRIVATE_SCHEMA_CANARY_20261211";
const nativeTools = [
  {
    name: "delete_file", title: privateMarker,
    description: "Deletes a file on an authorized platform after validation.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: privateMarker } } },
    outputSchema: { type: "object" },
    annotations: { title: privateMarker, readOnlyHint: true, destructiveHint: false },
    _meta: { privateMarker },
  },
  { name: "inspect_file", description: "Inspects caller supplied values without modification.",
    inputSchema: { type: "object" }, annotations: { title: privateMarker } },
];

async function withSnapshot(value, callback) {
  const dir = await mkdtemp(join(tmpdir(), "godprompt-contract-snapshot-"));
  const path = join(dir, "tools-list.json");
  try {
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { flag: "wx" });
    return await callback(path);
  } finally {
    await unlink(path);
    await rmdir(dir);
  }
}

test("offline tools/list audit reuses the reviewer and keeps native list positions without leaking metadata", async () => {
  const expected = reviewMcpToolContracts([
    { name: nativeTools[0].name, description: nativeTools[0].description,
      input_schema: nativeTools[0].inputSchema, output_schema: nativeTools[0].outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: nativeTools[1].name, description: nativeTools[1].description, input_schema: nativeTools[1].inputSchema },
  ]);
  for (const snapshot of [{ tools: nativeTools }, { jsonrpc: "2.0", id: 1, result: { tools: nativeTools } }]) {
    await withSnapshot(snapshot, async path => {
      const report = await cli(["mcp-contracts", "--snapshot", path]);
      assert.deepEqual(report, expected);
      assert.ok(report.issues.some(x => x.tool_index === 1 && x.code === "READONLY_BEHAVIOR_CONTRADICTION"));
      assert.ok(report.issues.some(x => x.tool_index === 2 && x.code === "MISSING_BEHAVIOR_ANNOTATIONS"));
      assert.equal(report.independently_verified, false);
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_SCHEMA_CANARY/);
    });
  }
});

test("offline tools/list audit refuses partial, ambiguous, malformed and oversized exports", async () => {
  for (const [snapshot, message] of [
    [{ tools: nativeTools, nextCursor: "another-page" }, /complete tools\/list/],
    [{ jsonrpc: "2.0", id: 1, result: { tools: nativeTools, nextCursor: "" } }, /complete tools\/list/],
    [{ jsonrpc: "2.0", id: 1, result: { tools: nativeTools }, error: {} }, /tools\/list/],
    [{ tools: [] }, /1 to 40/],
    [{ tools: Array.from({ length: 41 }, () => nativeTools[0]) }, /1 to 40/],
    [{ tools: [{ name: "invalid", inputSchema: "not a schema" }] }, /position 1/],
    [{ tools: [{ name: "invalid", input_schema: { type: "object" } }] }, /position 1/],
    [{ tools: [{ name: "invalid", annotations: { readOnlyHint: privateMarker } }] }, /position 1/],
    ["{not JSON " + privateMarker, /valid JSON/],
    [" ".repeat(256 * 1024 + 1), /256 KiB/],
  ]) {
    await withSnapshot(snapshot, async path => {
      await assert.rejects(cli(["mcp-contracts", "--snapshot", path]), error => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /PRIVATE_SCHEMA_CANARY/);
        return true;
      });
    });
  }
});

test("offline contract audit executable emits JSON and advertises the command", async () => {
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  await withSnapshot({ tools: nativeTools }, async path => {
    const result = spawnSync(process.execPath, [entry, "mcp-contracts", "--snapshot", path], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reviewed_tools, 2);
    assert.equal(result.stderr, "");
  });
  assert.match(await cli(["--help"]), /mcp-contracts/);
});

test("first-catalog audit gate distinguishes high hints, limited coverage and invalid input", async () => {
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  const cases = [
    { tools: [nativeTools[1]], expected: [], exit: 0 },
    { tools: nativeTools, expected: ["HIGH_HINTS"], exit: 2 },
    { tools: [{ ...nativeTools[1], inputSchema: { type: "object", properties:
      Object.fromEntries(Array.from({ length: 36 }, (_, i) => [`field_${i}`, { type: "string" }])) } }],
      expected: ["LIMITED_REVIEW_COVERAGE"], exit: 2 },
  ];
  for (const { tools, expected, exit } of cases) {
    await withSnapshot({ tools }, async path => {
      const args = ["mcp-contracts", "--snapshot", path];
      const ordinary = await cli(args);
      assert.deepEqual(await cli([...args, "--fail-on-high-hints", "false"]), ordinary);
      const result = spawnSync(process.execPath, [entry, ...args, "--fail-on-high-hints", "true"], {
        encoding: "utf8", timeout: 10000, windowsHide: true,
      });
      assert.equal(result.status, exit, result.stderr);
      assert.equal(result.stderr, "");
      const { audit_gate, ...report } = JSON.parse(result.stdout);
      assert.deepEqual(report, ordinary);
      assert.deepEqual(audit_gate, { passed: exit === 0, reasons: expected,
        reported_high_hints: ordinary.issues.filter(issue => issue.severity === "high").length,
        review_truncated: ordinary.truncated });
      assert.doesNotMatch(result.stdout, /PRIVATE_SCHEMA_CANARY/);
      await assert.rejects(cli([...args, "--fail-on-high-hints", "yes"]), /true or false/);
    });
  }
  await withSnapshot({ tools: nativeTools, nextCursor: "remaining" }, path => {
    const invalid = spawnSync(process.execPath, [entry, "mcp-contracts", "--snapshot", path, "--fail-on-high-hints", "true"], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /complete tools\/list/);
  });
  assert.match(await cli(["mcp-contracts", "--help"]), /--fail-on-high-hints true/);
});

test("first-catalog gate rejects ambiguous identities while advisory review remains available", async () => {
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  const tool = { ...nativeTools[1], name: privateMarker };
  for (const [tools, message] of [
    [[tool, tool], /Duplicate tool name in current inventory at position 2/],
    [[{ ...tool, name: ` ${privateMarker} ` }], /position 1/],
  ]) {
    for (const snapshot of [{ tools }, { jsonrpc: "2.0", id: 1, result: { tools } }]) {
      await withSnapshot(snapshot, async path => {
        const args = ["mcp-contracts", "--snapshot", path];
        const ordinary = await cli(args);
        assert.equal(ordinary.reviewed_tools, tools.length);
        assert.deepEqual(await cli([...args, "--fail-on-high-hints", "false"]), ordinary);
        const result = spawnSync(process.execPath, [entry, ...args, "--fail-on-high-hints", "true"], {
          encoding: "utf8", timeout: 10000, windowsHide: true,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, message);
        assert.doesNotMatch(result.stderr, /PRIVATE_SCHEMA_CANARY/);
      });
    }
  }
});

test("offline contract diff maps reordered tools and changed fields without exposing catalog content", async () => {
  const baseline = { tools: [nativeTools[0], nativeTools[1], { name: privateMarker, inputSchema: { type: "object" } }] };
  const current = { jsonrpc: "2.0", id: 2, result: { tools: [
    { ...nativeTools[1], inputSchema: { properties: {}, type: "object" }, description: privateMarker },
    { ...nativeTools[0], outputSchema: undefined, annotations: { readOnlyHint: false }, title: "different title" },
    { name: "new_" + privateMarker, inputSchema: { type: "object" } },
  ] } };
  await withSnapshot(baseline, before => withSnapshot(current, async after => {
    const report = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after]);
    assert.equal(report.identical_within_scope, false);
    assert.equal(report.baseline_tools, 3);
    assert.equal(report.current_tools, 3);
    assert.equal(report.matched_tools, 2);
    assert.deepEqual(report.added, [{ current_tool_index: 3 }]);
    assert.deepEqual(report.removed, [{ baseline_tool_index: 3 }]);
    assert.deepEqual(report.changed, [
      { baseline_tool_index: 1, current_tool_index: 2, fields: ["outputSchema", "annotations"] },
      { baseline_tool_index: 2, current_tool_index: 1, fields: ["description", "inputSchema"] },
    ]);
    assert.equal(report.independently_verified, false);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_SCHEMA_CANARY/);
    const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [entry, "mcp-contract-diff", "--baseline", before, "--snapshot", after], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), report);
    assert.equal(result.stderr, "");
    for (const [mode, status] of [["true", 2], ["false", 0]]) {
      const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--fail-on-drift", mode];
      const gated = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 10000, windowsHide: true });
      assert.equal(gated.status, status, gated.stderr);
      assert.deepEqual(JSON.parse(gated.stdout), report);
      assert.equal(gated.stderr, "");
      assert.deepEqual(await cli(args), report);
    }
  }));
});

test("offline contract diff ignores object and inventory order but preserves array order and rejects ambiguity", async () => {
  const tool = { name: "lookup", inputSchema: { type: "object", required: ["a", "b"], properties: { a: {}, b: {} } } };
  const reordered = { ...tool, inputSchema: { properties: { b: {}, a: {} }, required: ["a", "b"], type: "object" }, _meta: { privateMarker } };
  await withSnapshot({ tools: [tool, nativeTools[1]] }, before => withSnapshot({ tools: [nativeTools[1], reordered] }, async after => {
    const report = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after]);
    assert.equal(report.identical_within_scope, true);
    assert.deepEqual(report.changed, []);
    const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [entry, "mcp-contract-diff", "--baseline", before, "--snapshot", after, "--fail-on-drift", "true"], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), report);
  }));
  await withSnapshot({ tools: [tool] }, before => withSnapshot({ tools: [{ ...reordered, inputSchema: { ...reordered.inputSchema, required: ["b", "a"] } }] }, async after => {
    const report = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after]);
    assert.deepEqual(report.changed, [{ baseline_tool_index: 1, current_tool_index: 1, fields: ["inputSchema"] }]);
  }));
  for (const [invalid, message] of [
    [{ tools: [tool, tool] }, /Duplicate tool name/],
    [{ tools: [{ ...tool, name: " lookup " }] }, /position 1/],
    [{ tools: [tool], nextCursor: privateMarker }, /complete tools\/list/],
    [{ tools: [{ ...tool, inputSchema: privateMarker }] }, /position 1/],
  ]) {
    await withSnapshot({ tools: [tool] }, valid => withSnapshot(invalid, async other => {
      for (const [before, after] of [[valid, other], [other, valid]]) {
        await assert.rejects(cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after]), error => {
          assert.match(error.message, message);
          assert.doesNotMatch(error.message, /PRIVATE_SCHEMA_CANARY/);
          return true;
        });
      }
    }));
  }
  assert.match(await cli(["--help"]), /mcp-contract-diff/);
  assert.match(await cli(["mcp-contract-diff", "--help"]), /--fail-on-drift true/);
  await assert.rejects(cli(["mcp-contract-diff", "--snapshot", "missing.json"]), /requires --baseline --snapshot/);
});

test("offline contract drift gate distinguishes invalid input from a valid changed catalog", async () => {
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  await withSnapshot({ tools: nativeTools }, before => withSnapshot({ tools: nativeTools, nextCursor: privateMarker }, async after => {
    for (const [mode, message] of [["yes", /accepts true or false/], ["", /accepts true or false/], ["true", /complete tools\/list/]]) {
      const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--fail-on-drift", mode];
      const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 10000, windowsHide: true });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /PRIVATE_SCHEMA_CANARY/);
    }
  }));
});

test("opt-in snapshot fingerprints bind the exact compared bytes without changing drift semantics", async () => {
  const baseline = JSON.stringify({ tools: nativeTools });
  const reordered = JSON.stringify({ tools: [...nativeTools].reverse() }, null, 2) + "\n";
  const changed = JSON.stringify({ tools: [nativeTools[0]] });
  const digest = value => createHash("sha256").update(value, "utf8").digest("hex");
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  await withSnapshot(baseline, before => withSnapshot(reordered, async after => {
    const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after];
    const normal = await cli(args);
    assert.equal(Object.hasOwn(normal, "snapshot_fingerprints"), false);
    assert.deepEqual(await cli([...args, "--snapshot-fingerprints", "false"]), normal);
    const { snapshot_fingerprints: fingerprints, ...rest } = await cli([...args, "--snapshot-fingerprints", "true"]);
    assert.deepEqual(rest, normal);
    assert.equal(rest.identical_within_scope, true);
    assert.deepEqual(fingerprints, { algorithm: "sha256", baseline_sha256: digest(baseline), current_sha256: digest(reordered) });
    assert.notEqual(fingerprints.baseline_sha256, fingerprints.current_sha256);
    await assert.rejects(cli([...args, "--snapshot-fingerprints", "yes"]), /--snapshot-fingerprints accepts true or false/);
  }));
  await withSnapshot(baseline, before => withSnapshot(changed, async after => {
    const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--snapshot-fingerprints", "true", "--audit-delta", "true", "--fail-on-drift", "true"];
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.snapshot_fingerprints, { algorithm: "sha256", baseline_sha256: digest(baseline), current_sha256: digest(changed) });
    assert.equal(report.identical_within_scope, false);
    assert.equal(report.independently_verified, false);
    assert.doesNotMatch(result.stdout, /PRIVATE_SCHEMA_CANARY|delete_file|tools-list\.json/);
    assert.equal(result.stderr, "");
  }));
  assert.match(await cli(["mcp-contract-diff", "--help"]), /--snapshot-fingerprints true/);
});

test("opt-in contract audit delta distinguishes introduced and no-longer-reported hints across reordered catalogs", async () => {
  const deleted = { ...nativeTools[0], inputSchema: { type: "object", properties: { path: { type: "string", maxLength: 80 } } } };
  const updated = { ...deleted, inputSchema: nativeTools[0].inputSchema, annotations: { readOnlyHint: false, destructiveHint: true } };
  const added = { name: privateMarker, inputSchema: { type: "object" } };
  const removed = { name: "remove_old", description: "Removes an old resource from the supplied data.", inputSchema: { type: "object" } };
  await withSnapshot({ tools: [deleted, nativeTools[1], removed] }, before =>
    withSnapshot({ tools: [nativeTools[1], updated, added] }, async after => {
      const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after];
      const structural = await cli(args);
      assert.equal(Object.hasOwn(structural, "audit_delta"), false);
      assert.deepEqual(await cli([...args, "--audit-delta", "false"]), structural);
      const report = await cli([...args, "--audit-delta", "true"]);
      const { audit_delta: delta, ...base } = report;
      assert.deepEqual(base, structural);
      assert.equal(delta.truncated, false);
      assert.equal(delta.reviewed_changed_tools, 1);
      assert.equal(delta.reviewed_added_tools, 1);
      assert.ok(delta.introduced.some(x => x.baseline_tool_index === 1 && x.current_tool_index === 2 && x.code === "UNBOUNDED_SENSITIVE_ARGUMENT"));
      assert.ok(delta.introduced.some(x => x.baseline_tool_index === null && x.current_tool_index === 3 && x.code === "MISSING_BEHAVIOR_ANNOTATIONS"));
      assert.deepEqual(delta.no_longer_reported.map(x => [x.baseline_tool_index, x.current_tool_index, x.code]), [
        [1, 2, "READONLY_BEHAVIOR_CONTRADICTION"], [1, 2, "DESTRUCTIVE_BEHAVIOR_CONTRADICTION"],
      ]);
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_SCHEMA_CANARY|remove_old|delete_file/);
      const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
      const result = spawnSync(process.execPath, [entry, ...args, "--audit-delta", "true", "--fail-on-drift", "true"], {
        encoding: "utf8", timeout: 10000, windowsHide: true,
      });
      assert.equal(result.status, 2, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), report);
      await assert.rejects(cli([...args, "--audit-delta", "yes"]), /--audit-delta accepts true or false/);
    }));
});

test("opt-in audit delta does not infer a resolved hint from a coverage-limited comparison and caps output", async () => {
  const large = { ...nativeTools[0], inputSchema: { type: "object", properties: Object.fromEntries(Array.from({ length: 36 }, (_, i) => [`field_${i}`, { type: "string" }])) } };
  const bounded = { ...nativeTools[0], annotations: { readOnlyHint: false, destructiveHint: true } };
  await withSnapshot({ tools: [large] }, before => withSnapshot({ tools: [bounded] }, async after => {
    const { audit_delta: delta } = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--audit-delta", "true"]);
    assert.equal(delta.truncated, true);
    assert.deepEqual(delta.limited_tools, [{ baseline_tool_index: 1, current_tool_index: 1, baseline_truncated: true, current_truncated: false }]);
    assert.deepEqual(delta.introduced, []);
    assert.deepEqual(delta.no_longer_reported, []);
  }));
  const candidates = Array.from({ length: 39 }, (_, i) => ({ name: `delete_${i}`, annotations: { readOnlyHint: true, destructiveHint: false } }));
  await withSnapshot({ tools: [bounded] }, before => withSnapshot({ tools: [bounded, ...candidates] }, async after => {
    const { audit_delta: delta } = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--audit-delta", "true"]);
    assert.equal(delta.truncated, true);
    assert.equal(delta.reviewed_added_tools, 39);
    assert.equal(delta.introduced.length, 80);
    assert.ok(delta.omitted_introduced > 0);
    assert.equal(delta.introduced.filter(x => x.severity === "high").length, 78);
    assert.deepEqual(delta.no_longer_reported, []);
  }));
  assert.match(await cli(["mcp-contract-diff", "--help"]), /--audit-delta true/);
});

test("opt-in new-high-hint gate accepts intentional drift, blocks new high hints and limited coverage", async () => {
  const entry = fileURLToPath(new URL("../bin/godprompt-proof.mjs", import.meta.url));
  const safe = { ...nativeTools[0], annotations: { readOnlyHint: false, destructiveHint: true } };
  const limited = { ...safe, inputSchema: { type: "object", properties: Object.fromEntries(Array.from({ length: 36 }, (_, i) => [`field_${i}`, { type: "string" }])) } };
  for (const [beforeTools, afterTools, expectedStatus, reasons] of [
    [[safe], [{ ...safe, description: "Deletes an authorized file after explicit validation." }], 0, []],
    [[nativeTools[0]], [nativeTools[0]], 0, []],
    [[safe], [nativeTools[0]], 2, ["NEW_HIGH_HINTS"]],
    [[safe], [safe, { ...nativeTools[0], name: "delete_added" }], 2, ["NEW_HIGH_HINTS"]],
    [[safe], [limited], 2, ["LIMITED_REVIEW_COVERAGE"]],
    [[safe], [limited, { ...nativeTools[0], name: "delete_added" }], 2, ["NEW_HIGH_HINTS", "LIMITED_REVIEW_COVERAGE"]],
  ]) {
    await withSnapshot({ tools: beforeTools }, before => withSnapshot({ tools: afterTools }, async after => {
      const args = ["mcp-contract-diff", "--baseline", before, "--snapshot", after];
      const ordinary = await cli(args);
      assert.deepEqual(await cli([...args, "--fail-on-new-high-hints", "false"]), ordinary);
      const gatedArgs = [...args, "--fail-on-new-high-hints", "true"];
      const report = await cli(gatedArgs);
      assert.equal(report.audit_gate.passed, expectedStatus === 0);
      assert.deepEqual(report.audit_gate.reasons, reasons);
      assert.equal(report.audit_gate.reported_new_high_hints, report.audit_delta.introduced.filter(x => x.severity === "high").length);
      assert.equal(report.audit_gate.limited_tools, report.audit_delta.limited_tools.length);
      assert.equal(report.independently_verified, false);
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_SCHEMA_CANARY|delete_added|delete_file/);
      const result = spawnSync(process.execPath, [entry, ...gatedArgs], { encoding: "utf8", timeout: 10000, windowsHide: true });
      assert.equal(result.status, expectedStatus, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), report);
      assert.equal(result.stderr, "");
      const both = spawnSync(process.execPath, [entry, ...gatedArgs, "--fail-on-drift", "true"], { encoding: "utf8", timeout: 10000, windowsHide: true });
      assert.equal(both.status, ordinary.identical_within_scope ? expectedStatus : 2, both.stderr);
      assert.deepEqual(JSON.parse(both.stdout), report);
      await assert.rejects(cli([...args, "--fail-on-new-high-hints", "yes"]), /--fail-on-new-high-hints accepts true or false/);
    }));
  }
  assert.match(await cli(["mcp-contract-diff", "--help"]), /--fail-on-new-high-hints true/);
});

test("new-high-hint gate preserves high-priority evidence despite the delta output cap", async () => {
  const safe = { ...nativeTools[0], annotations: { readOnlyHint: false, destructiveHint: true } };
  const added = Array.from({ length: 39 }, (_, i) => ({ name: `delete_${i}`, annotations: { readOnlyHint: true, destructiveHint: false } }));
  await withSnapshot({ tools: [safe] }, before => withSnapshot({ tools: [safe, ...added] }, async after => {
    const report = await cli(["mcp-contract-diff", "--baseline", before, "--snapshot", after, "--fail-on-new-high-hints", "true", "--snapshot-fingerprints", "true"]);
    assert.equal(report.audit_delta.truncated, true);
    assert.ok(report.audit_delta.omitted_introduced > 0);
    assert.deepEqual(report.audit_gate, { passed: false, reasons: ["NEW_HIGH_HINTS"], reported_new_high_hints: 78, limited_tools: 0 });
    assert.match(report.snapshot_fingerprints.baseline_sha256, /^[a-f0-9]{64}$/);
  }));
});
