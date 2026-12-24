import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { engineeringKnowledgeScope, engineeringLineageKey, resolveEngineeringProjectIdentity, type ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import { knowledgeSha256 } from '../src/cos-erp-db/knowledge/evidence.js';
import { engineeringTaskReviewInputSchema, initEngineeringStore, mutateEngineeringScope, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { indexKnowledge, searchKnowledge } from '../src/cos-erp-db/knowledge/service.js';
import { engineeringQualityGate } from '../src/cos-erp-db/engineering/quality-gate.js';
import { compactEngineeringPreparation, engineeringPhaseSchema, prepareEngineeringTask } from '../src/cos-erp-db/engineering/prepare-service.js';
import { resolveEngineeringAuthorizedReferences } from '../src/cos-erp-db/engineering/reference-service.js';
import { initBusinessProcessStore, resetBusinessProcessStoreForTests } from '../src/cos-erp-db/knowledge/process-store.js';
import { zipSync, strToU8 } from 'fflate';
import { getEngineeringTasks, putEngineeringTask } from '../src/cos-erp-db/engineering/task-service.js';
import { checkImplementationContract, putImplementationContract } from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import { admitEngineeringPatch, issueEngineeringPatchGrant, resumeEngineeringPatchGrant, type ConfirmPatchHandoff } from '../src/cos-erp-db/engineering/patch-admission.js';
import { taskNext, nextFromGate } from '../src/cos-erp-db/engineering/task-next.js';
import type { EngineeringImplementationPlan } from '../src/cos-erp-db/engineering/implementation-contract.js';
import type { DatabaseActionInput, DatabaseQueryOutput } from '../src/main/database/service.js';
import { assertReadOnlySql } from '../src/main/database/service.js';
import type { Root } from '../src/shared/types.js';
import { LINKQ_CRITERIA, type LinkqChecklistAssessment } from '../src/cos-erp-db/engineering/linkq-checklist.js';
import { putLinkqChecklist } from '../src/cos-erp-db/engineering/linkq-checklist-service.js';
import { runEngineeringValidation } from '../src/cos-erp-db/engineering/verification-service.js';
import { nativePathIdentity } from '../src/main/sandbox.js';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { createRegistrar, type ToolResult } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { registerEngineeringTool } from '../src/cos-erp-db/mcp/engineering-tool.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { putEngineeringConvention } from '../src/cos-erp-db/engineering/convention-service.js';
import { auditWorkbook } from '../src/cos-erp-db/engineering/tlgp-audit.js';
import { roslynQuerySchema } from '../src/cos-erp-db/engineering/roslyn-query.js';
import { runTaskSemanticReview, verifyTaskSemanticReviews } from '../src/cos-erp-db/engineering/semantic-review-service.js';
import { initSessionStore, createSession, rebindSession, flushSessions, resetSessionStoreForTests } from '../src/main/session/store.js';

let dir: string, target: string, roots: Root[], resolved: ResolvedEngineeringLineage;
let plan: EngineeringImplementationPlan;
let revision: number;
const vp = '/project/Source-Control-Mapping/Customer';
const note = 'Reviewed fixture evidence.';
const na = { disposition: 'not_applicable' as const, detail: note };
const apply = { disposition: 'apply' as const, detail: note };
let database: string, server: string, definition: string;
let queryTruncated: boolean;
let tableColumns: DatabaseQueryOutput['rows'] | null;
async function query(input: DatabaseActionInput): Promise<DatabaseQueryOutput> {
  if (input.action !== 'query') throw new Error('Only read-only queries expected');
  assertReadOnlySql(input.sql);
  const rows = input.sql.includes('SERVERPROPERTY') ? [{ DatabaseName: database, ServerName: server }]
    : input.sql.includes('sys.sql_modules') ? tableColumns ? [{ObjectType:'U ',Definition:null,DefinitionBytes:null,AnsiNulls:null,QuotedIdentifier:null,SynonymTarget:null}] : [{ ObjectType: 'P ', Definition: definition, DefinitionBytes: String(Buffer.byteLength(definition, 'utf16le')), AnsiNulls: true, QuotedIdentifier: true, SynonymTarget: null }]
    : tableColumns ?? [];
  return { action: 'query', connection: input.connection!, database, columns: [], rows, rowCount: rows.length, elapsedMs: 1, truncated: queryTruncated };
}

beforeEach(async () => {
  dir = await makeTempDir('cos-linkq-contract-');
  target = path.join(dir, 'Source-Control-Mapping', 'Customer');
  await fs.mkdir(target, { recursive: true });
  roots = [{ name: 'project', path: dir }];
  initEngineeringStore(path.join(dir, 'data'));
  initKnowledgeStore(path.join(dir, 'data'));
  initBusinessProcessStore(path.join(dir, 'data'));
  const rootIdentity = knowledgeSha256(nativePathIdentity(target));
  resolved = { workspace: { virtual: vp, real: target }, lineage: {
    key: engineeringLineageKey(rootIdentity, 'linkq', 'net48'), rootIdentity, projectId: null,
    profile: 'linkq', runtimeFamily: 'net48', sourceRevision: null
  } };
  const contents: Record<string, string> = {
    'LinkQ.Modules.Test.csproj': '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>',
    'Target.cs': 'class Target { }', 'Caller.cs': 'class Caller { }',
    'A.cs': 'class A { }', 'B.cs': 'class B { }', 'C.cs': 'class C { }'
  };
  for (const [name, value] of Object.entries(contents)) await fs.writeFile(path.join(target, name), value);
  const task = await putEngineeringTask(resolved.lineage, {
    key: 'fixture', goal: 'Extend target without changing behavior.', deliberationStatus: 'not_required',
    deliberationSummary: 'Single local convention demonstrated by fixture analogues.'
  }, { prepared: true, implementationContractRequired: true });
  revision = task.revision;
  plan = {
    mode: 'existing_extension', owningProject: vp + '/LinkQ.Modules.Test.csproj', runtime: 'net48', tfvc: note,
    sourceEvidence: [
      { path: vp + '/Target.cs', role: 'target', note },
      { path: vp + '/Caller.cs', role: 'caller', note },
      { path: vp + '/LinkQ.Modules.Test.csproj', role: 'runtime', note },
      { path: vp + '/Target.cs', role: 'tfvc', note },
      ...['A.cs', 'B.cs', 'C.cs'].map(name => ({ path: vp + '/' + name, role: 'analogue' as const, note, classification: 'convention' as const }))
    ],
    database: { status: 'not_applicable', reason: 'UI-only fixture' },
    businessFlow: note, preservedBehavior: note,
    layerDecisions: { metadata: na, sql: na, csharp: apply, sharedFramework: na },
    form: { kind: 'existing', family: 'frmListEdit', lifecycle: note },
    style: { naming: note, comments: note, sql: note, reuse: note }, additions: [],
    sqlDelivery: { kind: 'none', reason: note },
    files: [{ path: vp + '/Target.cs', action: 'modify', layer: 'form', reason: note }],
    validation: ['Build and verify Save'], workbookReview: []
  };
  database = 'L60CUSTOMER'; server = 'SERVER'; definition = 'CREATE PROC dbo.sp_Test AS SELECT 1'; queryTruncated = false; tableColumns=null;
});

afterEach(async () => {
  resetEngineeringStoreForTests();
  resetKnowledgeStoreForTests();
  resetBusinessProcessStoreForTests();
  await removeTempDir(dir);
});

const save = () => putImplementationContract(resolved, { taskKey: 'fixture', expectedRevision: revision, plan }, roots, query);
const current = async () => (await getEngineeringTasks(resolved.lineage, ['fixture']))[0]!;
const check = async (phase: 'before' | 'after') => checkImplementationContract(resolved, await current(), roots, phase, query);
function sqlPlan() {
  plan.database = { status: 'required', connections: [{ connection: 'customer', expectedDatabase: 'L60CUSTOMER', role: 'target', reason: note }],
    objects: [{ connection: 'customer', schema: 'dbo', name: 'sp_Test', reason: note }], contract: note };
  plan.layerDecisions.sql = apply;
  plan.files.push(...['BACKUP.sql', 'NEW.sql'].map(name => ({ path: vp + '/' + name, action: 'create' as const, layer: 'sql' as const, reason: note })));
  plan.sqlDelivery = { kind: 'scripts', backup: vp + '/BACKUP.sql', newScript: vp + '/NEW.sql', rollback: note, verification: note };
}

it('forces the LinkQ profile for a mapped project even with an explicit generic override', async () => {
  expect((await resolveEngineeringProjectIdentity(target, { profile: 'generic' })).profile).toBe('linkq');
});
it('blocks missing contract, persists server-owned snapshots and verifies real planned changes', async () => {
  expect((await check('before')).status).toBe('blocked');
  const result = await save();
  expect(result.status).toBe('ready_for_implementation');
  expect((await current()).implementationContract?.files[0]?.beforeSha256).toMatch(/^[a-f0-9]{64}$/);
  expect((await check('before')).status).toBe('ready_for_implementation');
  expect((await check('after')).status).toBe('blocked');
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int value; }');
  expect((await check('before')).status).toBe('blocked');
  expect((await check('after')).blockers.join(' ')).toContain('was not reported');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  expect((await check('after')).status).toBe('review_ready');
});
it('blocks newly introduced undeclared static form helpers but preserves pre-existing ones', async () => {
  const source = 'class Target {\n private static int Existing() { return 1; }\n}';
  await fs.writeFile(path.join(target, 'Target.cs'), source);
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), source.replace('return 1;', 'return 2;'));
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  expect((await check('after')).status).toBe('review_ready');
  await fs.writeFile(path.join(target, 'Target.cs'), source.slice(0, -1) + ' private static int CustomCopy() { return 2; }\n}');
  expect((await check('after')).blockers.join(' ')).toContain('LINKQ_UNDECLARED_HELPER');
});
it('requires semantic evidence for new data access instead of trusting lexical qualified names', async () => {
  const original = 'using System.Data.SqlClient;\nclass Target {\n void Legacy() { var c = new System.Data.SqlClient.SqlCommand(); }\n}';
  await fs.writeFile(path.join(target, 'Target.cs'), original);
  await save();
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  const changed = (body: string) => fs.writeFile(path.join(target, 'Target.cs'), original.slice(0, -1) + body + '\n}');
  await changed(' void Normal() { var note = "new System.Data.SqlClient.SqlConnection()"; /* new System.Data.SqlClient.SqlCommand() */ }');
  expect((await check('after')).status).toBe('review_ready');
  await changed(' void Extra() { var c = new System.Data.SqlClient.SqlCommand(); }');
  expect((await check('after')).semanticReviewPaths).toEqual([vp+'/Target.cs']);
  const gate = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace, query);
  expect(gate.linkqChecklist?.rows.find(row=>row.id==='Q23')).toMatchObject({status:'pending',machine:'missing'});
  expect(gate.assurance.machineVerified).toBe(false);
  await changed(' void ShortName() { var c = new SqlCommand(); }');
  const advisory = await check('after');
  expect(advisory.status).toBe('review_ready');
  expect(advisory.codeReview?.join(' ')).toContain('LINKQ_FORM_DATA_ACCESS_CANDIDATE');
  await changed(' void Parameter() { var p = new System.Data.SqlClient.SqlParameter(); }');
  expect((await check('after')).status).toBe('review_ready');
});

const localRoslyn=process.platform==='win32'&&(await fs.readdir(path.join(process.env.ProgramFiles||'C:\\Program Files','dotnet','sdk')).catch(()=>[])).some(n=>/^10\.\d+\.\d+$/.test(n));
const semanticCapture=async(phase:'before'|'after',paths=[vp+'/Target.cs'],reviewPaths=paths)=>{
  const result=await runTaskSemanticReview(resolved,roots,roslynQuerySchema.parse({
    paths,reviewPaths,taskReview:{taskKey:'fixture',expectedRevision:(await current()).revision,phase}
  }));
  if(result.semanticErrors)console.log('SEMANTIC_DIAGNOSTICS',JSON.stringify({framework:result.framework,summary:result.diagnosticSummary,coverage:result.reviewCoverage}));
  return result;
};
const semanticBinding=(result:Awaited<ReturnType<typeof semanticCapture>>,decision:'admitted'|'retain'|'not_applicable'='retain')=>({
  receiptId:result.taskReceipt.id,dispositions:result.review.map((f:{findingId:string})=>({findingId:f.findingId,decision,note:'Fixture reviewed exact finding.'}))
});
it.skipIf(!localRoslyn)('only allows exact admitted SQL symbols and rejects stale or incomplete semantic evidence', async () => {
  plan.additions = [{ kind: 'raw_sql', symbol: 'System.Data.SqlClient.SqlCommand', reason: note, existingMechanism: note, failurePath: note }];
  await save();
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { void Save() { var c = new System.Data.SqlClient.SqlCommand(); } }');
  const first=semanticBinding(await semanticCapture('after'),'admitted');
  const verify=async(binding:ReturnType<typeof semanticBinding>)=>verifyTaskSemanticReviews(resolved,await current(),roots,[vp+'/Target.cs'],[binding]);
  expect((await verify(first)).current).toBe(true);
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { void Save() { var c = new System.Data.SqlClient.SqlConnection(); } }');
  expect((await verify(first)).current).toBe(false);
  const second=semanticBinding(await semanticCapture('after'),'admitted');
  expect((await verify(second)).errors.join(' ')).toContain('LINKQ_SEMANTIC_DATA_BOUNDARY');
  await fs.writeFile(path.join(target,'Target.cs'),'class Target { MissingDependency x; }');
  const partial=semanticBinding(await semanticCapture('after'));
  expect((await verify(partial)).errors.join(' ')).toContain('coverage incomplete');
},60_000);

it.skipIf(!localRoslyn)('compares actual original SQL occurrences and refuses a new alias invocation',async()=>{
  const original='using Ado = System.Data.SqlClient.SqlCommand; class Target { void Old() { var c = new Ado(); } }';
  await fs.writeFile(path.join(target,'Target.cs'),original);
  await save();
  await semanticCapture('before');
  await putEngineeringTask(resolved.lineage,{key:'fixture',changedFiles:['Target.cs']});
  await fs.writeFile(path.join(target,'Target.cs'),original.replace(' } }',' } int x; }'));
  const verify=async()=>verifyTaskSemanticReviews(resolved,await current(),roots,[vp+'/Target.cs'],[semanticBinding(await semanticCapture('after'))]);
  expect((await verify()).current).toBe(true);
  await fs.writeFile(path.join(target,'Target.cs'),original.replace('Old()','New()'));
  expect((await verify()).errors.join(' ')).toContain('LINKQ_SEMANTIC_DATA_BOUNDARY');
},60_000);

it('returns prior same-file corrections and current reviewed convention in prepare, without auto-approving them', async () => {
  await putEngineeringTask(resolved.lineage, { key: 'prior-fix', goal: 'Correct native lookup', changedFiles: [vp + '/Target.cs'],
    decisions: ['Use verified native lookup.'], remainingRisks: ['Runtime not checked.'] });
  await putEngineeringTask(resolved.lineage, { key: 'unrelated', goal: 'Other feature', changedFiles: [vp + '/Caller.cs'] });
  await putEngineeringConvention(resolved.lineage, { key: 'native-lookup', title: 'Native lookup', statement: 'Use native lookup after verifying actual implementation.',
    classification: 'convention', provenance: 'declared_policy', status: 'reviewed', decisionNote: 'Fixture policy' }, roots);
  const prepared = await prepareEngineeringTask(resolved, { taskKey: 'new-lookup', goal: 'Native lookup',
    analogueQuery: 'native lookup', analogueTargetPaths: [vp + '/Target.cs'] }, roots);
  expect(prepared.relatedTaskHistory).toEqual([expect.objectContaining({ taskKey: 'prior-fix', authority: 'historical_context_only' })]);
  expect(prepared.reviewedConventionContext).toEqual([expect.objectContaining({ freshness: 'declared_policy', convention: expect.objectContaining({ key: 'native-lookup' }) })]);
  expect(prepared.task.conventionKeys).toEqual([]);
});
it('accepts an exact declared helper without approving arbitrary additional helpers', async () => {
  plan.additions = [{ kind: 'helper', symbol: 'Target.CustomCopy', reason: note, existingMechanism: note, failurePath: note }];
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target {\n private static int CustomCopy() { return 2; }\n}');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  expect((await check('after')).status).toBe('review_ready');
});
it('enforces the actual Core patch boundary for a single unfiled LinkQ chat and never patches extra shared files', async () => {
  const registrar = createRegistrar(null, {
    roots, caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, deleteFile: true },
    readOnly: false, agentTools: false, sessionTools: false
  }, 'core');
  const handlers = new Map<string, (args: any) => Promise<ToolResult>>();
  registrar.register = ((name, _config, handler) => { handlers.set(name, handler); }) as typeof registrar.register;
  registerCoreTools(registrar);
  registerEngineeringTool(registrar);
  const run = (chat: string | null, name: string, args: any) => runInCallContext({
    startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: !chat,
    caller: { transportKey: null, requestId: null, conversationId: chat },
    outcome: null, evidence: emptyEvidence()
  } as CallContext, () => handlers.get(name)!(args));
  const owner = 'hddt-port-fixture-' + resolved.lineage.key;
  const edit = (file: string, from: string, to: string) => `*** Update File: ${vp}/${file}\n@@\n-${from}\n+${to}\n`;
  const patch = (body: string) => '*** Begin Patch\n' + body + '*** End Patch';
  const before = 'class Target { }', one = 'class Target { int status; }', two = 'class Target { int status2; }';
  const original = patch(edit('Target.cs', before, one));
  const blocked = await run(owner, 'apply_patch', { patch: original });
  expect(blocked.isError, JSON.stringify(blocked)).toBe(true);
  expect(JSON.stringify(blocked)).toContain('LINKQ_PATCH_CONTRACT_REQUIRED');
  expect(await fs.readFile(path.join(target, 'Target.cs'), 'utf8')).toBe(before);
  const context = await run(owner, 'engineering', { action: 'context', item: JSON.stringify({ projectRoot: vp }) });
  expect(context.structuredContent).toMatchObject({ workspace: vp, explicitTargetPinned: true });
  await save();
  const admitted = await run(owner, 'engineering', { action: 'contract_check', item: JSON.stringify({ taskKey: 'fixture', phase: 'before' }) });
  expect(admitted.structuredContent, JSON.stringify(admitted)).toMatchObject({ status: 'ready_for_implementation', patchAdmission: 'authorized' });
  const extra = patch(edit('Target.cs', before, one) + edit('Caller.cs', 'class Caller { }', 'class Caller { int unauthorized; }'));
  const refused = await run(owner, 'apply_patch', { patch: extra });
  expect(JSON.stringify(refused)).toContain('outside exact approved contract');
  expect(await fs.readFile(path.join(target, 'Target.cs'), 'utf8')).toBe(before);
  expect(await fs.readFile(path.join(target, 'Caller.cs'), 'utf8')).toBe('class Caller { }');
  const foreign = await run(owner + '-other', 'apply_patch', { patch: original });
  expect(JSON.stringify(foreign)).toContain('LINKQ_PATCH_CONTRACT_REQUIRED');
  const external = await run(null, 'engineering', { action: 'contract_check', projectRoot: vp, item: JSON.stringify({ taskKey: 'fixture', phase: 'before' }) });
  expect(external.structuredContent).toMatchObject({ patchAdmission: 'authorized', patchPermit: expect.any(String) });
  expect((await run(owner, 'apply_patch', { patch: original })).isError).not.toBe(true);
  expect(await fs.readFile(path.join(target, 'Target.cs'), 'utf8')).toBe(one + '\n');
  expect((await run(owner, 'apply_patch', { patch: patch(edit('Target.cs', one, two)) })).isError).not.toBe(true);
  expect(await fs.readFile(path.join(target, 'Target.cs'), 'utf8')).toBe(two + '\n');
  const staleExternal = await run(null, 'apply_patch', { patch: patch(edit('Target.cs', two, one)), patchPermit: (external.structuredContent as any).patchPermit });
  expect(JSON.stringify(staleExternal)).toContain('changed outside');
  await fs.writeFile(path.join(target, 'Caller.cs'), 'class Caller { int drift; }');
  const drift = await run(owner, 'apply_patch', { patch: patch(edit('Target.cs', two, one)) });
  expect(JSON.stringify(drift)).toContain('Reference/caller evidence changed');
  expect(await fs.readFile(path.join(target, 'Target.cs'), 'utf8')).toBe(two + '\n');
});
it('rejects stale task revision and unresolved questions', async () => {
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', openQuestions: ['Field length conflict'] });
  await expect(save()).rejects.toThrow('REVISION');
  revision = task.revision;
  await expect(save()).rejects.toThrow('outstanding task questions');
});

it('hands off reviewed legacy edits to an external caller only after local approval', async () => {
  const registrar = createRegistrar(null, {
    roots, caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, deleteFile: true },
    readOnly: false, agentTools: false, sessionTools: false
  }, 'core');
  const handlers = new Map<string, (args: any) => Promise<ToolResult>>();
  registrar.register = ((name, _config, handler) => { handlers.set(name, handler); }) as typeof registrar.register;
  const file = path.join(target, 'Target.cs');
  const one = 'class Target { int one; }\n';
  const two = 'class Target { int two; }\n';
  const three = 'class Target { int three; }\n';
  let allow = false;
  let driftDuringApproval = false;
  const prompts: Parameters<ConfirmPatchHandoff>[0][] = [];
  registerCoreTools(registrar);
  registerEngineeringTool(registrar, async requested => {
    prompts.push(requested);
    if (driftDuringApproval) await fs.writeFile(file, two);
    return allow;
  });
  const run = (name: string, args: any) => runInCallContext({
    startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: true,
    caller: { transportKey: null, requestId: null, conversationId: null },
    outcome: null, evidence: emptyEvidence()
  } as CallContext, () => handlers.get(name)!(args));
  const check = (phase: string, expectedRevision: number) => run('engineering', {
    action: 'contract_check', projectRoot: vp, item: JSON.stringify({ taskKey: 'fixture', phase, expectedRevision })
  });
  const patch = (name: string, from: string, to: string, patchPermit?: unknown) => run('apply_patch', {
    patch: `*** Begin Patch\n*** Update File: ${vp}/${name}\n@@\n-${from.trimEnd()}\n+${to.trimEnd()}\n*** End Patch`,
    patchPermit
  });

  await save();
  const original = (await current()).implementationContract;
  await fs.writeFile(file, one);
  expect(JSON.stringify(await check('handoff', (await current()).revision))).toContain('exact legacy file changes');
  expect(prompts).toHaveLength(0);
  const reported = await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  expect(JSON.stringify(await check('resume', reported.revision))).toContain('active proven local session');
  expect((await check('before', reported.revision)).structuredContent).toMatchObject({ status: 'blocked' });
  expect(JSON.stringify(await check('handoff', reported.revision))).toContain('Local approval for this handoff was declined');
  expect(prompts).toEqual([{
    projectRoot: vp, taskKey: 'fixture', revision: reported.revision, recordedJournal: false,
    files: [{ path: vp + '/Target.cs', action: 'modify', changed: true }]
  }]);

  allow = true;
  driftDuringApproval = true;
  expect(JSON.stringify(await check('handoff', reported.revision))).toContain('source changed while awaiting');
  await fs.writeFile(file, one);
  driftDuringApproval = false;
  const accepted = await check('handoff', reported.revision);
  expect(accepted.structuredContent, JSON.stringify(accepted)).toMatchObject({
    patchAdmission: 'authorized', patchPermit: expect.any(String), revision: reported.revision
  });
  const firstPermit = accepted.structuredContent!.patchPermit;
  expect((await patch('Target.cs', one, two)).isError).toBe(true);
  expect(JSON.stringify(await patch('Caller.cs', 'class Caller { }', 'class Caller { int wrong; }', firstPermit))).toContain('outside exact approved contract');
  expect((await patch('Target.cs', one, two, firstPermit)).isError).not.toBe(true);

  const transferred = await check('handoff', reported.revision);
  expect(transferred.structuredContent).toMatchObject({ patchAdmission: 'authorized', patchPermit: expect.any(String) });
  expect(prompts.at(-1)).toMatchObject({ recordedJournal: true });
  expect((await patch('Target.cs', two, three, firstPermit)).isError).toBe(true);
  expect((await patch('Target.cs', two, three, transferred.structuredContent!.patchPermit)).isError).not.toBe(true);
  expect(await fs.readFile(file, 'utf8')).toBe(three);
  expect((await current()).implementationContract).toEqual(original);
});

it('recovers only the proven rebound local session from its durable patch journal',async()=>{
  initSessionStore(path.join(dir,'data'));
  try{
    const owner=await createSession({title:'Journal fixture',conversationId:'journal-original'});
    const stranger=await createSession({title:'Foreign fixture',conversationId:'journal-stranger'});
    const registrar=createRegistrar(null,{roots,caps:{...DEFAULT_CAPABILITIES,read:true,create:true,edit:true,deleteFile:true},readOnly:false,agentTools:false,sessionTools:false},'core');
    const handlers=new Map<string,(args:any)=>Promise<ToolResult>>();
    registrar.register=((name,_config,handler)=>{handlers.set(name,handler);}) as typeof registrar.register;
    registerCoreTools(registrar);registerEngineeringTool(registrar);
    const run=(sessionId:string,conversationId:string,name:string,args:any)=>runInCallContext({
      startedAt:Date.now(),transportKey:null,agent:null,allowUnattributed:false,
      caller:{transportKey:null,requestId:null,sessionId,conversationId},outcome:null,evidence:emptyEvidence()
    } as CallContext,()=>handlers.get(name)!(args));
    const contract=(sessionId:string,chat:string,phase:string,expectedRevision:number)=>run(sessionId,chat,'engineering',{action:'contract_check',projectRoot:vp,item:JSON.stringify({taskKey:'fixture',phase,expectedRevision})});
    await save();
    const baseline=(await current()).implementationContract!.files[0]!.beforeSha256;
    const rev=(await current()).revision;
    const patch=(from:string,to:string)=>['*** Begin Patch','*** Update File: '+vp+'/Target.cs','@@','-'+from,'+'+to,'*** End Patch'].join('\n');
    expect((await contract(owner.id,'journal-original','before',rev)).structuredContent).toMatchObject({patchAdmission:'authorized',durableRecovery:true});
    const first=await run(owner.id,'journal-original','apply_patch',{patch:patch('class Target { }','class Target { int one; }')});
    expect(first.isError,JSON.stringify(first)).not.toBe(true);
    await flushSessions();
    expect(await rebindSession(owner.id,'journal-original','journal-resumed')).toBe(true);
    // Reload the Engineering store, as on a restart. A new frontend still
    // has no in-memory admission and must explicitly recover its journal.
    resetEngineeringStoreForTests();initEngineeringStore(path.join(dir,'data'));
    const second=patch('class Target { int one; }','class Target { int two; }');
    expect((await run(owner.id,'journal-resumed','apply_patch',{patch:second})).isError).toBe(true);
    const foreignResume=await contract(stranger.id,'journal-stranger','resume',rev);
    expect(foreignResume.isError).toBe(true);
    expect(JSON.stringify(foreignResume)).toContain('No durable patch journal belongs to this exact proven session and task');
    expect((await contract(owner.id,'journal-original','resume',rev)).isError).toBe(true);
    expect((await contract(owner.id,'journal-resumed','resume',rev)).structuredContent).toMatchObject({patchAdmission:'authorized',durableRecovery:true});
    expect((await run(owner.id,'journal-original','apply_patch',{patch:second})).isError).toBe(true);
    expect((await run(owner.id,'journal-resumed','apply_patch',{patch:second})).isError).not.toBe(true);
    expect((await current()).implementationContract!.files[0]!.beforeSha256).toBe(baseline);
    await fs.writeFile(path.join(target,'Caller.cs'),'class Caller { int drift; }');
    expect((await contract(owner.id,'journal-resumed','resume',rev)).structuredContent).toMatchObject({status:'blocked',patchAdmission:'not_authorized'});
    await fs.writeFile(path.join(target,'Caller.cs'),'class Caller { }');
    await fs.writeFile(path.join(target,'Target.cs'),'class Target { int unjournalled; }');
    expect((await contract(owner.id,'journal-resumed','resume',rev)).structuredContent).toMatchObject({status:'blocked',patchAdmission:'not_authorized'});
    // A journal is historical evidence, not an expiring write permit.
    await fs.writeFile(path.join(target,'Target.cs'),'class Target { int two; }\n');
    const reported=await putEngineeringTask(resolved.lineage,{key:'fixture',changedFiles:[vp+'/Target.cs']});
    expect((await contract(owner.id,'journal-resumed','resume',reported.revision)).structuredContent).toMatchObject({patchAdmission:'authorized',durableRecovery:true});
    await mutateEngineeringScope(resolved.lineage,state=>({...state,patchJournals:state.patchJournals!.map(j=>({...j,updatedAt:Date.now()-13*60*60*1000}))}));
    expect((await contract(stranger.id,'journal-stranger','resume',reported.revision)).isError).toBe(true);
    expect((await contract(owner.id,'journal-resumed','resume',reported.revision)).structuredContent).toMatchObject({patchAdmission:'authorized',durableRecovery:true});
    expect((await run(owner.id,'journal-resumed','apply_patch',{patch:patch('class Target { int two; }','class Target { int three; }')})).isError).not.toBe(true);
    expect(await fs.readFile(path.join(target,'Target.cs'),'utf8')).toBe('class Target { int three; }\n');
    expect((await current()).implementationContract!.files[0]!.beforeSha256).toBe(baseline);
  }finally{
    await flushSessions();
    resetSessionStoreForTests();
  }
},60_000);

it('recovers an interrupted verified patch only from exact pre-write or post-write hashes',async()=>{
  initSessionStore(path.join(dir,'data'));
  try{
    const owner=await createSession({title:'Crash fixture',conversationId:'crash-original'});
    const asOwner=<T>(fn:()=>Promise<T>)=>runInCallContext({
      startedAt:Date.now(),transportKey:null,agent:null,allowUnattributed:false,
      caller:{transportKey:null,requestId:null,sessionId:owner.id,conversationId:'crash-original'},outcome:null,evidence:emptyEvidence()
    } as CallContext,fn);
    await save();
    const task=await current();
    const real=path.join(target,'Target.cs');
    const baseline=task.implementationContract!.files[0]!.beforeSha256;
    await asOwner(()=>issueEngineeringPatchGrant(resolved,task));
    const intent=async()=>asOwner(async()=>{
      const admission=await admitEngineeringPatch(roots,[{kind:'update_file',path:real,movePath:null,chunks:[]}],p=>p);
      await admission!.recordIntent(new Map([[real,'class Target { int done; }\n']]));
      admission!.recordFailure();
    });
    await intent();
    resetEngineeringStoreForTests();initEngineeringStore(path.join(dir,'data'));
    expect(await asOwner(()=>resumeEngineeringPatchGrant(resolved,task,roots))).toMatchObject({patchAdmission:'authorized'});
    await intent();
    await fs.writeFile(real,'class Target { int unrelated; }');
    await expect(asOwner(()=>resumeEngineeringPatchGrant(resolved,task,roots))).rejects.toThrow('mixed or unknown bytes');
    await fs.writeFile(real,'class Target { int done; }\n');
    resetEngineeringStoreForTests();initEngineeringStore(path.join(dir,'data'));
    expect(await asOwner(()=>resumeEngineeringPatchGrant(resolved,task,roots))).toMatchObject({patchAdmission:'authorized'});
    expect((await current()).implementationContract!.files[0]!.beforeSha256).toBe(baseline);
  }finally{await flushSessions();resetSessionStoreForTests();}
});

it('reconciles additive DB drift on the existing journal and preserves the original contract and history',async()=>{
  initSessionStore(path.join(dir,'data'));
  try{
    const owner=await createSession({title:'DB fixture',conversationId:'db-original'});
    const asOwner=<T>(fn:()=>Promise<T>)=>runInCallContext({
      startedAt:Date.now(),transportKey:null,agent:null,allowUnattributed:false,
      caller:{transportKey:null,requestId:null,sessionId:owner.id,conversationId:'db-original'},outcome:null,evidence:emptyEvidence()
    } as CallContext,fn);
    plan.database={status:'required',connections:[{connection:'customer',expectedDatabase:database,role:'target',reason:note}],
      objects:[{connection:'customer',schema:'dbo',name:'Table',reason:note}],contract:note};
    tableColumns=[{column_id:1,name:'ID',type_name:'int',is_identity:false,is_computed:false,is_nullable:false,default_definition:null}];
    await save();
    const initial=await current(), original=initial.implementationContract!;
    await asOwner(()=>issueEngineeringPatchGrant(resolved,initial));
    const real=path.join(target,'Target.cs'), changed='class Target { int implemented; }\n';
    await asOwner(async()=>{
      const admission=await admitEngineeringPatch(roots,[{kind:'update_file',path:real,movePath:null,chunks:[]}],p=>p);
      await admission!.recordIntent(new Map([[real,changed]]));
      await fs.writeFile(real,changed);
      await admission!.recordSuccess(new Map([[real,Buffer.from(changed)]]));
    });
    await putEngineeringTask(resolved.lineage,{key:'fixture',changedFiles:[vp+'/Target.cs']});
    const task=await current();
    tableColumns.push({column_id:2,name:'Extra',type_name:'varchar',is_identity:false,is_computed:false,is_nullable:false,default_definition:"('')"});
    const drift=(await check('after')).databaseDrift![0]!;
    expect(drift).toMatchObject({compatibility:'additive_columns',addedColumns:['Extra']});
    const {compatibility,addedColumns,...binding}=drift;
    const review={...binding,reviewNote:'Reviewed explicit field lists and consumers.'};
    expect(await asOwner(()=>resumeEngineeringPatchGrant(resolved,task,roots,[{...review,observedSha256:'0'.repeat(64)}],query))).toMatchObject({status:'blocked'});
    const resumed=await asOwner(()=>resumeEngineeringPatchGrant(resolved,task,roots,[review],query));
    expect(resumed).toMatchObject({patchAdmission:'authorized',revision:task.revision+1});
    const now=await current();
    expect(now.implementationContract!.files).toEqual(original.files);
    expect(now.implementationContract!.databaseObjects).toEqual(original.databaseObjects);
    expect(now.implementationContract!.databaseReconciliations).toEqual([expect.objectContaining(review)]);
    await asOwner(async () => {
      const admission = await admitEngineeringPatch(roots,[{kind:'update_file',path:real,movePath:null,chunks:[]}],p=>p);
      expect(admission).toBeTruthy();
    });
    const { databaseReconciliations, ...prior } = now.implementationContract!;
    const legacyHash = createHash('sha256').update(JSON.stringify({...prior,databaseReconciliations})).digest('hex');
    await mutateEngineeringScope(resolved.lineage,s=>({...s,patchJournals:s.patchJournals!.map(j=>({...j,contractHash:legacyHash}))}));
    resetEngineeringStoreForTests();
    initEngineeringStore(path.join(dir,'data'));
    expect(await asOwner(()=>resumeEngineeringPatchGrant(resolved,now,roots,undefined,query)))
      .toMatchObject({patchAdmission:'authorized',revision:now.revision});
    expect((await check('after')).status).toBe('review_ready');
    tableColumns[0]={...tableColumns[0]!,type_name:'bigint'};
    expect((await check('before')).databaseDrift![0]!.compatibility).toBe('review_required');
  }finally{await flushSessions();resetSessionStoreForTests();}
});

it('requires the exact previous procedure definition and unchanged interface for DB reconciliation',async()=>{
  plan.database={status:'required',connections:[{connection:'customer',expectedDatabase:database,role:'target',reason:note}],
    objects:[{connection:'customer',schema:'dbo',name:'sp_Test',reason:note}],contract:note};
  definition='CREATE PROC dbo.sp_Test @Code varchar(20)\nAS\nSELECT 1';
  const old=definition;
  await save();
  const task=await current();
  const expected=new Map(task.implementationContract!.files.map(f=>[f.realIdentity,f.beforeSha256]));
  definition='ALTER PROC dbo.sp_Test @Code varchar(20)\nAS\nSELECT 2';
  const reviewFor=async(previousDefinition:string)=>{
    const {compatibility,addedColumns,...binding}=(await check('before')).databaseDrift![0]!;
    return {...binding,reviewNote:'Reviewed caller and procedure behavior.',previousDefinition};
  };
  const bad=await reviewFor(old+' ');
  expect(await checkImplementationContract(resolved,task,roots,'before',query,expected,[bad])).toMatchObject({status:'blocked'});
  const good=await reviewFor(old);
  expect(await checkImplementationContract(resolved,task,roots,'before',query,expected,[good])).toMatchObject({
    status:'ready_for_implementation',databaseReconciliations:[expect.objectContaining({compatibility:'reviewed_module'})]});
  const {previousDefinition,...storedReview}=good;
  expect(task.implementationContract!.databaseObjects[0]!.definition).toBe(old);
  expect(await checkImplementationContract(resolved,task,roots,'before',query,expected,[storedReview])).toMatchObject({
    status:'ready_for_implementation',databaseReconciliations:[expect.objectContaining({previousDefinition:old,observedDefinition:definition})]});
  definition='ALTER PROC dbo.sp_Test @Code varchar(30)\nAS\nSELECT 2';
  expect(await checkImplementationContract(resolved,task,roots,'before',query,expected,[await reviewFor(old)])).toMatchObject({status:'blocked'});
});
it('P5 rejects an existing production C# file disguised as a SQL-only configuration change', async () => {
  sqlPlan();
  plan.mode = 'sql_only';
  plan.owningProject = null;
  plan.form = { kind: 'none', reason: 'SQL only' };
  plan.layerDecisions.csharp = na;
  plan.files[0]!.layer = 'configuration';
  await expect(save()).rejects.toThrow('C#');
});
it('rejects duplicate-content analogues without a justified exception', async () => {
  await fs.copyFile(path.join(target, 'A.cs'), path.join(target, 'B.cs'));
  await expect(save()).rejects.toThrow('three independent');
});
it('does not count target, caller, generated files or paired view/editor as independent implementations', async () => {
  await fs.writeFile(path.join(target, 'frmA.cs'), 'class frmA {}');
  await fs.writeFile(path.join(target, 'frmA_Edit.cs'), 'class frmA_Edit {}');
  await fs.writeFile(path.join(target, 'frmA.Designer.cs'), 'partial class frmA {}');
  const analogue = (name: string) => ({ path: vp + '/' + name, role: 'analogue' as const, note, classification: 'convention' as const });
  plan.sourceEvidence.push(analogue('Target.cs'));
  await expect(save()).rejects.toThrow('supporting evidence');
  plan.sourceEvidence.pop();
  plan.sourceEvidence.push(analogue('frmA.Designer.cs'));
  await expect(save()).rejects.toThrow('supporting evidence');
  plan.sourceEvidence = plan.sourceEvidence.filter(s => s.role !== 'analogue');
  plan.sourceEvidence.push(analogue('frmA.cs'), analogue('frmA_Edit.cs'), analogue('B.cs'));
  await expect(save()).rejects.toThrow('three independent');
});
it('prepares distinct scoped analogues excluding the target and designer, including legacy UTF-16 source', async () => {
  await fs.writeFile(path.join(target, 'frmA.cs'), 'class frmA {}');
  await fs.writeFile(path.join(target, 'frmA_Edit.cs'), 'class frmA_Edit {}');
  await fs.writeFile(path.join(target, 'frmA.Designer.cs'), 'partial class frmA {}');
  await fs.writeFile(path.join(target, 'Legacy.cs'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('class Legacy { /* Công đoạn */ }', 'utf16le')]));
  await fs.mkdir(path.join(target, 'packages'));
  await fs.writeFile(path.join(target, 'packages', 'Dependency.cs'), 'class Dependency {}');
  const result = await prepareEngineeringTask(resolved, {
    taskKey: 'scoped', goal: 'Extend A', analogueQuery: 'class',
    analogueTargetPaths: [vp + '/Target.cs', vp + '/frmA.cs'], analogueScope: vp
  }, roots);
  const paths = result.analogues.candidates.map(c => String(c.locator.path));
  expect(paths.some(p => /Target\.cs|frmA|Dependency\.cs/.test(p))).toBe(false);
  expect(paths).toContain(vp + '/Legacy.cs');
  const found = await searchKnowledge({ scope: result.knowledgeScope, query: 'Công đoạn', limit: 5 });
  expect(found.hits.some(h => h.locator.path === vp + '/Legacy.cs')).toBe(true);
});
it('rejects out-of-target file and missing Designer/resource plan', async () => {
  plan.files.push({ path: '/project/Outside.cs', action: 'create', layer: 'form', reason: note });
  await expect(save()).rejects.toThrow('outside writable target');
  plan.files.pop();
  plan.form = { kind: 'new', family: 'frmListEdit', lifecycle: note, code: vp + '/New.cs', designer: vp + '/New.Designer.cs', resource: vp + '/New.resx', wiring: note };
  await expect(save()).rejects.toThrow('matching planned');
});
it('blocks an incomplete new form after code even if every actual change was reported', async () => {
  plan.form = { kind: 'new', family: 'frmListEdit', lifecycle: note, code: vp + '/New.cs', designer: vp + '/New.Designer.cs', resource: vp + '/New.resx', wiring: note };
  plan.files = ['New.cs', 'New.Designer.cs', 'New.resx'].map(name => ({ path: vp + '/' + name, action: 'create', layer: 'form', reason: note }));
  await expect(save()).rejects.toThrow('LINKQ_NATIVE_FORM_TEMPLATE');
  await bindFormTemplate();
  await save();
  await fs.writeFile(path.join(target, 'New.cs'), 'class New {}');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['New.cs'] });
  expect((await check('after')).blockers.join(' ')).toContain('New.Designer.cs');
  expect((await check('after')).status).toBe('blocked');
});

async function bindFormTemplate() {
  await fs.writeFile(path.join(target, 'A.cs'), 'partial class A : LinkQ.Lists.frmView {}');
  await fs.writeFile(path.join(target, 'A.Designer.cs'), 'partial class A { private void InitializeComponent() {} }');
  await fs.writeFile(path.join(target, 'A.resx'), '<root/>');
  plan.nativeFormTemplates = [{ designer: vp + '/New.Designer.cs', codeTemplate: vp + '/A.cs',
    designerTemplate: vp + '/A.Designer.cs', resourceTemplate: vp + '/A.resx', reuse: note }];
}

const goodFormDesigner = `partial class New {
  private void InitializeComponent() {
    this.dgv = new LinkQ.Systems.Controls.dgvControl();
    ((System.ComponentModel.ISupportInitialize)(this.dgv)).BeginInit();
    this.dgv.TabIndex = 0;
    this.Controls.Add(this.dgv);
    ((System.ComponentModel.ISupportInitialize)(this.dgv)).EndInit();
  }
}`;

it('blocks missing native Designer structure and wrong form base, then accepts a corrected source shape', async () => {
  plan.form = { kind: 'new', family: 'frmView', lifecycle: note, code: vp + '/New.cs', designer: vp + '/New.Designer.cs', resource: vp + '/New.resx', wiring: note };
  plan.files = ['New.cs', 'New.Designer.cs', 'New.resx'].map(name => ({ path: vp + '/' + name, action: 'create', layer: 'form', reason: note }));
  await bindFormTemplate();
  await save();
  await fs.writeFile(path.join(target, 'New.cs'), 'partial class New : Form {}');
  await fs.writeFile(path.join(target, 'New.Designer.cs'), 'partial class New { private void InitializeComponent() { this.dgv = new LinkQ.Systems.Controls.dgvControl(); this.Controls.Add(this.dgv); } }');
  await fs.writeFile(path.join(target, 'New.resx'), '<root/>');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['New.cs', 'New.Designer.cs', 'New.resx'] });
  const blocked = await check('after');
  expect(blocked.blockers.join(' ')).toContain('missing ISupportInitialize.BeginInit');
  expect(blocked.blockers.join(' ')).toContain('expected native base LinkQ.Lists.frmView');
  await fs.writeFile(path.join(target, 'New.cs'), 'partial class New : LinkQ.Lists.frmView {}');
  await fs.writeFile(path.join(target, 'New.Designer.cs'), goodFormDesigner);
  expect((await check('after')).status).toBe('review_ready');
  await fs.writeFile(path.join(target, 'A.resx'), '<root><!-- changed template --></root>');
  expect((await check('after')).blockers.join(' ')).toContain('Contract source stale');
});

it('does not force unrelated legacy Designer cleanup but blocks newly introduced omissions', async () => {
  const old = 'partial class Legacy { private void InitializeComponent() { this.dgv = new LinkQ.Systems.Controls.dgvControl(); } }';
  await fs.writeFile(path.join(target, 'Legacy.Designer.cs'), old);
  plan.sourceEvidence.push({ path: vp + '/Legacy.Designer.cs', role: 'target', note });
  plan.files = [{ path: vp + '/Legacy.Designer.cs', action: 'modify', layer: 'form', reason: note }];
  await save();
  await fs.writeFile(path.join(target, 'Legacy.Designer.cs'), old.replace('} }', 'this.dgv.Width = 100; } }'));
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Legacy.Designer.cs'] });
  expect((await check('after')).status).toBe('review_ready');
  await fs.writeFile(path.join(target, 'Legacy.Designer.cs'), old.replace('} }', 'this.other = new LinkQ.Systems.Controls.dgvControl(); } }'));
  expect((await check('after')).blockers.join(' ')).toContain('other: missing');
});
it('rejects replacing the pre-code snapshot after edits and detects stale review/source', async () => {
  revision = (await save()).task.revision;
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int modified; }');
  await expect(save()).rejects.toThrow('Cannot replace');
  await fs.writeFile(path.join(target, 'Caller.cs'), 'class Caller { int modified; }');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', decisions: ['New decision'] });
  const result = await check('after');
  expect(result.blockers.join(' ')).toContain('contract is stale');
  expect(result.blockers.join(' ')).toContain('Caller.cs');
});
it('rejects SQL without a verified DB, wrong database, truncated catalog, and missing script pair', async () => {
  sqlPlan();
  plan.sqlDelivery = { kind: 'none', reason: note };
  await expect(save()).rejects.toThrow('BACKUP and NEW');
  sqlPlanReset();
  database = 'OTHER';
  await expect(save()).rejects.toThrow('Database identity mismatch');
  database = 'L60CUSTOMER';
  queryTruncated = true;
  await expect(save()).rejects.toThrow('complete row');
});
function sqlPlanReset() {
  plan.sqlDelivery = { kind: 'scripts', backup: vp + '/BACKUP.sql', newScript: vp + '/NEW.sql', rollback: note, verification: note };
}
it('captures SQL definition/SET flags and fails on drift without running a write', async () => {
  sqlPlan();
  expect((await save()).task.implementationContract?.databaseObjects).toHaveLength(1);
  expect((await check('before')).status).toBe('ready_for_implementation');
  definition = 'ALTER PROC dbo.sp_Test AS SELECT 2';
  expect((await check('before')).blockers.join(' ')).toContain('Contract SQL object stale');
  server = 'OTHER';
  expect((await check('before')).blockers.join(' ')).toContain('server identity changed');
});

it('blocks invented persistent named constraints and accepts the unnamed Nam Hung-style declarations', async () => {
  sqlPlan();
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int changed; }');
  await fs.writeFile(path.join(target, 'BACKUP.sql'), 'SELECT 1;');
  const next = path.join(target, 'NEW.sql');
  await fs.writeFile(next, "CREATE TABLE L14DMCONGDOAN (Ma_CongDoan varchar(20) NOT NULL, CONSTRAINT PK_L14DMCONGDOAN PRIMARY KEY CLUSTERED (Ma_CongDoan));\nALTER TABLE dbo.L81DMMAY ADD Ma_Cong_Doan varchar(20) NOT NULL CONSTRAINT DF_L81DMMAY_Ma_Cong_Doan DEFAULT('');");
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs', 'BACKUP.sql', 'NEW.sql'] });
  const invalid = await check('after');
  expect(invalid.status).toBe('blocked');
  expect(invalid.blockers.filter(b => b.includes('LINKQ_SQL_NATIVE_STYLE'))).toHaveLength(2);
  await fs.writeFile(next, "CREATE TABLE L14DMCONGDOAN (Ma_CongDoan varchar(20) NOT NULL PRIMARY KEY);\nALTER TABLE dbo.L81DMMAY ADD Ma_Cong_Doan varchar(20) NOT NULL DEFAULT('');");
  expect((await check('after')).status).toBe('review_ready');
});

it('preserves pre-existing names in modified SQL and accepts only exact names from bound native source', async () => {
  sqlPlan();
  const old = 'CREATE TABLE dbo.Legacy (Id int CONSTRAINT PK_Legacy PRIMARY KEY);';
  const native = 'CREATE TABLE dbo.Native (Id int CONSTRAINT PK_Native PRIMARY KEY);';
  await fs.writeFile(path.join(target, 'Existing.sql'), old);
  await fs.writeFile(path.join(target, 'Native.sql'), native);
  plan.sourceEvidence.push({ path: vp + '/Existing.sql', role: 'target', note },
    { path: vp + '/Native.sql', role: 'analogue', note, classification: 'convention' });
  plan.files.push({ path: vp + '/Existing.sql', action: 'modify', layer: 'sql', reason: note });
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int changed; }');
  await fs.writeFile(path.join(target, 'BACKUP.sql'), 'SELECT 1;');
  await fs.writeFile(path.join(target, 'NEW.sql'), native);
  await fs.writeFile(path.join(target, 'Existing.sql'), old + '\nSELECT 1;');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs', 'BACKUP.sql', 'NEW.sql', 'Existing.sql'] });
  expect((await check('after')).status).toBe('review_ready');
  await fs.writeFile(path.join(target, 'Existing.sql'), old + '\nALTER TABLE dbo.Legacy ADD Qty int CONSTRAINT DF_Invented DEFAULT(0);');
  expect((await check('after')).blockers.join(' ')).toContain('DF_Invented');
  await fs.writeFile(path.join(target, 'Existing.sql'), old + '\nSELECT 1;');
  await fs.writeFile(path.join(target, 'NEW.sql'), native.replace('dbo.Native', 'dbo.Unrelated'));
  expect((await check('after')).blockers.join(' ')).toContain('PK_Native');
});

it('binds actual pre-code evidence and distinguishes intended target edits from stale unplanned evidence in the gate', async () => {
  const scope = engineeringKnowledgeScope(resolved.lineage);
  await indexKnowledge({ scope, sources: [{ kind: 'source', path: vp }] }, roots);
  const find = async (name: string) => {
    const hit = (await searchKnowledge({ scope, query: name, limit: 10 })).hits.find(h => h.locator.path === vp + '/' + name + '.cs')!;
    return { evidenceId: hit.evidenceId, contentHash: hit.contentHash, relation: 'supports' as const, origin: 'current_project' as const, referenceRootIdentity: null };
  };
  const oldTarget = await find('Target'), caller = await find('Caller');
  const task = await putEngineeringTask(resolved.lineage, {
    key: 'fixture', requirements: ['Preserve caller behavior'],
    requirementComparisons: [{ requirement: 'Preserve caller behavior', status: 'partial',
      currentEvidence: [oldTarget, caller], referenceEvidence: [], findingKeys: [],
      proposedDisposition: 'adapt', note }],
    solutionReviewStatus: 'reviewed', solutionReviewSummary: note,
    deliberationStatus: 'not_required'
  }, { solutionReviewRequired: true });
  revision = task.revision;
  const saved = await save();
  expect(saved.task.implementationContract?.preCodeEvidence).toHaveLength(1);
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int value; }');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  let gate = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace);
  expect(gate.blockers.join(' ')).not.toContain('current evidence is stale');
  expect(gate.assurance.solutionReviewVerified).toBe(true);
  await fs.writeFile(path.join(target, 'Caller.cs'), 'class Caller { int changed; }');
  gate = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace);
  expect(gate.status).toBe('blocked');
  expect(gate.blockers.join(' ')).toContain('Caller.cs');
  expect(gate.assurance.machineVerified).toBe(false);
});

it('prepares a mapped task with a discoverable strict contract schema and blocks direct-task bypass', async () => {
  const direct = await putEngineeringTask(resolved.lineage, { key: 'direct', goal: 'Direct task' });
  expect((await checkImplementationContract(resolved, direct, roots, 'before', query)).status).toBe('blocked');
  const prepared = await prepareEngineeringTask(resolved, { taskKey: 'prepared', goal: 'Extend Target', analogueQuery: 'class' }, roots);
  expect(prepared.task.implementationContractRequired).toBe(true);
  expect(prepared.implementationContractPolicy.requestSchema).toMatchObject({
    type: 'object', required: expect.arrayContaining(['taskKey', 'expectedRevision', 'plan'])
  });
  expect(prepared.solutionReviewPolicy).toMatchObject({
    action: 'task_put',
    requestSchema: {
      required: ['key', 'expectedRevision'],
      properties: { deliberationStatus: expect.any(Object), requirementComparisons: expect.any(Object), solutionOptions: expect.any(Object) }
    }
  });
  expect(engineeringTaskReviewInputSchema.safeParse({
    key: prepared.task.key, expectedRevision: prepared.task.revision, deliberationStatus: 'not_required',
    deliberationSummary: 'One supported path.', deliberationQuestion: '', deliberationTriggers: [], solutionOptions: [], selectedOptionKey: null
  }).success).toBe(true);
  expect(engineeringTaskReviewInputSchema.safeParse({
    key: prepared.task.key, expectedRevision: prepared.task.revision, deliberationStatus: 'invented'
  }).success).toBe(false);
  expect((await checkImplementationContract(resolved, prepared.task, roots, 'before', query)).status).toBe('blocked');
  const compact = compactEngineeringPreparation(prepared);
  expect(compact.task).toEqual(prepared.task);
  expect(compact.executionCapsule).toEqual(prepared.executionCapsule);
  expect(compact.solutionReviewPolicy).toEqual(prepared.solutionReviewPolicy);
  expect(compact).toMatchObject({
    implementationContractPolicy: { required: true, schemaRequest: { action: 'schema_get', item: '{"phase":"contract"}' } },
    qualityChecklistPolicy: { required: true, schemaRequest: { action: 'schema_get', item: '{"phase":"checklist"}' } }
  });
  const restored = structuredClone(compact) as any;
  delete restored.implementationContractPolicy.schemaRequest;
  delete restored.qualityChecklistPolicy.schemaRequest;
  restored.implementationContractPolicy.requestSchema = engineeringPhaseSchema({ phase: 'contract' }).requestSchema;
  restored.qualityChecklistPolicy.requestSchema = engineeringPhaseSchema({ phase: 'checklist' }).requestSchema;
  expect(restored).toEqual(prepared);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(prepared).length);
  expect(() => engineeringPhaseSchema({ phase: 'invented' })).toThrow();
  console.log('prepare payload bytes', JSON.stringify({ full: Buffer.byteLength(JSON.stringify(prepared)), compact: Buffer.byteLength(JSON.stringify(compact)) }));
});

it('selects SQL analogues before ranking instead of unrelated WinForms code for SQL-only review', async () => {
  await fs.writeFile(path.join(target, 'frmCanXe.cs'), 'class frmCanXe { /* catalog phase */ }');
  for (const name of ['Machine', 'Stage', 'Shift']) {
    await fs.writeFile(path.join(target, name + '.sql'), 'CREATE TABLE ' + name + ' (Id int PRIMARY KEY); -- catalog phase');
  }
  const prepared = await prepareEngineeringTask(resolved, {
    taskKey: 'sql-analogues', goal: 'Add a catalog phase', analogueQuery: 'catalog phase', analogueKind: 'sql'
  }, roots);
  const paths = prepared.analogues.candidates.map(c => String(c.locator.path));
  expect(paths).toHaveLength(3);
  expect(paths.every(p => p.endsWith('.sql'))).toBe(true);
});

it('reads only authorized donor sources, refuses donor writes and detects donor drift', async () => {
  const donor = path.join(dir, 'Donor');
  await fs.mkdir(donor);
  await fs.writeFile(path.join(donor, 'Donor.cs'), 'class Donor {}');
  const donorPath = '/project/Donor/Donor.cs';
  plan.sourceEvidence.push({ path: donorPath, role: 'analogue', note, classification: 'convention' });
  await expect(save()).rejects.toThrow('outside current project or explicit reference');
  const refs = await resolveEngineeringAuthorizedReferences(resolved, [{ path: '/project/Donor', role: 'implementation_reference', reason: note, scope: ['Target'] }], roots);
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', deliberationStatus: 'not_required' }, { authorizedReferences: refs });
  revision = task.revision;
  plan.mode = 'reference_port';
  plan.additions.push({ kind: 'helper', symbol: 'CanAccessHddtAction', reason: 'Possible null', existingMechanism: 'Common.CheckPermission', failurePath: 'Hypothetical null' });
  await expect(save()).rejects.toThrow('Reference-port addition requires a reviewed, in-scope evidence-backed finding');
  plan.additions.pop();
  plan.files.push({ path: donorPath, action: 'modify', layer: 'form', reason: note });
  await expect(save()).rejects.toThrow('outside writable target');
  plan.files.pop();
  await save();
  await fs.writeFile(path.join(donor, 'Donor.cs'), 'class Donor { int drift; }');
  expect((await check('before')).blockers.join(' ')).toContain('Donor.cs');
});

it('requires all and only task-bound visible workbook sheets and rejects workbook drift', async () => {
  const workbookPath = '/project/req.xlsx';
  const bytes = zipSync({
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Main" sheetId="1" r:id="one"/><sheet name="Related" sheetId="2" r:id="two"/><sheet name="Hidden" state="hidden" sheetId="3" r:id="three"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="one" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="two" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="three" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Công thức khách hàng sẽ cung cấp sau</t></is></c></row></sheetData></worksheet>'),
    'xl/worksheets/sheet2.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'),
    'xl/worksheets/sheet3.xml': strToU8('MUST_NOT_READ_HIDDEN')
  });
  await fs.writeFile(path.join(dir, 'req.xlsx'), bytes);
  const sourceHash = knowledgeSha256(bytes);
  const requirement = 'Extend target per Main.';
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', deliberationStatus: 'not_required',
    requirements: [requirement], requirementComparisons: [{ requirement, status: 'partial', currentEvidence: [],
      referenceEvidence: [], findingKeys: [], proposedDisposition: 'adapt', note }] }, { workbookBindings: [
    { virtualPath: workbookPath, sourceHash, visibleSheets: ['Main', 'Related'], excludedCount: 1, provenance: 'explicit_task_input' }
  ] });
  revision = task.revision;
  plan.workbookReview = [{ path: workbookPath, sourceHash, reviewedSheets: ['Main', 'Hidden'], visualReview: note, relatedSheets: note, findings: note }];
  await expect(save()).rejects.toThrow('missing requirement mapping');
  plan.workbookReview[0]!.requirementTrace = [{ requirement, sheet: 'Hidden', locator: 'A1', disposition: 'adapt',
    sourcePaths: [vp + '/Target.cs'], databaseObjects: [], acceptance: 'Load and save the updated target.' }];
  await expect(save()).rejects.toThrow('non-visible sheet');
  plan.workbookReview[0]!.requirementTrace[0]!.sheet = 'Main';
  await expect(save()).rejects.toThrow('all and only visible');
  plan.workbookReview[0]!.reviewedSheets = ['Main', 'Related'];
  await expect(save()).rejects.toThrow('LINKQ_TLGP_AUDIT');
  const finding = auditWorkbook(Buffer.from(bytes), ['Main']).findings[0]!;
  expect(finding.kind).toBe('missing_formula');
  plan.workbookReview[0]!.auditDecisions = [{ findingId: finding.id, disposition: 'deferred', reason: 'Unresolved formula', evidence: [
    { kind: 'workbook', sheet: 'Main', cell: 'A1' }
  ] }];
  await expect(save()).rejects.toThrow('deferred finding overlaps');
  plan.workbookReview[0]!.auditDecisions[0] = { findingId: finding.id, disposition: 'resolved', reason: 'Existing source is independent fixture evidence', evidence: [
    { kind: 'source', path: vp + '/Target.cs', locator: 'Target declaration' }
  ] };
  await save();
  expect((await check('before')).status).toBe('ready_for_implementation');
  const followup = await putEngineeringTask(resolved.lineage, { key: 'followup', goal: 'Refactor same target', deliberationStatus: 'not_required',
    deliberationSummary: 'Use the same native fixture convention.' }, { prepared: true, implementationContractRequired: true });
  await expect(putImplementationContract(resolved, { taskKey: followup.key, expectedRevision: followup.revision,
    plan: { ...plan, workbookReview: [] } }, roots, query)).rejects.toThrow('LINKQ_TLGP_BINDING');
  const prepared = await prepareEngineeringTask(resolved, { taskKey: 'followup-prepare', goal: 'Refactor exact workbook target',
    analogueTargetPaths: [vp + '/Target.cs'] }, roots);
  expect(prepared.inheritedWorkbookPaths).toEqual([workbookPath]);
  expect((await getEngineeringTasks(resolved.lineage, ['followup-prepare']))[0]!.workbookBindings[0]?.sourceHash).toBe(sourceHash);
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int workbookReview; }');
  revision = (await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] })).revision;
  await expect(putLinkqChecklist(resolved, { taskKey: 'fixture', expectedRevision: revision, assessments: [
    { id: 'Q06', status: 'reviewed', note, evidence: [{ kind: 'workbook', path: workbookPath, sheet: 'Hidden', locator: 'A1' }] }
  ] }, roots, query)).rejects.toThrow('visible sheet not bound');
  await putLinkqChecklist(resolved, { taskKey: 'fixture', expectedRevision: revision, assessments: [
    { id: 'Q06', status: 'reviewed', note, evidence: [{ kind: 'workbook', path: workbookPath, sheet: 'Main', locator: 'A1' }] }
  ] }, roots, query);
  await fs.appendFile(path.join(dir, 'req.xlsx'), 'changed');
  expect((await check('after')).blockers.join(' ')).toContain('Task workbook stale');
  const gate = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace);
  expect(gate.linkqChecklist?.reviewCurrent).toBe(false);
  expect(gate.status).toBe('blocked');
});

async function implementForChecklist() {
  plan.files.push({ path: vp + '/Behavior.Tests.csproj', action: 'create', layer: 'test', reason: 'Fixture-only task-bound test project.' });
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int reviewed; }');
  await fs.writeFile(path.join(target, 'Behavior.Tests.csproj'), '<Project/>');
  const task = await putEngineeringTask(resolved.lineage, {
    key: 'fixture', changedFiles: ['Target.cs', 'Behavior.Tests.csproj'],
    validations: [{ name: 'build', purpose: 'build', status: 'pending', detail: 'Build fixture' },
      { name: 'test', purpose: 'test', status: 'pending', detail: 'Run fixture behavior check' }]
  });
  revision = task.revision;
  return task;
}
const runFixture = async (kind: 'build' | 'test', project: string) => runEngineeringValidation(resolved, {
  kind: 'command', taskKey: 'fixture', name: kind, command: 'dotnet', args: [kind, project]
}, roots, {
  commandPolicy: { enabled: false, mode: 'allow', rules: [] },
  commandRunner: async () => ({ exitCode: 0, stdout: 'Fixture success (simulated runner)', stderr: '', truncated: false, timedOut: false, durationMs: 1 })
});
const checklist = async (assessments: LinkqChecklistAssessment[]) =>
  putLinkqChecklist(resolved, { taskKey: 'fixture', expectedRevision: revision, assessments }, roots, query);
const sourceAnchor = (name: string) => ({ kind: 'source' as const, path: vp + '/' + name, locator: 'Fixture source at class declaration' });
const fileAnchor = { kind: 'file' as const, path: vp + '/Target.cs', locator: 'Observed class member delta' };
const checkNote = { level: 'runtime' as const, scenario: 'Fixture scenario', expected: 'Fixture expected value', observed: 'Fixture actual value (simulated)', result: 'passed' as const };
function reviewRow(id: LinkqChecklistAssessment['id'], evidence: LinkqChecklistAssessment['evidence'], checks?: LinkqChecklistAssessment['checks']): LinkqChecklistAssessment {
  return { id, status: 'reviewed', note: 'Fixture-only review of the indicated evidence.', evidence, ...(checks ? { checks } : {}) };
}
const gateFor = () => engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace);

it('routes resume from the original contract and actual unreported delta without replacing it', async () => {
  const nav = () => taskNext(resolved, roots, 'fixture');
  expect((await nav()).next.action).toBe('contract_put');
  await save();
  const baseline = (await current()).implementationContract!.files[0]!.beforeSha256;
  expect((await nav()).next.action).toBe('contract_check');
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int changed; }');
  expect(await nav()).toMatchObject({ next: { action: 'task_put' }, unreported: [vp + '/Target.cs'] });
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs'] });
  expect((await nav()).next.action).toBe('task_put');
  expect((await current()).implementationContract!.files[0]!.beforeSha256).toBe(baseline);
  await fs.writeFile(path.join(target,'Caller.cs'),'class Caller { int drift; }');
  expect((await nav()).next.action).toBe('resolve_post_code_blockers');
  await fs.writeFile(path.join(target,'Caller.cs'),'class Caller { }');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs', 'Caller.cs'] });
  expect((await nav()).next.action).toBe('reconcile_scope');
});

it('resumes with candidate receipts, reruns only missing checks, and detects file drift without new index', async () => {
  await implementForChecklist();
  const nav = () => taskNext(resolved, roots, 'fixture');
  expect(await nav()).toMatchObject({ next: { action: 'validation_run' }, validations: [{name:'build',status:'missing'},{name:'test',status:'missing'}] });
  await runFixture('build', 'LinkQ.Modules.Test.csproj');
  const afterBuild = await nav();
  expect(afterBuild).toMatchObject({ next: { action:'validation_run',item:{names:['test']} }, validations:[{name:'build',status:'candidate_pass'},{name:'test',status:'missing'}] });
  await runFixture('test', 'Behavior.Tests.csproj');
  const start = performance.now();
  const afterTest = await nav();
  expect(afterTest).toMatchObject({ next:{action:'checklist_put'}, validations:[{status:'candidate_pass'},{status:'candidate_pass'}] });
  console.log('TASK_NEXT_FIXTURE', JSON.stringify({elapsedMs: performance.now()-start, bytes: Buffer.byteLength(JSON.stringify(afterTest)), steps: afterTest.next}));
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int drifted; }');
  expect(await nav()).toMatchObject({ next:{action:'validation_run'}, validations:[{status:'stale'},{status:'stale'}] });
  const gate = await gateFor();
  expect(nextFromGate(gate).next).toBe('resolve_exact_gate_blockers');
});

it('P4 requires exact code and Designer templates and rejects constructor-only review for new forms', async () => {
  plan.form = { kind: 'new', family: 'frmView', lifecycle: note, code: vp + '/New.cs', designer: vp + '/New.Designer.cs', resource: vp + '/New.resx', wiring: note };
  plan.files = ['New.cs', 'New.Designer.cs', 'New.resx'].map(name => ({ path: vp + '/' + name, action: 'create', layer: 'form', reason: note }));
  plan.files.push({ path: vp + '/Behavior.Tests.csproj', action: 'create', layer: 'test', reason: note });
  await bindFormTemplate();
  await save();
  await fs.writeFile(path.join(target, 'New.cs'), 'partial class New : LinkQ.Lists.frmView {}');
  await fs.writeFile(path.join(target, 'New.Designer.cs'), goodFormDesigner);
  await fs.writeFile(path.join(target, 'New.resx'), '<root/>');
  await fs.writeFile(path.join(target, 'Behavior.Tests.csproj'), '<Project/>');
  revision = (await putEngineeringTask(resolved.lineage, { key: 'fixture',
    changedFiles: ['New.cs', 'New.Designer.cs', 'New.resx', 'Behavior.Tests.csproj'],
    validations: [{ name: 'test', purpose: 'test', status: 'pending', detail: 'Fixture review' }] })).revision;
  const file = (name: string) => ({ ...fileAnchor, path: vp + '/' + name });
  const convention = { ...checkNote, level: 'static' as const, scope: 'code_convention' as const };
  await expect(checklist([reviewRow('Q21', [file('New.cs'), sourceAnchor('B.cs')], [convention])])).rejects.toThrow('exact bound native code template');
  await expect(checklist([reviewRow('Q21', [file('New.cs'), sourceAnchor('A.cs')])])).rejects.toThrow('code_convention');
  await expect(checklist([reviewRow('Q21', [file('New.cs'), sourceAnchor('A.cs')], [convention])])).rejects.toThrow('LINKQ_SEMANTIC_REVIEW_REQUIRED');
  if(localRoslyn){
    await fs.writeFile(path.join(target,'NativeBase.cs'),'namespace LinkQ.Lists { public class frmView {} }');
    const semantic=await semanticCapture('after',[vp+'/New.cs',vp+'/NativeBase.cs'],[vp+'/New.cs']);
    await putLinkqChecklist(resolved,{taskKey:'fixture',expectedRevision:revision,assessments:[reviewRow('Q21',[file('New.cs'),sourceAnchor('A.cs')],[convention])],semanticReviews:[semanticBinding(semantic)]},roots,query);
  }
  const receipt = await runFixture('test', 'Behavior.Tests.csproj');
  const evidence = [file('New.Designer.cs'), sourceAnchor('A.Designer.cs'), { kind: 'verification' as const, id: receipt.id, locator: 'Simulated test receipt, fixture only' }];
  await expect(checklist([reviewRow('Q22', evidence, [checkNote])])).rejects.toThrow('designer_roundtrip');
  await checklist([reviewRow('Q22', evidence, [{ ...checkNote, scope: 'designer_roundtrip' }])]);
});

it('P4 publishes exactly 30 unique criteria covering all 20 P0 rules and derives N/A instead of trusting caller', async () => {
  expect(LINKQ_CRITERIA).toHaveLength(30);
  expect(new Set(LINKQ_CRITERIA.map(c => c.id)).size).toBe(30);
  expect([...new Set(LINKQ_CRITERIA.flatMap(c => c.rules))].sort()).toEqual(Array.from({ length: 20 }, (_, i) => 'LQ-' + String(i + 1).padStart(2, '0')));
  await implementForChecklist();
  const gate = await gateFor();
  expect(gate.linkqChecklist?.rows).toHaveLength(30);
  expect(gate.linkqChecklist?.rows.find(r => r.id === 'Q03')?.status).toBe('not_applicable');
  expect(gate.linkqChecklist?.rows.find(r => r.id === 'Q06')?.status).toBe('not_applicable');
  expect(gate.linkqChecklist?.rows.find(r => r.id === 'Q21')?.status).toBe('pending');
  expect(gate.linkqChecklist?.complete).toBe(false);
  expect(gate.assurance.machineVerified).toBe(false);
  await expect(checklist([reviewRow('Q03', [])])).rejects.toThrow('automatically not applicable');
  await expect(putLinkqChecklist(resolved, { taskKey: 'fixture', expectedRevision: revision, assessments: [
    { id: 'Q21', status: 'not_applicable', note, evidence: [] }
  ] }, roots, query)).rejects.toThrow();
});

it('P4 rejects invented, wrong-kind, duplicate and missing anchors and unsupported execution claims', async () => {
  await implementForChecklist();
  await expect(checklist([reviewRow('Q21', [])])).rejects.toThrow('requires evidence');
  await expect(checklist([reviewRow('Q21', [{ ...fileAnchor, path: '/project/Other.cs' }])])).rejects.toThrow('File not bound');
  await expect(checklist([reviewRow('Q21', [{ kind: 'task', section: 'requirements', locator: 'Wrong kind' }])])).rejects.toThrow('Evidence type');
  await expect(checklist([reviewRow('Q21', [fileAnchor])])).rejects.toThrow('native analogue');
  await expect(checklist([reviewRow('Q02', [sourceAnchor('A.cs')])])).rejects.toThrow('runtime source');
  await expect(checklist([reviewRow('Q01', [sourceAnchor('Target.cs')]), reviewRow('Q01', [sourceAnchor('Target.cs')])])).rejects.toThrow('Duplicate checklist');
  await expect(checklist([reviewRow('Q27', [fileAnchor], [checkNote])])).rejects.toThrow('actual test/custom execution');
  await expect(checklist([reviewRow('Q26', [{ kind: 'verification', id: '0'.repeat(64), locator: 'invented' }])])).rejects.toThrow('Verification not bound');
});

it('P4 requires explicit owning-project build and does not accept a wrong project receipt', async () => {
  await fs.writeFile(path.join(target, 'Other.csproj'), '<Project/>');
  await implementForChecklist();
  const wrong = await runFixture('build', 'Other.csproj');
  await checklist([reviewRow('Q26', [{ kind: 'verification', id: wrong.id, locator: 'Build command' }])]);
  const row = (await gateFor()).linkqChecklist?.rows.find(r => r.id === 'Q26');
  expect(row?.status).toBe('pending');
  expect(row?.machine).toBe('missing');
  const right = await runFixture('build', 'LinkQ.Modules.Test.csproj');
  await checklist([reviewRow('Q26', [{ kind: 'verification', id: right.id, locator: 'Explicit owning project build' }])]);
  const confirmed = (await gateFor()).linkqChecklist?.rows.find(r => r.id === 'Q26');
  expect(confirmed?.status).toBe('reviewed');
  expect(confirmed?.machine).toBe('current');
});

it('P4 refuses a successful arbitrary custom command as behavior proof', async () => {
  await implementForChecklist();
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', validations: [
    { name: 'ceremonial', purpose: 'custom', status: 'pending', detail: 'Not a real behavior test' }
  ] });
  revision = task.revision;
  const receipt = await runEngineeringValidation(resolved, {
    kind: 'command', taskKey: 'fixture', name: 'ceremonial', command: 'echo', args: ['PASS']
  }, roots, {
    commandPolicy: { enabled: false, mode: 'allow', rules: [] },
    commandRunner: async () => ({ exitCode: 0, stdout: 'PASS', stderr: '', truncated: false, timedOut: false, durationMs: 1 })
  });
  await expect(checklist([reviewRow('Q27', [{ kind: 'verification', id: receipt.id, locator: 'Unrelated exit zero' }], [checkNote])])).rejects.toThrow('actual test/custom execution');
});
it('P5 refuses a successful unrelated test project as behavior proof', async () => {
  await fs.writeFile(path.join(target, 'Unrelated.Tests.csproj'), '<Project/>');
  await implementForChecklist();
  const receipt = await runFixture('test', 'Unrelated.Tests.csproj');
  await expect(checklist([reviewRow('Q27', [{ kind: 'verification', id: receipt.id, locator: 'Unrelated test' }], [checkNote])])).rejects.toThrow('actual test/custom execution');
});
it('P5 refuses MSBuild Clean alone as owning build proof', async () => {
  await implementForChecklist();
  const receipt = await runEngineeringValidation(resolved, {
    kind: 'command', taskKey: 'fixture', name: 'build', command: 'msbuild', args: ['LinkQ.Modules.Test.csproj', '/t:Clean']
  }, roots, {
    commandPolicy: { enabled: false, mode: 'allow', rules: [] },
    commandRunner: async () => ({ exitCode: 0, stdout: 'Clean only (simulated)', stderr: '', truncated: false, timedOut: false, durationMs: 1 })
  });
  await checklist([reviewRow('Q26', [{ kind: 'verification', id: receipt.id, locator: 'Clean only' }])]);
  expect((await gateFor()).linkqChecklist?.rows.find(r => r.id === 'Q26')?.status).toBe('pending');
});

it('P4 review is revision-bound, does not invalidate validation receipts, and blocks drift', async () => {
  await implementForChecklist();
  const build = await runFixture('build', 'LinkQ.Modules.Test.csproj');
  const test = await runFixture('test', 'Behavior.Tests.csproj');
  const anchors: Partial<Record<LinkqChecklistAssessment['id'], LinkqChecklistAssessment['evidence']>> = {
    Q01: [sourceAnchor('Target.cs')], Q02: [sourceAnchor('LinkQ.Modules.Test.csproj')],
    Q04: [sourceAnchor('A.cs')], Q05: [sourceAnchor('Target.cs')], Q08: [sourceAnchor('Caller.cs')],
    Q09: [sourceAnchor('Caller.cs')], Q10: [{ kind: 'task', section: 'requirements', locator: 'Fixture goal' }],
    Q11: [sourceAnchor('Caller.cs')], Q12: [sourceAnchor('A.cs'), sourceAnchor('B.cs'), sourceAnchor('C.cs')],
    Q13: [sourceAnchor('Caller.cs')], Q15: [{ kind: 'task', section: 'impact', locator: 'Fixture impact' }],
    Q16: [{ kind: 'task', section: 'deliberation', locator: 'Fixture reasoning' }],
    Q17: [{ kind: 'task', section: 'decisions', locator: 'Fixture decision' }],
    Q18: [fileAnchor], Q19: [fileAnchor], Q20: [sourceAnchor('Caller.cs'), fileAnchor],
    Q21: [fileAnchor, sourceAnchor('A.cs')], Q22: [fileAnchor], Q23: [fileAnchor],
    Q26: [{ kind: 'verification', id: build.id, locator: 'Owning project build' }],
    Q27: [{ kind: 'verification', id: test.id, locator: 'Fixture test execution' }],
    Q29: [fileAnchor], Q30: [{ kind: 'task', section: 'delivery', locator: 'Simulated fixture only' }]
  };
  const assessments = LINKQ_CRITERIA.flatMap(c => anchors[c.id] ? [reviewRow(c.id, anchors[c.id]!, ['Q22', 'Q27'].includes(c.id) ? [checkNote] : undefined)] : []);
  const saved = await checklist(assessments);
  expect(saved.taskRevision).toBe(revision);
  expect((await current()).revision).toBe(revision);
  const verified = await gateFor();
  expect(verified.linkqChecklist?.counts).toEqual({ reviewed: assessments.length, not_applicable: 30 - assessments.length, pending: 0, failed: 0, blocked: 0 });
  expect(verified.linkqChecklist?.complete).toBe(true);
  expect(verified.status).toBe('pass');
  expect(verified.assurance.machineVerified).toBe(true);
  // A later failed review cannot be hidden by previously successful receipts.
  await checklist(assessments.map(r => r.id === 'Q21' ? { ...r, status: 'failed', note: 'Comment convention mismatch' } : r));
  expect((await gateFor()).status).toBe('blocked');
  await checklist(assessments);
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int changedAfterReview; }');
  const stale = await gateFor();
  expect(stale.linkqChecklist?.reviewCurrent).toBe(false);
  expect(stale.linkqChecklist?.complete).toBe(false);
  expect(stale.assurance.machineVerified).toBe(false);
  await putEngineeringTask(resolved.lineage, { key: 'fixture', remainingRisks: ['New review needed'] });
  await expect(checklist(assessments)).rejects.toThrow('CHECKLIST_REVISION_MISMATCH');
});

it('Adaptive Phase uses the real gate and real fixture runtime tests, completes a no-change integration and invalidates downstream checkpoints on reopen', async () => {
  const { runAdaptivePhase } = await import('../src/cos-erp-db/engineering/adaptive-phase.js');
  const { adaptivePhaseRequestSchema } = await import('../src/cos-erp-db/engineering/adaptive-phase-schema.js');
  const phase = (r: unknown) => runAdaptivePhase(resolved, roots, adaptivePhaseRequestSchema.parse(r)) as Promise<any>;
  const testPath = 'tests/Behavior.test.js';
  await fs.mkdir(path.join(target, 'tests'));
  await fs.writeFile(path.join(target, 'package.json'), JSON.stringify({private:true,scripts:{test:'node --test'}}));
  await fs.writeFile(path.join(target, testPath), "const test=require('node:test'); const assert=require('node:assert/strict'); const fs=require('node:fs'); test('target behavior fixture',()=>assert.equal(fs.readFileSync('Target.cs','utf8'),'class Target { }'));");
  const files = [vp + '/Target.cs', vp + '/' + testPath];
  const requirement = 'Existing header behavior is correct.';
  let state = await phase({op:'create',id:'phase-real-gate',goal:'Verify existing fixture without needless edits',sharedContract:'Keep existing source and lifecycle',requirements:[{id:'H',text:requirement}],phases:[
    {id:'header',title:'Header',kind:'business',requirements:['H'],dependsOn:[],files,acceptance:'Run the actual fixture test'},
    {id:'integrate',title:'Integration',kind:'integration',requirements:['H'],dependsOn:['header'],files,acceptance:'Rerun the full fixture behavior'}
  ]});
  await expect(save()).rejects.toThrow('reserved');
  for (const phaseId of ['header','integrate']) {
    state = await phase({op:'claim',id:'phase-real-gate',expectedRevision:state.plan.revision,phaseId});
    if (phaseId === 'integrate') {
      expect(state.reuse.sourceCandidates.some((s:any)=>s.path===vp+'/A.cs')).toBe(true);
      await fs.appendFile(path.join(target,'A.cs'),'\n// drift');
      const status=await phase({op:'status',id:'phase-real-gate'});
      expect(status.reuse.sourceCandidates.some((s:any)=>s.path===vp+'/A.cs')).toBe(false);
      const changed=await fs.readFile(path.join(target,'A.cs'),'utf8');
      await fs.writeFile(path.join(target,'A.cs'),changed.replace(/\n\/\/ drift$/,''));
    }
    const key = state.active.taskKey;
    const task = await putEngineeringTask(resolved.lineage,{key,goal:'Verify existing target',requirements:[requirement],
      deliberationStatus:'not_required',deliberationSummary:'No production edit is necessary.'},{prepared:true,implementationContractRequired:true});
    const investigation: EngineeringImplementationPlan = {...plan,mode:'investigation',owningProject:null,files:[],
      layerDecisions:{metadata:na,sql:na,csharp:na,sharedFramework:na},form:{kind:'none',reason:'No edits'},
      sourceEvidence:[...plan.sourceEvidence,{path:vp+'/'+testPath,role:'runtime',note:'Actual existing fixture test'}]};
    await putImplementationContract(resolved,{taskKey:key,expectedRevision:task.revision,plan:investigation},roots,query);
    const blocked = await phase({op:'checkpoint',id:'phase-real-gate',expectedRevision:state.plan.revision,phaseId,review:'No test yet',reviewSteps:'Run test'});
    expect(blocked.checkpointAccepted).toBe(false);
    const declared = await putEngineeringTask(resolved.lineage,{key,validations:[{name:'test',purpose:'test',status:'pending',detail:'Actual Node fixture test'}]});
    const receipt = await runEngineeringValidation(resolved,{kind:'command',taskKey:key,name:'test',command:'npm',args:['test','--',testPath]},roots,{commandPolicy:{enabled:false,mode:'allow',rules:[]}});
    expect(receipt.success,receipt.command?.stderr).toBe(true);
    expect(receipt.command?.stdout).toContain('target behavior fixture');
    expect(receipt.fileSnapshots.map(f=>f.path).sort()).toEqual([...files].sort());
    const anchors: Partial<Record<LinkqChecklistAssessment['id'],LinkqChecklistAssessment['evidence']>> = {
      Q01:[sourceAnchor('Target.cs')],Q04:[sourceAnchor('A.cs')],Q05:[sourceAnchor('Target.cs')],
      Q08:[sourceAnchor('Caller.cs')],Q09:[sourceAnchor('Caller.cs')],Q10:[{kind:'task',section:'requirements',locator:requirement}],
      Q11:[sourceAnchor('Caller.cs')],Q12:[sourceAnchor('A.cs'),sourceAnchor('B.cs'),sourceAnchor('C.cs')],
      Q13:[sourceAnchor('Caller.cs')],Q15:[{kind:'task',section:'impact',locator:'No source changes'}],
      Q16:[{kind:'task',section:'deliberation',locator:'No edit'}],Q17:[{kind:'task',section:'decisions',locator:'Preserve source'}],
      Q18:[sourceAnchor('Target.cs')],Q27:[{kind:'verification',id:receipt.id,locator:'Actual npm test output'}],
      Q30:[{kind:'task',section:'delivery',locator:'Fixture test only; no ERP runtime claim'}]
    };
    await putLinkqChecklist(resolved,{taskKey:key,expectedRevision:declared.revision,assessments:LINKQ_CRITERIA.flatMap(c=>anchors[c.id]?[reviewRow(c.id,anchors[c.id]!,c.id==='Q27'?[{level:'runtime',scenario:'Read exact existing fixture source',expected:'class Target { }',observed:'Actual Node assertion passed',result:'passed'}]:undefined)]:[])},roots,query);
    const gate=await engineeringQualityGate(resolved.lineage,key,roots,resolved.workspace);
    expect(gate.status,JSON.stringify({blockers:gate.blockers,attention:gate.attention,counts:gate.linkqChecklist?.counts})).toBe('pass');
    state=await phase({op:'checkpoint',id:'phase-real-gate',expectedRevision:state.plan.revision,phaseId,review:'Actual fixture assertion passed',reviewSteps:'Run npm test -- '+testPath});
    expect(state.checkpointAccepted).toBe(true);
    if (phaseId === 'header') {
      await fs.writeFile(path.join(target,'Target.cs'),'class Target { int drift; }');
      await expect(phase({op:'claim',id:'phase-real-gate',expectedRevision:state.plan.revision,phaseId:'integrate'})).rejects.toThrow('Previously accepted source changed');
      await fs.writeFile(path.join(target,'Target.cs'),'class Target { }');
    }
  }
  expect(state.plan.status).toBe('complete');
  expect(state.progress.passed).toBe(2);
  const acceptedKey=state.plan.phases[0].taskKey;
  const reopened=await phase({op:'reopen',id:'phase-real-gate',expectedRevision:state.plan.revision,phaseId:'header',reason:'Demonstrate regression invalidation'});
  expect(reopened.progress.passed).toBe(0);
  expect(reopened.plan.phases[0].taskKey).not.toBe(acceptedKey);
  expect(reopened.plan.phases[0].historyCount).toBe(1);
  expect((await phase({op:'status',id:'phase-real-gate',phaseId:'header'})).detail.history).toHaveLength(1);
  expect(reopened.ready.map((x:any)=>x.id)).toEqual(['header']);
  expect(await fs.readFile(path.join(target,'Target.cs'),'utf8')).toBe('class Target { }');
},60000);

it('P4 requires the actual BACKUP and NEW anchors, not two unrelated SQL files', async () => {
  sqlPlan();
  plan.files.push({ path: vp + '/Other.sql', action: 'create', layer: 'sql', reason: note });
  await save();
  await fs.writeFile(path.join(target, 'Target.cs'), 'class Target { int reviewed; }');
  for (const f of ['BACKUP.sql', 'NEW.sql', 'Other.sql']) await fs.writeFile(path.join(target, f), 'SELECT 1;');
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['Target.cs', 'BACKUP.sql', 'NEW.sql', 'Other.sql'] });
  revision = task.revision;
  const anchor = (name: string) => ({ kind: 'file' as const, path: vp + '/' + name, locator: 'Script body' });
  const db = { kind: 'database' as const, connection: 'customer', schema: 'dbo', name: 'sp_Test', locator: 'Original definition and SET flags' };
  await expect(checklist([reviewRow('Q25', [anchor('BACKUP.sql'), anchor('Other.sql'), db])])).rejects.toThrow('both actual BACKUP and NEW');
  await expect(checklist([reviewRow('Q25', [anchor('BACKUP.sql'), anchor('NEW.sql'), db])])).resolves.toMatchObject({ taskRevision: revision });
});

it('P4 permits reviewed SQL script delivery but never calls pending deployment/runtime a gate pass', async () => {
  sqlPlan();
  plan.mode = 'sql_only';
  plan.owningProject = null;
  plan.form = { kind: 'none', reason: 'SQL scripts only' };
  plan.layerDecisions.csharp = na;
  plan.files = plan.files.filter(f => f.layer === 'sql');
  await save();
  for (const f of ['BACKUP.sql', 'NEW.sql']) await fs.writeFile(path.join(target, f), 'SELECT 1;');
  revision = (await putEngineeringTask(resolved.lineage, {
    key: 'fixture', changedFiles: ['BACKUP.sql', 'NEW.sql'],
    validations: [{ name: 'SQL parse', purpose: 'custom', status: 'pending', detail: 'Static syntax check only' }]
  })).revision;
  const receipt = await runEngineeringValidation(resolved, {
    kind: 'command', taskKey: 'fixture', name: 'SQL parse', command: 'fixture-sql-parser', args: ['NEW.sql']
  }, roots, {
    commandPolicy: { enabled: false, mode: 'allow', rules: [] },
    commandRunner: async () => ({ exitCode: 0, stdout: 'Fixture static parse only (simulated)', stderr: '', truncated: false, timedOut: false, durationMs: 1 })
  });
  const backup = { kind: 'file' as const, path: vp + '/BACKUP.sql', locator: 'Fixture backup' };
  const next = { kind: 'file' as const, path: vp + '/NEW.sql', locator: 'Fixture NEW' };
  const db = { kind: 'database' as const, connection: 'customer', schema: 'dbo', name: 'sp_Test', locator: 'Declared original definition' };
  const anchors: Partial<Record<LinkqChecklistAssessment['id'], LinkqChecklistAssessment['evidence']>> = {
    Q01: [sourceAnchor('Target.cs')], Q03: [db], Q04: [sourceAnchor('A.cs')], Q05: [sourceAnchor('Target.cs')],
    Q08: [db], Q09: [db], Q10: [db], Q11: [sourceAnchor('Caller.cs')],
    Q12: [sourceAnchor('A.cs'), sourceAnchor('B.cs'), sourceAnchor('C.cs')],
    Q13: [db], Q14: [db], Q15: [db], Q16: [{ kind: 'task', section: 'deliberation', locator: 'Fixture decision' }],
    Q17: [db], Q18: [next], Q19: [next], Q23: [next], Q24: [next, db],
    Q25: [backup, next, db], Q28: [db, next, { kind: 'verification', id: receipt.id, locator: 'Static parse only' }],
    Q29: [backup, next], Q30: [{ kind: 'task', section: 'delivery', locator: 'User applies SQL; fixture not deployed' }]
  };
  const assessments = LINKQ_CRITERIA.flatMap(c => anchors[c.id] ? [
    reviewRow(c.id, anchors[c.id]!, c.id === 'Q28' ? [{ ...checkNote, level: 'static', scenario: 'Static parse', observed: 'Simulated parser success' }] : undefined)
  ] : []);
  assessments.push({ id: 'Q27', status: 'pending', note: 'User must apply and validate in the authorized database.', evidence: [next],
    checks: [{ ...checkNote, scenario: 'Post-deployment behavior', observed: 'Not run; script not deployed', result: 'pending' }] });
  await checklist(assessments);
  const result = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace, query);
  expect(result.linkqChecklist?.counts.pending).toBe(1);
  expect(result.linkqChecklist?.delivery).toBe('script_ready');
  expect(result.linkqChecklist?.complete).toBe(false);
  expect(result.status).toBe('attention');
  expect(result.assurance.machineVerified).toBe(false);
  await checklist(assessments.map(r => r.id === 'Q24' ? { ...r, status: 'failed', note: 'Changed public SQL contract' } : r));
  const failed = await engineeringQualityGate(resolved.lineage, 'fixture', roots, resolved.workspace, query);
  expect(failed.status).toBe('blocked');
  expect(failed.linkqChecklist?.delivery).toBe('not_ready');
});
