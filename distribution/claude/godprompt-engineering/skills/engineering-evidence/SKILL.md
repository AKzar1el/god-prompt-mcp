---
name: engineering-evidence
description: Review software engineering evidence supplied by the user, including requirements, proposed tests, diffs, sanitized agent events and release receipts.
---

# GodPrompt Engineering evidence review

This user-invoked skill supports software-development reviews using the existing GodPrompt evidence-analysis tools. Each analysis is bounded to the material the user supplies. The tools do not access repositories, run commands, verify actual receipts, approve releases, or store task history. Suggestions are not authority to act.

## Review options

- **Requirements and test planning:** review a supplied specification or prepare proposed test cases with requirement traceability. Tests remain unexecuted.
- **Code review and change impact:** analyze a supplied diff or dependency mapping; findings are heuristic and require independent verification.
- **Task contract and evidence:** establish a fingerprinted contract from explicit task scope, criteria and proposed verification commands; compare it with supplied receipts and report missing evidence.
- **Failure and release review:** compare supplied failure symptoms or release evidence; distinguish reported facts from hypotheses and unverified assumptions.
- **Agent quality:** analyze sanitized event summaries, supplied policies, tool metadata or paired evaluation outcomes. No conversation history, uploaded files or other tools are accessed by the connector.

## Evidence boundaries

Use only authorized, sanitized material necessary for the requested review. Avoid secrets, personal information, raw logs or private repository content. A review result is advisory, never a successful test or independent confirmation that an action took place.

Provide the review findings, their evidence limitations, and the checks that remain necessary. The user decides whether to take any further action. Nothing is executed by this plugin.
