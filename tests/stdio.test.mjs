import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli as proofCli } from "../bin/godprompt-proof.mjs";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8")
);

const EXPECTED_TOOLS = [
  "assess_release_readiness",
  "audit_agent_instructions",
  "audit_agent_trajectory",
  "audit_requirements",
  "build_test_matrix",
  "classify_task",
  "compare_evaluation_runs",
  "create_context_handoff",
  "create_work_contract",
  "diagnose_failure",
  "design_adversarial_tests",
  "get_anti_patterns",
  "get_core_skill",
  "get_gates",
  "get_god_prompt",
  "get_protocols",
  "get_tailored_guidance",
  "get_version",
  "review_code_change",
  "review_mcp_tool_contracts",
  "review_work_evidence",
  "trace_change_impact",
].sort();

const REQUEST_TIMEOUT_MS = 15000;

function request(child, pending, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, REQUEST_TIMEOUT_MS);

    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
    );
  });
}

function toolText(result) {
  const item = result.content.find((entry) => entry.type === "text");
  assert.ok(item, "Expected text content from MCP tool");
  return item.text;
}

async function classify(child, pending, id, description) {
  const result = await request(child, pending, id, "tools/call", {
    name: "classify_task",
    arguments: { description },
  });
  assert.notEqual(result.isError, true, toolText(result));
  return JSON.parse(toolText(result));
}

test("builds a stdio MCP server exposing current GodPrompt content", async (t) => {
  const child = spawn(process.execPath, ["dist/stdio.js"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const pending = new Map();
  let protocolError = null;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    try {
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          waiter.reject(new Error(JSON.stringify(message.error)));
        } else {
          waiter.resolve(message.result);
        }
      }
    } catch (error) {
      protocolError = error;
    }
  });

  child.on("exit", (code) => {
    if (code !== null && code !== 0) {
      for (const waiter of pending.values()) {
        waiter.reject(
          new Error(`stdio server exited with code ${code}\nstderr:\n${stderr}`)
        );
      }
      pending.clear();
    }
  });

  const initialized = await request(child, pending, 1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "god-prompt-mcp-test", version: "1.0.0" },
  });

  assert.equal(initialized.serverInfo.name, "god-prompt-mcp");
  assert.equal(initialized.serverInfo.version, packageJson.version);
  assert.match(initialized.instructions, /get_tailored_guidance to load only the needed phase/i);
  assert.match(initialized.instructions, /classify_task/i);
  assert.match(initialized.instructions, /All GodPrompt tools are read-only/i);
  assert.match(initialized.instructions, /create_work_contract/i);
  assert.match(initialized.instructions, /review_work_evidence/i);

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    })}\n`
  );

  const listed = await request(child, pending, 2, "tools/list");
  const toolNames = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, EXPECTED_TOOLS);
  const snapshotDir = await mkdtemp(join(tmpdir(), "godprompt-stdio-contract-"));
  const snapshotPath = join(snapshotDir, "tools-list.json");
  try {
    await writeFile(snapshotPath, JSON.stringify(listed), { flag: "wx" });
    const report = await proofCli(["mcp-contracts", "--snapshot", snapshotPath]);
    assert.equal(report.reviewed_tools, EXPECTED_TOOLS.length);
    assert.equal(report.independently_verified, false);
    assert.ok(report.issues.every(issue => issue.tool_index >= 1 && issue.tool_index <= listed.tools.length));
  } finally {
    await unlink(snapshotPath);
    await rmdir(snapshotDir);
  }
  for (const tool of listed.tools) {
    assert.equal(typeof tool.title, "string", `${tool.name} must expose a title`);
    assert.ok(tool.title.trim(), `${tool.name} must expose a non-empty title`);
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read-only`);
    assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must be non-destructive`);
  }

  // Some MCP bridges intentionally truncate replies above ~10k tokens.
  // Preserve the no-argument legacy response, but permit bounded reads of
  // every byte of the complete single-file prompt without losing its middle.
  const legacyPromptResult = await request(child, pending, "god-prompt-legacy", "tools/call", {
    name: "get_god_prompt",
    arguments: {},
  });
  const legacyPrompt = toolText(legacyPromptResult);
  assert.ok(legacyPrompt.length > 50_000, "Test fixture must exceed bridge output caps");
  const pieces = [];
  for (let start = 0; start < legacyPrompt.length; start += 8_192) {
    const part = await request(child, pending, `god-prompt-part-${start}`, "tools/call", {
      name: "get_god_prompt",
      arguments: { start, maxChars: 8_192 },
    });
    assert.notEqual(part.isError, true, "Chunked GodPrompt retrieval must succeed");
    const chunk = toolText(part);
    assert.equal(chunk, legacyPrompt.slice(start, start + 8_192));
    assert.equal(part.structuredContent?.start, start);
    assert.equal(part.structuredContent?.end, Math.min(start + 8_192, legacyPrompt.length));
    assert.equal(part.structuredContent?.totalChars, legacyPrompt.length);
    pieces.push(chunk);
  }
  assert.equal(pieces.join(""), legacyPrompt, "Bounded MCP reads must reconstruct full prompt");

  const coreTool = listed.tools.find((tool) => tool.name === "get_core_skill");
  assert.ok(coreTool, "get_core_skill must be listed");
  assert.match(coreTool.description, /start of a task|context reset/i);
  assert.doesNotMatch(coreTool.description, /loaded on every message/i);

  const classifyTool = listed.tools.find((tool) => tool.name === "classify_task");
  assert.ok(classifyTool, "classify_task must be listed");
  assert.match(classifyTool.description, /returns JSON/i);
  assert.match(classifyTool.description, /matched_signals/i);
  assert.match(classifyTool.description, /routing/i);

  const versionTool = listed.tools.find((tool) => tool.name === "get_version");
  assert.ok(versionTool, "get_version must be listed");
  assert.match(versionTool.description, /returns JSON/i);
  assert.match(versionTool.description, /verify which GodPrompt content\/server version/i);
  assert.match(versionTool.description, /content retrieval tools/i);

  const contractTool = listed.tools.find((tool) => tool.name === "create_work_contract");
  const evidenceTool = listed.tools.find((tool) => tool.name === "review_work_evidence");
  assert.equal(contractTool.annotations?.readOnlyHint, true);
  assert.equal(evidenceTool.annotations?.readOnlyHint, true);

  const created = await request(child, pending, "contract-create", "tools/call", {
    name: "create_work_contract",
    arguments: {
      task: "Build a bounded parser",
      task_type: "BUILD",
      allowed_paths: ["src/"],
      success_criteria: ["Input validation is covered by tests"],
      verification_commands: ["npm test"],
      forbidden_actions: ["deploy"],
    },
  });
  assert.notEqual(created.isError, true, toolText(created));
  const prepared = JSON.parse(toolText(created));
  assert.deepEqual(created.structuredContent, prepared);
  assert.equal(prepared.definition_status, "DEFINED");

  const reviewed = await request(child, pending, "contract-review", "tools/call", {
    name: "review_work_evidence",
    arguments: {
      contract: prepared.contract,
      changed_files: ["outside-scope.txt"],
      checks: [{
        id: "VC-01", command: "npm test", exit_code: 1, source: "tool_output",
      }],
      acceptance: [{
        id: "AC-01", status: "unknown", evidence_refs: [],
      }],
    },
  });
  assert.notEqual(reviewed.isError, true, toolText(reviewed));
  const report = JSON.parse(toolText(reviewed));
  assert.deepEqual(reviewed.structuredContent, report);
  assert.equal(report.status, "HOLD");
  assert.equal(report.independently_verified, false);
  assert.ok(report.issues.some((issue) => issue.code === "OUT_OF_SCOPE_CHANGE"));
  assert.ok(report.issues.some((issue) => issue.code === "VERIFICATION_FAILED"));

  const core = await request(child, pending, 3, "tools/call", {
    name: "get_core_skill",
    arguments: {},
  });
  const coreText = toolText(core);
  assert.match(coreText, /references\/01-PROTOCOLS\.md/);
  assert.match(coreText, /references\/02-GATES\.md/);
  assert.match(coreText, /references\/03-ANTI-PATTERNS\.md/);
  assert.doesNotMatch(coreText, /core\/01-PROTOCOLS\.md/);
  assert.doesNotMatch(coreText, /core\/02-GATES\.md/);
  assert.doesNotMatch(coreText, /core\/03-ANTI-PATTERNS\.md/);

  const planClassification = await request(child, pending, 4, "tools/call", {
    name: "classify_task",
    arguments: { description: "Plan the project rollout" },
  });
  const planResult = JSON.parse(toolText(planClassification));
  assert.equal(planResult.task_type, "PLAN");

  const clearCases = [
    ["build a REST API for user auth", "BUILD"],
    ["fix the login bug", "DEBUG"],
    ["troubleshoot intermittent login failures", "DEBUG"],
    ["diagnose unexpected startup behavior", "DEBUG"],
    ["refactor payment processing without behavior changes", "REFACTOR"],
    ["documentation for the authentication API", "CONTENT"],
    ["design the settings screen", "DESIGN"],
    ["deploy payment service to production", "SHIP"],
    ["audit database indexes", "ANALYZE"],
    ["verify the endpoint response", "ANALYZE"],
    ["validate cache headers", "ANALYZE"],
    ["test API response behavior", "ANALYZE"],
    ["automate nightly backups", "AUTOMATE"],
    ["Create a scheduled automation to synchronize GitHub issues nightly.", "AUTOMATE"],
    ["Create a scheduled task that checks for new opportunities every morning", "AUTOMATE"],
    ["Build an automation that sends a report every six hours", "AUTOMATE"],
    ["Implement a recurring job to refresh the search index", "AUTOMATE"],
    ["Set up a scheduled job to monitor service health", "AUTOMATE"],
    ["plan the database migration", "PLAN"],
  ];
  for (const [description, expected] of clearCases) {
    const result = await classify(
      child,
      pending,
      `clear-${expected}`,
      description
    );
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
    assert.ok(parseInt(result.confidence, 10) >= 70, description);
    assert.ok(result.matched_signals.length > 0, description);
  }

  const negatedShipCases = [
    ["audit the authentication code but do not deploy it", "ANALYZE"],
    ["fix login validation, never publish or ship it", "DEBUG"],
    ["review the checkout checklist without push or merge", "ANALYZE"],
    ["deploy the approved change but do not publish a release", "SHIP"],
    ["Don\u2019t deploy the endpoint; audit it instead", "ANALYZE"],
    ["Don\u2019t deploy the old release; deploy the approved patch instead", "SHIP"],
    ["Not deploy this change", "UNCLASSIFIED"],
    ["Never, ever, deploy the release", "UNCLASSIFIED"],
    ["Do not under any circumstances on any production environment ever deploy this patch", "UNCLASSIFIED"],
    ["Do not, under any circumstances, deploy the release; audit it first", "ANALYZE"],
    ["Mustn't deploy the release", "UNCLASSIFIED"],
    ["Don't deploy the old patch, instead deploy the approved hotfix", "SHIP"],
    ["Do not just deploy the approved release", "SHIP"],
  ];
  for (const [description, expected] of negatedShipCases) {
    const result = await classify(child, pending, `negated-ship-${description.length}`, description);
    assert.equal(result.task_type, expected, description);
    if (expected !== "SHIP") {
      assert.ok(!result.matched_signals.includes("deploy"), description);
    }
  }

  const shippingInspectionCases = [
    ["Review this deploy procedure and publish checklist", "ANALYZE"],
    ["Inspect push and merge permissions before integration", "ANALYZE"],
    ["Can you review the deploy workflow and release checklist?", "ANALYZE"],
    ["Would you please audit the deploy and publish procedures?", "ANALYZE"],
    ["Should I deploy this patch to production?", "UNCLASSIFIED"],
    ["Would it be safe to merge the approved change?", "UNCLASSIFIED"],
    ["Review and deploy the approved release", "SHIP"],
    ["Can you review and then deploy the approved release?", "SHIP"],
  ];
  for (const [index, [description, expected]] of shippingInspectionCases.entries()) {
    const result = await classify(child, pending, `shipping-inspection-${index}`, description);
    assert.equal(result.task_type, expected, description);
    if (expected !== "SHIP") assert.ok(!result.alternative_task_types.includes("SHIP"), description);
  }

  // Preserve the remaining reviewed PR #215 cases against current main.
  const historicalIntentCases = [
    ["Do not under any circumstances in any environment deploy the old patch, instead deploy the approved hotfix","SHIP"],
    ["Never, ever, ship the old patch; ship the approved hotfix instead","SHIP"],
    ["Don't deploy the old patch, but deploy the approved hotfix instead","SHIP"],
    ["Do not publish the old package, instead publish the validated release","SHIP"],
    ["Do not deploy anything, instead inspect the logs","ANALYZE"],
    ["You shouldn't publish the release; review the diff","ANALYZE"],
    ["You mustn't deploy the old release; deploy the approved hotfix instead","SHIP"],
    ["Review the deploy workflow and release checklist","ANALYZE",true],
    ["Could you inspect the push permissions and merge policy?","ANALYZE",true],
    ["Please can you review the release and deploy checklist?","ANALYZE",true],
    ["Could you inspect the deploy workflow, then ship the approved build?","SHIP",false],
    // Current explicit follow-up routing retains both the requested audit
    // and the separate affirmative deploy intent; SHIP is not authorization.
    ["Audit the publish workflow then deploy the approved build","SHIP",false],
    ["Review the release plan, then publish the approved version","SHIP",false],
    ["Should we publish the current release?","UNCLASSIFIED"],
    ["Is it wise to ship this build?","UNCLASSIFIED"],
    ["Can you deploy the approved release?","SHIP"],
    ["Please publish the validated package","SHIP"],
    ["Not deploy or publish any release","UNCLASSIFIED"],
    ["Not deploy this change; review the diff instead","ANALYZE"],
    ["Not build anything; inspect existing behavior","ANALYZE"],
    ["Not fix the login bug; inspect logs first","ANALYZE"],
    ["Not deploy the old patch; deploy the approved hotfix instead","SHIP"],
    ["Not only deploy this release","SHIP"],
    ["Please not just ship it","SHIP"],
    ["Don't only deploy the approved release","SHIP"],
    ["You shouldn't only publish the approved patch","SHIP"],
    ["Not only build the requested API","BUILD"],
    ["Not just fix the failing login","DEBUG"],
    ["Do not build the old endpoint, instead build the new API","BUILD"],
    ["Do not build anything, instead review existing behavior","ANALYZE"],
    ["You mustn't build a new feature; inspect existing logic.","ANALYZE"],
    ["Don't fix the abandoned issue, instead fix the current crash","DEBUG"],
    ["You shouldn't fix the bug; inspect the logs instead.","ANALYZE"],
  ];
  for (const [index, [description, expected, suppressShip]] of historicalIntentCases.entries()) {
    const result = await classify(child, pending, `historical-intent-${index}`, description);
    assert.equal(result.task_type, expected, description);
    if (suppressShip === true) assert.ok(!result.alternative_task_types.includes("SHIP"), description);
  }

  const negatedBuildCases = [
    ["Do not implement or build anything. Review this existing module only.", "ANALYZE"],
    ["Do not create a new feature; inspect the current behavior instead.", "ANALYZE"],
    ["Do not build the old interface; build a new API instead.", "BUILD"],
    ["Don\u2019t build a new feature; inspect existing logic.", "ANALYZE"],
  ];
  for (const [description, expected] of negatedBuildCases) {
    const result = await classify(child, pending, `negated-build-${description.length}`, description);
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
  }

  const negatedDebugCases = [
    ["Do not fix the bug. Review the existing code only.", "ANALYZE"],
    ["Never debug the issue; inspect the current behavior instead.", "ANALYZE"],
    ["Do not fix the old bug; fix the current crash instead.", "DEBUG"],
    ["Don\u2019t fix this issue; inspect the logs instead.", "ANALYZE"],
  ];
  for (const [description, expected] of negatedDebugCases) {
    const result = await classify(child, pending, `negated-debug-${description.length}`, description);
    assert.equal(result.task_type, expected, description);
  }

  const inspectionIntentCases = [
    ["Review the feature flag permissions before making changes", "ANALYZE"],
    ["Audit the open bug reports and summarize findings", "ANALYZE"],
    ["Inspect the error logs for a root cause", "ANALYZE"],
    ["Audit the CI pipeline configuration", "ANALYZE"],
    ["Review the cron workflow setup", "ANALYZE"],
    ["Audit and automate the CI pipeline", "AUTOMATE"],
    ["Build a CI pipeline and verify the result", "AUTOMATE"],
    ["Build a new feature flag system and review it", "BUILD"],
    ["Fix the login bug and verify the result", "DEBUG"],
  ];
  for (const [description, expected] of inspectionIntentCases) {
    const result = await classify(child, pending, `inspection-intent-${description.length}`, description);
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
  }

  const specificityCases = [
    ["create documentation for the API", "CONTENT"],
    ["make docs for the login flow", "CONTENT"],
    ["design system for our app", "PLAN"],
    ["create content for the onboarding page", "CONTENT"],
    ["draft a customer-facing explanation", "CONTENT"],
    ["debug the authentication handler", "DEBUG"],
    ["debugging a crash in production", "DEBUG"],
    ["Fix the scheduled task retry bug", "DEBUG"],
    ["Refactor the scheduled job implementation", "REFACTOR"],
    ["Plan a scheduled task for database backups", "PLAN"],
    ["Write documentation for recurring jobs", "CONTENT"],
    ["Build a dashboard to display scheduled tasks", "BUILD"],
    ["Build an automation dashboard", "BUILD"],
    ["Implement a dashboard to manage automation", "BUILD"],
    ["Create an automation plan for issue synchronization", "PLAN"],
    ["Create a REST API that lists scheduled jobs", "BUILD"],
    ["Implement a feature to review recurring jobs", "BUILD"],
    ["Create documentation explaining automation jobs", "CONTENT"],
    ["Review the scheduled task configuration without changing it", "ANALYZE"],
    ["Audit the automation configuration", "ANALYZE"],
  ];
  for (const [description, expected] of specificityCases) {
    const result = await classify(
      child,
      pending,
      `specific-${expected}-${description.length}`,
      description
    );
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
  }

  const planningIntentCases = [
    ["Plan a feature release without deploying anything", "PLAN"],
    ["Write a rollout plan for a new feature", "PLAN"],
    ["Create a release plan for the feature", "PLAN"],
    ["Prepare a rollout plan for a new feature", "PLAN"],
    ["Plan the release of a new feature", "PLAN"],
    ["Please plan a new feature launch", "PLAN"],
    ["Plan the new feature before coding", "PLAN"],
    ["Draft a feature release plan", "PLAN"],
    ["Plan a release, but do not deploy it", "PLAN"],
    ["Plan how to deploy a new feature", "PLAN"],
    ["Plan to build a new API", "PLAN"],
    ["Plan the deployment of a new feature", "PLAN"],
    ["Write a plan to implement the feature safely", "PLAN"],
    ["We need a rollout plan for the new feature", "PLAN"],
    ["I need a release plan for the new feature", "PLAN"],
    ["Give me a rollout plan for the new feature", "PLAN"],
    ["Can you plan a new feature release?", "PLAN"],
    ["Let's plan a new feature launch", "PLAN"],
    ["Help me prepare a roadmap for a new feature", "PLAN"],
    ["Create a migration roadmap for a new feature", "PLAN"],
    ["Outline a feature release strategy", "PLAN"],
    ["Plan the feature release and then implement the code", "BUILD"],
    ["Plan the feature release; implement the API", "BUILD"],
    ["Plan the release and then deploy it to production", "SHIP"],
    ["Plan the release; deploy the approved package", "SHIP"],
    ["Deploy a new feature to production", "SHIP"],
    ["Publish the new feature to the registry", "SHIP"],
    ["Release the new feature after QA", "SHIP"],
    ["Launch a new feature", "SHIP"],
    ["Build a new feature and then deploy it", "SHIP"],
    ["Plan a feature release and then deploy it", "SHIP"],
    ["Plan a feature release, then publish it", "SHIP"],
    ["Plan a feature release; deploy the approved package", "SHIP"],
    ["Implement a new feature then publish it", "SHIP"],
    ["Review and deploy the approved feature", "SHIP"],
    ["Deploy the release plan to production", "SHIP"],
    ["Please release the new feature after approval", "SHIP"],
    ["Release the new feature alongside release notes", "SHIP"],
    ["Please release the new feature and write release notes", "SHIP"],
    ["Release plan for the new feature", "PLAN"],
    ["Rollout plan for the new feature", "PLAN"],
    ["Review the release plan for the new feature", "ANALYZE"],
    ["Audit the release checklist before deployment", "ANALYZE"],
    ["Do not deploy the new feature; review its release plan", "ANALYZE"],
    ["Audit the feature roadmap", "ANALYZE"],
    ["Build a roadmap feature", "BUILD"],
    ["Review the rollout plan for the new feature", "ANALYZE"],
    ["Implement the rollout plan in our app", "BUILD"],
    ["Build the new feature and then plan its rollout", "BUILD"],
    ["Plan and implement a new feature", "BUILD"],
    ["Create the new feature, then prepare a rollout plan", "BUILD"],
  ];
  for (const [description, expected] of planningIntentCases) {
    const result = await classify(child, pending, `planning-${description}`, description);
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
  }

  // Real-world GodPrompt calls: investigative verbs, release-as-subject,
  // and proposal deliverables must not trigger build/deployment workflows.
  const realWorldIntentCases = [
    ["Investigate the Google Search Console visibility collapse on digestseo.com, compare query/page data, and report findings. Read-only, no site edits.", "ANALYZE"],
    ["Investigate the root cause of a broken API", "ANALYZE"],
    ["Find out why production impressions collapsed yesterday", "ANALYZE"],
    ["Tell me why Google impressions fell", "ANALYZE"],
    ["Why did Search Console impressions collapse?", "ANALYZE"],
    ["Why are Google impressions disappearing?", "ANALYZE"],
    ["Why is the API responding slowly?", "ANALYZE"],
    ["Find why Google traffic collapsed after a deployment; do not change the site", "ANALYZE"],
    ["Find why the MCP server returns an HTTP 500", "ANALYZE"],
    ["Identify the root cause of a latency spike without code changes", "ANALYZE"],
    ["Please find why the latest release failed", "ANALYZE"],
    ["Look into the incident and summarize the evidence", "ANALYZE"],
    ["Compare the login flow before and after the release", "ANALYZE"],
    ["Determine whether a Cloudflare deployment caused the incident", "ANALYZE"],
    ["Examine how an untrusted email could exploit an MCP integration", "ANALYZE"],
    ["Investigate the release failures without making changes", "ANALYZE"],
    ["Review the release logs and trace when the errors began", "ANALYZE"],
    ["Inspect the new feature implementation for security issues", "ANALYZE"],
    ["Can you prepare a proposal for a new release without deploying it", "PLAN"],
    ["Write a proposal for a new authentication feature", "PLAN"],
    ["Create an implementation proposal for a new API", "PLAN"],
    ["Prepare a release proposal for the next feature", "PLAN"],
    ["Investigate the incident and fix the broken endpoint", "DEBUG"],
    ["Fix the Codexify MCP oversized structuredContent error by bounding downstream responses; reproduce the crash and add tests.", "DEBUG"],
    ["Fix the login bug and add regression tests", "DEBUG"],
    ["Troubleshoot the outage, then add error logging", "DEBUG"],
    ["Fix the login bug and add a new payment feature", "BUILD"],
    ["Implement and test an MCP audit tool", "BUILD"],
    ["Build and test a new MCP audit tool", "BUILD"],
    ["Please implement the audit API, then test its results", "BUILD"],
    ["Build the approved API and verify its behavior", "BUILD"],
    ["Build a CI pipeline and verify the result", "AUTOMATE"],
    ["Implement an automated cron workflow", "AUTOMATE"],
    ["Review the implementation and test the diff", "ANALYZE"],
    ["Compare the two implementations, then build the selected one", "BUILD"],
    ["Compare the two releases, then deploy the approved rollback", "SHIP"],
    ["Release the approved update to npm", "SHIP"],
    ["Write release notes for the new feature", "CONTENT"],
    ["Write an article about why Google rankings fluctuate", "CONTENT"],
    ["Prepare the release notes for the website", "CONTENT"],
    ["Review the release notes for mistakes", "ANALYZE"],
    ["Publish the release notes to the public site", "SHIP"],
    ["Write the release notes, then publish them", "SHIP"],
    ["Review the release proposal and report risks", "ANALYZE"],
    ["Audit the deployment pipeline and its release status", "ANALYZE"],
  ];
  for (const [description, expected] of realWorldIntentCases) {
    const result = await classify(child, pending, `dogfood-${description}`, description);
    assert.equal(result.task_type, expected, description);
    assert.equal(result.ambiguous, false, description);
  }

  // The verb specifies the work; the feature/API/service noun must not hijack
  // planning, inspection, or deployment intent across different subjects.
  const routingSubjects = [
    "a new feature",
    "the authentication feature",
    "a REST API",
    "the billing service",
    "a mobile app",
    "an internal tool",
    "the checkout feature",
  ];
  const routingTemplates = [
    [(subject) => `Plan a release of ${subject}`, "PLAN"],
    [(subject) => `Plan how to deploy ${subject}`, "PLAN"],
    [(subject) => `Write a rollout plan for ${subject}`, "PLAN"],
    [(subject) => `Deploy ${subject} to production`, "SHIP"],
    [(subject) => `Plan a release of ${subject}, then deploy it`, "SHIP"],
    [(subject) => `Review the release plan for ${subject}`, "ANALYZE"],
    [(subject) => `Do not deploy ${subject}; review its release plan`, "ANALYZE"],
  ];
  for (const [subjectIndex, subject] of routingSubjects.entries()) {
    for (const [templateIndex, [template, expected]] of routingTemplates.entries()) {
      const description = template(subject);
      const result = await classify(child, pending, `intent-${subjectIndex}-${templateIndex}`, description);
      assert.equal(result.task_type, expected, description);
      assert.equal(result.ambiguous, false, description);
    }
  }

  const ambiguityCases = [
    ["build and fix authentication", ["BUILD", "DEBUG"]],
    ["review and refactor checkout", ["ANALYZE", "REFACTOR"]],
  ];
  for (const [description, expectedTypes] of ambiguityCases) {
    const result = await classify(
      child,
      pending,
      `ambiguous-${description.length}`,
      description
    );
    assert.equal(result.ambiguous, true, description);
    assert.ok(expectedTypes.includes(result.task_type), description);
    assert.ok(
      expectedTypes.some((type) => result.alternative_task_types.includes(type)),
      description
    );
    assert.ok(parseInt(result.confidence, 10) < 50, description);
  }

  const invalidCases = [
    [{ description: "   " }, /at least 3 characters/i],
    [{ description: "!!!" }, /letter or number/i],
    [{ description: "ab" }, /at least 3 characters/i],
    [{ description: "a".repeat(1001) }, /at most 1000 characters/i],
    [{}, /description/i],
    [{ description: 42 }, /string/i],
  ];
  for (let index = 0; index < invalidCases.length; index++) {
    const [arguments_, pattern] = invalidCases[index];
    const result = await request(child, pending, `invalid-${index}`, "tools/call", {
      name: "classify_task",
      arguments: arguments_,
    });
    assert.equal(result.isError, true);
    assert.match(toolText(result), pattern);
  }

  const exactLimit = await classify(
    child,
    pending,
    "exact-limit",
    "a".repeat(1000)
  );
  assert.equal(exactLimit.task_type, "UNCLASSIFIED");
  assert.equal(exactLimit.confidence, "0%");

  const unicodeNoMatch = await classify(
    child,
    pending,
    "unicode-no-match",
    "修复登录错误并验证回归测试"
  );
  assert.equal(unicodeNoMatch.task_type, "UNCLASSIFIED");
  assert.equal(unicodeNoMatch.confidence, "0%");
  assert.deepEqual(unicodeNoMatch.matched_signals, []);

  for (const [index, description] of [
    "debugger tooling",
    "shipment tracker",
    "featureless module",
  ].entries()) {
    const result = await classify(
      child,
      pending,
      `boundary-${index}`,
      description
    );
    assert.equal(result.task_type, "UNCLASSIFIED", description);
  }

  const deterministicResults = [];
  for (let index = 0; index < 20; index++) {
    deterministicResults.push(
      await classify(
        child,
        pending,
        `determinism-${index}`,
        "create documentation for the API"
      )
    );
  }
  assert.equal(
    new Set(deterministicResults.map((result) => JSON.stringify(result))).size,
    1
  );

  const versionResult = await request(child, pending, 5, "tools/call", {
    name: "get_version",
    arguments: {},
  });
  const version = JSON.parse(toolText(versionResult));
  assert.equal(version.server_version, packageJson.version);
  assert.equal(typeof version.version, "string");
  assert.ok(version.version.length > 0);
  assert.ok(version.files["SKILL.md"]);
  assert.match(version.files["SKILL.md"], /load when relevant/i);
  assert.doesNotMatch(version.files["SKILL.md"], /always-on/i);
  assert.ok(version.files["references/01-PROTOCOLS.md"]);
  assert.ok(version.files["references/02-GATES.md"]);
  assert.ok(version.files["references/03-ANTI-PATTERNS.md"]);
  assert.equal(version.files["core/00-THE-SKILL.md"], undefined);

  const { default: worker } = await import(`../dist/index.js?smoke=${Date.now()}`);
  const workerInitialize = new Request("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "god-prompt-worker-test", version: "1.0.0" },
      },
    }),
  });
  const workerResponse = await worker.fetch(workerInitialize, {}, {});
  assert.equal(workerResponse.status, 200);
  const workerInitializeText = await workerResponse.text();
  assert.match(workerInitializeText, /god-prompt-mcp/);
  assert.match(workerInitializeText, /get_tailored_guidance to load only the needed phase/i);
  assert.match(workerInitializeText, /All GodPrompt tools are read-only/i);

  const workerModernDiscover = new Request("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": "server/discover",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "worker-modern-discover",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "god-prompt-modern-worker-test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const workerModernResponse = await worker.fetch(workerModernDiscover, {}, {});
  assert.equal(workerModernResponse.status, 200);
  const workerModern = await workerModernResponse.json();
  assert.deepEqual(workerModern.result?.supportedVersions, ["2026-07-28"]);
  assert.equal(
    workerModern.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
    "god-prompt-mcp"
  );
  assert.equal(
    workerModern.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.version,
    packageJson.version
  );
  assert.match(workerModern.result?.instructions, /get_tailored_guidance to load only the needed phase/i);
  assert.match(workerModern.result?.instructions, /classify_task/i);
  assert.match(workerModern.result?.instructions, /All GodPrompt tools are read-only/i);
  assert.match(workerModern.result?.instructions, /create_work_contract/i);
  assert.match(workerModern.result?.instructions, /review_work_evidence/i);

  const wrongPathResponse = await worker.fetch(
    new Request("https://example.test/not-mcp", { method: "GET" }),
    {},
    {}
  );
  assert.equal(wrongPathResponse.status, 404);

  assert.equal(protocolError, null, `Non-JSON output on stdout: ${protocolError}`);
});

test("serves the MCP 2026-07-28 era over stdio", async (t) => {
  const child = spawn(process.execPath, ["dist/stdio.js"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const pending = new Map();
  let protocolError = null;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    try {
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          waiter.reject(new Error(JSON.stringify(message.error)));
        } else {
          waiter.resolve(message.result);
        }
      }
    } catch (error) {
      protocolError = error;
    }
  });

  child.on("exit", (code) => {
    if (code !== null && code !== 0) {
      for (const waiter of pending.values()) {
        waiter.reject(
          new Error(`stdio server exited with code ${code}\nstderr:\n${stderr}`)
        );
      }
      pending.clear();
    }
  });

  const requestMeta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": {
      name: "god-prompt-modern-stdio-test",
      version: "1.0.0",
    },
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  const discovered = await request(
    child,
    pending,
    "modern-discover",
    "server/discover",
    { _meta: requestMeta }
  );
  assert.deepEqual(discovered.supportedVersions, ["2026-07-28"]);
  assert.equal(
    discovered._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
    "god-prompt-mcp"
  );
  assert.equal(
    discovered._meta?.["io.modelcontextprotocol/serverInfo"]?.version,
    packageJson.version
  );
  assert.match(discovered.instructions, /get_tailored_guidance to load only the needed phase/i);
  assert.match(discovered.instructions, /classify_task/i);
  assert.match(discovered.instructions, /All GodPrompt tools are read-only/i);
  assert.match(discovered.instructions, /create_work_contract/i);
  assert.match(discovered.instructions, /review_work_evidence/i);

  const listed = await request(child, pending, "modern-tools", "tools/list", {
    _meta: requestMeta,
  });
  assert.deepEqual(
    listed.tools.map((tool) => tool.name).sort(),
    EXPECTED_TOOLS
  );
  assert.equal(protocolError, null, `Non-JSON output on stdout: ${protocolError}`);
});
