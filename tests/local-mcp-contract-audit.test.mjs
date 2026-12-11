import test from "node:test";
import assert from "node:assert/strict";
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
