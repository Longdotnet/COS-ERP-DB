import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { runCommand } from '../src/main/exec.js';
import { initEngineeringStore } from '../src/cos-erp-db/engineering/store.js';
import { initEngineeringPerformance } from '../src/cos-erp-db/engineering/performance.js';
import { initKnowledgeStore } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore } from '../src/cos-erp-db/knowledge/process-store.js';
import { initIncidentOutcomeStore } from '../src/cos-erp-db/knowledge/outcome-store.js';
import { initIncidentPatternStore } from '../src/cos-erp-db/knowledge/pattern-store.js';
import { engineeringLineageKey, resolveEngineeringProjectIdentity, type ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import { prepareEngineeringTask } from '../src/cos-erp-db/engineering/prepare-service.js';
import { searchKnowledge } from '../src/cos-erp-db/knowledge/service.js';
import { putEngineeringTask } from '../src/cos-erp-db/engineering/task-service.js';
import { putImplementationContract, checkImplementationContract } from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import type { EngineeringImplementationPlan } from '../src/cos-erp-db/engineering/implementation-contract.js';
import { getEngineeringImpact, putEngineeringImpactReview } from '../src/cos-erp-db/engineering/impact-service.js';
import { runEngineeringValidation } from '../src/cos-erp-db/engineering/verification-service.js';
import { putLinkqChecklist } from '../src/cos-erp-db/engineering/linkq-checklist-service.js';
import type { LinkqChecklistAssessment } from '../src/cos-erp-db/engineering/linkq-checklist.js';
import { engineeringQualityGate } from '../src/cos-erp-db/engineering/quality-gate.js';

const qa = process.env.COS_LINKQ_P5_QA;
const original = process.env.COS_LINKQ_P5_ORIGINAL_ROOT;
const evidence = process.env.COS_LINKQ_P5_QA_EVIDENCE;
const msbuild = process.env.COS_LINKQ_P5_MSBUILD;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

// Opt-in test on a deliberately disposable real-source copy. The production
// services capture the contract and real command receipts; no mocked runner,
// SQL writes, live installation, or customer TFVC source changes.
it.skipIf(!qa || !original || !evidence || !msbuild)('P5 builds and regression-tests a real Nam Hung implementation in the QA copy', async () => {
  const real = await fs.realpath(qa!);
  const customer = await fs.realpath(original!);
  const out = path.resolve(evidence!);
  if (!real.split(path.sep).includes('NamHung-P5-QA') || real.toLowerCase() === customer.toLowerCase()
    || out.toLowerCase().startsWith(real.toLowerCase() + path.sep)) throw new Error('Isolated QA/evidence paths required');
  const module = 'Modules/LinkQ.Lists/';
  const target = module + 'DmMay/frmDmMay.cs';
  const editor = module + 'DmMay/frmDmMay_Edit.cs';
  const base = module + 'frmView.cs';
  const project = module + 'LinkQ.Lists.csproj';
  const script = 'P5CopyRegression.cjs';
  const p = (file: string) => '/qa/' + file;
  const abs = (file: string) => path.join(real, file);
  const save = (name: string, value: unknown) => fs.writeFile(path.join(out, name), JSON.stringify(value, null, 2), 'utf8');
  await fs.mkdir(out, { recursive: true });
  const store = await fs.mkdtemp(path.join(out, 'store-'));
  initEngineeringStore(store); initEngineeringPerformance(store); initKnowledgeStore(store);
  initBusinessProcessStore(store); initIncidentOutcomeStore(store); initIncidentPatternStore(store);
  const identity = await resolveEngineeringProjectIdentity(real);
  expect(identity).toEqual({ profile: 'linkq', runtimeFamily: 'net48' });
  const rootIdentity = hash(real.toLowerCase());
  const resolved: ResolvedEngineeringLineage = { workspace: { virtual: '/qa', real }, lineage: {
    key: engineeringLineageKey(rootIdentity, identity.profile, identity.runtimeFamily), rootIdentity, projectId: null,
    ...identity, sourceRevision: null
  } };
  const roots = [{ name: 'qa', path: real }];
  const manifest = JSON.parse((await fs.readFile(abs('source-before.json'), 'utf8')).replace(/^\uFEFF/, '')) as Array<{ Path: string; SHA256: string }>;
  const sourceManifest = manifest.filter(f => !/(^|[\\/])(?:obj|bin)([\\/]|$)/i.test(f.Path));
  const originalHashes = async () => Promise.all(sourceManifest.map(async f => ({ path: f.Path, hash: hash(await fs.readFile(path.join(customer, module, f.Path))) })));
  const originalBefore = await originalHashes();
  expect(originalBefore.every((f, i) => f.hash === sourceManifest[i]!.SHA256.toLowerCase())).toBe(true);
  const before = await fs.readFile(abs(target));
  expect(before.equals(await fs.readFile(path.join(customer, target)))).toBe(true);
  await expect(fs.stat(abs(script))).rejects.toMatchObject({ code: 'ENOENT' });
  const originalText = before.toString('utf8');
  const oldCondition = 'if (enuNew_Edit == enuEdit.New)';
  expect(originalText.split(oldCondition)).toHaveLength(3);
  const baseline = await runCommand('node', [path.resolve('test/fixtures/linkq-copy-regression.cjs'), real], real, 60_000);
  await save('baseline-behavior.json', baseline);
  expect(baseline.exitCode).toBe(1);
  expect(baseline.stdout).toContain('FAIL Copy retains original and logs New: row count expected 2, actual 1');
  expect(baseline.stdout).toContain('Scenarios: 6; failed: 1');
  const taskKey = 'p5-copy-post-accept-qa';
  const requirement = 'QA only: after a successful Copy save, keep the original list row, insert/select the copied row and record N history; preserve New/Edit/Cancel behavior.';
  const prepared = await prepareEngineeringTask(resolved, { taskKey, goal: requirement, requirements: [requirement],
    analogueQuery: 'GetAutoCode enuNew_Edit enuEdit.Copy Common.CopyDataRow UpdateHistory AcceptChanges',
    analogueTargetPaths: [p(target), p(editor)], analogueScope: p(module), analogueLimit: 3 }, roots);
  await save('prepare.json', prepared);
  expect(prepared.implementationContractPolicy.required).toBe(true);
  expect(prepared.task.openQuestions).toEqual([]);
  const candidates = prepared.preparedAnalogues.map(({ candidate: c }) => {
    const sourcePath = c.locator.path;
    if (typeof sourcePath !== 'string' || !sourcePath.startsWith('/qa/')) throw new Error('Expected local QA analogue path');
    return { ...c, sourcePath };
  });
  expect(candidates).toHaveLength(3);
  const analogueNotes = await Promise.all(candidates.map(async c => {
    const text = await fs.readFile(abs(c.sourcePath.slice('/qa/'.length)), 'utf8');
    expect(text).toContain('Common.CopyDataRow');
    const repeated = text.includes('enuEdit.Copy') && text.includes('if (enuNew_Edit == enuEdit.New)');
    return { evidenceId: c.evidenceId, contentHash: c.contentHash, classification: repeated ? 'legacy_debt' as const : 'convention' as const,
      note: repeated ? 'Native grid/history lifecycle, but repeated New-only branching is not authority to reproduce Copy debt.' : 'Native list data-row and history convention; retain target-specific behavior.' };
  }));
  const source = await searchKnowledge({ scope: prepared.knowledgeScope, query: 'enuNew_Edit enuEdit.New UpdateHistory CopyDataRow', kinds: ['source'], limit: 5,
    candidateFilter: e => e.locator.path === p(target) });
  expect(source.hits.length).toBeGreaterThan(0);
  const hit = source.hits[0]!;
  const conclusion = 'Actual Commons IL OnKeyDown Ctrl+F2 calls Edit(67 Copy); actual DataTool SQLSave branches New/Copy to INSERT; frmDmMay post-accept checks only New for history and row append. QA baseline shows one row after Copy. Two conditions can match existing New/Copy code generation without changing the persistence path.';
  let task = await putEngineeringTask(resolved.lineage, { key: taskKey, expectedRevision: prepared.task.revision,
    solutionReviewStatus: 'reviewed', solutionReviewSummary: conclusion,
    requirementComparisons: [{ requirement, status: 'partial', currentEvidence: [{ evidenceId: hit.evidenceId, contentHash: hit.contentHash,
      relation: 'supports', origin: 'current_project', referenceRootIdentity: null }], referenceEvidence: [], findingKeys: [], proposedDisposition: 'adapt', note: conclusion }],
    analogueAssessments: analogueNotes, deliberationStatus: 'not_required', deliberationSummary: 'QA-specific post-accept branch fix only; changing editor, SQL, metadata or the shared framework would alter unaffected paths.',
    decisions: ['Agent-defined sandbox regression, not a customer-approved deployment or a solution to TLGP operation-code ambiguity.'] });
  const na = { disposition: 'not_applicable' as const, detail: 'No change in this isolated post-accept test.' };
  const plan: EngineeringImplementationPlan = {
    mode: 'existing_extension', owningProject: p(project), runtime: 'Original net48 WinForms project; Debug rebuild succeeded without overriding project properties.',
    tfvc: 'Synthetic QA copy, not a TFVC checkout. Original source manifest and actual original hashes compared; no original edits or check-in.',
    sourceEvidence: [
      { path: p(target), role: 'target', note: conclusion },
      { path: p(editor), role: 'caller', note: 'Save uses existing SQLUpdate and immutable Edit key; untouched.' },
      { path: p(base), role: 'caller', note: 'Native OnKeyDown forwards Ctrl+F2 to inherited base; UpdateHistory persists history.' },
      { path: p(project), role: 'runtime', note: 'Framework v4.8 and original explicit Compile/EmbeddedResource wiring.' },
      { path: p('LinkQ.Systems.Commons.il'), role: 'caller', note: 'Actual disassembly: OnKeyDown at 21516–21579; CopyDataRow overload at 35272–35331.' },
      { path: p('LinkQ.Systems.Data.il'), role: 'runtime', note: 'SQLSave IL: New(78) or Copy(67) INSERT, Edit UPDATE.' },
      { path: p('source-before.json'), role: 'tfvc', note: 'Original-to-copy hash manifest; QA is not mapped TFVC.' },
      { path: p(module + 'DmMay/frmDmMay.Designer.cs'), role: 'runtime', note: 'Existing Designer unchanged.' },
      { path: p(module + 'DmMay/frmDmMay.resx'), role: 'runtime', note: 'Existing resource unchanged.' },
      ...candidates.map((c, i) => ({ path: c.sourcePath, role: 'analogue' as const, classification: analogueNotes[i]!.classification, note: analogueNotes[i]!.note }))
    ],
    database: { status: 'not_applicable', reason: 'Narrow QA after successful save, no SQL execution or SQL/metadata changes. Actual L81DMMAY catalog read separately; full DB acceptance remains pending.' },
    businessFlow: conclusion, preservedBehavior: 'New, Edit, Cancel, Save, Ma_May, Ma_Data, lookup, Designer, metadata and shared APIs unchanged outside two post-accept predicates.',
    layerDecisions: { metadata: na, sql: na, csharp: { disposition: 'apply', detail: 'Two conditions in existing list view; native Common.CopyDataRow and history mechanism.' }, sharedFramework: na },
    form: { kind: 'existing', family: 'LinkQ.Lists.frmView', lifecycle: 'Edit post-accept only; editor, constructor, Designer and resource untouched.' },
    style: { naming: 'Preserve existing names.', comments: 'Preserve exact existing BOM, comments, indentation and line endings.', sql: 'No SQL edits.', reuse: 'Same New/Copy condition already used for GetAutoCode; native grid and history APIs.' },
    additions: [], sqlDelivery: { kind: 'none', reason: 'No SQL change or deployment.' },
    files: [{ path: p(target), action: 'modify', layer: 'form', reason: 'Use New/Copy in the two post-accept predicates.' },
      { path: p(script), action: 'create', layer: 'test', reason: 'Extract exact changed source and execute in-memory with real LinkQ/WinForms APIs, without DB.' }],
    validation: ['Baseline failing Copy case; rebuild original project; six actual post-accept scenarios; independent original and QA manifest diff. Full ERP/SQL/Designer UI not exercised.'], workbookReview: []
  };
  const contract = await putImplementationContract(resolved, { taskKey, expectedRevision: task.revision, plan }, roots);
  await save('contract.json', contract);
  const pre = await checkImplementationContract(resolved, contract.task, roots, 'before');
  await save('contract-before.json', pre);
  expect(pre.status).toBe('ready_for_implementation');
  // Exactly two replacements. UTF-8 decode/re-encode retains the existing BOM.
  await fs.chmod(abs(target), 0o666);
  await fs.writeFile(abs(target), originalText.replaceAll(oldCondition, 'if (enuNew_Edit == enuEdit.New || enuNew_Edit == enuEdit.Copy)'), 'utf8');
  await fs.copyFile(path.resolve('test/fixtures/linkq-copy-regression.cjs'), abs(script));
  task = await putEngineeringTask(resolved.lineage, { key: taskKey, expectedRevision: contract.task.revision, changedFiles: [p(target), p(script)],
    validations: [{ name: 'Owning build', purpose: 'build', status: 'pending', detail: 'Original LinkQ.Lists Debug rebuild.' },
      { name: 'Post-accept behavior', purpose: 'custom', status: 'pending', detail: 'Task-bound real executable regression, not full ERP.' }] });
  const impact = await getEngineeringImpact(resolved, taskKey, roots);
  await save('impact.json', impact);
  // No fabricated impact assessments: the isolated store contains no accepted
  // business rules. If the graph has required targets, leave the review pending.
  if (impact.coverageComplete && !impact.required.length) {
    task = (await putEngineeringImpactReview(resolved, { taskKey, expectedRevision: task.revision, assessments: [] }, roots)).task;
  }
  const after = await checkImplementationContract(resolved, task, roots, 'after');
  await save('contract-after.json', after);
  expect(after.status).toBe('review_ready');
  const deps = { commandPolicy: { enabled: false, mode: 'allow' as const, rules: [] } };
  const build = await runEngineeringValidation(resolved, { kind: 'command', taskKey, name: 'Owning build', command: msbuild!, args: [project, '/t:Rebuild', '/p:Configuration=Debug', '/nologo', '/v:minimal', '/fl', '/flp:logfile=' + path.join(out, 'after-build.log') + ';verbosity=normal'], timeoutMs: 120_000 }, roots, deps);
  await save('build-receipt.json', build);
  expect(build.success, JSON.stringify(build.command)).toBe(true);
  const test = await runEngineeringValidation(resolved, { kind: 'command', taskKey, name: 'Post-accept behavior', command: 'node', args: [script], timeoutMs: 60_000 }, roots, deps);
  await save('behavior-receipt.json', test);
  expect(test.success, JSON.stringify(test.command)).toBe(true);
  expect(test.command?.stdout).toContain('Scenarios: 6; failed: 0');
  const originalAfter = await originalHashes();
  const qaAfter = await Promise.all(sourceManifest.map(async f => ({ path: f.Path, hash: hash(await fs.readFile(abs(module + f.Path.replaceAll('\\', '/')))) })));
  const deltas = qaAfter.filter((f, i) => f.hash !== sourceManifest[i]!.SHA256.toLowerCase());
  await save('source-integrity.json', { originalBefore, originalAfter, qaAfter, deltas, testArtifact: hash(await fs.readFile(abs(script))) });
  expect(originalAfter).toEqual(originalBefore);
  expect(deltas.map(f => f.path.replaceAll('\\', '/'))).toEqual(['DmMay/frmDmMay.cs']);
  const src = (file: string, locator: string) => ({ kind: 'source' as const, path: p(file), locator });
  const changed = { kind: 'file' as const, path: p(target), locator: 'Edit: two post-accept predicates only' };
  const testFile = { kind: 'file' as const, path: p(script), locator: 'Six scenario assertions with native Common and BindingSource' };
  const buildRef = { kind: 'verification' as const, id: build.id, locator: 'Actual MSBuild Rebuild Debug' };
  const testRef = { kind: 'verification' as const, id: test.id, locator: 'Actual extracted C# block execution; 6/6 scenarios' };
  const ta = (section: 'requirements' | 'decisions' | 'deliberation' | 'impact' | 'delivery', locator: string) => ({ kind: 'task' as const, section, locator });
  const analogueAnchors = candidates.map(c => ({ kind: 'source' as const, path: c.sourcePath, locator: 'List Edit and native CopyDataRow/history lifecycle' }));
  const row = (id: LinkqChecklistAssessment['id'], note: string, anchors: LinkqChecklistAssessment['evidence']): LinkqChecklistAssessment => ({ id, status: 'reviewed', note, evidence: anchors });
  const assessments: LinkqChecklistAssessment[] = [
    row('Q01', 'Exact Nam Hung QA copy and owning csproj, not a production checkout.', [src(target, 'frmDmMay'), src(project, 'Compile items')]),
    row('Q02', 'Real .NET Framework 4.8 build; exact runtime APIs.', [src(project, 'TargetFrameworkVersion'), src('LinkQ.Systems.Commons.il', 'OnKeyDown/CopyDataRow')]),
    row('Q04', 'Same-project analogue and actual runtime DLLs; no foreign donor.', analogueAnchors),
    row('Q05', 'QA is not mapped TFVC; original source hashes unchanged independently.', [src('source-before.json', 'Original hash manifest')]),
    row('Q08', 'Post-save grid/history boundary; no TLGP, DB change or other modules.', [src(target, 'Edit'), src(editor, 'Save')]),
    row('Q09', conclusion, [src(target, 'Edit'), src(editor, 'Save')]),
    row('Q10', 'Agent-defined QA requirement, evidence from real source and IL, no customer approval implied.', [ta('requirements', requirement), src(target, 'Edit')]),
    row('Q11', 'Actual base routes Copy and DataTool uses INSERT; native view lifecycle kept.', [src('LinkQ.Systems.Commons.il', 'OnKeyDown'), src(editor, 'Save'), src(base, 'UpdateHistory')]),
    row('Q12', 'Same-module analogues classified; repeated New-only behavior is debt, not convention.', analogueAnchors),
    row('Q13', 'Native data-row/history APIs; no metadata or new API required after save.', [src(base, 'UpdateHistory'), src(target, 'Edit')]),
    row('Q16', 'Two predicates are sufficient for the defined post-accept scope.', [ta('deliberation', 'not_required rationale')]),
    row('Q17', 'QA-only decision; original TLGP not resolved or changed.', [ta('decisions', 'QA only')]),
    row('Q18', 'Existing form, not a SQL or shared framework patch.', [changed]),
    row('Q19', 'Independent manifest confirms single existing C# delta and declared test artifact.', [changed, testFile]),
    row('Q20', 'Native WinForms and Common APIs retained; no API signature changes.', [src(target, 'Edit'), changed]),
    row('Q21', 'Exactly two predicate substitutions preserve encoding, comments and style.', [changed, ...analogueAnchors]),
    { ...row('Q22', 'Existing Designer/resx/project untouched; no new Designer behavior claimed.', [src(module + 'DmMay/frmDmMay.Designer.cs', 'InitializeComponent'), src(project, 'Compile/EmbeddedResource')]), checks: [{ level: 'static', scenario: 'Existing resource and wiring', expected: 'No change', observed: 'Source manifest unchanged for Designer, resource and csproj', result: 'passed' }] },
    row('Q23', 'No helper, guard, raw SQL or abstraction added.', [changed]),
    row('Q26', 'Actual owning project rebuild.', [buildRef]),
    { id: 'Q27', status: 'pending', note: 'All six post-accept in-memory scenarios passed; actual ERP UI, persistence and history SQL not executed.', evidence: [testRef, testFile], checks: [
      { level: 'runtime', scenario: 'Extracted post-accept code regression', expected: 'Six passing scenarios', observed: '6/6 passed using real Common.CopyDataRow and BindingSource', result: 'passed' },
      { level: 'runtime', scenario: 'Full ERP UI and DB persistence', expected: 'Copy inserts DB row, updates grid and actual history', observed: 'Not run; no customer DB writes authorized', result: 'pending' }
    ] },
    row('Q29', 'Original hash manifest unchanged; QA module delta is only target source.', [changed, testFile]),
    row('Q30', 'Build and bounded behavior pass; full ERP runtime, deployment and user acceptance pending.', [ta('delivery', 'QA evidence only'), buildRef, testRef])
  ];
  if (task.impactReviewStatus === 'reviewed') assessments.push(row('Q15', 'Isolated graph reviewed; no accepted high-confidence business targets in this QA store.', [ta('impact', 'Current impact review'), src(target, 'Edit')]));
  else assessments.push({ id: 'Q15', status: 'pending', note: 'Impact graph not fully covered or has required targets; review is not fabricated.', evidence: [src(target, 'Edit')] });
  await putLinkqChecklist(resolved, { taskKey, expectedRevision: task.revision, assessments }, roots);
  const gate = await engineeringQualityGate(resolved.lineage, taskKey, roots, resolved.workspace);
  await save('quality-gate.json', gate);
  expect(gate.linkqChecklist?.rows.find(r => r.id === 'Q26')?.status).toBe('reviewed');
  expect(gate.linkqChecklist?.rows.find(r => r.id === 'Q27')?.status).toBe('pending');
  expect(gate.assurance.machineVerified).toBe(false);
  expect(gate.status).not.toBe('pass');
}, 300_000);
