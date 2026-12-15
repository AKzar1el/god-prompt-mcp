# Free paired coding-agent benchmark (P5)

This contains 12 **runnable coding microtasks** with known bugs and test oracles. They are original synthetic engineering tasks, **not** SWE-bench Verified, and no scores are proof of real agent productivity until matched agent runs have been performed.

## Run protocol

1. Freeze the exact `suite.json` and `microtasks/` revision. Create two independent clean copies of each task from the same broken baseline. For the shipped layout, capture the byte-level fingerprint with `node benchmarks/agent-ab/run.mjs fingerprint benchmarks/agent-ab/suite.json fixed-seed`. Save this JSON as `baseline.json` (UTF-8 without a BOM) alongside the exact Git revision. In each pristine arm, before the agent edits anything, run `node benchmarks/agent-ab/run.mjs fingerprint-check benchmarks/agent-ab/suite.json baseline.json fixed-seed` using the same runner revision and seed. Exit 0 means the supplied fingerprint matches; exit 2 reports fixture/plan/seed differences and which of the four fixed paths changed; exit 1 means invalid or unreadable input. Investigate any nonzero exit before running or grading the trial. The check is read-only and does not authenticate the saved baseline.
2. Use exactly the same model, reasoning effort, environment, time budget and tool privileges for baseline and candidate. Allow only the current task's `broken.mjs` file to be changed.
3. Produce a randomized A/B run order: `node benchmarks/agent-ab/run.mjs plan benchmarks/agent-ab/suite.json fixed-seed`. The plan is deterministic, exposes each task's description, allowed edit paths and time budget when supplied, and binds these fields alongside the task ID, revision and test command. Store the seed/hash with every record. The plan hash is not a digest of fixture file contents: retain the exact source revision separately.
4. Baseline arm uses the coding agent **without GodPrompt**. Candidate arm uses GodPrompt's scoped Skill and MCP. Prevent candidate context or file changes from bleeding into baseline.
5. For each task, invoke the exact `test_command` in an independent checkout after the agent stops. It is normal for the original broken fixtures to fail before repair. Grading evidence must include the command exit status, task revision and a preserved redacted test receipt, not only an agent claim.
6. Generate a result template with the same suite and seed, for example `node benchmarks/agent-ab/run.mjs template benchmarks/agent-ab/suite.json fixed-seed > results.json` (use a new file and a shell that redirects as UTF-8 without a BOM; on Windows PowerShell 5, save the printed JSON as UTF-8 without a BOM instead). The template pre-fills `suite_id`, `plan_hash`, task IDs and revisions for both arms. Replace every `null` with observed evidence: `model`, `environment`, `passed`, `wall_ms`, `tokens`, `tool_calls`, `grade_source: "test_runner" | "agent_report"`. Preserve the IDs, revisions and plan hash. Unfilled templates are rejected by the scorer; never substitute zero or a passing grade for missing evidence.
7. Check result readiness while collecting evidence: `node benchmarks/agent-ab/run.mjs check benchmarks/agent-ab/suite.json results.json fixed-seed`. The JSON report lists every missing or invalid field and mismatched identifier using JSON Pointer paths (for example, `/trials/0/baseline/wall_ms`) and frozen task IDs where available. It exits 1 when the records cannot be scored and 0 when they meet the same validation rules as `score`. It does not expose submitted evidence values or run any tests. An untouched 12-task template has 168 missing measurement fields; fill them with actual observations rather than placeholders.
8. Score only complete matched pairs with `node benchmarks/agent-ab/run.mjs score benchmarks/agent-ab/suite.json results.json fixed-seed`. The scorer rejects incomplete sets and incompatible model/environment IDs. A ready report is structural validation, not independent evidence that the measurements or grading are authentic.

During collection, read `collection_progress` in the `check` report before inspecting individual issue paths. `task_rows_ready` and `task_rows_pending` count frozen tasks whose paired rows have no task-specific validation issues or still need attention, respectively. `pending_task_ids` lists the latter in frozen plan order, including missing or duplicate rows and any selected strict-policy failures. `non_task_issue_count` counts other issues, such as a mismatched plan hash or unexpected row inventory. All task rows can be ready while a non-task issue still prevents scoring; use `ready_to_score` as the definitive structural gate. These counts describe supplied records only, not verified executions or grading receipts.

For a trial intended to use test-runner grading rather than exploratory agent self-reports, append `--require-test-runner` to both commands:

```sh
node benchmarks/agent-ab/run.mjs check benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner
node benchmarks/agent-ab/run.mjs score benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner
```

The opt-in gate requires `grade_source: "test_runner"` on both arms of every task. `check` returns `TEST_RUNNER_REQUIRED` with the exact JSON Pointer for each agent-reported grade and exits 1; `score` refuses the same input without emitting a score. Missing or invalid labels retain their ordinary validation errors. Successful strict reports include `require_test_runner: true`. Without the flag, exploratory self-reports remain supported and explicitly labeled. The gate checks submitted labels only: retain and independently inspect the actual test receipts before relying on any result. It does not execute or authenticate the grader, alter the plan hash, or establish productivity gains.

For a single-context benchmark (one model and environment across the whole suite, not merely within each pair), also pass `--require-uniform-context` to both commands:

```sh
node benchmarks/agent-ab/run.mjs check benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner --require-uniform-context
node benchmarks/agent-ab/run.mjs score benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner --require-uniform-context
```

The uniform-context gate uses the first pair with valid, matching context labels in frozen task order as the reference. Other internally matched pairs with different `model` or `environment` identifiers produce `MIXED_CONTEXT` issues at the corresponding baseline fields; inspect both arms and separate distinct experimental contexts rather than relabeling evidence. Missing or within-pair mismatched labels retain their ordinary validation errors. `check` exits 1 and `score` emits no score when the gate fails; successful strict reports include `require_uniform_context: true`. Without this flag, heterogeneous but internally matched pairs remain eligible for exploratory scoring. Neither gate authenticates model identity, execution budgets, environment, or grading receipts. Both flags may be used independently or together after the optional seed.

## Interpret carefully

### Pin reviewed measurement inputs

When preserving a readiness report for later scoring, request exact local input fingerprints:

```sh
node benchmarks/agent-ab/run.mjs check benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner --require-uniform-context --input-fingerprints
```

If the report is ready and the evidence has been independently reviewed, copy `input_fingerprints.review_sha256` from that report and supply it when scoring (replace `REVIEW_SHA256` with the actual 64-character lowercase digest):

```sh
node benchmarks/agent-ab/run.mjs score benchmarks/agent-ab/suite.json results.json fixed-seed --require-test-runner --require-uniform-context --expect-review-sha256 REVIEW_SHA256
```

The optional receipt hashes the exact suite and results bytes that were parsed, the seed and both policy flags. Flag order is irrelevant; editing either input (even whitespace), changing the seed, or changing either policy invalidates the pin. A valid but different pin returns `REVIEWED_INPUT_MISMATCH` and current fingerprints, exits 2, and emits no score. Malformed input or a failed scoring validation still exits 1. `--input-fingerprints` may also be used with `score` without a pin, and a pin automatically includes the fingerprints on success. Default reports are unchanged. Fingerprinting requires ordinary unlinked files of at most 256 KiB and performs no network or grading. The receipt binds inputs, not an authenticated reviewer, verified measurements, grader receipts, runtime environment or runner revision; retain the fixture fingerprint and exact revision separately.

Plans and results generated before protocol metadata was included in the hash may no longer match the shipped suite. Generate a fresh plan and template before new runs; preserve historical records with their original protocol and hash. Do not relabel old measurements to make them pass validation. Minimal custom manifests without these optional fields retain their original plan hash.

The fingerprint is separate from the existing plan hash and scoring protocol. It hashes the exact bytes of `suite.json`, `run.mjs`, `microtasks/broken.mjs` and `microtasks/checks.test.mjs` and returns their relative paths, byte counts and SHA-256 digests, plus the aggregate `fixture_hash`. It requires this fixed layout and ordinary, non-linked files of at most 256 KiB; it does not follow manifest-supplied paths, traverse other files or execute test commands. Even a line-ending or formatting change affects the fingerprint. This is a local, non-atomic observation, not an authenticated Git revision, full dependency/environment digest, proof of clean checkouts or independent grading evidence. Capture it only in quiescent, isolated copies and retain the other protocol evidence.

`fingerprint-check` validates the saved version-1 fingerprint's fixed file inventory and aggregate before comparing it with a fresh observation. The JSON report separates `suite_matches`, `seed_matches`, `plan_matches` and `fixture_matches`; `changed_files` identifies size and digest changes without printing file contents, absolute paths or submitted metadata. An internally consistent fingerprint can still be fabricated. Retain the original trusted capture and independently verify the source revision, environment and isolated checkout. Fingerprints generated with a different runner revision are expected to differ because `run.mjs` itself is hashed.

A/B outcomes are **caller-imported records**; the scorer never invokes a model, tests, or remote resources. The 12 tiny tasks are for early integration screening and not enough to establish benefits on real repositories. Expand to 10-20 real issue/fix tasks with pinned reference tests, independent blinded grading, and multiple seeds before claiming practical performance gain. Reuse SWE-bench Verified only within its license and runtime constraints; do not silently substitute synthetic fixtures for that dataset.

When reading a score, use `improved`, `regressed`, `both_passed_pairs` and `both_failed_pairs` to distinguish changes in correctness from unchanged results. The existing all-pair resource deltas include failures (a fast failure may be cheaper than a correct fix). `both_passed_resource_deltas_candidate_minus_baseline` reports mean and median token, wall-time and tool-call deltas only for tasks where both arms report success; negative values mean lower candidate resource use. It is `null` when no pair passed in both arms. Check `both_passed_reported_test_runner_pairs` against `both_passed_pairs` for the supplied grade-source coverage. This selected subset is descriptive, not an unbiased or independently verified estimate of productivity across the whole suite.

Each `case_results` row also includes `resource_deltas_candidate_minus_baseline` with signed `tokens`, `wall_ms` and `tool_calls` differences. Use the row's `baseline_passed`, `candidate_passed` and `grade_sources` to filter comparable successes or investigate an individual regression before drawing conclusions from the aggregate. For example, `tokens: -500` on a failed candidate is not evidence of improved efficiency. These differences come from imported measurements only, with no raw model or environment identifiers added to the report.

The output `independently_verified:false` and `causal_productivity_gain_claimed:false` are intentional. A full live comparison would need an available coding agent, its explicit model budget and isolated workspaces; the P5 CI does not pretend those runs happened.
