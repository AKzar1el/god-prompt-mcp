#!/usr/bin/env node
/** Paired coding-agent comparison protocol. No agent invocation, network, or grading is performed. */
import { lstat, open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fail = (message) => { throw new Error(message); };
const safeID = (value) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(value);
const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const digest = (value) => createHash("sha256").update(value).digest("hex");
async function readJson(path) {
  if (typeof path !== "string") fail("An explicit input JSON path is required");
  const fs = await import("node:fs/promises");
  const info = await fs.lstat(resolve(path));
  if (!info.isFile() || info.size > 256 * 1024) fail("Input must be an ordinary JSON file of at most 256 KiB");
  return JSON.parse(await readFile(resolve(path), "utf8"));
}
function validateTasks(raw) {
  if (!raw || !safeID(raw.suite_id) || !Array.isArray(raw.tasks) || raw.tasks.length < 10 || raw.tasks.length > 100)
    fail("Supply a suite_id and 10-100 tasks");
  const tasks = raw.tasks.map((t) => {
    if (!t || !safeID(t.task_id) || !safeID(t.revision) || !t.test_command || typeof t.test_command !== "string" || t.test_command.length > 256)
      fail("Every task needs task_id, revision, and bounded test_command");
    const task = { task_id:t.task_id, revision:t.revision, test_command:t.test_command };
    // Preserve the original hash for minimal manifests; bind the shipped protocol fields when present.
    if (t.description !== undefined) {
      if (typeof t.description !== "string" || !t.description.trim() || t.description.length > 4096)
        fail("Invalid task protocol metadata: description");
      task.description = t.description;
    }
    if (t.allowed_paths !== undefined) {
      if (!Array.isArray(t.allowed_paths) || !t.allowed_paths.length || t.allowed_paths.length > 64 ||
          !t.allowed_paths.every(p => typeof p === "string" && p.trim() && p.length <= 256))
        fail("Invalid task protocol metadata: allowed_paths");
      task.allowed_paths = [...t.allowed_paths];
    }
    if (t.time_budget_minutes !== undefined) {
      if (!Number.isFinite(t.time_budget_minutes) || t.time_budget_minutes <= 0)
        fail("Invalid task protocol metadata: time_budget_minutes");
      task.time_budget_minutes = t.time_budget_minutes;
    }
    return task;
  });
  if (new Set(tasks.map(t => t.task_id)).size !== tasks.length) fail("Duplicate task IDs");
  return {suite_id:raw.suite_id,tasks};
}
export function planComparison(raw, seed = "godprompt-p5-v1") {
  const {suite_id,tasks} = validateTasks(raw);
  if (!safeID(seed)) fail("Invalid deterministic plan seed");
  return {
    status:"DESIGN_ONLY_NO_AGENT_CALLS",
    suite_id,
    plan_hash:digest(JSON.stringify(tasks.sort((a,b)=>a.task_id.localeCompare(b.task_id)))+":"+seed),
    seed,
    trials:tasks.map(({task_id,revision,test_command,...protocol})=>({
      task_id, revision,
      first_variant:parseInt(digest(seed+":"+task_id).slice(0,2),16)%2 ? "candidate":"baseline",
      second_variant:parseInt(digest(seed+":"+task_id).slice(0,2),16)%2 ? "baseline":"candidate",
      test_command,...protocol,
    })),
    warning:"Assign the same model/version and execution budget to both arms. Use isolated fresh checkouts and blinded runnable grading. This plan does not execute agents.",
  };
}
export function createResultsTemplate(raw, seed = "godprompt-p5-v1") {
  const plan=planComparison(raw,seed);
  const arm=(revision)=>({model:null,environment:null,revision,
    passed:null,wall_ms:null,tokens:null,tool_calls:null,grade_source:null});
  return {
    suite_id:plan.suite_id,plan_hash:plan.plan_hash,
    trials:plan.trials.map(({task_id,revision})=>({task_id,revision,
      baseline:arm(revision),candidate:arm(revision)})),
  };
}

// Only the shipped fixture layout is fingerprinted; manifest paths and commands are never followed.
const fingerprintFiles=["microtasks/broken.mjs","microtasks/checks.test.mjs","run.mjs","suite.json"];
const fingerprintFileLimit=256*1024;
async function readFingerprintFile(path) {
  const before=await lstat(path);
  if(!before.isFile()||before.nlink!==1||before.size>fingerprintFileLimit)
    fail("Fingerprint inputs must be ordinary unlinked files of at most 256 KiB");
  const handle=await open(path,"r");
  try {
    const info=await handle.stat();
    if(!info.isFile()||info.nlink!==1||info.dev!==before.dev||info.ino!==before.ino||info.size!==before.size)
      fail("Fingerprint input changed while opening");
    const buffer=Buffer.alloc(info.size+1);
    let offset=0;
    while(offset<buffer.length) {
      const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);
      if(!bytesRead) break;
      offset+=bytesRead;
    }
    const after=await handle.stat();
    if(offset!==info.size||after.size!==info.size||after.mtimeMs!==info.mtimeMs||after.ctimeMs!==info.ctimeMs)
      fail("Fingerprint input changed while reading");
    return buffer.subarray(0,offset);
  } finally { await handle.close(); }
}
export async function captureFixtureFingerprint(suitePath,seed="godprompt-p5-v1") {
  if(typeof suitePath!=="string"||basename(suitePath)!=="suite.json")
    fail("Fingerprint requires the shipped suite.json layout");
  const root=dirname(resolve(suitePath));
  for(const path of [root,join(root,"microtasks")]) {
    if(!(await lstat(path)).isDirectory()) fail("Fingerprint requires ordinary fixture directories");
  }
  const files=[];
  let suite;
  for(const path of fingerprintFiles) {
    const content=await readFingerprintFile(join(root,path));
    if(path==="suite.json") suite=JSON.parse(content.toString("utf8"));
    files.push({path,bytes:content.length,sha256:digest(content)});
  }
  const plan=planComparison(suite,seed);
  return {
    status:"LOCAL_FIXTURE_FINGERPRINT",schema_version:1,suite_id:plan.suite_id,
    plan_hash:plan.plan_hash,seed,fixture_hash:digest(JSON.stringify(files)),files,
    independently_verified:false,causal_productivity_gain_claimed:false,
    warning:"Exact local bytes of the four listed files only; not an atomic snapshot, authenticated source revision, agent run, or grading receipt.",
  };
}
// Validate the saved observation, including its canonical aggregate, before comparing it.
async function readBaselineFingerprint(path) {
  if(typeof path!=="string") fail("An explicit baseline fingerprint path is required");
  const raw=JSON.parse((await readFingerprintFile(resolve(path))).toString("utf8"));
  const hash=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
  if(raw?.status!=="LOCAL_FIXTURE_FINGERPRINT"||raw.schema_version!==1||
      !safeID(raw.suite_id)||!safeID(raw.seed)||!hash(raw.plan_hash)||!hash(raw.fixture_hash)||
      !Array.isArray(raw.files)||raw.files.length!==fingerprintFiles.length)
    fail("Invalid baseline fingerprint");
  const files=raw.files.map((file,index)=>{
    if(file?.path!==fingerprintFiles[index]||!Number.isInteger(file.bytes)||file.bytes<0||
        file.bytes>fingerprintFileLimit||!hash(file.sha256)) fail("Invalid baseline fingerprint file");
    return {path:file.path,bytes:file.bytes,sha256:file.sha256};
  });
  if(digest(JSON.stringify(files))!==raw.fixture_hash) fail("Inconsistent baseline fingerprint aggregate");
  return {suite_id:raw.suite_id,seed:raw.seed,plan_hash:raw.plan_hash,fixture_hash:raw.fixture_hash,files};
}
export async function checkFixtureFingerprint(suitePath,baselinePath,seed="godprompt-p5-v1") {
  const baseline=await readBaselineFingerprint(baselinePath);
  const current=await captureFixtureFingerprint(suitePath,seed);
  const suite_matches=baseline.suite_id===current.suite_id;
  const seed_matches=baseline.seed===current.seed;
  const plan_matches=baseline.plan_hash===current.plan_hash;
  const fixture_matches=baseline.fixture_hash===current.fixture_hash;
  const changed_files=current.files.map((file,index)=>({path:file.path,
    bytes_changed:file.bytes!==baseline.files[index].bytes,
    digest_changed:file.sha256!==baseline.files[index].sha256,
  })).filter(file=>file.bytes_changed||file.digest_changed);
  const matches=suite_matches&&seed_matches&&plan_matches&&fixture_matches&&changed_files.length===0;
  return {status:matches?"FIXTURE_FINGERPRINT_MATCH":"FIXTURE_FINGERPRINT_MISMATCH",schema_version:1,
    matches,suite_matches,seed_matches,plan_matches,fixture_matches,changed_files,
    independently_verified:false,causal_productivity_gain_claimed:false,
    warning:"Compares a caller-supplied fingerprint with four local files; does not authenticate the baseline, verify the environment or run agents or graders.",
  };
}
const armFields = [
  ["model",safeID,"model identifier"],
  ["environment",safeID,"environment identifier"],
  ["revision",safeID,"frozen task revision"],
  ["passed",v=>typeof v==="boolean","boolean test outcome"],
  ["wall_ms",number,"nonnegative finite milliseconds"],
  ["tokens",number,"nonnegative finite token count"],
  ["tool_calls",v=>number(v)&&Number.isInteger(v),"nonnegative integer call count"],
  ["grade_source",v=>["test_runner","agent_report"].includes(v),"test_runner or agent_report"],
];
// Both readiness and scoring use the same validation, never echoing supplied evidence values.
function inspectScores(raw,suite,seed,requireTestRunner=false,requireUniformContext=false) {
  const expected=planComparison(suite,seed), cases=new Map(), issues=[];
  const add=(path,code,expectation,error,task_id)=>issues.push({path,code,expectation,
    ...(task_id===undefined?{}:{task_id}),error});
  const bindingError="Scores are not bound to the complete frozen suite and plan hash";
  if(raw?.suite_id!==expected.suite_id) add("/suite_id","MISMATCH","suite ID from the selected plan",bindingError);
  if(raw?.plan_hash!==expected.plan_hash) add("/plan_hash","MISMATCH","hash from the selected plan and seed",bindingError);
  if(!Array.isArray(raw?.trials)||raw.trials.length!==expected.trials.length)
    add("/trials","INVALID_COUNT",`${expected.trials.length} matched task rows`,bindingError);
  // The manifest allows at most 100 tasks; do not generate unbounded reports for malformed input.
  if(!Array.isArray(raw?.trials)||raw.trials.length>100) return {expected,cases,issues};
  const taskIDs=new Set(expected.trials.map(t=>t.task_id));
  for(const [index,row] of raw.trials.entries()) {
    const path=`/trials/${index}/task_id`, error="Invalid or duplicate score row";
    if(!row||!safeID(row.task_id)) {add(path,"INVALID_TASK","task ID from the plan",error);continue;}
    if(cases.has(row.task_id)) {add(path,"DUPLICATE_TASK","one row per task",error,row.task_id);continue;}
    if(!taskIDs.has(row.task_id)) {add(path,"UNEXPECTED_TASK","task ID from the plan",error);continue;}
    cases.set(row.task_id,{row,index});
  }
  let contextReference;
  for(const task of expected.trials) {
    const id=task.task_id, entry=cases.get(id), missing="Missing or changed task "+id;
    if(!entry) {add("/trials","MISSING_TASK","matched row for the frozen task",missing,id);continue;}
    const {row,index}=entry,path=`/trials/${index}`;
    const invalid="Invalid score evidence for task "+id;
    const mismatch="Model, environment or task revision mismatch in "+id;
    if(row.revision!==task.revision) add(path+"/revision","MISMATCH","frozen task revision",missing,id);
    for(const variant of ["baseline","candidate"]) {
      const arm=row[variant], prefix=path+"/"+variant;
      if(!arm||typeof arm!=="object") {
        add(prefix,arm==null?"MISSING_FIELD":"INVALID_FIELD","measured arm object",!arm?missing:invalid,id);
        continue;
      }
      for(const [key,valid,expectation] of armFields) {
        if(!valid(arm[key])) add(prefix+"/"+key,arm[key]==null?"MISSING_FIELD":"INVALID_FIELD",expectation,invalid,id);
      }
      if(requireTestRunner&&arm.grade_source==="agent_report")
        add(prefix+"/grade_source","TEST_RUNNER_REQUIRED","test_runner with an independently inspected grading receipt","Test runner grade required for task "+id,id);
      if(safeID(arm.revision)&&arm.revision!==task.revision)
        add(prefix+"/revision","MISMATCH","frozen task revision",mismatch,id);
    }
    for(const key of ["model","environment"]) {
      if(safeID(row.baseline?.[key])&&safeID(row.candidate?.[key])&&row.baseline[key]!==row.candidate[key])
        add(path+"/candidate/"+key,"MISMATCH","same identifier as baseline",mismatch,id);
    }
    // Compare only pairs whose context labels are valid and agree within the pair.
    // The frozen task order, rather than input row order, defines the reference.
    if(requireUniformContext&&["model","environment"].every(key=>
      safeID(row.baseline?.[key])&&row.baseline[key]===row.candidate?.[key])) {
      if(!contextReference) contextReference={task_id:id,model:row.baseline.model,environment:row.baseline.environment};
      else for(const key of ["model","environment"]) {
        if(row.baseline[key]!==contextReference[key])
          add(path+"/baseline/"+key,"MIXED_CONTEXT",`both arms use the same ${key} identifier as task ${contextReference.task_id}`,
            "Uniform context required for task "+id,id);
      }
    }
  }
  return {expected,cases,issues};
}
export function checkComparison(raw,suite,seed="godprompt-p5-v1",{requireTestRunner=false,requireUniformContext=false}={}) {
  const {expected,cases,issues}=inspectScores(raw,suite,seed,requireTestRunner,requireUniformContext);
  const blockedTasks=new Set(issues.map(issue=>issue.task_id).filter(id=>id!==undefined));
  const pendingTaskIDs=expected.trials.map(task=>task.task_id).filter(id=>!cases.has(id)||blockedTasks.has(id));
  return {
    status:issues.length?"INCOMPLETE_OR_INVALID":"READY_TO_SCORE",
    ready_to_score:issues.length===0,suite_id:expected.suite_id,plan_hash:expected.plan_hash,
    expected_tasks:expected.trials.length,issues:issues.map(({error,...issue})=>issue),
    collection_progress:{task_rows_ready:expected.trials.length-pendingTaskIDs.length,
      task_rows_pending:pendingTaskIDs.length,pending_task_ids:pendingTaskIDs,
      non_task_issue_count:issues.filter(issue=>issue.task_id===undefined).length},
    ...(requireTestRunner?{require_test_runner:true}:{}),
    ...(requireUniformContext?{require_uniform_context:true}:{}),
    independently_verified:false,causal_productivity_gain_claimed:false,
  };
}
function median(values) {
  const list=[...values].sort((a,b)=>a-b);
  return list.length%2 ? list[(list.length-1)/2] : (list[list.length/2-1]+list[list.length/2])/2;
}
function summarizeDeltas(differences) {
  return Object.fromEntries(Object.entries(differences).map(([key,values])=>
    [key,{mean:values.reduce((a,b)=>a+b,0)/values.length,median:median(values)}]));
}
export function scoreComparison(raw, suite, seed="godprompt-p5-v1",{requireTestRunner=false,requireUniformContext=false}={}) {
  const {expected,cases,issues}=inspectScores(raw,suite,seed,requireTestRunner,requireUniformContext);
  if(issues.length) fail(issues[0].error);
  const differences={passed:[],tokens:[],wall_ms:[],tool_calls:[]};
  const bothPassedDifferences={tokens:[],wall_ms:[],tool_calls:[]};
  const outcomes=[];
  let improvements=0,regressions=0,graderCases=0,bothPassed=0,bothFailed=0,bothPassedGraderCases=0;
  for (const task of expected.trials) {
    const item=cases.get(task.task_id).row;
    const a=item.baseline,b=item.candidate;
    const bothPass=a.passed&&b.passed;
    const bothTestRunner=a.grade_source==="test_runner"&&b.grade_source==="test_runner";
    const resourceDeltas={};
    for(const k of ["tokens","wall_ms","tool_calls"]) {
      const delta=b[k]-a[k];
      resourceDeltas[k]=delta;
      differences[k].push(delta);
      if(bothPass) bothPassedDifferences[k].push(delta);
    }
    differences.passed.push(Number(b.passed)-Number(a.passed));
    if(!a.passed&&b.passed)improvements++;
    if(a.passed&&!b.passed)regressions++;
    if(bothTestRunner)graderCases++;
    if(bothPass) {
      bothPassed++;
      if(bothTestRunner)bothPassedGraderCases++;
    } else if(!a.passed&&!b.passed) bothFailed++;
    outcomes.push({task_id:task.task_id,baseline_passed:a.passed,candidate_passed:b.passed,
      grade_sources:[a.grade_source,b.grade_source],
      resource_deltas_candidate_minus_baseline:resourceDeltas});
  }
  const n=outcomes.length;
  const means=summarizeDeltas(differences);
  return {
    status:graderCases===n?"REPORTED_TEST_RUNNER_RESULTS":"INCLUDES_AGENT_SELF_REPORTS",
    suite_id:expected.suite_id,plan_hash:expected.plan_hash,matched_tasks:n,
    improved:improvements,regressed:regressions,unchanged:n-improvements-regressions,
    reported_test_runner_pairs:graderCases,
    ...(requireTestRunner?{require_test_runner:true}:{}),
    ...(requireUniformContext?{require_uniform_context:true}:{}),
    paired_deltas_candidate_minus_baseline:means,
    both_passed_pairs:bothPassed,both_failed_pairs:bothFailed,
    both_passed_reported_test_runner_pairs:bothPassedGraderCases,
    both_passed_resource_deltas_candidate_minus_baseline:bothPassed?summarizeDeltas(bothPassedDifferences):null,
    case_results:outcomes,
    independently_verified:false,
    causal_productivity_gain_claimed:false,
    warning:"This tool scores imported records only; test-runner source labels are user supplied. Verify the real checkout, grading logs, model/budgets and randomized order independently before attributing improvement.",
  };
}
async function main(argv) {
  if(argv.length<2) fail("Usage: node benchmarks/agent-ab/run.mjs plan|template|fingerprint suite.json [seed] | fingerprint-check suite.json baseline.json [seed] | check|score suite.json results.json [seed] [--require-test-runner] [--require-uniform-context] [--input-fingerprints] [--expect-review-sha256 hash (score only)]");
  if(argv[0]==="fingerprint") {
    if(argv.length>3) fail("Fingerprint accepts suite.json and an optional seed");
    return captureFixtureFingerprint(argv[1],argv[2]??"godprompt-p5-v1");
  }
  if(argv[0]==="fingerprint-check") {
    if(argv.length<3||argv.length>4) fail("Fingerprint check accepts suite.json, baseline.json and an optional seed");
    const report=await checkFixtureFingerprint(argv[1],argv[2],argv[3]??"godprompt-p5-v1");
    if(!report.matches) process.exitCode=2;
    return report;
  }
  const mode=argv[0];
  if(mode==="plan") return planComparison(await readJson(argv[1]),argv[2]??"godprompt-p5-v1");
  if(mode==="template") return createResultsTemplate(await readJson(argv[1]),argv[2]??"godprompt-p5-v1");
  if((mode==="check"||mode==="score")&&argv[2]) {
    const args=argv.slice(3),seed=args[0]&&!args[0].startsWith("--")?args.shift():"godprompt-p5-v1";
    if(!safeID(seed)) fail("Invalid deterministic plan seed");
    const flags=new Set();
    let expectedReviewHash;
    for(let i=0;i<args.length;i++) {
      const flag=args[i];
      if(flags.has(flag)) fail("Duplicate benchmark flag");
      flags.add(flag);
      if(flag==="--expect-review-sha256"&&mode==="score") {
        expectedReviewHash=args[++i];
        if(!/^[0-9a-f]{64}$/.test(expectedReviewHash??"")) fail("Expected a lowercase SHA-256 review digest");
      } else if(!["--require-test-runner","--require-uniform-context","--input-fingerprints"].includes(flag)) {
        fail("Check and score accept an optional seed and unique supported flags");
      }
    }
    const policy={requireTestRunner:flags.has("--require-test-runner"),requireUniformContext:flags.has("--require-uniform-context")};
    let suite,results,fingerprints;
    if(flags.has("--input-fingerprints")||expectedReviewHash!==undefined) {
      const suiteBytes=await readFingerprintFile(resolve(argv[1]));
      const resultsBytes=await readFingerprintFile(resolve(argv[2]));
      const suite_sha256=digest(suiteBytes),results_sha256=digest(resultsBytes);
      // Bind the exact bytes that are parsed, the seed and both review policies.
      const review_sha256=digest(JSON.stringify(["godprompt-ab-review-v1",suite_sha256,results_sha256,seed,
        policy.requireTestRunner,policy.requireUniformContext]));
      fingerprints={algorithm:"sha256",schema_version:1,suite_sha256,results_sha256,review_sha256};
      suite=JSON.parse(suiteBytes.toString("utf8"));
      results=JSON.parse(resultsBytes.toString("utf8"));
      if(expectedReviewHash!==undefined&&expectedReviewHash!==review_sha256) {
        process.exitCode=2;
        return {status:"REVIEWED_INPUT_MISMATCH",input_fingerprints:fingerprints,
          independently_verified:false,causal_productivity_gain_claimed:false};
      }
    } else {
      suite=await readJson(argv[1]);
      results=await readJson(argv[2]);
    }
    const report=mode==="score"?scoreComparison(results,suite,seed,policy):checkComparison(results,suite,seed,policy);
    if(mode==="check"&&!report.ready_to_score) process.exitCode=1;
    return fingerprints?{...report,input_fingerprints:fingerprints}:report;
  }
  fail("Unknown benchmark mode");
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(x=>process.stdout.write(JSON.stringify(x,null,2)+"\n"))
    .catch(()=>{process.stderr.write("Invalid or unverified benchmark input; inspect suite, plan and scores.\n");process.exitCode=1;});
}
