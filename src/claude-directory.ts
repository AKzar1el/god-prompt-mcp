/** Standalone directory evidence surface. The original OpenAI/stdio servers are unchanged. */
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { registerWorkContractTools } from "./work-contract.js";
import { registerPublicEngineeringTools } from "./public-engineering.js";
import { registerDecisionSupportTools } from "./decision-support.js";
import { registerTrajectoryTool } from "./agent-trajectory.js";
import { registerImpactTool } from "./change-impact.js";
import { registerMcpContractAuditTool } from "./mcp-contract-audit.js";
import { registerInstructionAuditTool } from "./instruction-audit.js";
import { registerAdversarialPlanningTool } from "./adversarial-planning.js";

// Enumerated and reviewed individually. A future registration requires explicit review.
const DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  create_work_contract: "Constructs a fingerprinted engineering task contract from explicit scope, acceptance criteria, risk and proposed verification commands. Reports missing definitions. Does not execute commands or authorize actions.",
  review_work_evidence: "Checks a supplied task contract and reported changed files, command receipts, acceptance evidence and restrictions for discrepancies. Findings are not independently verified or authorization to deploy.",
  review_code_change: "Analyzes a supplied unified diff for line-anchored risk signals, changed-file coverage and review gaps. Heuristic evidence only; no repository access or code execution.",
  audit_requirements: "Identifies missing acceptance scenarios, qualitative obligations and duplicate statements in supplied software requirements. Does not verify business correctness.",
  build_test_matrix: "Produces proposed positive, negative, boundary and regression cases from supplied software requirements, with requirement traceability and uncovered criteria. No tests are executed.",
  diagnose_failure: "Returns bounded hypotheses and differentiating experiment ideas from supplied failure symptoms and sanitized logs. Does not establish root cause or run experiments.",
  assess_release_readiness: "Checks caller-reported CI results, source and artifact revisions, rollback, migration and approval evidence for release blockers. Does not independently verify evidence or authorize deployment.",
  compare_evaluation_runs: "Compares paired, caller-reported outcomes by exact case ID and reports coverage exclusions and sample limitations. No external API or persisted result.",
  audit_agent_trajectory: "Reviews bounded caller-supplied event metadata for repeated failures, scope drift, stale verification and premature completion. No raw log access or action execution.",
  trace_change_impact: "Ranks affected files and proposed tests from supplied dependency and requirement mappings. No repository reads or test execution.",
  review_mcp_tool_contracts: "Reviews supplied MCP tool metadata and schemas for narrowly defined design issues. Does not access or execute the reviewed tools.",
  audit_agent_instructions: "Reports potential duplicates, opposing action constraints and unsafe override wording in supplied policy documents. Source text is analyzed as data and is not executed or promoted.",
  design_adversarial_tests: "Produces proposed negative, boundary, property, metamorphic and trust-boundary test ideas from supplied field contracts. No executable code or tests are run.",
});

// Preserve original engineering algorithms and contract hashes, but omit the
// full-edition workflow/instructions and cross-tool directives from this surface.
function projectContractResult(name: string, value: unknown): unknown {
  if (name !== "create_work_contract" && name !== "review_work_evidence") return value;
  if (!value || typeof value !== "object") return value;
  const result = value as { isError?: boolean; structuredContent?: Record<string, unknown> };
  if (result.isError || !result.structuredContent) return value;
  const { workflow: _workflow, instructions: _instructions, next_step: _nextStep, ...data } = result.structuredContent;
  if (Array.isArray(data.issues)) {
    data.issues = data.issues.map((issue: { code?: string; detail?: string }) =>
      issue.code === "TASK_TYPE_UNCLASSIFIED"
        ? { ...issue, detail: "The task type is unspecified; an explicit engineering task category is required." }
        : issue);
  }
  return { ...result, structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

function createDirectoryServer(): McpServer {
  // No server-level behavioral instructions, resources, skill extension or UI registration.
  const server = new McpServer({ name: "godprompt-engineering-claude", version: "1.0.0" }, { maxToolInputElements: 2048 });
  const registered = new Set<string>();
  // Adapt the public SDK registration API so the input/output schemas and
  // handlers cannot drift from the existing typed registrations. Unknown tools
  // fail closed; the explicitly excluded cross-chat handoff is never registered.
  const registrar = new Proxy(server, {
    get(target, key) {
      if (key !== "registerTool") throw new Error("Directory registrations may only register tools");
      return (name: string, config: Record<string, unknown>, callback: (...args: unknown[]) => unknown) => {
        if (name === "create_context_handoff") return undefined;
        if (!Object.hasOwn(DESCRIPTIONS, name) || registered.has(name)) throw new Error(`Unreviewed directory tool: ${name}`);
        if (typeof config.title !== "string" || !config.title.trim() || config.scopeChallenge) throw new Error(`Invalid directory tool metadata: ${name}`);
        registered.add(name);
        const { _meta, icons, annotations, ...schemaConfig } = config;
        return Reflect.apply(target.registerTool, target, [name, {
          ...schemaConfig,
          description: DESCRIPTIONS[name],
          annotations: { title: config.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async (...args: unknown[]) => projectContractResult(name, await callback(...args))]);
      };
    },
  });
  registerWorkContractTools(registrar);
  registerPublicEngineeringTools(registrar);
  registerDecisionSupportTools(registrar);
  registerTrajectoryTool(registrar);
  registerImpactTool(registrar);
  registerMcpContractAuditTool(registrar);
  registerInstructionAuditTool(registrar);
  registerAdversarialPlanningTool(registrar);
  if (registered.size !== Object.keys(DESCRIPTIONS).length) throw new Error("Directory tool catalogue incomplete");
  return server;
}

const handler = createMcpHandler(createDirectoryServer, { maxRequestBodySize: 1024 * 1024 });
export default {
  fetch(request: Request) {
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not Found", { status: 404 });
    return handler.fetch(request);
  },
};
