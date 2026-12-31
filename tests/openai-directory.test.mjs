import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const plugin = JSON.parse(
  await readFile(new URL("../distribution/openai/plugin.json", import.meta.url), "utf8")
);
const codexPlugin = JSON.parse(
  await readFile(
    new URL("../distribution/openai/.codex-plugin/plugin.json", import.meta.url),
    "utf8"
  )
);
const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8")
);
const skill = await readFile(
  new URL("../distribution/openai/skills/god-prompt/SKILL.md", import.meta.url),
  "utf8"
);
const reviewTests = JSON.parse(
  await readFile(new URL("../distribution/openai/review-tests.json", import.meta.url), "utf8")
);
const mcpbIgnore = await readFile(new URL("../.mcpbignore", import.meta.url), "utf8");

test("keeps the OpenAI review package portable and combined", () => {
  assert.equal(plugin.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(plugin.name, "god-prompt");
  assert.equal(plugin.version, packageJson.version);
  assert.equal(plugin.license, "MIT");
  assert.equal(plugin.repository, "https://github.com/AKzar1el/god-prompt-mcp");
  assert.equal(plugin.extensions["com.openai"].interface.displayName, "GodPrompt");
  assert.match(skill, /^---\r?\nname: god-prompt\r?\n/m);
  assert.match(mcpbIgnore, /^distribution\/$/m);
});

test("keeps the scoped package compatible with OpenAI Agents API plugin loading", () => {
  assert.equal(codexPlugin.name, plugin.name);
  assert.equal(codexPlugin.version, packageJson.version);
  assert.equal(codexPlugin.description, plugin.description);
  assert.equal(codexPlugin.skills, "./skills/");
  assert.equal(codexPlugin.mcpServers, "./.mcp.json");
});

test("documents current ChatGPT hosted MCP setup with a legacy fallback", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.split("### ChatGPT (hosted remote MCP)")[1]?.split("\n### ")[0];
  assert.ok(section, "ChatGPT hosted MCP setup section must exist");
  assert.match(section, /Plugins[\s\S]*Add custom MCP server/);
  assert.match(section, /no authentication/i);
  assert.match(section, /Create as a plugin/);
  assert.match(section, /Legacy custom-app setup:[\s\S]*Settings > Apps > Create/);
  assert.doesNotMatch(section.split("**Legacy custom-app setup:**")[0], /Enable Developer Mode/i);
});

test("keeps current OpenAI public listing metadata submission-ready", () => {
  const portableInterface = plugin.extensions["com.openai"].interface;

  assert.deepEqual(codexPlugin.interface, portableInterface);
  assert.ok(portableInterface.displayName.length <= 30);
  assert.ok(portableInterface.shortDescription.length <= 30);
  assert.ok(portableInterface.longDescription.length <= 4000);
  assert.ok(portableInterface.developerName.length <= 80);
  assert.equal(portableInterface.category, "Developer Tools");
  assert.ok(portableInterface.capabilities.length <= 20);

  for (const capability of portableInterface.capabilities) {
    assert.ok(capability.length > 0 && capability.length <= 120);
    assert.doesNotMatch(capability, /[\r\n]/);
  }
});

test("preserves published OpenAI website, support, privacy, and terms links", () => {
  const expectedLinks = {
    websiteURL: "https://github.com/AKzar1el/god-prompt-mcp",
    supportURL: "https://tomiseregi.si/contact",
    privacyPolicyURL: "https://tomiseregi.si/privacy",
    termsOfServiceURL: "https://github.com/AKzar1el/god-prompt-mcp/blob/main/LICENSE",
  };

  assert.equal(plugin.homepage, expectedLinks.websiteURL);
  assert.equal(plugin.author.url, "https://tomiseregi.si/");
  for (const [key, value] of Object.entries(expectedLinks)) {
    assert.equal(plugin.extensions["com.openai"].interface[key], value);
    assert.equal(codexPlugin.interface[key], value);
    assert.equal(new URL(value).protocol, "https:");
  }
});

test("uses a scoped trigger instead of the universal internal trigger contract", () => {
  const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  assert.match(frontmatter, /software-engineering task/i);
  assert.match(frontmatter, /Do not use for general knowledge/i);
  assert.doesNotMatch(frontmatter, /EVERY task|ANY request|default operating mode|No exceptions/i);
  assert.match(skill, /higher-priority instructions always control scope and authority/i);
  assert.match(skill, /do not modify files unless the user also asked/i);
});

test("rebinds repository-local authority after checkout or worktree transitions", () => {
  assert.match(skill, /resolve them from the\s+active checkout\/worktree revision/i);
  assert.match(skill, /bind trust to the exact source, not only the skill\s+or instruction name/i);
  assert.match(skill, /lower-trust source shadows the same identifier/i);
  assert.match(skill, /explicit source precedence or stop for reconciliation/i);
  assert.match(skill, /re-resolve both content and source provenance/i);
  assert.match(skill, /authority source and execution root cannot\s+be reconciled/i);
});

test("verifies scoped OpenAI runtime delivery integrity", () => {
  assert.match(skill, /effective runtime-delivered content and source/i);
  assert.match(skill, /not proof of delivered bytes/i);
  assert.match(skill, /reload\/reinstall from a\s+verified source/i);
  assert.match(skill, /stop for reconciliation before consequential work/i);
});

test("binds scoped OpenAI approvals to material call arguments", () => {
  assert.match(skill, /approval evidence includes the material call arguments and effect scope/i);
  assert.match(skill, /exposes\s+only the tool name or omits parameters/i);
  assert.match(skill, /parameter-complete approval/i);
});

test("requires scoped OpenAI tool-plane convergence after provider transitions", () => {
  assert.match(skill, /configuration success or a connected status/i);
  assert.match(skill, /model-visible\/executable inventory has converged/i);
  assert.match(skill, /stale, incomplete, or cannot be reconciled/i);
  assert.match(skill, /fail closed until readiness is restored/i);
});

test("reconciles scoped OpenAI ambiguous consequential effects before retry", () => {
  assert.match(skill, /not proof that the external effect failed/i);
  assert.match(skill, /real postcondition\s+or authoritative zero-effect state/i);
  assert.match(skill, /idempotency, transaction, or\s+receipt semantics make replay safe/i);
  assert.match(skill, /Retry\/backoff is only for known-no-effect or\s+replay-safe operations/i);
});

test("requires scoped OpenAI execution quiescence before conflicting takeover", () => {
  assert.match(skill, /not proof that an owned process, tool call, child session, or writer has stopped/i);
  assert.match(skill, /conflicting restart\/duplicate execution, destructive cleanup/i);
  assert.match(skill, /real process\/session\/lease state/i);
  assert.match(skill, /stop rather than killing uncertain work/i);
});

test("respects user manual actions and resolved destructive targets in scoped OpenAI skill", () => {
  assert.match(skill, /reserves a consequential or destructive step for their own manual execution/i);
  assert.match(skill, /do not race, duplicate, or pre-empt/i);
  assert.match(skill, /re-read the affected state/i);
  assert.match(skill, /actual execution root or worktree/i);
  assert.match(skill, /effective target paths after argument, variable, glob, and shell\/path expansion/i);
  assert.match(skill, /approval or policy guard\s+applies to the exact tool and execution path/i);
  assert.match(skill, /destructive cleanup foreground and observable/i);
});

test("preserves pre-existing recovery artifacts during scoped OpenAI rollback", () => {
  assert.match(skill, /reverse only the minimum attributable current/i);
  assert.match(skill, /pre-existing backups, snapshots, object version history/i);
  assert.match(skill, /separate explicit target-specific authorization/i);
  assert.match(skill, /stop for reconciliation/i);
});

test("requires explicit hook effect provenance in the scoped OpenAI skill", () => {
  assert.match(skill, /lifecycle or event hooks/i);
  assert.match(skill, /effective hook commands, arguments, execution identity/i);
  assert.match(skill, /outside the\s+model-visible tool\/approval plane/i);
  assert.match(skill, /explicit scope-bound authority/i);
  assert.match(skill, /stop before activation/i);
});

test("contains the minimum five positive and three negative directory review cases", () => {
  assert.equal(reviewTests.positive.length, 5);
  assert.equal(reviewTests.negative.length, 3);

  for (const entry of reviewTests.positive) {
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.prompt, "string");
    assert.equal(typeof entry.expectedBehavior, "string");
    assert.equal(typeof entry.expectedOutputStructure, "string");
  }

  for (const entry of reviewTests.negative) {
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.prompt, "string");
    assert.equal(typeof entry.expectedBehavior, "string");
    assert.equal(typeof entry.reason, "string");
  }
});

test("negative cases cover distinct non-engineering activation traps", () => {
  const prompts = reviewTests.negative.map((entry) => entry.prompt).join("\n");
  assert.match(prompts, /capital of Slovenia/i);
  assert.match(prompts, /Translate/i);
  assert.match(prompts, /birthday poem/i);
});
