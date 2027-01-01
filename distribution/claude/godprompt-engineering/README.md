# GodPrompt Engineering

A Skill + read-only MCP connector for reviewing software engineering evidence, derived from the maintained [GodPrompt Engineering MCP project](https://github.com/AKzar1el/god-prompt-mcp). This separate Claude directory surface offers 13 bounded tools, without dynamic instruction retrieval, cross-chat handoffs, autonomous execution, or local file access.

## Examples

- Draft requirement-traceable tests for a supplied specification; distinguish proposed and executed tests.
- Review a supplied unified diff for risk signals and missing verification.
- Assess reported CI, artifact provenance and rollback evidence for release blockers.

The hosted connector requires no account or API key. It is not a repository integration, an autonomous agent or a deployment service. All findings are based on caller-supplied evidence. The tools do not independently verify claims.

## Privacy and support

The MCP processes supplied inputs in memory on an independent stateless Cloudflare Worker. Application code does not retain tool inputs, collect telemetry, call external APIs, or store personal memory. Worker request logging is disabled in this deployment configuration; hosting and client infrastructure may still process technical metadata under their policies. Do not send secrets, personal health information or confidential logs. See the [project privacy policy](https://github.com/AKzar1el/god-prompt-mcp#privacy-policy) and [operator privacy policy](https://tomiseregi.si/privacy). Support: [GitHub Issues](https://github.com/AKzar1el/god-prompt-mcp/issues).

The separate endpoint must be deployed and verified before distribution. Existing GodPrompt/OpenAI integrations are unaffected.

MIT licensed.
