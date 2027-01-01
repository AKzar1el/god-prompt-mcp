# Claude GodPrompt Engineering compatibility plan

**Goal:** A separate, reviewable Skill + MCP bundle using the existing GodPrompt Engineering evidence algorithms and no behavioral instruction retrieval.

**Architecture:** A dedicated Worker and explicit reviewed allowlist reuse the existing tool registration and validation code. It omits server instructions, dynamic prompt/skill retrieval, cross-chat handoffs and UI resources; tool result guidance is advisory and task-specific. The existing Worker, OpenAI bundle, registry metadata and npm package remain unchanged. A bundled, user-invoked skill documents this narrower surface.

**Constraints:** No external APIs, application storage, paid infrastructure, credentials, autonomous execution, persistent behavior changes, or claims of independent validation. No deployment until CI green and the existing Free Workers plan is verified. Await actual Claude review rather than claim approval.

1. Write failing integration tests for exact tool inventory, titles, stateless boundaries, contract output, malformed inputs and full existing Worker preservation.
2. Implement isolated Worker, reviewed metadata, and evidence-only response projection for contracts. Verify both legacy and modern MCP transport.
3. Create dedicated plugin manifest, skill, privacy documentation and no-binding Worker configuration. Assert bundle references the isolated endpoint and contains no hooks or other servers.
4. Run all tests, typecheck, dry-run Worker bundle, source diff. Open protected PR. Deploy only the independent Worker on current Free plan; verify actual MCP tool discovery before directory submission.
