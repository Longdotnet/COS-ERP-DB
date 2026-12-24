import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initEngineeringStore, readEngineeringScope, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { adaptivePhaseRequestSchema, type AdaptivePhaseRequest } from '../src/cos-erp-db/engineering/adaptive-phase-schema.js';
import { runAdaptivePhase, validateAdaptivePhaseGraph } from '../src/cos-erp-db/engineering/adaptive-phase.js';
import { assertAdaptivePhaseScope } from '../src/cos-erp-db/engineering/adaptive-phase-guard.js';
import { putEngineeringTask } from '../src/cos-erp-db/engineering/task-service.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import type { ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import type { Root } from '../src/shared/types.js';
import { readWorkbookFile, workbookInventory } from '../src/cos-erp-db/knowledge/xlsx-workbook.js';
import * as quality from '../src/cos-erp-db/engineering/quality-gate.js';
import { evaluatePhaseWatchdog } from '../src/cos-erp-db/engineering/phase-efficiency.js';
import { prepareEngineeringTask } from '../src/cos-erp-db/engineering/prepare-service.js';

let folder: string, resolved: ResolvedEngineeringLineage, roots: Root[];
beforeEach(async () => {
  folder = await makeTempDir('cos-adaptive-phase-');
  resolved = { workspace: { real: folder, virtual: '/fixture' }, lineage: { key: 'a'.repeat(64), rootIdentity: 'b'.repeat(64), profile: 'linkq', runtimeFamily: 'net48', projectId: null, sourceRevision: null } };
  roots = [{ name: 'fixture', path: folder }];
  await fs.writeFile(path.join(folder, 'Form.cs'), 'class Form { }');
  await fs.writeFile(path.join(folder, 'Print.cs'), 'class Print { }');
  initEngineeringStore(path.join(folder, 'state'));
  initKnowledgeStore(path.join(folder, 'state'));
});
afterEach(async () => { vi.restoreAllMocks(); resetEngineeringStoreForTests(); resetKnowledgeStoreForTests(); await removeTempDir(folder); });
const call = (request: unknown) => runAdaptivePhase(resolved, roots, adaptivePhaseRequestSchema.parse(request)) as Promise<any>;
function spec(): Extract<AdaptivePhaseRequest, {op:'create'}> {
  return { op: 'create', id: 'fixture', goal: 'Complete independent tabs', sharedContract: 'One shared Save and key contract', requirements: [
    { id: 'H', text: 'Header' }, { id: 'N', text: 'Materials' }, { id: 'P', text: 'Print' }
  ], phases: [
    { id:'header', title:'Header', kind:'business', requirements:['H'], dependsOn:[], files:['/fixture/Form.cs'], acceptance:'Header test' },
    { id:'materials', title:'Materials', kind:'business', requirements:['N'], dependsOn:['header'], files:['/fixture/Form.cs'], acceptance:'Stock test' },
    { id:'print', title:'Print', kind:'business', requirements:['P'], dependsOn:[], files:['/fixture/Print.cs'], acceptance:'Print test' },
    { id:'integration', title:'Integration', kind:'integration', requirements:['H','N','P'], dependsOn:['header','materials','print'], files:['/fixture/Form.cs','/fixture/Print.cs'], acceptance:'Regress every tab' }
  ] };
}
it('rejects duplicate/unmapped requirements, cycles and incomplete integration coverage', () => {
  const s = spec();
  expect(() => validateAdaptivePhaseGraph(s)).not.toThrow();
  s.phases[1]!.requirements = ['H'];
  expect(() => validateAdaptivePhaseGraph(s)).toThrow('partition');
  const cycle = spec(); cycle.phases[0]!.dependsOn = ['materials'];
  expect(() => validateAdaptivePhaseGraph(cycle)).toThrow('cycle');
  const incomplete = spec(); incomplete.phases[3]!.files = ['/fixture/Form.cs'];
  expect(() => validateAdaptivePhaseGraph(incomplete)).toThrow('all business phase files');
});
it('claims one phase, blocks reserved and out-of-phase writes, resumes from disk without a new task', async () => {
  const created = await call(spec());
  expect(created.progress).toEqual({ passed:0,total:4,blocked:0 });
  expect(created.ready.map((p:any)=>p.id)).toEqual(['header','print']);
  const concurrent = await Promise.allSettled([
    call({ op:'claim',id:'fixture',expectedRevision:1,phaseId:'header' }),
    call({ op:'claim',id:'fixture',expectedRevision:1,phaseId:'print' })
  ]);
  expect(concurrent.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const status = await call({op:'status',id:'fixture'});
  const active = status.active;
  expect(status.nextWork).toMatchObject({ taskKey: active.taskKey, next: { action: 'prepare', item: { taskKey: active.taskKey, requirements: active.requirements.map((r:any)=>r.text) } } });
  const task = await putEngineeringTask(resolved.lineage, {key:active.taskKey,goal:active.title,requirements:active.requirements.map((r:any)=>r.text)});
  await expect(assertAdaptivePhaseScope(resolved.lineage,task,active.files)).resolves.toBeTruthy();
  const other = active.id === 'header' ? '/fixture/Print.cs' : '/fixture/Form.cs';
  await expect(assertAdaptivePhaseScope(resolved.lineage,task,[other])).rejects.toThrow('exceeds');
  const unrelated = await putEngineeringTask(resolved.lineage,{key:'direct',goal:'Other task'});
  await expect(assertAdaptivePhaseScope(resolved.lineage,unrelated,[other])).rejects.toThrow('reserved');
  await expect(assertAdaptivePhaseScope(resolved.lineage,unrelated,['/fixture/Unrelated.cs'])).resolves.toBeUndefined();
  await expect(call({...spec(),id:'other'})).rejects.toThrow('Overlapping active plan');
  initEngineeringStore(path.join(folder,'state'));
  const restored = await call({op:'status',id:'fixture'});
  expect(restored.active.taskKey).toBe(active.taskKey);
  const resumed = await call({op:'claim',id:'fixture',expectedRevision:restored.plan.revision});
  expect(resumed.plan.revision).toBe(restored.plan.revision);
  expect(resumed.active.taskKey).toBe(active.taskKey);
  expect(resumed.nextWork.taskKey).toBe(active.taskKey);
  await expect(call({op:'checkpoint',id:'fixture',expectedRevision:restored.plan.revision,phaseId:active.id,review:'Claiming success without evidence',reviewSteps:'Open form'})).rejects.toThrow('Missing task-bound');
  const blocked = await call({op:'block',id:'fixture',expectedRevision:restored.plan.revision,phaseId:active.id,reason:'Missing formula'});
  expect(blocked.progress.blocked).toBe(1);
  expect(blocked.ready.map((p:any)=>p.id)).toEqual([active.id==='header'?'print':'header']);
  await expect(assertAdaptivePhaseScope(resolved.lineage,task,active.files)).rejects.toThrow('does not own');
  const again = await call({op:'resume',id:'fixture',expectedRevision:blocked.plan.revision,phaseId:active.id,reason:'Clarified formula'});
  expect(again.active.taskKey).toBe(active.taskKey);
});
it('does not turn a reported success or blocked gate into a checkpoint', async () => {
  await call(spec());
  const claimed = await call({op:'claim',id:'fixture',expectedRevision:1,phaseId:'header'});
  const key=claimed.active.taskKey;
  // Persist an actual fixture contract through the store, then use a deliberately blocked gate.
  // Gate success is covered separately by the full implementation-contract integration test.
  const task=await putEngineeringTask(resolved.lineage,{key,goal:'Header',requirements:['Header']},{prepared:true,implementationContractRequired:true});
  expect(task.implementationContract).toBeNull();
  await expect(call({op:'checkpoint',id:'fixture',expectedRevision:2,phaseId:'header',review:'Done',reviewSteps:'Open header'})).rejects.toThrow('Missing task-bound');
  expect((await readEngineeringScope(resolved.lineage)).adaptivePhasePlans?.[0]?.phases[0]?.state).toBe('in_progress');
  expect(vi.isMockFunction(quality.engineeringQualityGate)).toBe(false);
});
it('warns on repeated engineering checks and elapsed proof gaps without changing phase state', async () => {
  await call(spec());
  const claimed=await call({op:'claim',id:'fixture',expectedRevision:1,phaseId:'header'});
  const snapshot=await readEngineeringScope(resolved.lineage);
  const phase=snapshot.adaptivePhasePlans![0]!.phases[0]!;
  const start=Date.parse(phase.startedAt!);
  const invocations=Array.from({length:3},(_,i)=>({taskKey:claimed.active.taskKey,action:'contract_check',revision:null,startedAt:new Date(start+60_000*(i+3)).toISOString(),elapsedMs:100,success:true,phases:[]}));
  const watch=evaluatePhaseWatchdog(phase,snapshot,invocations,start+11*60_000)!;
  expect(watch.repeated).toEqual([{action:'contract_check',count:3}]);
  expect(watch.warnings).toHaveLength(2);
  expect(watch.successfulProofsAtCurrentRevision).toBe(0);
  const changing = invocations.map((v,i) => ({...v, outcomeSignature: String(i).repeat(64)}));
  expect(evaluatePhaseWatchdog(phase,snapshot,changing,start+11*60_000)!.repeated).toEqual([]);
  const looping = invocations.map(v => ({...v, outcomeSignature: 'a'.repeat(64)}));
  expect(evaluatePhaseWatchdog(phase,snapshot,looping,start+11*60_000)!.repeated).toEqual([{action:'contract_check',count:3}]);
  const alternating=Array.from({length:6},(_,i)=>({...invocations[0]!,startedAt:new Date(start+(i+3)*60_000).toISOString(),outcomeSignature:(i%2?'a':'b').repeat(64)}));
  expect(evaluatePhaseWatchdog(phase,snapshot,alternating,start+11*60_000)!.repeated).toEqual([{action:'contract_check',count:6,patternLength:2}]);
  expect((await call({op:'status',id:'fixture'})).active.taskKey).toBe(claimed.active.taskKey);
  expect(snapshot.adaptivePhasePlans![0]!.phases[0]!.state).toBe('in_progress');
});
it('refuses to reset preparation for an existing active phase without explicit current revision', async () => {
  await call(spec());
  const claimed=await call({op:'claim',id:'fixture',expectedRevision:1,phaseId:'header'});
  const key=claimed.active.taskKey;
  const task=await putEngineeringTask(resolved.lineage,{key,goal:'Header',requirements:['Header']},{prepared:true,implementationContractRequired:true});
  await expect(prepareEngineeringTask(resolved,{taskKey:key,goal:'Header',requirements:['Header']},roots)).rejects.toThrow('already prepared');
  await expect(prepareEngineeringTask(resolved,{taskKey:key,goal:'Whole sheet',requirements:['Header','Materials']},roots)).rejects.toThrow('exact requirements');
  expect((await readEngineeringScope(resolved.lineage)).tasks.find(t=>t.key===key)?.revision).toBe(task.revision);
});
const actualWorkbook=process.env.COS_TLGP_AUDIT_WORKBOOK;
it.skipIf(!actualWorkbook)('finds phase section anchors in the real 40-sheet Nam Hung workbook',async()=>{
  const real=await fs.realpath(actualWorkbook!);
  roots.push({name:'downloads',path:path.dirname(real)});
  const bytes=await readWorkbookFile(real), inventory=workbookInventory(bytes);
  const workbook={path:'/downloads/'+path.basename(real),sourceHash:inventory.sourceHash,sheets:['NVL đầu vào SX Tôn kẽm ']};
  const start=performance.now();
  const suggestion=await call({op:'suggest',workbook});
  const elapsedMs=Math.round(performance.now()-start);
  expect(suggestion.visibleSheets).toBe(40);
  expect(suggestion.sections).toHaveLength(1);
  const candidates=suggestion.sections[0].candidates;
  console.log('ADAPTIVE_PHASE_REAL '+JSON.stringify({elapsedMs,visibleSheets:suggestion.visibleSheets,findings:suggestion.findingCount,candidates}));
  expect(candidates.some((c:any)=>c.cell==='A157')).toBe(true);
  expect(candidates.some((c:any)=>c.cell==='A119')).toBe(true);
  expect(candidates.some((c:any)=>c.cell==='A130')).toBe(true);
  expect(candidates.some((c:any)=>c.cell==='A167')).toBe(true);
  expect(candidates.some((c:any)=>c.cell==='A174')).toBe(true);
  expect(candidates.some((c:any)=>c.cell==='A180')).toBe(true);
  expect(suggestion.findingCount).toBe(17);
  const reqs=[{id:'H',text:'Header and shared lifecycle',sheet:workbook.sheets[0]!,locator:'A94:D114'},
    {id:'N',text:'Input material and stock',sheet:workbook.sheets[0]!,locator:'A119:D129'},
    {id:'T',text:'Finished product dependency and formula',sheet:workbook.sheets[0]!,locator:'A130:D156'},
    ...[['V','Auxiliary material','A157:D166'],['S','Staff','A167:D173'],['I','Incident','A174:D179'],['W','Scrap','A180:D187']].map(([id,text,locator])=>({id:id!,text:text!,locator:locator!,sheet:workbook.sheets[0]!}))];
  const phases=reqs.map((r,i)=>({id:r.id,title:r.text,kind:'business' as const,requirements:[r.id],dependsOn:i===0?[]:r.id==='T'?['H','N']:['H'],files:['/fixture/Form.cs'],acceptance:'Test '+r.text}));
  const created=await call({op:'create',id:'nh06-replay',goal:'Isolated replay of NH06 scope',sharedContract:'Shared Save/keys must be decided before coding',workbook,requirements:reqs,phases:[...phases,{id:'ALL',title:'Integrated regression',kind:'integration',requirements:reqs.map(r=>r.id),dependsOn:reqs.map(r=>r.id),files:['/fixture/Form.cs'],acceptance:'Test all phases'}]});
  expect(created.progress.total).toBe(8);
  expect(created.ready.map((p:any)=>p.id)).toEqual(['H']);
  const claimed=await call({op:'claim',id:'nh06-replay',expectedRevision:created.plan.revision});
  expect(claimed.active.requirements).toEqual([reqs[0]]);
  expect(claimed.active.workbook.sourceHash).toBe(inventory.sourceHash);
},180000);

