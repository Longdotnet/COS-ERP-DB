import { createHash } from 'node:crypto';
import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import type { EngineeringTask } from './contracts.js';
import type { ResolvedEngineeringLineage } from './lineage.js';
import { readEngineeringScope, mutateEngineeringScope } from './store.js';
import { readRoslynSnapshot, queryRoslyn, roslynQuerySchema } from './roslyn-query.js';
import { semanticReceiptSchema, type SemanticReceipt, type SemanticReviewBinding } from './semantic-review-schema.js';
import { z } from 'zod';

const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const contractHash=(task:EngineeringTask)=>digest(task.implementationContract);
const validCoverage=(receipt:SemanticReceipt,path:string)=>!receipt.truncated && receipt.semanticErrors===0 && receipt.globalErrors===0
  && receipt.coverage.some(c=>c.path===path&&c.errors===0);

async function inputHash(resolved:ResolvedEngineeringLineage,roots:readonly Root[],path:string) {
  const f=await resolvePath(roots,path);
  if (f.root.remote || !isContained(resolved.workspace.real,f.real)) throw new Error('Semantic evidence left the selected workspace: '+path);
  return {identity:nativePathIdentity(f.real),hash:sha(await readRoslynSnapshot(f.real,/\.dll$/i.test(f.real)?32*1024*1024:2*1024*1024))};
}

// Only Core's actual Roslyn result may create a receipt. Neither task_put nor
// checklist_put accepts caller-authored semantic results.
export async function runTaskSemanticReview(resolved:ResolvedEngineeringLineage,roots:readonly Root[],request:z.infer<typeof roslynQuerySchema>) {
  const binding=request.taskReview!;
  const snapshot=await readEngineeringScope(resolved.lineage);
  const task=snapshot.tasks.find(t=>t.key===binding.taskKey);
  if (!task?.implementationContract || task.revision!==binding.expectedRevision) throw new Error('SEMANTIC_REVIEW_REVISION: reload the current admitted task.');
  const contract=task.implementationContract;
  if (!contract.plan.owningProject) throw new Error('Semantic task review needs a bound owning csproj.');
  const owner=await resolvePath(roots,contract.plan.owningProject);
  if (request.projectPath && nativePathIdentity((await resolvePath(roots,request.projectPath)).real)!==nativePathIdentity(owner.real))
    throw new Error('Semantic task review must use the contract owning project.');
  if (request.framework && request.framework!==resolved.lineage.runtimeFamily)
    throw new Error('Semantic task review framework differs from the task lineage.');
  if (!['net48','net8','net10'].includes(resolved.lineage.runtimeFamily??''))
    throw new Error('Semantic task review requires a supported, explicit task runtime family.');
  const output=await queryRoslyn(roots,{...resolved.workspace,runtimeFamily:resolved.lineage.runtimeFamily},
    {...request,projectPath:owner.virtual});
  const inputs=[...output.sources,...output.metadataReferences,{path:output.projectContext!.path,sha256:output.projectContext!.sha256}];
  const planned=new Map(contract.files.map(f=>[f.path,f]));
  for (const covered of output.reviewCoverage as {path:string;errors:number}[]) {
    const f=planned.get(covered.path), input=inputs.find(i=>i.path===covered.path);
    if (!f || f.action==='delete' || !/\.cs$/i.test(f.path) || !input)
      throw new Error('Review path must be an exact planned, retained C# file: '+covered.path);
    if (binding.phase==='before' ? input.sha256!==f.beforeSha256 : input.sha256===f.beforeSha256)
      throw new Error('Semantic review phase does not match the original planned-file baseline: '+covered.path);
  }
  if (binding.phase==='before' && inputs.some(i=>planned.has(i.path)&&planned.get(i.path)!.beforeSha256!==i.sha256))
    throw new Error('Before semantic review includes already edited planned source.');
  const findings=(output.review as Array<{kind:string;at:{path:string;line:number;column:number};api?:string|null;fingerprint?:string|null;evidenceLevel?:string}>).map(f=>{
    const value={kind:f.kind,path:f.at.path,line:f.at.line,column:f.at.column,api:f.api??null,
      fingerprint:f.fingerprint??null,evidenceLevel:f.evidenceLevel??'unknown'};
    return {...value,id:digest(value)};
  });
  const body={version:1 as const,taskKey:task.key,taskRevision:task.revision,contractHash:contractHash(task),phase:binding.phase,
    capturedAt:new Date().toISOString(),framework:output.framework,languageVersion:output.languageVersion,defines:output.defines,
    inputs,coverage:output.reviewCoverage,globalErrors:output.globalErrors,semanticErrors:output.semanticErrors,
    truncated:output.reviewTruncated,findings};
  const receipt=semanticReceiptSchema.parse({...body,id:digest(body)});
  await mutateEngineeringScope(resolved.lineage,async state=>{
    const latest=state.tasks.find(t=>t.key===task.key);
    if (!latest||latest.revision!==task.revision||contractHash(latest)!==receipt.contractHash) throw new Error('Task changed during semantic review.');
    for(const i of receipt.inputs) if ((await inputHash(resolved,roots,i.path)).hash!==i.sha256) throw new Error('Semantic input changed before receipt capture: '+i.path);
    return {...state,updatedAt:receipt.capturedAt,semanticReceipts:[...(state.semanticReceipts??[]).slice(-255),receipt]};
  });
  return {...output,review:output.review.map((f:unknown,i:number)=>({...f as object,findingId:receipt.findings[i]!.id})),
    taskReceipt:{id:receipt.id,taskKey:receipt.taskKey,taskRevision:receipt.taskRevision,phase:receipt.phase}};
}

const boundaryKinds=new Set(['direct_ado_net','direct_ado_net_call','ado_command_text','raw_sql_argument']);

// Navigation only: do not return stale or unresolved snapshots as usable
// receipt candidates. The checklist still checks dispositions independently.
export async function semanticReceiptCandidates(resolved:ResolvedEngineeringLineage,task:EngineeringTask,roots:readonly Root[]){
  const receipts=(await readEngineeringScope(resolved.lineage)).semanticReceipts??[];
  const hashes=new Map<string,Promise<string|null>>();
  const result=[];
  for(const r of receipts.filter(r=>r.taskKey===task.key&&r.taskRevision===task.revision&&r.contractHash===contractHash(task)&&r.phase==='after')){
    let fresh=true;
    for(const input of r.inputs){
      if(!hashes.has(input.path))hashes.set(input.path,inputHash(resolved,roots,input.path).then(x=>x.hash).catch(()=>null));
      if(await hashes.get(input.path)!==input.sha256){fresh=false;break;}
    }
    result.push({id:r.id,coverage:r.coverage,truncated:r.truncated,globalErrors:r.globalErrors,semanticErrors:r.semanticErrors,
      status:!fresh?'stale' as const:r.truncated||r.semanticErrors||r.globalErrors?'incomplete' as const:'candidate' as const});
  }
  return result;
}

export async function verifyTaskSemanticReviews(resolved:ResolvedEngineeringLineage,task:EngineeringTask,roots:readonly Root[],
  requiredPaths:readonly string[],bindings:readonly SemanticReviewBinding[]=[]) {
  const errors:string[]=[];
  if (!requiredPaths.length&&!bindings.length) return {current:true,errors,coveredPaths:[] as string[]};
  const state=await readEngineeringScope(resolved.lineage);
  const contract=task.implementationContract;
  if (!contract) return {current:false,errors:['Missing contract for semantic review.'],coveredPaths:[] as string[]};
  const currentContractHash=contractHash(task);
  const receipts=state.semanticReceipts??[];
  const files=new Map(contract.files.map(f=>[f.path,f]));
  const currentInputs=new Map<string,Promise<{identity:string;hash:string}>>();
  const hashAt=(p:string)=>{
    let value=currentInputs.get(p);
    if(!value){value=inputHash(resolved,roots,p);currentInputs.set(p,value)}
    return value;
  };
  const covered=new Set<string>(),seen=new Set<string>();
  const approved=new Set(contract.plan.additions.filter(a=>a.kind==='raw_sql').map(a=>a.symbol));
  for(const binding of bindings){
    if(seen.has(binding.receiptId)){errors.push('Duplicate semantic receipt.');continue}
    seen.add(binding.receiptId);
    const receipt=receipts.find(r=>r.id===binding.receiptId&&r.taskKey===task.key&&r.taskRevision===task.revision
      &&r.contractHash===currentContractHash&&r.phase==='after');
    if(!receipt){errors.push('Missing or stale after semantic receipt: '+binding.receiptId);continue}
    let fresh=true;
    for(const i of receipt.inputs){
      try{if((await hashAt(i.path)).hash!==i.sha256) throw new Error('hash changed')}
      catch{errors.push('Semantic evidence stale: '+i.path);fresh=false}
    }
    if(!fresh)continue;
    const decisions=new Map(binding.dispositions.map(d=>[d.findingId,d]));
    if(decisions.size!==binding.dispositions.length||decisions.size!==receipt.findings.length||receipt.findings.some(f=>!decisions.has(f.id))){
      errors.push('Review every finding from the exact semantic receipt: '+receipt.id);continue
    }
    for(const c of receipt.coverage){
      if(!validCoverage(receipt,c.path)){errors.push('Semantic coverage incomplete or truncated: '+c.path);continue}
      if(covered.has(c.path)){errors.push('Overlapping semantic review receipts: '+c.path);continue}
      const file=files.get(c.path);
      if(!file){errors.push('Semantic path is outside the contract: '+c.path);continue}
      // A complete before receipt is independent of task revision changes after
      // contract capture, but its original source and immutable dependencies
      // must still be attributable to this exact contract.
      let prior:SemanticReceipt|undefined;
      for(const candidate of [...receipts].reverse()){
        if(candidate.phase!=='before'||candidate.taskKey!==task.key||candidate.contractHash!==currentContractHash
          ||candidate.framework!==receipt.framework||candidate.languageVersion!==receipt.languageVersion
          ||digest([...candidate.defines].sort())!==digest([...receipt.defines].sort())
          || !validCoverage(candidate,c.path)||candidate.inputs.find(i=>i.path===c.path)?.sha256!==file.beforeSha256)continue;
        let usable=true;
        for(const i of candidate.inputs){
          const planned=files.get(i.path);
          try{
            if(planned?planned.beforeSha256!==i.sha256:(await hashAt(i.path)).hash!==i.sha256){usable=false;break}
          }catch{usable=false;break}
        }
        if(usable){prior=candidate;break}
      }
      const remaining=new Map<string,number>();
      const findingKey=(f:SemanticReceipt['findings'][number])=>digest([f.kind,f.api,f.fingerprint]);
      for(const f of prior?.findings??[])if(f.path===c.path&&f.fingerprint){const k=findingKey(f);remaining.set(k,(remaining.get(k)??0)+1);}
      if(c.inactiveCodeHash&&(!prior||prior.coverage.find(p=>p.path===c.path)?.inactiveCodeHash!==c.inactiveCodeHash))
        errors.push('Conditional source coverage incomplete: '+c.path+' has new or unproven inactive code. Resolve actual build configuration and original evidence.');
      for(const f of receipt.findings.filter(f=>f.path===c.path)){
        const d=decisions.get(f.id)!;
        if(!boundaryKinds.has(f.kind))continue;
        const key=findingKey(f), count=f.fingerprint?remaining.get(key)??0:0;
        if(count&&d.decision==='retain'){remaining.set(key,count-1);continue}
        if(f.api&&approved.has(f.api)&&d.decision==='admitted')continue;
        errors.push('LINKQ_SEMANTIC_DATA_BOUNDARY: '+c.path+':'+f.line+' '+(f.api??f.kind)
          +(prior||file.beforeSha256===null?' is not an evidenced retained occurrence or exact admitted API.':' has no matching semantic before-review; reconcile original delta, do not recapture it.'));
      }
      covered.add(c.path);
    }
  }
  for(const p of requiredPaths)if(!covered.has(p))errors.push('Current semantic review required: '+p);
  return {current:errors.length===0,errors,coveredPaths:[...covered]};
}
