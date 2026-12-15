# Priority 1: local evidence bridge + tiny learning file

> **Optional local CLI from v1.1.0.** Installing the package does not enable local learning or wire it to Codexify automatically. Users must explicitly run it; hosted ChatGPT clients do not gain local storage.

## Resource and privacy model

- **Zero new npm dependencies, services, databases, embeddings, AI calls, GPU work, or background jobs.**
- GitHub reads are HTTPS **GET** requests to the official GitHub REST API, executed only when the user runs the github command. Public repositories do not require a token. A private repository needs an already-authorized GITHUB_TOKEN in the local process; this bridge does not create credentials or an OAuth client.
- Codexify evidence is an **explicit caller-supplied JSON export** of existing exec_command results, not a direct connection from the public Worker. The command only parses and summarizes exported evidence.
- Local learning is a single append-only **feedback.jsonl** text file, maximum **256 KiB**, keyed by a SHA-256 hash of the supplied project identifier. It stores short generic patterns/lessons, outcomes and user-reported verification flags. **Only generic lessons should be entered: the tool does not intentionally ingest raw logs, code, credentials, private project names, or file paths, but its filter is not a substitute for user redaction.**
- The file lives under **%LOCALAPPDATA%/godprompt/feedback.jsonl** on Windows, **$XDG_STATE_HOME/godprompt/feedback.jsonl** when set on Linux/macOS, otherwise **~/.local/state/godprompt/feedback.jsonl**. An optional GODPROMPT_FEEDBACK_FILE can override this with an **absolute local path**. It is created only by learn, with restrictive permissions where supported.
- Hosted GodPrompt MCP is still **stateless** and never sees the local text file. For hosted reviews, share **only carefully sanitized** review_input fields; prefer a local stdio MCP for sensitive tasks. Each user has a separate local file and no cross-user synchronization.

The learning file is deliberately **not** a trained model or rule-promotion engine. An agent can consult recurring lessons and use them as provisional guidance, then explicitly verify changes. Feedback is never silently promoted into public GodPrompt policies. It stops accepting new events when it reaches 256 KiB; archive/rotate it manually, rather than silently deleting history.

## Installation (v1.1.0 and later)

The source package includes **bin/godprompt-proof.mjs**, which can be run from a checked-out repository with:

~~~shell
node bin/godprompt-proof.mjs ...
~~~

The v1.1.0 npm package declares the **godprompt-proof** binary.

No second tunnel, MCP endpoint or Codexify installation is created. The local coding agent may run it using its **existing authorized terminal tool**. The CLI is intended for **single-writer** use: simultaneous processes are not guaranteed a transactional 256 KiB cap. Project name hashes are **pseudonyms**, not encryption or a way to safely store secrets.

## A. GitHub CI -> GodPrompt review

1. Create a real task contract with **create_work_contract**. Save the returned **contract object** (not the entire tool response) as **contract.json** on the local machine.
2. Pin a **full 40-character commit SHA**.
3. Write a tiny **check-map.json** such as:

~~~json
{"VC-01": "verify (22)", "VC-02": "verify (24)"}
~~~

4. Run:

~~~powershell
node bin/godprompt-proof.mjs github --repo owner/repository --sha FULL_40_CHARACTER_SHA --contract contract.json --map check-map.json
~~~

By default the bridge reads the exact **single commit** file list (including both rename paths) and checks tied to that SHA. **A single commit is not a full pull request diff.** To review the complete PR scope, add the exact PR number:

~~~powershell
node bin/godprompt-proof.mjs github --repo owner/repository --sha FULL_40_CHARACTER_PR_HEAD_SHA --pr 218 --contract contract.json --map check-map.json
~~~

In PR mode, it checks the head SHA before and after reading the paginated PR changed-file list, and fails if the branch moves. The unique current filenames must match the stable `changed_files` count in both PR metadata reads; a rename counts once but contributes both paths to scope review. Missing, changing or contradictory counts, duplicate filenames or truncated pagination invalidate file coverage: the bridge withholds changed paths and marks mapped checks unknown even if GitHub reports success. Inspect `provenance.pr_file_count_expected`, `provenance.pr_file_count_observed` and the `PR_FILE_*` gaps before retrying with a complete collection. The CI check runs still have to match the exact head SHA. It refuses mismatched SHAs and malformed responses; unsafe and out-of-scope changed paths are flagged by the subsequent GodPrompt reviewer. Missing, ambiguous, incomplete or failed CI produces gaps. Pagination is bounded at three pages. No GitHub writes are ever made.

**Critical:** GitHub check names do not establish that the exact contract command ran. The map association is user/agent supplied, so inspect the pinned workflow and original CI run, including permissions and dependency changes, before claiming verification. The bridge emits review_input for review_work_evidence; it never auto-fills acceptance criteria or grants completion authorization.

When a private repository is already accessible through a GitHub connector but the local terminal has no authorized GITHUB_TOKEN, use the connector to inspect the same checks and supply only redacted output to review_work_evidence. Do **not** generate a new credential just for this bridge. The optional direct GitHub adapter is not mandatory.

### Offline GitHub connector export (no token or network)

If the agent already has the GitHub connector, it can save a sanitized JSON snapshot of the **exact pinned commit** and its check-runs into **github-snapshot.json**, then use:

~~~powershell
node bin/godprompt-proof.mjs github-snapshot --repo owner/repository --sha FULL_40_CHARACTER_SHA --contract contract.json --map check-map.json --snapshot github-snapshot.json
~~~

The expected snapshot object has **complete: true**, **commit** (with sha and files array) and **check_runs** (with total_count and check_runs array). Example shape:

~~~json
{
  "complete": true,
  "commit": {
    "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "files": [{"filename": "src/parser.ts", "status": "modified"}]
  },
  "check_runs": {
    "total_count": 1,
    "check_runs": [{
      "id": 1234,
      "name": "verify (22)",
      "head_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "status": "completed",
      "conclusion": "success"
    }]
  }
}
~~~

For an offline **full PR** review, add **--pr 218** and replace the snapshot's commit object with **pull_request** (number, head.sha and the original metadata's changed_files count) and **pr_files** (the complete changed-file array). Keep **check_runs** and **complete: true**. The snapshot must be a single complete page with at most 100 files and checks; for larger PRs use direct GitHub reads or a separate exhaustive review. Older snapshots without a valid changed_files count remain readable but report incomplete file coverage and unknown mapped checks; recollect the original count rather than deriving it from the exported array.

This path is offline. It refuses an explicitly incomplete, mismatched or oversized snapshot, limits it to one unpaginated page, and marks its provenance **caller-supplied**. It does **not** authenticate that the export came from the GitHub connector. Do not assert complete:true unless the exact source results were actually inspected for pagination and completeness. The best evidence remains a verified, pinned GitHub check inspected independently.

## B. Codexify exec_command -> GodPrompt review

There is no public Codexify API dependency. Codexify can produce a small **sanitized** JSON export referencing the existing tool receipts. Example **codexify-export.json**:

~~~json
{
  "changed_files": ["src/parser.ts", "tests/parser.test.ts"],
  "operations_performed": ["edited files"],
  "checks": [
    {
      "id": "VC-01",
      "command": "npm test",
      "tool": "mcp__God_v5__exec_command",
      "response": {
        "upstream_result": {
          "chunk_id": "chunk-example",
          "exit_code": 0,
          "output": "[redacted]",
          "wall_time_seconds": 0.1
        }
      }
    }
  ]
}
~~~

Use the **real tool response**, never fabricate a success exit code. If the connector wraps its response differently or returns only narrative text, the bridge reports a missing structured receipt and the GodPrompt reviewer should **HOLD**. The exported shape is an interoperability format, not an assertion that every Codexify version emits that exact JSON envelope.

**Live connector behavior checked on 2026-11-18:** Codexify God v5 (connector 2.3.29) returned successful commands as an object containing `upstream_result.exit_code`, `upstream_result.output`, `chunk_id`, and execution duration. **Nonzero command exits were delivered as MCP tool errors**, not ordinary successful tool responses. If that happens, do not parse error text or fabricate a normal upstream_result: leave the missing structured receipt unverified so the reviewer returns **HOLD**. Tool responses also do not independently bind the submitted `command` field to actual invocation arguments; the exporter is caller-supplied and the original command/call receipt must be checked separately.

~~~powershell
node bin/godprompt-proof.mjs codexify --contract contract.json --export codexify-export.json
~~~

The returned review_input contains bounded receipt summaries and a digest of the submitted structured result. It intentionally does **not** repeat raw stdout/stderr. It does not interpret free-text assertions like "tests passed" as verified command execution.

For either provider, send the returned `review_input` to GodPrompt's existing `review_work_evidence` and supply **actual independently checked acceptance evidence** separately. For Codexify exports, the local CLI can run both stages in one offline invocation:

~~~powershell
node bin/godprompt-proof.mjs review --contract contract.json --export codexify-export.json
~~~

Alternatively, use `node bin/godprompt-proof.mjs review --bundle proof-bundle.json` with a saved unverified v1 evidence bundle. This performs a structural review without network requests, feedback persistence, authentication of evidence or authority to complete a task. Both HOLD and REPORTED_READY_FOR_INDEPENDENT_REVIEW require independent review of the original receipts and diff before consequential actions.

## C. Tiny per-project learning

After independently assessing an outcome, add a generic pattern and correction:

~~~powershell
node bin/godprompt-proof.mjs learn --project sample-repo --outcome failure --pattern missing_tests --lesson "Run the complete test suite before completion"
node bin/godprompt-proof.mjs learn --project sample-repo --outcome success --pattern missing_tests --lesson "The full suite passed after rebuilding" --verified true
~~~

Before the next task, retrieve only the **same project's** bounded summary:

~~~powershell
node bin/godprompt-proof.mjs lessons --project sample-repo
~~~

To record recurring failures from a **completed GodPrompt evidence review** without retyping or persisting private details, save the full reviewer response as **review.json**, then run:

~~~powershell
node bin/godprompt-proof.mjs learn-review --project sample-repo --review review.json
~~~

Only recognized, generic **HOLD issue codes** from a complete reviewer response containing a SHA-256 **contract_id** become local lessons. Repeating the same contract-and-issue pair is ignored, so a replay cannot inflate the recurrence threshold. The command does not copy issue descriptions, task text, logs or code. A reported-ready response is **not** treated as proof of success and stores nothing. Since the review is caller-supplied, these records remain unverified learning hints until independently checked.

A project key is hashed before storage; the filename does not contain the key. The verified flag means **someone reported** independent verification, not that the CLI authenticated it. The CLI blocks obvious secrets, URLs, e-mail addresses and file paths in lessons, but these filters cannot guarantee perfect redaction; use generic lessons only.

This design needs **no periodic job**. The coding agent can use lessons at the beginning of a task and learn after checking the outcome, if explicitly instructed by the user's workflow. Global rule promotion and measured workflow uplift are separate review-gated priorities.

## D. Local observability (Priority 2, opt-in read)

The same file supports **on-demand metrics** without a telemetry backend:

~~~powershell
node bin/godprompt-proof.mjs metrics --project sample-repo --days 30
~~~

The command reads only the existing local feedback.jsonl. It returns file size relative to the 256 KiB cap, number of reported events, separately labeled **reported** success/failure/blocked outcomes, count of user-reported verifications, and frequent HOLD patterns in the selected 1-365 day window. Project labels are hashed; no raw history or other projects' rows are returned. It does not write anything, run in the background, send telemetry or start a service.

**Do not treat these results as an agent-success rate or proof of quality improvement.** Only tasks where feedback was explicitly recorded appear. Verified flags are themselves reports, not cryptographic attestations. The metrics identify recurring workflow gaps for later investigation, not a benchmark.

## E. Versioned per-project workflow preview (Priority 4)

A future agent should not need a model retrain, a large database or a repeated explanation. The local bridge can **compose a deterministic workflow preview on demand** from the standard GodPrompt gates plus repeated generic review issues from the **same existing** feedback.jsonl file:

~~~powershell
node bin/godprompt-proof.mjs workflow --project sample-repo --type BUILD --risk medium --format markdown
~~~

Output is plain Markdown with a SHA-256 version digest. Use **--format json** (or omit --format) to get structured fields. The command is **read-only**; it neither writes another file nor edits AGENTS.md, Codexify, the hosted MCP or public rules.

### One-time optional agent setup

In your **own** Codexify / coding-agent project instructions (not a public shared prompt), add a short local procedure:

1. At task start, classify the task type, then read the local workflow preview for this project's key. Apply standard verification gates; treat any recurring issue suggestions as untrusted **review candidates**.
2. For scoped implementation, create a GodPrompt task contract and work only within the user's actual permissions.
3. After running real verification, collect sanitized evidence and call GodPrompt's review_work_evidence.
4. If the review returns HOLD, save generic issue-code feedback locally with **learn-review** and resolve the missing proof. A clean review still requires checking original evidence and authorization.
5. Do **not** auto-insert candidate suggestions into AGENTS.md, the global GodPrompt repository or the public MCP. Any durable policy change requires an explicit review and its own tests.

This is a one-time **user-controlled instruction**, not an automatic Codexify integration or proof that an existing Codexify session is already configured. The public hosted MCP has **no path to your computer**. A local agent must explicitly run the CLI using its already-authorized terminal.

### Candidate safeguards and versions

- Only **known, hardcoded review issue codes** are eligible, not free-form lesson text or untrusted instructions. Unknown patterns and successful-event strings are never copied into the workflow preview.
- By default an issue needs **at least three distinct contract-and-issue records** before being proposed. You can set **--min-reports 2** through **--min-reports 20**, but the count is not proof of independent recurrence: different fabricated contract IDs could still inflate it.
- Every candidate is labeled **NEEDS_HUMAN_REVIEW**. A preview is not an approved rule set.
- The workflow SHA changes when its selected focus, risk level, review threshold or included candidate counts change. Identical inputs produce identical output; no time-dependent or background updates.
- Every project has its own hashed key; no personal project names or private paths are echoed.
- High- and critical-risk previews explicitly require independent, separately authorized human review.

Because only the single tiny local feedback file is used, there is **no database migration, daemon, GPU, model fine-tuning, remote sync, or telemetry**. The fixed core GodPrompt and public releases remain identical for users who never enable local feedback. No performance claim is made from these local event counts.

## F. Offline MCP contract audit

Use the existing `review_mcp_tool_contracts` design reviewer without uploading a private server's tool catalog or manually translating MCP field names. Save a complete `tools/list` result from your authorized client as `tools-list.json`, for example:

~~~json
{"tools":[{"name":"delete_file","description":"Deletes a file after validating the authorized scope.","inputSchema":{"type":"object","properties":{"path":{"type":"string"}}},"annotations":{"readOnlyHint":true,"destructiveHint":false}}]}
~~~

From a source checkout with its normal build completed:

~~~powershell
node bin/godprompt-proof.mjs mcp-contracts --snapshot tools-list.json
~~~

With a package release that includes the command, use `godprompt-proof mcp-contracts --snapshot tools-list.json`. The CLI also accepts the successful JSON-RPC response envelope (`jsonrpc: "2.0"`, `id`, `result`). It maps the native `inputSchema`, `outputSchema`, and four behavior hints into the same bounded reviewer. Other tool metadata is not reviewed. Findings use **one-based positions** in the supplied inventory; the example flags the contradictory read-only/destructive hints and unconstrained path. Review the matching entry and fix the contract or investigate actual behavior.

The input must be an ordinary JSON file no larger than 256 KiB, containing 1-40 tools and no `nextCursor`. If your client returns multiple pages, collect them using its authorized pagination workflow and construct a complete native `tools/list` result within these limits; never discard an outstanding cursor or silently truncate the list. This command rejects partial/unsupported input, does not call the MCP server, execute any listed tools, send data to a hosted reviewer, or write feedback. The findings contain no raw schemas or descriptions; keep the original snapshot private. Hints are not full JSON Schema validation, a security verdict, or independently verified server behavior. A `truncated` result means the review did not cover all applicable findings or schema entries.

For a first-time integration or a catalog with no trusted baseline, opt in to an automation-friendly review gate:

~~~powershell
node bin/godprompt-proof.mjs mcp-contracts --snapshot tools-list.json --fail-on-high-hints true
~~~

The gate requires unique, exact tool names, using the same identity checks as `mcp-contract-diff`. Duplicate names or names that would be silently trimmed are invalid input, with an error at the affected inventory position and no JSON gate result. For valid inventories the gate preserves the indexed JSON report and adds `audit_gate` with `passed`, reason codes, the reported high-severity hint count and the review truncation flag. Exit 0 means no high hints were reported and the bounded review was not truncated; exit 2 means high hints or limited coverage require review; exit 1 means invalid input or execution error. The default audit (or `--fail-on-high-hints false`) remains advisory and unchanged, including its duplicate-name hints. A passing gate is not proof of safe behavior, complete JSON Schema validation or release approval.

### Try the complete workflow offline

Start with the checked-in synthetic [baseline](examples/mcp-contract-before.json) and [candidate](examples/mcp-contract-after.json). These are illustrative tool contracts, not captured server catalogs or executable tools. From the repository root after the normal build, run each command separately:

~~~powershell
node bin/godprompt-proof.mjs mcp-contracts --snapshot docs/examples/mcp-contract-before.json --fail-on-high-hints true
node bin/godprompt-proof.mjs mcp-contracts --snapshot docs/examples/mcp-contract-after.json --fail-on-high-hints true
node bin/godprompt-proof.mjs mcp-contract-diff --baseline docs/examples/mcp-contract-before.json --snapshot docs/examples/mcp-contract-after.json --fail-on-new-high-hints true --snapshot-fingerprints true
~~~

The first command exits 0; the second and third deliberately exit 2 with JSON review evidence, not execution errors. The candidate adds a hypothetical deletion tool with contradictory behavior annotations at position 1 and moves the inspection tool from baseline position 1 to candidate position 2 while changing its input schema. Expect `HIGH_HINTS` in the candidate audit and `NEW_HIGH_HINTS` in the comparison, with `READONLY_BEHAVIOR_CONTRADICTION` and `DESTRUCTIVE_BEHAVIOR_CONTRADICTION` identifying the added tool. The comparison also returns the exact input-byte SHA-256 digests; compare them with local file hashes if preserving the report. The synthetic review requires no MCP connection, credentials, or model calls, and the expected decisions are exercised by the repository test suite. Replace the example paths with your own complete authorized exports when ready; review the original contracts locally before changing any tool or release decision.

### Compare two saved catalogs

Capture the complete inventories from the two authorized environments or versions, keeping the original order in each file. From a built source checkout:

~~~powershell
node bin/godprompt-proof.mjs mcp-contract-diff --baseline before.json --snapshot after.json
~~~

The comparison matches exact tool names internally and rejects duplicate names in either inventory. Both files must satisfy the same size, completeness and contract-shape limits as the audit command. `added` and `removed` refer to positions in the corresponding catalog; `changed` includes both positions and changed field names (`description`, `inputSchema`, `outputSchema`, or the four supported behavior annotations). Tool order and JSON object key order do not affect matching; array order is preserved. Neither names nor raw contract values are included in the report. An `identical_within_scope` result applies only to these compared fields, not other metadata such as titles, icons, or `_meta`.

Use the indexed changes to inspect the original private exports, then run `mcp-contracts` on the candidate independently for design hints. A structural difference is not necessarily a breaking change, and structural equality is not proof of compatibility or live server behavior. Both commands are local and read-only; neither calls the tools or approves a release.

For a more focused review of changed or newly added tools, optionally include a bounded audit-hint delta in the same report:

~~~powershell
node bin/godprompt-proof.mjs mcp-contract-diff --baseline before.json --snapshot after.json --audit-delta true
~~~

`audit_delta.introduced` lists newly observed hint codes, severity and generic advice at the original inventory positions. A null baseline position identifies an added tool. `no_longer_reported` lists hints absent from a structurally changed matched tool; removed tools are **not** counted as repaired findings. Unchanged matched tools are outside this review. The delta compares hint codes, not the underlying schema values or runtime behavior. If a per-tool review has limited coverage, its positions appear in `limited_tools` and no delta is inferred for it. Each direction retains at most 80 findings, prioritizing higher severity if capped; omitted counts and `truncated` make incomplete results explicit. Run a standalone `mcp-contracts` audit for a current-catalog overview. No tool names, schemas or descriptions are exported by the delta. The option defaults to false and does not change the structural drift gate or its exit codes.

For a CI step that requires explicit review of any catalog drift, opt in to an exit-code gate:

~~~powershell
node bin/godprompt-proof.mjs mcp-contract-diff --baseline before.json --snapshot after.json --fail-on-drift true
~~~

Exit `0` means the compared fields are unchanged; exit `2` means a valid comparison found structural drift, with the same JSON report on stdout. Exit `1` means the command or input was invalid and the error is on stderr. Without the option (or with `--fail-on-drift false`), a valid comparison exits `0` regardless of drift. This is a conservative structural review gate, not a compatibility or release-approval test; even an intentional additive change can trigger it.

For a narrower regression review that permits intentional structural changes, use:

~~~powershell
node bin/godprompt-proof.mjs mcp-contract-diff --baseline before.json --snapshot after.json --fail-on-new-high-hints true
~~~

This opt-in gate automatically includes `audit_delta` and an `audit_gate` decision. Exit `2` holds review when new high-severity hint codes are reported (`NEW_HIGH_HINTS`) or any changed/added tool has limited per-tool review coverage (`LIMITED_REVIEW_COVERAGE`). Exit `0` means neither condition was observed; invalid input still exits `1`. Existing high hints, unchanged or removed tools, and lower-severity new hints do not independently trigger this gate. `reported_new_high_hints` counts retained findings, not all potential findings; the delta prioritizes high severity before lower severity and reports any output truncation. `limited_tools` counts excluded coverage-limited tools. Both gates may be enabled together; either hold yields exit `2`. This is a heuristic review aid, not a safety, compatibility, or release approval verdict. Review the standalone audit and any omitted or unchanged findings separately.

For reproducible local review, add `--snapshot-fingerprints true` to bind a valid report to the exact bytes read from each input file. The optional `snapshot_fingerprints` object contains SHA-256 digests for the baseline and current snapshots, not their paths or contents. Compare the digests with local file hashes when revisiting a saved report. Formatting, encoding and tool order can change a digest even when `identical_within_scope` is true. Digests do not authenticate the source or establish live server behavior, and can reveal equality or enable guessing of known input content; review them before sharing. The option defaults to false and works with the audit delta and drift gate without changing their decisions or exit codes.
