import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,mkdir,writeFile,symlink,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mapRepository } from "../bin/godprompt-repo-map.mjs";
import { ImpactSchema, traceChangeImpact } from "../dist/change-impact.js";

async function inRepo(fn) {
  const root=await mkdtemp(join(tmpdir(),"godprompt-p5-map-"));
  try{await fn(root)}finally{await rm(root,{recursive:true,force:true})}
}
test("P5 local map discovers dependencies and test import candidates without raw code",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"src"),{recursive:true});
    await mkdir(join(root,"tests"),{recursive:true});
    const secret="sk-proj-TEST-VERY-PRIVATE-123456789";
    await writeFile(join(root,"src","calc.ts"),
      "export function calc(x:number){return x+1;}\n// "+secret+"\n");
    await writeFile(join(root,"src","index.ts"),"import { calc } from './calc';\nexport {calc};\n");
    await writeFile(join(root,"tests","calc.test.ts"),"import {calc} from '../src/calc';\n");
    await mkdir(join(root,"node_modules"),{recursive:true});
    await writeFile(join(root,"node_modules","bad.ts"),"export const bad=1");
    const result=await mapRepository({root,changed_files:["src/calc.ts"]});
    assert.equal(result.status,"STATIC_MAP_ONLY");
    assert.equal(result.files_scanned,3);
    assert.ok(result.dependencies.some(x=>x.consumer==="src/index.ts"&&x.dependency==="src/calc.ts"));
    assert.ok(result.changed_file_exports.some(x=>x.exports.includes("calc")));
    assert.ok(result.candidate_test_imports.some(x=>x.test_file==="tests/calc.test.ts"));
    assert.doesNotMatch(JSON.stringify(result),/TEST-VERY-PRIVATE/);
    assert.equal(result.remote_transmission,false);
    assert.equal(result.independently_verified,false);
  });
});
test("P5 local mapping blocks outside paths and skips symlinked external source",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"src"),{recursive:true});
    await writeFile(join(root,"src","one.js"),"export const one=1;");
    const link=join(root,"src","outside.js");
    await symlink(join(root,"src","one.js"),link);
    const r=await mapRepository({root,changed_files:["src/one.js"]});
    assert.equal(r.files_scanned,1);
    assert.equal(r.skipped_links,1);
    assert.equal(r.status,"PARTIAL_STATIC_MAP");
    for(const path of ["../secrets","/etc/passwd","src/../../private","src\\windows"]) {
      await assert.rejects(()=>mapRepository({root,changed_files:[path]}),/safe relative/);
    }
  });
});
test("P5 local map caps file scans and rejects invalid options",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"src"),{recursive:true});
    await writeFile(join(root,"src","a.ts"),"export class A{}");
    await writeFile(join(root,"src","b.ts"),"export class B{}");
    const r=await mapRepository({root,changed_files:["src/a.ts"],max_files:1});
    assert.equal(r.files_scanned,1);
    assert.equal(r.truncated,true);
    await assert.rejects(()=>mapRepository({root,changed_files:["src/a.ts"],max_files:701}),/max_files/);
  });
});

test("post-reload: map TypeScript NodeNext .js/.mjs import specifiers to .ts/.mts source",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"src"),{recursive:true});
    await mkdir(join(root,"tests"),{recursive:true});
    await writeFile(join(root,"src","calc.ts"),"export const calc = 1;");
    await writeFile(join(root,"src","native.mts"),"export const native = 2;");
    await writeFile(join(root,"src","index.ts"),"import {calc} from './calc.js';\n");
    await writeFile(join(root,"src","native-entry.mts"),"import {native} from './native.mjs';\n");
    await writeFile(join(root,"tests","calc.test.ts"),"import {calc} from '../src/calc.js';\n");
    const result=await mapRepository({root,changed_files:["src/calc.ts","src/native.mts"]});
    assert.ok(result.dependencies.some(x=>x.consumer==="src/index.ts"&&x.dependency==="src/calc.ts"));
    assert.ok(result.dependencies.some(x=>x.consumer==="src/native-entry.mts"&&x.dependency==="src/native.mts"));
    assert.ok(result.candidate_test_imports.some(x=>x.test_file==="tests/calc.test.ts"&&
      x.imports_changed_files.includes("src/calc.ts")));
    assert.equal(result.unresolved_relative_imports,0);
    assert.equal(result.remote_transmission,false);
  });
});

test("v1.4.2 maps emitted dist imports back to existing TypeScript source for test suggestions only",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"src"),{recursive:true});
    await mkdir(join(root,"tests"),{recursive:true});
    await writeFile(join(root,"src","calc.ts"),"export function calc(){return 1;}");
    await writeFile(join(root,"src","native.mts"),"export const native=2;");
    await writeFile(join(root,"tests","calc.test.mjs"),
      "import {calc} from '../dist/calc.js';\n// PRIVATE_CANARY_NOT_EXPOSED\n");
    await writeFile(join(root,"tests","native.spec.mjs"),
      "import {native} from '../dist/native.mjs';\n");
    await writeFile(join(root,"tests","absent.test.mjs"),
      "import {unused} from '../dist/does-not-exist.js';\n");
    await writeFile(join(root,"src","bypass.ts"),
      "import {calc} from '../dist/calc.js';\n");
    const r=await mapRepository({root,changed_files:["src/calc.ts","src/native.mts"]});
    assert.ok(r.dependencies.some(x=>x.consumer==="tests/calc.test.mjs" &&
      x.dependency==="src/calc.ts"));
    assert.ok(r.dependencies.some(x=>x.consumer==="tests/native.spec.mjs" &&
      x.dependency==="src/native.mts"));
    assert.ok(r.candidate_test_imports.some(x=>x.test_file==="tests/calc.test.mjs"&&
      x.imports_changed_files.includes("src/calc.ts")));
    assert.ok(r.candidate_test_imports.some(x=>x.test_file==="tests/native.spec.mjs"&&
      x.imports_changed_files.includes("src/native.mts")));
    assert.ok(!r.dependencies.some(x=>x.consumer==="src/bypass.ts" ||
      x.consumer==="tests/absent.test.mjs"));
    assert.equal(r.candidate_test_imports.length,2);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE_CANARY_NOT_EXPOSED/);
    assert.equal(r.remote_transmission,false);
    assert.equal(r.independently_verified,false);
  });
});

test("offline impact handoff keeps the relevant transitive graph even beyond the full-map output cap",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"noise"));
    await mkdir(join(root,"src"));
    await mkdir(join(root,"tests"));
    const noise=Array.from({length:60},(_,i)=>"dep"+i+".js");
    for(const name of noise)await writeFile(join(root,"noise",name),"export const value=1;");
    const imports=noise.map(name=>"import './"+name+"';").join("\n");
    for(let i=0;i<60;i++)await writeFile(join(root,"noise","consumer"+i+".js"),imports);
    await writeFile(join(root,"src","calc.ts"),"export const calc=1;\n// PRIVATE_CANARY_NOT_EXPOSED");
    await writeFile(join(root,"src","entry.ts"),"import './calc.js';");
    await writeFile(join(root,"tests","entry.test.mjs"),"import '../src/entry.js';");
    const normal=await mapRepository({root,changed_files:["src/calc.ts"]});
    assert.equal(normal.dependencies.length,3500);
    assert.equal(normal.truncated,true);
    assert.equal(normal.schema,"godprompt.local_code_map.v1");
    const executable=fileURLToPath(new URL("../bin/godprompt-repo-map.mjs",import.meta.url));
    const output=execFileSync(process.execPath,[executable,"--impact-input",root,"src/calc.ts"],{encoding:"utf8"});
    const handoff=JSON.parse(output);
    assert.equal(handoff.schema,"godprompt.local_impact_input.v1");
    assert.deepEqual(handoff.impact_input,{
      changed_files:["src/calc.ts"],
      dependencies:[
        {consumer:"src/entry.ts",dependency:"src/calc.ts"},
        {consumer:"tests/entry.test.mjs",dependency:"src/entry.ts"},
      ],
    });
    assert.equal(handoff.scope.reachable_dependencies,2);
    assert.equal(handoff.scope.omitted_dependencies,0);
    assert.equal(handoff.limitations_present,false);
    assert.deepEqual(handoff.candidate_tests,[
      {test_file:"tests/entry.test.mjs",depth:2,via:"src/entry.ts"},
    ]);
    assert.equal(handoff.scope.omitted_candidate_tests,0);
    const traced=traceChangeImpact(ImpactSchema.parse(handoff.impact_input));
    assert.deepEqual(traced.affected_files.map(file=>file.path),["src/calc.ts","src/entry.ts","tests/entry.test.mjs"]);
    assert.equal(traced.tests_executed,0);
    assert.deepEqual(traced.recommended_tests,[]);
    assert.equal(handoff.remote_transmission,false);
    assert.equal(handoff.independently_verified,false);
    assert.doesNotMatch(output,/PRIVATE_CANARY_NOT_EXPOSED/);
  });
});

test("offline impact candidates are bounded, ordered and never represented as verified coverage",async()=>{
  await inRepo(async root=>{
    await mkdir(join(root,"tests"));
    await writeFile(join(root,"changed.js"),"export const value=1;");
    await writeFile(join(root,"tests","changed.test.js"),"export const value=1;");
    for(let i=0;i<105;i++)await writeFile(join(root,"tests",String(i).padStart(3,"0")+".test.js"),"import '../changed.js';");
    await writeFile(join(root,"tests","unrelated.test.js"),"export const unrelated=1;");
    const r=await mapRepository({root,changed_files:["changed.js","tests/changed.test.js","tests/missing.test.js"],impact_input:true});
    assert.equal(r.candidate_tests.length,100);
    assert.deepEqual(r.candidate_tests[0],{test_file:"tests/changed.test.js",depth:0,via:null});
    assert.deepEqual(r.candidate_tests[1],{test_file:"tests/000.test.js",depth:1,via:"changed.js"});
    assert.equal(r.candidate_tests[99].test_file,"tests/098.test.js");
    assert.equal(r.scope.omitted_candidate_tests,6);
    assert.equal(r.limitations_present,true);
    assert.ok(!r.candidate_tests.some(x=>x.test_file.includes("missing")||x.test_file.includes("unrelated")));
    assert.equal(ImpactSchema.safeParse(r.impact_input).success,true);
    assert.equal(traceChangeImpact(ImpactSchema.parse(r.impact_input)).recommended_tests.length,0);
    assert.equal(r.independently_verified,false);
  });
});

test("offline impact handoff explicitly reports edge, file and depth limits",async()=>{
  await inRepo(async root=>{
    await writeFile(join(root,"changed.js"),"export const value=1;");
    for(let i=0;i<260;i++)await writeFile(join(root,"consumer"+i+".js"),"import './changed.js';");
    const handoff=await mapRepository({root,changed_files:["changed.js"],impact_input:true});
    assert.equal(handoff.impact_input.dependencies.length,250);
    assert.equal(handoff.scope.reachable_dependencies,260);
    assert.equal(handoff.scope.omitted_dependencies,10);
    assert.equal(handoff.scope.reachable_files,261);
    assert.equal(handoff.scope.trace_file_limit_reached,true);
    assert.equal(handoff.limitations_present,true);
    assert.equal(ImpactSchema.safeParse(handoff.impact_input).success,true);
  });
  await inRepo(async root=>{
    await writeFile(join(root,"node0.js"),"import './node2.js';");
    for(let i=1;i<=7;i++)await writeFile(join(root,"node"+i+".js"),"import './node"+(i-1)+".js';");
    const handoff=await mapRepository({root,changed_files:["node0.js","node0.js","missing.js"],impact_input:true});
    assert.deepEqual(handoff.impact_input.changed_files,["node0.js","missing.js"]);
    assert.equal(handoff.scope.deeper_dependents_present,true);
    assert.deepEqual(handoff.scan.unscanned_changed_files,["missing.js"]);
    assert.ok(!handoff.impact_input.dependencies.some(edge=>edge.consumer==="node7.js"));
    assert.equal(handoff.limitations_present,true);
    for(const changed of ["src//calc.ts","src/"])await assert.rejects(
      ()=>mapRepository({root,changed_files:[changed],impact_input:true}),/safe relative/);
  });
});
