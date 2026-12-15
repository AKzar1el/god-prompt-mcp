import test from "node:test";
import assert from "node:assert/strict";
import * as benchmark from "../benchmarks/agent-ab/run.mjs";
const { planComparison,scoreComparison } = benchmark;
const suite={suite_id:"agent-ab-synthetic-test",tasks:Array.from({length:12},(_,i)=>({
  task_id:"task-"+i,revision:"fixture-v1",test_command:"node --test tests/task-"+i+".test.mjs",
}))};
function scores(source="test_runner") {
  const plan=planComparison(suite,"fixed-seed");
  return {suite_id:suite.suite_id,plan_hash:plan.plan_hash,trials:plan.trials.map((x,i)=>({
    task_id:x.task_id,revision:x.revision,
    baseline:{model:"gpt-6",environment:"same-budgets",revision:x.revision,
      passed:i%2===0,wall_ms:1000,tokens:500,tool_calls:10,grade_source:source},
    candidate:{model:"gpt-6",environment:"same-budgets",revision:x.revision,
      passed:true,wall_ms:800,tokens:450,tool_calls:8,grade_source:source}
  }))};
}
test("A/B plan shuffles order deterministically and freezes the task manifest",()=>{
  const a=planComparison(suite,"fixed-seed");
  const b=planComparison(suite,"fixed-seed");
  assert.deepEqual(a,b);
  assert.equal(a.trials.length,12);
  assert.ok(a.trials.some(x=>x.first_variant==="baseline"));
  assert.ok(a.trials.some(x=>x.first_variant==="candidate"));
  assert.equal(a.status,"DESIGN_ONLY_NO_AGENT_CALLS");
});
test("A/B score retains paired tasks and never asserts causal productivity",()=>{
  const r=scoreComparison(scores(),suite,"fixed-seed");
  assert.equal(r.matched_tasks,12);
  assert.equal(r.improved,6);
  assert.equal(r.regressed,0);
  assert.equal(r.reported_test_runner_pairs,12);
  assert.equal(r.paired_deltas_candidate_minus_baseline.tokens.median,-50);
  assert.equal(r.causal_productivity_gain_claimed,false);
  assert.equal(r.independently_verified,false);
});
test("A/B readiness summarizes unfinished task rows separately from global blockers",()=>{
  const plan=planComparison(suite,"fixed-seed");
  const pending=plan.trials.map(t=>t.task_id);
  const draft=benchmark.createResultsTemplate(suite,"fixed-seed");
  assert.deepEqual(benchmark.checkComparison(draft,suite,"fixed-seed").collection_progress,{
    task_rows_ready:0,task_rows_pending:12,pending_task_ids:pending,non_task_issue_count:0,
  });
  const data=scores();
  data.trials[0].candidate.tokens=null;
  data.trials[1].baseline.grade_source="agent_report";
  data.trials[2]=data.trials[3];
  data.plan_hash="private-wrong-hash";
  const report=benchmark.checkComparison(data,suite,"fixed-seed",{requireTestRunner:true});
  assert.equal(report.ready_to_score,false);
  assert.deepEqual(report.collection_progress,{
    task_rows_ready:8,task_rows_pending:4,pending_task_ids:pending.slice(0,4),non_task_issue_count:1,
  });
  assert.ok(!JSON.stringify(report).includes("private-wrong-hash"));
  const ready=benchmark.checkComparison(scores(),suite,"fixed-seed");
  assert.deepEqual(ready.collection_progress,{
    task_rows_ready:12,task_rows_pending:0,pending_task_ids:[],non_task_issue_count:0,
  });
  const globalOnly=scores();globalOnly.plan_hash="wrong";
  const blocked=benchmark.checkComparison(globalOnly,suite,"fixed-seed");
  assert.equal(blocked.ready_to_score,false);
  assert.equal(blocked.collection_progress.task_rows_ready,12);
  assert.equal(blocked.collection_progress.non_task_issue_count,1);
  const oversized=scores();oversized.trials=Array(101).fill(oversized.trials[0]);
  assert.deepEqual(benchmark.checkComparison(oversized,suite,"fixed-seed").collection_progress,{
    task_rows_ready:0,task_rows_pending:12,pending_task_ids:pending,non_task_issue_count:1,
  });
});
test("A/B score separates resource comparisons for pairs that both passed",()=>{
  const data=scores();
  for(const row of data.trials) {
    row.baseline.passed=false;
    row.candidate.passed=false;
    row.candidate.tokens=0;
    row.candidate.wall_ms=0;
    row.candidate.tool_calls=0;
  }
  for(const [index,tokens,wall_ms,tool_calls] of [[0,400,700,7],[1,600,1100,12]]) {
    const row=data.trials[index];
    row.baseline.passed=true;
    Object.assign(row.candidate,{passed:true,tokens,wall_ms,tool_calls});
  }
  data.trials[1].candidate.grade_source="agent_report";
  data.trials[2].candidate.passed=true;
  data.trials[3].baseline.passed=true;
  const result=scoreComparison(data,suite,"fixed-seed");
  assert.equal(result.both_passed_pairs,2);
  assert.equal(result.both_failed_pairs,8);
  assert.equal(result.both_passed_reported_test_runner_pairs,1);
  assert.equal(result.improved,1);
  assert.equal(result.regressed,1);
  assert.deepEqual(result.both_passed_resource_deltas_candidate_minus_baseline,{
    tokens:{mean:0,median:0},wall_ms:{mean:-100,median:-100},tool_calls:{mean:-0.5,median:-0.5},
  });
  assert.ok(result.paired_deltas_candidate_minus_baseline.tokens.mean<0);
  assert.equal(result.independently_verified,false);
  assert.equal(result.causal_productivity_gain_claimed,false);
});
test("A/B score reports no matched-pass efficiency estimate without common successes",()=>{
  const data=scores();
  for(const row of data.trials) {
    row.baseline.passed=false;
    row.candidate.passed=false;
  }
  const result=scoreComparison(data,suite,"fixed-seed");
  assert.equal(result.both_passed_pairs,0);
  assert.equal(result.both_failed_pairs,12);
  assert.equal(result.both_passed_reported_test_runner_pairs,0);
  assert.equal(result.both_passed_resource_deltas_candidate_minus_baseline,null);
  assert.equal(result.paired_deltas_candidate_minus_baseline.tokens.mean,-50);
});
test("A/B case results expose resource deltas alongside each correctness outcome",()=>{
  const data=scores();
  for(const [index,baseline,candidate,tokens,wall_ms,tool_calls] of [
    [0,true,true,400,700,7], [1,false,true,600,1100,12],
    [2,true,false,0,100,1], [3,false,false,500,1000,10],
  ]) {
    const row=data.trials[index];
    row.baseline.passed=baseline;
    Object.assign(row.candidate,{passed:candidate,tokens,wall_ms,tool_calls});
  }
  data.trials[1].candidate.grade_source="agent_report";
  const result=scoreComparison(data,suite,"fixed-seed");
  for(const [index,baseline,candidate,expected] of [
    [0,true,true,{tokens:-100,wall_ms:-300,tool_calls:-3}],
    [1,false,true,{tokens:100,wall_ms:100,tool_calls:2}],
    [2,true,false,{tokens:-500,wall_ms:-900,tool_calls:-9}],
    [3,false,false,{tokens:0,wall_ms:0,tool_calls:0}],
  ]) {
    const row=result.case_results.find(x=>x.task_id===data.trials[index].task_id);
    assert.equal(row.baseline_passed,baseline);
    assert.equal(row.candidate_passed,candidate);
    assert.deepEqual(row.resource_deltas_candidate_minus_baseline,expected);
    assert.deepEqual(row.grade_sources,[data.trials[index].baseline.grade_source,data.trials[index].candidate.grade_source]);
  }
  for(const key of ["tokens","wall_ms","tool_calls"]) {
    const values=result.case_results.map(row=>row.resource_deltas_candidate_minus_baseline[key]);
    assert.equal(values.reduce((sum,value)=>sum+value,0)/values.length,result.paired_deltas_candidate_minus_baseline[key].mean);
  }
  assert.deepEqual(scoreComparison({...data,trials:[...data.trials].reverse()},suite,"fixed-seed"),result);
  assert.equal(result.independently_verified,false);
  assert.equal(result.causal_productivity_gain_claimed,false);
});
test("A/B plans bind the task description, allowed edits and time budget",()=>{
  const protocol=structuredClone(suite);
  Object.assign(protocol.tasks[0],{description:"Repair the bug",allowed_paths:["src/broken.mjs"],time_budget_minutes:8});
  const plan=planComparison(protocol,"fixed-seed");
  const result=benchmark.createResultsTemplate(protocol,"fixed-seed");
  const trial=plan.trials.find(t=>t.task_id===protocol.tasks[0].task_id);
  assert.equal(trial.description,"Repair the bug");
  assert.deepEqual(trial.allowed_paths,["src/broken.mjs"]);
  assert.equal(trial.time_budget_minutes,8);
  for(const [key,value] of [["description","Different instructions"],["allowed_paths",["src/other.mjs"]],["time_budget_minutes",9]]) {
    const changed=structuredClone(protocol);
    changed.tasks[0][key]=value;
    assert.notEqual(planComparison(changed,"fixed-seed").plan_hash,plan.plan_hash,key);
    assert.ok(benchmark.checkComparison(result,changed,"fixed-seed").issues.some(x=>x.path==="/plan_hash"),key);
    assert.throws(()=>scoreComparison(result,changed,"fixed-seed"),/plan hash/,key);
  }
  assert.notEqual(plan.plan_hash,planComparison(suite,"fixed-seed").plan_hash);
  const reordered={...protocol,tasks:[...protocol.tasks].reverse()};
  assert.deepEqual(planComparison(reordered,"fixed-seed"),plan);
});
test("A/B plans reject malformed optional protocol metadata",()=>{
  for(const [key,value] of [["description",null],["allowed_paths",[]],["allowed_paths",[42]],["time_budget_minutes",0],["time_budget_minutes","8"]]) {
    const changed=structuredClone(suite);
    changed.tasks[0][key]=value;
    assert.throws(()=>planComparison(changed,"fixed-seed"),/protocol metadata/,key);
  }
});
test("A/B scorer blocks missing, swapped, mismatched, self-reported and changed task identities",()=>{
  const data=scores();
  data.trials[0].candidate.model="gpt-5";
  assert.throws(()=>scoreComparison(data,suite,"fixed-seed"),/Model/);
  const fewer=scores();fewer.trials.pop();
  assert.throws(()=>scoreComparison(fewer,suite,"fixed-seed"),/complete frozen suite/);
  const altered=scores();altered.trials[1].revision="other";
  assert.throws(()=>scoreComparison(altered,suite,"fixed-seed"),/Missing or changed task/);
  const self=scoreComparison(scores("agent_report"),suite,"fixed-seed");
  assert.equal(self.status,"INCLUDES_AGENT_SELF_REPORTS");
  const duplicate={...suite,tasks:[...suite.tasks.slice(0,-1),suite.tasks[0]]};
  assert.throws(()=>planComparison(duplicate),/Duplicate/);
});
test("A/B results template is deterministic, plan-bound and never claims measurements",()=>{
  const plan=planComparison(suite,"fixed-seed");
  const draft=benchmark.createResultsTemplate(suite,"fixed-seed");
  assert.deepEqual(draft,benchmark.createResultsTemplate(suite,"fixed-seed"));
  assert.equal(draft.suite_id,plan.suite_id);
  assert.equal(draft.plan_hash,plan.plan_hash);
  assert.deepEqual(draft.trials.map(({task_id,revision})=>({task_id,revision})),
    plan.trials.map(({task_id,revision})=>({task_id,revision})));
  for(const row of draft.trials) {
    for(const arm of [row.baseline,row.candidate]) {
      assert.deepEqual(arm,{model:null,environment:null,revision:row.revision,
        passed:null,wall_ms:null,tokens:null,tool_calls:null,grade_source:null});
    }
    assert.notEqual(row.baseline,row.candidate);
  }
  assert.throws(()=>scoreComparison(draft,suite,"fixed-seed"),/Invalid score evidence/);
  assert.throws(()=>scoreComparison(draft,suite,"different-seed"),/plan hash/);
  const measured=scores();
  for(let i=0;i<draft.trials.length;i++) {
    Object.assign(draft.trials[i].baseline,measured.trials[i].baseline);
    Object.assign(draft.trials[i].candidate,measured.trials[i].candidate);
  }
  assert.deepEqual(scoreComparison(draft,suite,"fixed-seed"),scoreComparison(measured,suite,"fixed-seed"));
});
test("A/B readiness lists every unmeasured field without scoring an empty template",()=>{
  const draft=benchmark.createResultsTemplate(suite,"fixed-seed");
  const report=benchmark.checkComparison(draft,suite,"fixed-seed");
  assert.equal(report.ready_to_score,false);
  assert.equal(report.expected_tasks,12);
  assert.equal(report.issues.length,12*2*7);
  assert.ok(report.issues.every(x=>x.code==="MISSING_FIELD"));
  assert.ok(report.issues.some(x=>x.path==="/trials/0/baseline/model"));
  assert.ok(report.issues.some(x=>x.path==="/trials/11/candidate/grade_source"));
  assert.equal(report.independently_verified,false);
  assert.equal(report.causal_productivity_gain_claimed,false);
  assert.throws(()=>scoreComparison(draft,suite,"fixed-seed"),/Invalid score evidence/);
});
test("A/B readiness shares scorer rules and reports mismatches without echoing submitted values",()=>{
  const data=scores();
  assert.equal(benchmark.checkComparison(data,suite,"fixed-seed").ready_to_score,true);
  data.trials[0].candidate.model="private-model-label";
  data.trials[1].baseline.tokens=-1;
  data.trials[2].candidate.grade_source=null;
  data.trials[3].candidate.revision="wrong-revision";
  const report=benchmark.checkComparison(data,suite,"fixed-seed");
  assert.equal(report.ready_to_score,false);
  for(const [path,code] of [["/trials/0/candidate/model","MISMATCH"],["/trials/1/baseline/tokens","INVALID_FIELD"],
    ["/trials/2/candidate/grade_source","MISSING_FIELD"],["/trials/3/candidate/revision","MISMATCH"]]) {
    assert.ok(report.issues.some(x=>x.path===path&&x.code===code),path);
  }
  assert.ok(!JSON.stringify(report).includes("private-model-label"));
  assert.ok(!JSON.stringify(report).includes("wrong-revision"));
  assert.throws(()=>scoreComparison(data,suite,"fixed-seed"),/Model/);
  const wrongPlan=benchmark.checkComparison(scores(),suite,"other-seed");
  assert.ok(wrongPlan.issues.some(x=>x.path==="/plan_hash"));
  const incomplete=scores();incomplete.trials.pop();
  assert.ok(benchmark.checkComparison(incomplete,suite,"fixed-seed").issues.some(x=>x.code==="MISSING_TASK"));
  const duplicate=scores();duplicate.trials[1]=duplicate.trials[0];
  assert.ok(benchmark.checkComparison(duplicate,suite,"fixed-seed").issues.some(x=>x.code==="DUPLICATE_TASK"));
});
test("A/B strict grading gate requires both arms to report test-runner results",()=>{
  const data=scores();
  data.trials[0].baseline.grade_source="agent_report";
  data.trials[1].candidate.grade_source="agent_report";
  const policy={requireTestRunner:true};
  assert.equal(benchmark.checkComparison(data,suite,"fixed-seed").ready_to_score,true);
  assert.equal(scoreComparison(data,suite,"fixed-seed").status,"INCLUDES_AGENT_SELF_REPORTS");
  const report=benchmark.checkComparison(data,suite,"fixed-seed",policy);
  assert.equal(report.ready_to_score,false);
  assert.equal(report.require_test_runner,true);
  assert.deepEqual(report.issues.map(({path,code})=>({path,code})),[
    {path:"/trials/0/baseline/grade_source",code:"TEST_RUNNER_REQUIRED"},
    {path:"/trials/1/candidate/grade_source",code:"TEST_RUNNER_REQUIRED"},
  ]);
  assert.throws(()=>scoreComparison(data,suite,"fixed-seed",policy),/test.runner/i);
  const strict=scoreComparison(scores(),suite,"fixed-seed",policy);
  assert.equal(strict.require_test_runner,true);
  assert.equal(strict.reported_test_runner_pairs,12);
  assert.equal(strict.independently_verified,false);
  assert.equal(strict.causal_productivity_gain_claimed,false);
  assert.equal(benchmark.checkComparison(scores(),suite,"fixed-seed",policy).ready_to_score,true);
  const missing=scores();
  missing.trials[0].baseline.grade_source=null;
  assert.deepEqual(benchmark.checkComparison(missing,suite,"fixed-seed",policy).issues.map(x=>x.code),["MISSING_FIELD"]);
});
test("A/B uniform context policy rejects mixed paired model or environment labels without exposing them",()=>{
  const data=scores();
  for(const arm of [data.trials[1].baseline,data.trials[1].candidate]) arm.model="private-other-model";
  for(const arm of [data.trials[2].baseline,data.trials[2].candidate]) arm.environment="private-other-environment";
  const policy={requireUniformContext:true};
  assert.equal(benchmark.checkComparison(data,suite,"fixed-seed").ready_to_score,true);
  const report=benchmark.checkComparison(data,suite,"fixed-seed",policy);
  assert.equal(report.ready_to_score,false);
  assert.equal(report.require_uniform_context,true);
  assert.deepEqual(report.issues.map(({path,code})=>({path,code})),[
    {path:"/trials/1/baseline/model",code:"MIXED_CONTEXT"},
    {path:"/trials/2/baseline/environment",code:"MIXED_CONTEXT"},
  ]);
  assert.ok(!JSON.stringify(report).includes("private-other"));
  assert.throws(()=>scoreComparison(data,suite,"fixed-seed",policy),/uniform context/i);
  const strict=scoreComparison(scores(),suite,"fixed-seed",{...policy,requireTestRunner:true});
  assert.equal(strict.require_uniform_context,true);
  assert.equal(strict.require_test_runner,true);
  assert.equal(strict.independently_verified,false);
  assert.equal(strict.causal_productivity_gain_claimed,false);
  const incomplete=scores();
  incomplete.trials[0].baseline.model=null;
  assert.deepEqual(benchmark.checkComparison(incomplete,suite,"fixed-seed",policy).issues.map(x=>x.code),["MISSING_FIELD"]);
  const reordered={...data,trials:[...data.trials].reverse()};
  assert.deepEqual(benchmark.checkComparison(reordered,suite,"fixed-seed",policy).issues.map(x=>x.task_id),report.issues.map(x=>x.task_id));
});
test("A/B readiness CLI prints JSON with a nonzero exit for incomplete evidence",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const runner=fileURLToPath(new URL("../benchmarks/agent-ab/run.mjs",import.meta.url));
  const manifest=fileURLToPath(new URL("../benchmarks/agent-ab/suite.json",import.meta.url));
  const result=spawnSync(process.execPath,[runner,"check",manifest,manifest,"fixed-seed"],{
    encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
  });
  assert.equal(result.status,1,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.ready_to_score,false);
  assert.ok(report.issues.some(x=>x.path==="/plan_hash"));
});
test("A/B readiness CLI exits zero for complete paired records without producing a score",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const {mkdtemp,writeFile,unlink,rmdir}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const runner=fileURLToPath(new URL("../benchmarks/agent-ab/run.mjs",import.meta.url));
  const dir=await mkdtemp(join(tmpdir(),"godprompt-ab-check-"));
  const suitePath=join(dir,"suite.json"), resultsPath=join(dir,"results.json");
  try {
    await writeFile(suitePath,JSON.stringify(suite),{flag:"wx"});
    await writeFile(resultsPath,JSON.stringify(scores()),{flag:"wx"});
    const result=spawnSync(process.execPath,[runner,"check",suitePath,resultsPath,"fixed-seed"],{
      encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
    });
    assert.equal(result.status,0,result.stderr);
    const report=JSON.parse(result.stdout);
    assert.equal(report.status,"READY_TO_SCORE");
    assert.equal(report.ready_to_score,true);
    assert.deepEqual(report.issues,[]);
    assert.deepEqual(report.collection_progress,{
      task_rows_ready:12,task_rows_pending:0,pending_task_ids:[],non_task_issue_count:0,
    });
    assert.equal(report.independently_verified,false);
    assert.equal(report.paired_deltas_candidate_minus_baseline,undefined);
    for(const mode of ["check","score"]) {
      const strict=spawnSync(process.execPath,[runner,mode,suitePath,resultsPath,"fixed-seed","--require-test-runner"],{
        encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
      });
      assert.equal(strict.status,0,strict.stderr);
      assert.equal(JSON.parse(strict.stdout).require_test_runner,true);
      const combined=spawnSync(process.execPath,[runner,mode,suitePath,resultsPath,"fixed-seed","--require-uniform-context","--require-test-runner"],{
        encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
      });
      assert.equal(combined.status,0,combined.stderr);
      assert.equal(JSON.parse(combined.stdout).require_uniform_context,true);
      assert.equal(JSON.parse(combined.stdout).require_test_runner,true);
    }
    const mixed=scores();
    for(const arm of [mixed.trials[1].baseline,mixed.trials[1].candidate]) arm.model="private-other-model";
    await writeFile(resultsPath,JSON.stringify(mixed));
    for(const mode of ["check","score"]) {
      const strict=spawnSync(process.execPath,[runner,mode,suitePath,resultsPath,"fixed-seed","--require-test-runner","--require-uniform-context"],{
        encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
      });
      assert.equal(strict.status,1,strict.stderr);
      assert.ok(!strict.stdout.includes("private-other-model"));
      assert.ok(!strict.stderr.includes("private-other-model"));
      if(mode==="check") assert.equal(JSON.parse(strict.stdout).issues[0].code,"MIXED_CONTEXT");
      else assert.equal(strict.stdout,"");
    }
    await writeFile(resultsPath,JSON.stringify(scores("agent_report")));
    for(const mode of ["check","score"]) {
      const strict=spawnSync(process.execPath,[runner,mode,suitePath,resultsPath,"fixed-seed","--require-test-runner"],{
        encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
      });
      assert.equal(strict.status,1,strict.stderr);
      if(mode==="check") {
        const blocked=JSON.parse(strict.stdout);
        assert.equal(blocked.ready_to_score,false);
        assert.equal(blocked.issues.filter(x=>x.code==="TEST_RUNNER_REQUIRED").length,24);
      } else assert.equal(strict.stdout,"");
    }
  } finally {
    for(const path of [suitePath,resultsPath]) await unlink(path).catch(e=>{if(e.code!=="ENOENT")throw e;});
    await rmdir(dir);
  }
});
test("A/B CLI emits a score-compatible template for the shipped suite",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const {readFile}=await import("node:fs/promises");
  const runner=fileURLToPath(new URL("../benchmarks/agent-ab/run.mjs",import.meta.url));
  const manifest=fileURLToPath(new URL("../benchmarks/agent-ab/suite.json",import.meta.url));
  const result=spawnSync(process.execPath,[runner,"template",manifest,"fixed-seed"],{
    encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
  });
  assert.equal(result.status,0,result.stderr);
  const raw=JSON.parse(await readFile(manifest,"utf8"));
  assert.deepEqual(JSON.parse(result.stdout),benchmark.createResultsTemplate(raw,"fixed-seed"));
});
test("A/B CLI pins reviewed input bytes, seed and policy before scoring",async()=>{
  const {createHash}=await import("node:crypto");
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const {mkdtemp,writeFile,unlink,rmdir}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const runner=fileURLToPath(new URL("../benchmarks/agent-ab/run.mjs",import.meta.url));
  const dir=await mkdtemp(join(tmpdir(),"godprompt-ab-reviewed-"));
  const suitePath=join(dir,"suite.json"),resultsPath=join(dir,"results.json");
  const suiteBytes=JSON.stringify(suite),resultsBytes=JSON.stringify(scores());
  const hash=value=>createHash("sha256").update(value).digest("hex");
  const run=(mode,...flags)=>spawnSync(process.execPath,[runner,mode,suitePath,resultsPath,"fixed-seed",...flags],{
    encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
  });
  const policies=["--require-test-runner","--require-uniform-context"];
  try {
    await writeFile(suitePath,suiteBytes,{flag:"wx"});
    await writeFile(resultsPath,resultsBytes,{flag:"wx"});
    const plain=run("check",...policies);
    assert.equal(plain.status,0,plain.stderr);
    assert.equal(JSON.parse(plain.stdout).input_fingerprints,undefined);
    const checked=run("check",...policies,"--input-fingerprints");
    assert.equal(checked.status,0,checked.stderr);
    const {input_fingerprints:receipt,...report}=JSON.parse(checked.stdout);
    assert.deepEqual(report,JSON.parse(plain.stdout));
    assert.deepEqual(receipt,{algorithm:"sha256",schema_version:1,suite_sha256:hash(suiteBytes),results_sha256:hash(resultsBytes),
      review_sha256:hash(JSON.stringify(["godprompt-ab-review-v1",hash(suiteBytes),hash(resultsBytes),"fixed-seed",true,true]))});
    const pin=["--expect-review-sha256",receipt.review_sha256];
    const scored=run("score",...pin,...policies.reverse());
    assert.equal(scored.status,0,scored.stderr);
    assert.deepEqual(JSON.parse(scored.stdout).input_fingerprints,receipt);
    assert.equal(JSON.parse(scored.stdout).matched_tasks,12);
    const mismatch=(...flags)=>{
      const result=run("score",...pin,...flags);
      assert.equal(result.status,2,result.stderr);
      const output=JSON.parse(result.stdout);
      assert.equal(output.status,"REVIEWED_INPUT_MISMATCH");
      assert.notEqual(output.input_fingerprints.review_sha256,receipt.review_sha256);
      assert.equal(output.case_results,undefined);
      assert.equal(output.independently_verified,false);
      return output;
    };
    mismatch("--require-test-runner");
    await writeFile(resultsPath,resultsBytes+"\n");
    assert.notEqual(mismatch(...policies).input_fingerprints.results_sha256,receipt.results_sha256);
    await writeFile(resultsPath,resultsBytes);
    await writeFile(suitePath,suiteBytes+"\n");
    assert.notEqual(mismatch(...policies).input_fingerprints.suite_sha256,receipt.suite_sha256);
    await writeFile(suitePath,suiteBytes);
    const changed=scores();changed.trials[0].candidate.tokens=999;
    await writeFile(resultsPath,JSON.stringify(changed));
    mismatch(...policies);
    const incomplete=benchmark.createResultsTemplate(suite,"fixed-seed");
    await writeFile(resultsPath,JSON.stringify(incomplete));
    const pending=run("check","--input-fingerprints",...policies);
    assert.equal(pending.status,1,pending.stderr);
    assert.equal(JSON.parse(pending.stdout).ready_to_score,false);
    const pendingPin=JSON.parse(pending.stdout).input_fingerprints.review_sha256;
    const invalid=run("score","--expect-review-sha256",pendingPin,...policies);
    assert.equal(invalid.status,1,invalid.stderr);
    assert.equal(invalid.stdout,"");
    for(const [mode,flags] of [["check",pin],["score",["--expect-review-sha256"]],["score",["--expect-review-sha256","bad"]],
      ["score",[...pin,...pin]],["check",["--input-fingerprints","--input-fingerprints"]]]) {
      const result=run(mode,...flags);
      assert.equal(result.status,1,result.stderr);
      assert.equal(result.stdout,"");
    }
  } finally {
    for(const path of [suitePath,resultsPath]) await unlink(path).catch(e=>{if(e.code!=="ENOENT")throw e;});
    await rmdir(dir);
  }
});
test("A/B runner rejects small or unpinned suites",()=>{
  assert.throws(()=>planComparison({suite_id:"small",tasks:suite.tasks.slice(0,9)}),/10-100/);
  assert.throws(()=>planComparison({suite_id:"bad",tasks:[...suite.tasks,{task_id:"../etc/passwd",revision:"rev",test_command:"test"}]}),/Every task/);
});

test("A/B fixture fingerprint binds exact baseline, grader, manifest and runner bytes",async()=>{
  const {createHash}=await import("node:crypto");
  const {mkdtemp,mkdir,readFile,writeFile,unlink,rmdir,link}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const source=new URL("../benchmarks/agent-ab/",import.meta.url);
  const files=["microtasks/broken.mjs","microtasks/checks.test.mjs","run.mjs","suite.json"];
  const dir=await mkdtemp(join(tmpdir(),"godprompt-ab-fingerprint-"));
  const manifest=join(dir,"suite.json");
  try {
    await mkdir(join(dir,"microtasks"));
    for(const file of files) await writeFile(join(dir,file),await readFile(new URL(file,source)),{flag:"wx"});
    const original=await benchmark.captureFixtureFingerprint(manifest,"fixed-seed");
    assert.deepEqual(original,await benchmark.captureFixtureFingerprint(manifest,"fixed-seed"));
    assert.equal(original.plan_hash,planComparison(JSON.parse(await readFile(manifest,"utf8")),"fixed-seed").plan_hash);
    assert.deepEqual(original.files.map(x=>x.path),files);
    for(const {path,sha256,bytes} of original.files) {
      const content=await readFile(join(dir,path));
      assert.equal(sha256,createHash("sha256").update(content).digest("hex"));
      assert.equal(bytes,content.length);
    }
    const anotherSeed=await benchmark.captureFixtureFingerprint(manifest,"other-seed");
    assert.equal(anotherSeed.fixture_hash,original.fixture_hash);
    assert.notEqual(anotherSeed.plan_hash,original.plan_hash);
    for(const file of ["microtasks/broken.mjs","microtasks/checks.test.mjs","run.mjs"]) {
      const content=await readFile(join(dir,file));
      await writeFile(join(dir,file),Buffer.concat([content,Buffer.from("\n// Changed fixture\n")]));
      const changed=await benchmark.captureFixtureFingerprint(manifest,"fixed-seed");
      assert.notEqual(changed.fixture_hash,original.fixture_hash,file);
      assert.equal(changed.plan_hash,original.plan_hash,file);
      await writeFile(join(dir,file),content);
    }
    const suiteBytes=await readFile(manifest);
    await writeFile(manifest,Buffer.concat([suiteBytes,Buffer.from("\n ")]));
    const reformatted=await benchmark.captureFixtureFingerprint(manifest,"fixed-seed");
    assert.notEqual(reformatted.fixture_hash,original.fixture_hash);
    assert.equal(reformatted.plan_hash,original.plan_hash);
    await writeFile(manifest,suiteBytes);
    await writeFile(join(dir,"microtasks/checks.test.mjs"),Buffer.alloc(256*1024+1));
    await assert.rejects(benchmark.captureFixtureFingerprint(manifest,"fixed-seed"),/at most 256 KiB/);
    await unlink(join(dir,"microtasks/checks.test.mjs"));
    await assert.rejects(benchmark.captureFixtureFingerprint(manifest,"fixed-seed"));
    await link(join(dir,"microtasks/broken.mjs"),join(dir,"microtasks/checks.test.mjs"));
    await assert.rejects(benchmark.captureFixtureFingerprint(manifest,"fixed-seed"),/ordinary/);
    assert.equal(original.independently_verified,false);
    assert.equal(original.causal_productivity_gain_claimed,false);
  } finally {
    for(const file of files) await unlink(join(dir,file)).catch(e=>{if(e.code!=="ENOENT")throw e;});
    await rmdir(join(dir,"microtasks"));
    await rmdir(dir);
  }
});

test("A/B fingerprint CLI emits a reproducible manifest without running graders",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const runner=fileURLToPath(new URL("../benchmarks/agent-ab/run.mjs",import.meta.url));
  const manifest=fileURLToPath(new URL("../benchmarks/agent-ab/suite.json",import.meta.url));
  const result=spawnSync(process.execPath,[runner,"fingerprint",manifest,"fixed-seed"],{
    encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
  });
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),await benchmark.captureFixtureFingerprint(manifest,"fixed-seed"));
});

test("A/B fingerprint-check CLI verifies pristine copies and identifies fixture or plan drift",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const {mkdtemp,mkdir,readFile,writeFile,unlink,rmdir}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const source=new URL("../benchmarks/agent-ab/",import.meta.url);
  const runner=fileURLToPath(new URL("run.mjs",source));
  const files=["microtasks/broken.mjs","microtasks/checks.test.mjs","run.mjs","suite.json"];
  const dir=await mkdtemp(join(tmpdir(),"godprompt-ab-fingerprint-check-"));
  const manifest=join(dir,"suite.json"), baselinePath=join(dir,"baseline.json");
  const run=(seed="fixed-seed")=>spawnSync(process.execPath,[runner,"fingerprint-check",manifest,baselinePath,seed],{
    encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
  });
  try {
    await mkdir(join(dir,"microtasks"));
    for(const file of files) await writeFile(join(dir,file),await readFile(new URL(file,source)),{flag:"wx"});
    const baseline=await benchmark.captureFixtureFingerprint(manifest,"fixed-seed");
    await writeFile(baselinePath,JSON.stringify(baseline),{flag:"wx"});
    let result=run();
    assert.equal(result.status,0,result.stderr);
    let report=JSON.parse(result.stdout);
    assert.equal(report.matches,true);
    assert.deepEqual(report.changed_files,[]);
    assert.equal(report.independently_verified,false);
    assert.equal(report.causal_productivity_gain_claimed,false);
    result=run("different-seed");
    assert.equal(result.status,2,result.stderr);
    report=JSON.parse(result.stdout);
    assert.equal(report.plan_matches,false);
    assert.equal(report.fixture_matches,true);
    assert.deepEqual(report.changed_files,[]);
    const grader=join(dir,"microtasks/checks.test.mjs");
    await writeFile(grader,Buffer.concat([await readFile(grader),Buffer.from("\n// private-canary\n")]));
    result=run();
    assert.equal(result.status,2,result.stderr);
    report=JSON.parse(result.stdout);
    assert.equal(report.matches,false);
    assert.equal(report.plan_matches,true);
    assert.equal(report.fixture_matches,false);
    assert.deepEqual(report.changed_files,[{path:"microtasks/checks.test.mjs",bytes_changed:true,digest_changed:true}]);
    assert.ok(!result.stdout.includes("private-canary"));
    assert.deepEqual(JSON.parse(await readFile(baselinePath,"utf8")),baseline);
    for(const invalid of [
      {...baseline,fixture_hash:"0".repeat(64)},
      {...baseline,files:baseline.files.slice(1)},
      {...baseline,files:[{...baseline.files[0],path:"../private-canary"},...baseline.files.slice(1)]},
    ]) {
      await writeFile(baselinePath,JSON.stringify(invalid));
      result=run();
      assert.equal(result.status,1,result.stderr);
      assert.equal(result.stdout,"");
      assert.ok(!result.stderr.includes("private-canary"));
    }
  } finally {
    for(const file of [...files,"baseline.json"]) await unlink(join(dir,file)).catch(e=>{if(e.code!=="ENOENT")throw e;});
    await rmdir(join(dir,"microtasks"));
    await rmdir(dir);
  }
});

test("P5 original microtask suite contains twelve independently failing baseline graders",async()=>{
  const { readFile }=await import("node:fs/promises");
  const { spawnSync }=await import("node:child_process");
  const { fileURLToPath }=await import("node:url");
  const suite=JSON.parse(await readFile(new URL("../benchmarks/agent-ab/suite.json",import.meta.url),"utf8"));
  const path=fileURLToPath(new URL("../benchmarks/agent-ab/microtasks/checks.test.mjs",import.meta.url));
  assert.equal(suite.tasks.length,12);
  for(const task of suite.tasks){
    const r=spawnSync(process.execPath,["--test","--test-name-pattern="+task.task_id,path],{
      encoding:"utf8",timeout:10000,windowsHide:true,maxBuffer:512*1024,
      env:{...process.env,NODE_TEST_CONTEXT:undefined},
    });
    assert.equal(r.status,1,"Fixture must fail before an agent repairs "+task.task_id+": "+r.stderr);
    assert.ok(r.stdout.includes(task.task_id) && /(?:not ok|✖|\u2716)/.test(r.stdout),
      task.task_id+" must execute a real failing test on Node 22 and Node 24");
  }
});
