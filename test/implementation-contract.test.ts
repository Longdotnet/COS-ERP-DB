import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { engineeringKnowledgeScope, engineeringLineageKey, resolveEngineeringProjectIdentity, type ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import { knowledgeSha256 } from '../src/cos-erp-db/knowledge/evidence.js';
import { initEngineeringStore, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { indexKnowledge, searchKnowledge } from '../src/cos-erp-db/knowledge/service.js';
import { engineeringQualityGate } from '../src/cos-erp-db/engineering/quality-gate.js';
import { prepareEngineeringTask } from '../src/cos-erp-db/engineering/prepare-service.js';
import { resolveEngineeringAuthorizedReferences } from '../src/cos-erp-db/engineering/reference-service.js';
import { initBusinessProcessStore, resetBusinessProcessStoreForTests } from '../src/cos-erp-db/knowledge/process-store.js';
import { zipSync, strToU8 } from 'fflate';
import { getEngineeringTasks, putEngineeringTask } from '../src/cos-erp-db/engineering/task-service.js';
import { checkImplementationContract, putImplementationContract } from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import type { EngineeringImplementationPlan } from '../src/cos-erp-db/engineering/implementation-contract.js';
import type { DatabaseActionInput, DatabaseQueryOutput } from '../src/main/database/service.js';
import { assertReadOnlySql } from '../src/main/database/service.js';
import type { Root } from '../src/shared/types.js';
import { LINKQ_CRITERIA, type LinkqChecklistAssessment } from '../src/cos-erp-db/engineering/linkq-checklist.js';
import { putLinkqChecklist } from '../src/cos-erp-db/engineering/linkq-checklist-service.js';
import { runEngineeringValidation } from '../src/cos-erp-db/engineering/verification-service.js';

let dir: string, target: string, roots: Root[], resolved: ResolvedEngineeringLineage;
let plan: EngineeringImplementationPlan;
let revision: number;
const vp = '/project/Source-Control-Mapping/Customer';
const note = 'Reviewed fixture evidence.';
const na = { disposition: 'not_applicable' as const, detail: note };
const apply = { disposition: 'apply' as const, detail: note };
let database: string, server: string, definition: string;
let queryTruncated: boolean;
async function query(input: DatabaseActionInput): Promise<DatabaseQueryOutput> {
  if (input.action !== 'query') throw new Error('Only read-only queries expected');
  assertReadOnlySql(input.sql);
  const rows = input.sql.includes('SERVERPROPERTY') ? [{ DatabaseName: database, ServerName: server }]
    : input.sql.includes('sys.sql_modules') ? [{ ObjectType: 'P ', Definition: definition, DefinitionBytes: String(Buffer.byteLength(definition, 'utf16le')), AnsiNulls: true, QuotedIdentifier: true, SynonymTarget: null }]
    : [];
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
  const rootIdentity = knowledgeSha256(target);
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
  database = 'L60CUSTOMER'; server = 'SERVER'; definition = 'CREATE PROC dbo.sp_Test AS SELECT 1'; queryTruncated = false;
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
it('rejects stale task revision and unresolved questions', async () => {
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', openQuestions: ['Field length conflict'] });
  await expect(save()).rejects.toThrow('REVISION');
  revision = task.revision;
  await expect(save()).rejects.toThrow('outstanding task questions');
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
  await save();
  await fs.writeFile(path.join(target, 'New.cs'), 'class New {}');
  await putEngineeringTask(resolved.lineage, { key: 'fixture', changedFiles: ['New.cs'] });
  expect((await check('after')).blockers.join(' ')).toContain('New.Designer.cs');
  expect((await check('after')).status).toBe('blocked');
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
  expect((await checkImplementationContract(resolved, prepared.task, roots, 'before', query)).status).toBe('blocked');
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
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'),
    'xl/worksheets/sheet2.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'),
    'xl/worksheets/sheet3.xml': strToU8('MUST_NOT_READ_HIDDEN')
  });
  await fs.writeFile(path.join(dir, 'req.xlsx'), bytes);
  const sourceHash = knowledgeSha256(bytes);
  const task = await putEngineeringTask(resolved.lineage, { key: 'fixture', deliberationStatus: 'not_required' }, { workbookBindings: [
    { virtualPath: workbookPath, sourceHash, visibleSheets: ['Main', 'Related'], excludedCount: 1, provenance: 'explicit_task_input' }
  ] });
  revision = task.revision;
  plan.workbookReview = [{ path: workbookPath, sourceHash, reviewedSheets: ['Main', 'Hidden'], visualReview: note, relatedSheets: note, findings: note }];
  await expect(save()).rejects.toThrow('all and only visible');
  plan.workbookReview[0]!.reviewedSheets = ['Main', 'Related'];
  await save();
  expect((await check('before')).status).toBe('ready_for_implementation');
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
