import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { executeDatabaseAction } from '../../main/database/service.js';
import type { EngineeringProjectLineage, EngineeringQualityGateResult, EngineeringTask, EngineeringVerificationRecord } from './contracts.js';
import { checkImplementationContract, fileHash } from './implementation-contract-service.js';
import { LINKQ_CRITERIA, checklistRequestSchema, type LinkqChecklistAssessment, type LinkqChecklistResult, type LinkqChecklistReview, type LinkqCriterion, type LinkqChecklistRow } from './linkq-checklist.js';
import type { ResolvedEngineeringLineage } from './lineage.js';
import { mutateEngineeringScope, readEngineeringScope } from './store.js';
import { getEngineeringTasks } from './task-service.js';
import { getEngineeringVerifications } from './verification-service.js';
import { verifyTaskSemanticReviews } from './semantic-review-service.js';

type Assurance = Pick<EngineeringQualityGateResult['assurance'], 'referenceBindingsVerified' | 'evidenceFreshnessVerified' | 'solutionReviewVerified' | 'deliberationVerified' | 'impactReviewVerified' | 'commandVerifications' | 'scaleVerification'>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Applicability comes from the existing contract and observed file plan, not a caller-supplied N/A checkbox.
function applicability(task: EngineeringTask, id: LinkqCriterion['id'], phaseVerification = false): string | null {
  const contract = task.implementationContract;
  if (!contract) return null;
  const p = contract.plan;
  const changes = contract.files.length > 0;
  const csharp = p.layerDecisions.csharp.disposition === 'apply' || p.layerDecisions.sharedFramework.disposition === 'apply'
    || contract.files.some(f => /\.(cs|csproj|sln|slnx|props|targets|resx)$/i.test(f.path));
  const sql = p.layerDecisions.sql.disposition === 'apply' || p.layerDecisions.metadata.disposition === 'apply'
    || contract.files.some(f => /\.sql$/i.test(f.path));
  switch (id) {
    case 'Q02': return !csharp && !p.owningProject && ['sql_only', 'investigation'].includes(p.mode) ? 'Không có owning C# project trong contract: ' + p.runtime : null;
    case 'Q03': case 'Q14': return p.database.status === 'not_applicable' ? 'Contract không yêu cầu DB: ' + p.database.reason : null;
    case 'Q06': case 'Q07': return !task.workbookBindings.length ? 'Không có XLSX TLGP gắn với task; yêu cầu khác vẫn phải review ở Q10.' : null;
    case 'Q27': return !changes && p.mode === 'investigation' && !phaseVerification ? 'Task điều tra, contract không có file triển khai.' : null;
    case 'Q19': case 'Q23': case 'Q29': return !changes && p.mode === 'investigation' ? 'Task điều tra, contract không có file triển khai.' : null;
    case 'Q20': case 'Q26': return !csharp ? 'Không thay đổi C#/project/resource theo contract.' : null;
    case 'Q21': return !contract.files.some(f => /\.cs$/i.test(f.path)) ? 'Không thay đổi file C#.' : null;
    case 'Q22': return p.form.kind === 'none' && !contract.files.some(f => f.layer === 'form' || /\.designer\.cs$|\.resx$/i.test(f.path)) ? 'Không sửa form: ' + p.form.reason : null;
    case 'Q24': case 'Q25': return !sql ? 'Không giao thay đổi SQL/metadata theo contract.' : null;
    case 'Q28': return !sql && p.database.status === 'not_applicable' && !task.largeDataRisk ? 'Không có SQL/data contract hoặc rủi ro dữ liệu lớn được xác định.' : null;
    default: return null;
  }
}

async function captureFiles(resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[]): Promise<LinkqChecklistReview['files']> {
  const files: LinkqChecklistReview['files'] = [];
  for (const item of task.implementationContract?.files ?? []) {
    const file = await resolvePath(roots, item.path, { allowMissing: true });
    if (!isContained(resolved.workspace.real, file.real) || nativePathIdentity(file.real) !== item.realIdentity) throw new Error('Checklist file identity changed: ' + item.path);
    files.push({ path: item.path, sha256: await fileHash(file.real) });
  }
  return files;
}

function basis(task: EngineeringTask, files: LinkqChecklistReview['files']): string {
  // Revision is strict: ordinary task updates invalidate review, but saving the review itself
  // must not increment revision and invalidate existing command/SQL validation receipts.
  return digest({ task, files });
}

function anchorError(task: EngineeringTask, row: LinkqChecklistAssessment, records: readonly EngineeringVerificationRecord[], scriptPaths: readonly string[], runtimeIds: ReadonlySet<string>): string | null {
  const c = LINKQ_CRITERIA.find(item => item.id === row.id)!;
  const contract = task.implementationContract!;
  if (row.status === 'reviewed' && !row.evidence.length) return 'Reviewed criterion requires evidence.';
  if (new Set(row.evidence.map(e => JSON.stringify(e))).size !== row.evidence.length) return 'Duplicate evidence anchor.';
  for (const e of row.evidence) {
    if (!(c.kinds as readonly string[]).includes(e.kind)) return 'Evidence type not applicable to criterion: ' + e.kind;
    if (e.kind === 'source') {
      if (!contract.sources.some(s => s.path === e.path)) return 'Source not bound to contract: ' + e.path;
    } else if (e.kind === 'file') {
      if (!contract.files.some(f => f.path === e.path)) return 'File not bound to contract: ' + e.path;
    } else if (e.kind === 'workbook') {
      if (!task.workbookBindings.some(b => b.virtualPath === e.path && b.visibleSheets.includes(e.sheet))) return 'Workbook or visible sheet not bound to task.';
    } else if (e.kind === 'database') {
      if (!contract.databaseObjects.some(o => o.connection === e.connection && o.schema === e.schema && o.name === e.name)) return 'SQL object not bound to contract.';
    } else if (e.kind === 'verification') {
      if (!records.some(r => r.id === e.id && r.taskKey === task.key && r.lineageKey === task.lineageKey && r.taskRevision === task.revision
        && (row.status !== 'reviewed' || r.success))) return 'Verification not bound to current task revision or not successful.';
    } else {
      const allowed: Partial<Record<LinkqCriterion['id'], readonly string[]>> = {
        Q10: ['requirements', 'decisions', 'solutionReview'], Q15: ['impact'],
        Q16: ['deliberation'], Q17: ['decisions', 'solutionReview', 'deliberation'], Q30: ['delivery']
      };
      if (!allowed[row.id]?.includes(e.section)) return 'Task section does not support criterion.';
    }
  }
  if (row.status !== 'reviewed') return null;
  if (row.checks?.some(c => c.result !== 'passed')) return 'A failed or pending check cannot be marked reviewed.';
  const sources = row.evidence.flatMap(e => e.kind === 'source' ? contract.sources.filter(s => s.path === e.path) : []);
  const paths = new Set(row.evidence.flatMap(e => e.kind === 'file' ? [e.path] : []));
  if (row.id === 'Q01' && !sources.some(s => s.role === 'target' || s.role === 'runtime')) return 'Anchor exact target/owning project.';
  if (row.id === 'Q02' && !sources.some(s => s.role === 'runtime')) return 'Anchor runtime source.';
  if (row.id === 'Q04') {
    if (task.authorizedReferences.some(ref => !sources.some(s => s.referenceRootIdentity === ref.rootIdentity))) return 'Anchor each authorized donor.';
    if (!sources.some(s => s.role === 'analogue') && !(contract.plan.analogueException
      && (row.evidence.some(e => e.kind === 'database') || sources.some(s => s.role === 'target')))) return 'Anchor an actual analogue/donor or the contract exception evidence.';
  }
  if (row.id === 'Q05' && !sources.some(s => s.role === 'tfvc') && !row.evidence.some(e => e.kind === 'verification')) return 'Anchor TFVC evidence.';
  if (['Q06', 'Q07'].includes(row.id) && task.workbookBindings.some(b => !row.evidence.some(e => e.kind === 'workbook' && e.path === b.virtualPath))) {
    return 'Anchor every task-bound workbook; cite visible sheet/cell or visual locations.';
  }
  if (row.id === 'Q11' && !sources.some(s => s.role === 'caller' || s.role === 'target')) return 'Anchor target/caller.';
  if (row.id === 'Q12') {
    const required = new Set(contract.sources.filter(s => s.role === 'analogue').map(s => s.sha256));
    const anchored = new Set(sources.filter(s => s.role === 'analogue').map(s => s.sha256));
    if ([...required].some(hash => !anchored.has(hash)) || (!required.size && !contract.plan.analogueException)) return 'Anchor every independent contract analogue.';
    if (!required.size && !row.evidence.some(e => e.kind === 'database') && !sources.some(s => s.role === 'target')) return 'Anchor the analogue exception evidence.';
  }
  if (row.id === 'Q21' && (![...paths].some(p => /\.cs$/i.test(p)) || !sources.some(s => s.role === 'analogue'))) return 'Anchor actual C# diff and native analogue.';
  const templateForms = contract.files.filter(f => f.nativeFormTemplate);
  if (row.id === 'Q21' && templateForms.length) {
    const codeForms = templateForms.flatMap(f => {
      const code = contract.files.find(c => c.realIdentity === f.realIdentity.replace(/\.designer\.cs$/i, '.cs'));
      return code ? [{ code, template: f.nativeFormTemplate! }] : [];
    });
    if (codeForms.some(f => !paths.has(f.code.path) || !sources.some(s => s.path === f.template.code))) {
      return 'Anchor every new/rebuilt code-behind and its exact bound native code template, not an unrelated analogue.';
    }
    if (codeForms.length && !row.checks?.some(c => c.level === 'static' && c.scope === 'code_convention')) {
      return 'Record concrete code_convention comparison of lifecycle, binding, lookup, native reuse and data-layer responsibilities.';
    }
  }
  if (row.id === 'Q24' && (![...paths].some(p => /\.sql$/i.test(p)) || !row.evidence.some(e => e.kind === 'database'))) return 'Anchor actual SQL script and database contract.';
  if (row.id === 'Q25' && (scriptPaths.length !== 2 || scriptPaths.some(p => !paths.has(p)) || !row.evidence.some(e => e.kind === 'database'))) {
    return 'Anchor both actual BACKUP and NEW scripts and their database contract.';
  }
  if (['Q22', 'Q27', 'Q28'].includes(row.id) && !row.checks?.length) {
    return 'Record concrete checks with scenario, expected and observed result.';
  }
  const receipt = row.evidence.some(e => e.kind === 'verification' && runtimeIds.has(e.id));
  if (row.id === 'Q27' && (!receipt || !row.checks?.some(c => c.level === 'runtime'))) return 'Behavior review requires an actual test/custom execution or runtime receipt and runtime checks; source alone is not execution evidence.';
  const designerChanged = contract.plan.form.kind === 'new' || contract.files.some(f => /\.designer\.cs$|\.resx$/i.test(f.path));
  if (row.id === 'Q22' && designerChanged && (!receipt || !row.checks?.some(c => c.level === 'runtime'))) {
    return 'New or changed Designer/resource requires runtime Designer/load evidence; static review alone remains pending.';
  }
  if (row.id === 'Q22' && templateForms.length) {
    if (templateForms.some(f => !paths.has(f.path) || !sources.some(s => s.path === f.nativeFormTemplate!.designer))) {
      return 'Anchor every new/rebuilt Designer and its exact bound native Designer template.';
    }
    if (!row.checks?.some(c => c.level === 'runtime' && c.scope === 'designer_roundtrip')) {
      return 'New/rebuilt forms require actual Designer open/edit/save/reopen or design-time serialization evidence (designer_roundtrip); build or constructor smoke alone is insufficient.';
    }
  }
  if (row.id === 'Q28' && task.largeDataRisk && (!row.evidence.some(e => e.kind === 'verification' && records.some(r => r.id === e.id && r.scale?.level === 'runtime')) || !row.checks?.some(c => c.level === 'runtime'))) {
    return 'Large-data SQL review requires runtime evidence and measured checks.';
  }
  return null;
}

async function deliveryPaths(task: EngineeringTask, resolved: ResolvedEngineeringLineage, roots: readonly Root[]): Promise<string[]> {
  const delivery = task.implementationContract?.plan.sqlDelivery;
  if (delivery?.kind !== 'scripts') return [];
  const paths: string[] = [];
  for (const p of [delivery.backup, delivery.newScript]) {
    const file = await resolvePath(roots, p, { base: resolved.workspace.virtual });
    const planned = task.implementationContract?.files.find(f => f.realIdentity === nativePathIdentity(file.real));
    if (!planned) throw new Error('SQL delivery file not in contract.');
    if (!(await fs.stat(file.real)).size) throw new Error('SQL delivery file is empty: ' + planned.path);
    paths.push(planned.path);
  }
  return paths;
}

// A successful generic test command may run an unrelated suite or no tests.
// Require an explicit task-bound artifact for standard and custom runners.
// This binds execution scope, not the semantic coverage of that artifact.
async function runtimeReceiptIds(task: EngineeringTask, resolved: ResolvedEngineeringLineage, roots: readonly Root[], records: readonly EngineeringVerificationRecord[]): Promise<Set<string>> {
  const ids = new Set<string>();
  const testFiles = new Set(task.implementationContract?.files.filter(f => f.layer === 'test' && f.action !== 'delete').map(f => f.realIdentity));
  for (const source of task.implementationContract?.sources ?? []) {
    if (!source.referenceRootIdentity && source.role === 'runtime'
      && /(?:[._-](?:tests?|spec)\.(?:csproj|dll|[cm]?[jt]sx?|py)|\/(?:tests?|spec)\/[^/]+\.(?:csproj|dll|[cm]?[jt]sx?|py|ps1))$/i.test(source.path)) {
      testFiles.add(source.realIdentity);
    }
  }
  for (const r of records) {
    if (!r.success || r.taskRevision !== task.revision || !r.command) continue;
    if (!['test', 'custom'].includes(r.command.purpose) || !testFiles.size) continue;
    // Recognize direct script/executable invocation, not an argument to echo
    // or a shell command string that happens to contain the artifact's name.
    const exe = path.basename(r.command.command).toLowerCase().replace(/\.exe$/, '');
    const args = r.command.args;
    if (args.some(a => /^(?:--(?:list-tests|listTests|list|help|version|passWithNoTests|no-build)|[-/]\?|\/ListTests)(?:[=:]|$)/i.test(a))) continue;
    const direct = r.command.purpose === 'custom' && /\.(exe|cmd|bat)$/i.test(r.command.command) ? [r.command.command] : [];
    const script = r.command.purpose === 'custom' && ['python', 'python3', 'node'].includes(exe) && args[0] && !args[0].startsWith('-') ? [args[0]]
      : ['powershell', 'pwsh'].includes(exe) && args.some(a => a.toLowerCase() === '-file')
        ? [args[args.findIndex(a => a.toLowerCase() === '-file') + 1]] : [];
    // .NET accepts the explicit project/assembly as the first positional argument.
    // JS test runners may take a file path after their runner/subcommand.
    const standard = r.command.purpose !== 'test' ? [] : exe === 'dotnet' ? args.slice(1, 2)
      : /^vstest\.console(?:\.x86)?$/.test(exe) ? args.slice(0, 1)
        : args.filter(a => !a.startsWith('-') && /\.(?:[cm]?[jt]sx?|py)$/i.test(a));
    for (const candidate of [...direct, ...script, ...standard]) {
      if (!candidate) continue;
      try {
        const file = await resolvePath(roots, candidate, { base: resolved.workspace.virtual });
        if (testFiles.has(nativePathIdentity(file.real))) ids.add(r.id);
      } catch { /* not a declared test artifact */ }
    }
  }
  return ids;
}

export async function putLinkqChecklist(resolved: ResolvedEngineeringLineage, raw: unknown, roots: readonly Root[], query: typeof executeDatabaseAction = executeDatabaseAction) {
  const request = checklistRequestSchema.parse(raw);
  const task = (await getEngineeringTasks(resolved.lineage, [request.taskKey]))[0];
  if (!task || task.revision !== request.expectedRevision) throw new Error('CHECKLIST_REVISION_MISMATCH: reload task.');
  if (!task.implementationContractRequired || !task.implementationContract) throw new Error('Checklist requires a mapped LinkQ implementation contract.');
  const checked = await checkImplementationContract(resolved, task, roots, 'after', query);
  if (checked.status !== 'review_ready') throw new Error('Checklist requires current post-code contract: ' + checked.blockers.join(' '));
  const files = await captureFiles(resolved, task, roots);
  const scriptPaths = await deliveryPaths(task, resolved, roots);
  const records = await getEngineeringVerifications(resolved.lineage, task.key);
  const runtimeIds = await runtimeReceiptIds(task, resolved, roots, records);
  const phaseVerification = (await readEngineeringScope(resolved.lineage)).adaptivePhasePlans?.some(p => p.phases.some(x => x.taskKey === task.key)) ?? false;
  const ids = new Set<string>();
  for (const row of request.assessments) {
    if (ids.has(row.id)) throw new Error('Duplicate checklist criterion: ' + row.id);
    ids.add(row.id);
    if (applicability(task, row.id, phaseVerification)) throw new Error('Criterion is automatically not applicable: ' + row.id);
    const error = anchorError(task, row, records, scriptPaths, runtimeIds);
    if (error) throw new Error(row.id + ': ' + error);
  }
  if(request.assessments.some(row=>['Q21','Q23'].includes(row.id)&&row.status==='reviewed')||request.semanticReviews?.length){
    const semantic=await verifyTaskSemanticReviews(resolved,task,roots,checked.semanticReviewPaths??[],request.semanticReviews);
    if(!semantic.current)throw new Error('LINKQ_SEMANTIC_REVIEW_REQUIRED: '+semantic.errors.join(' '));
  }
  const review: LinkqChecklistReview = { version: 1, taskKey: task.key, taskRevision: task.revision,
    capturedAt: new Date().toISOString(), basisHash: basis(task, files), files, assessments: request.assessments,
    ...(request.semanticReviews?{semanticReviews:request.semanticReviews}:{}) };
  await mutateEngineeringScope(resolved.lineage, async current => {
    const latest = current.tasks.find(t => t.key === task.key);
    if (!latest || latest.revision !== task.revision || basis(latest, await captureFiles(resolved, latest, roots)) !== review.basisHash) {
      throw new Error('CHECKLIST_BASIS_CHANGED: review task and file delta again.');
    }
    return { ...current, updatedAt: review.capturedAt,
      linkqChecklistReviews: [...(current.linkqChecklistReviews ?? []).filter(r => r.taskKey !== task.key), review] };
  });
  return { taskKey: task.key, taskRevision: task.revision, review, limitations: ['Stored agent review, not human approval or semantic machine verification. Run quality_gate for current machine checks.'] };
}

// Build evidence must name the owning csproj (or a solution demonstrably containing it).
// Do not accept a successful unrelated build or generic typecheck as owning-project proof.
async function owningBuild(task: EngineeringTask, resolved: ResolvedEngineeringLineage, roots: readonly Root[], records: readonly EngineeringVerificationRecord[], currentIds: ReadonlySet<string>): Promise<Set<string>> {
  const matched = new Set<string>();
  const owner = task.implementationContract?.plan.owningProject;
  if (!owner) return matched;
  try {
    const owning = await resolvePath(roots, owner, { base: resolved.workspace.virtual });
    for (const r of records) {
      if (!currentIds.has(r.id) || r.command?.purpose !== 'build' || !/^(dotnet|msbuild)(\.exe)?$/i.test(path.basename(r.command.command))) continue;
      const args = r.command.args;
      // Clean, Restore, project evaluation, help and preprocessing are not compilation.
      if (args.some(arg => /^(?:[-/](?:pp|preprocess|getProperty|getItem|getTargetResult|help|version|\?)|--(?:help|version))(?:[:=]|$)/i.test(arg))) continue;
      const targets = args.flatMap(arg => /^(?:[-/](?:t|target)|--target)[:=](.+)$/i.exec(arg)?.[1]?.split(/[;,]/) ?? []);
      if (targets.length && !targets.some(target => /^(?:build|rebuild)$/i.test(target.trim()))) continue;
      for (const arg of r.command.args) {
        if (!/\.(csproj|sln|slnx)$/i.test(arg)) continue;
        try {
          const file = await resolvePath(roots, arg, { base: resolved.workspace.virtual });
          if (!isContained(resolved.workspace.real, file.real)) continue;
          if (nativePathIdentity(file.real) === nativePathIdentity(owning.real)) { matched.add(r.id); break; }
          if (!/\.slnx?$/i.test(file.real) || (await fs.stat(file.real)).size > 2 * 1024 * 1024) continue;
          const content = await fs.readFile(file.real, 'utf8');
          const projects = [...content.matchAll(/["']([^"'\r\n]+\.csproj)["']/gi)].map(m => m[1]!);
          if (projects.some(p => nativePathIdentity(path.resolve(path.dirname(file.real), p.replaceAll('\\', path.sep))) === nativePathIdentity(owning.real))) { matched.add(r.id); break; }
        } catch { /* This argument did not resolve to a proven owning project. */ }
      }
    }
  } catch { /* Missing owner is not build evidence. */ }
  return matched;
}

export async function evaluateLinkqChecklist(
  lineage: EngineeringProjectLineage, task: EngineeringTask, resolved: ResolvedEngineeringLineage | null, roots: readonly Root[],
  contractReady: boolean, assurance: Assurance, records: readonly EngineeringVerificationRecord[], semanticReviewPaths:readonly string[]=[]
): Promise<LinkqChecklistResult> {
  const snapshot = await readEngineeringScope(lineage);
  const review = snapshot.linkqChecklistReviews?.find(r => r.taskKey === task.key);
  const phaseVerification = snapshot.adaptivePhasePlans?.some(p => p.phases.some(x => x.taskKey === task.key)) ?? false;
  let reviewCurrent = false;
  if (review && resolved && contractReady && review.taskRevision === task.revision) {
    try { reviewCurrent = basis(task, await captureFiles(resolved, task, roots)) === review.basisHash; } catch { /* stale */ }
  }
  const semantic = resolved
    ? await verifyTaskSemanticReviews(resolved,task,roots,semanticReviewPaths,reviewCurrent?review?.semanticReviews:undefined)
    : {current:!semanticReviewPaths.length,errors:['Semantic review workspace unavailable.']};
  const ids = new Set(assurance.commandVerifications.filter(r => r.status === 'current-pass' && r.verificationId).map(r => r.verificationId!));
  if (assurance.scaleVerification.status === 'current-runtime' && assurance.scaleVerification.verificationId) ids.add(assurance.scaleVerification.verificationId);
  const builds = resolved && !applicability(task, 'Q26') ? await owningBuild(task, resolved, roots, records, ids) : new Set<string>();
  const runtimeIds = resolved ? await runtimeReceiptIds(task, resolved, roots, records) : new Set<string>();
  let scriptPaths: string[] = [];
  if (resolved && contractReady) {
    try { scriptPaths = await deliveryPaths(task, resolved, roots); } catch { /* Q25 remains blocked. */ }
  }
  const rows: LinkqChecklistRow[] = LINKQ_CRITERIA.map(c => {
    const details: Partial<Record<LinkqCriterion['id'], string>> = {
      Q01: 'Canonical target and declared source/file paths, not completeness of project analysis.',
      Q03: 'Declared database and server identity, not selection of the correct business DB by the agent.',
      Q04: 'Authorized reference binding and source hashes; appropriateness of core is reviewed.',
      Q06: 'Bound workbook hash and declared visible-sheet inventory; not proof that the agent read each sheet.',
      Q10: 'Freshness/provenance of indexed task evidence.',
      Q12: 'Declared independent source hashes and structural classifications.',
      Q14: 'Declared SQL definitions, SET flags and columns, not every index/constraint/metadata row.',
      Q15: 'Existing high-confidence impact review and coverage checks.',
      Q16: 'Current structural deliberation basis, not correctness of the selected solution.',
      Q17: 'Current solution review and no recorded unresolved questions; human decision authorship is not proven.',
      Q19: 'Declared planned/reported file deltas, not a scan of every TFVC pending change.',
      Q21: 'Native template base/type and bound code comparison for new/rebuilt forms; readability and reuse remain semantic review.',
      Q22: 'Native Designer structural omissions checked by post-code contract; actual design-time round-trip still requires task-bound execution and agent evidence.',
      Q25: 'Distinct declared script file deltas; content and rollback correctness require review.',
      Q26: 'Current successful build receipt with explicit owning project or solution membership; configuration/output review remains semantic.',
      Q28: 'Current task-bound runtime SQL scale receipt when large-data risk is declared.'
    };
    const base = { id: c.id, title: c.title, rules: c.rules, check: c.check,
      machineDetail: details[c.id] ?? 'Semantic assessment only; no automatic proof of this criterion.' };
    const na = applicability(task, c.id, phaseVerification);
    if (na) return { ...base, status: 'not_applicable', machine: 'not_applicable', machineDetail: 'Applicability derived from contract.', note: na, evidence: [] };
    const r = reviewCurrent ? review?.assessments.find(a => a.id === c.id) : undefined;
    let machine: LinkqChecklistRow['machine'] = 'not_checked';
    if (['Q01', 'Q03', 'Q04', 'Q06', 'Q12', 'Q14', 'Q19', 'Q25'].includes(c.id)) machine = contractReady ? 'current' : 'blocked';
    if (c.id === 'Q04' && !assurance.referenceBindingsVerified) machine = 'blocked';
    if (c.id === 'Q10') machine = assurance.evidenceFreshnessVerified && contractReady ? 'current' : 'blocked';
    if (c.id === 'Q15') machine = assurance.impactReviewVerified && contractReady ? 'current' : 'blocked';
    if (c.id === 'Q16') machine = assurance.deliberationVerified && contractReady ? 'current' : 'blocked';
    if (c.id === 'Q17') machine = assurance.solutionReviewVerified && contractReady && !task.openQuestions.length ? 'current' : 'blocked';
    if (c.id === 'Q26') machine = builds.size ? 'current' : 'missing';
    if (['Q21','Q23'].includes(c.id) && (semanticReviewPaths.length||review?.semanticReviews?.length)) {
      if(!semantic.current)return {...base,status:'pending',machine:'missing',
        machineDetail:'Current task-bound Roslyn review receipt and dispositions required.',
        note:semantic.errors.slice(0,10).join(' '),evidence:r?.evidence??[],checks:r?.checks};
      machine='current';
    }
    if (c.id === 'Q28' && task.largeDataRisk) machine = assurance.scaleVerification.status === 'current-runtime' ? 'current'
      : ['current-fail', 'stale'].includes(assurance.scaleVerification.status) ? 'blocked' : 'missing';
    const staleReceipt = r?.status === 'reviewed' && r.evidence.some(e => e.kind === 'verification' && !ids.has(e.id));
    const wrongBuildReceipt = c.id === 'Q26' && r?.status === 'reviewed' && !r.evidence.some(e => e.kind === 'verification' && builds.has(e.id));
    if (machine === 'blocked') return { ...base, status: 'blocked', machine, note: 'Core evidence/contract check blocked.', evidence: r?.evidence ?? [], checks: r?.checks };
    if (r?.status === 'failed' || r?.status === 'blocked') return { ...base, status: r.status, machine, note: r.note, evidence: r.evidence, checks: r.checks };
    if (!contractReady || machine === 'missing' || staleReceipt || wrongBuildReceipt || !r) return { ...base, status: 'pending', machine,
      note: !contractReady ? 'Missing or stale post-code contract.' : staleReceipt || wrongBuildReceipt ? 'Referenced verification is stale, missing or wrong purpose.'
        : machine === 'missing' ? 'Required machine evidence not established.' : review ? 'No current assessment for this criterion.' : 'Assessment not submitted.', evidence: r?.evidence ?? [], checks: r?.checks };
    const error = anchorError(task, r, records, scriptPaths, runtimeIds);
    return { ...base, status: error ? 'blocked' : r.status, machine, note: error ?? r.note, evidence: r.evidence, checks: r.checks };
  });
  const counts: LinkqChecklistResult['counts'] = { reviewed: 0, not_applicable: 0, pending: 0, failed: 0, blocked: 0 };
  for (const row of rows) counts[row.status]++;
  const complete = rows.length === counts.reviewed + counts.not_applicable && reviewCurrent && contractReady;
  const mode = task.implementationContract?.plan.mode;
  // SQL is delivered, not executed by this agent. An explicitly pending runtime
  // scenario does not mean the reviewed scripts are deployed or the gate has passed.
  const scriptReady = reviewCurrent && contractReady && task.implementationContract?.plan.sqlDelivery.kind === 'scripts'
    && !counts.failed && !counts.blocked && counts.pending === 1
    && rows.find(r => r.id === 'Q27')?.status === 'pending'
    && review?.assessments.some(r => r.id === 'Q27' && r.status === 'pending' && r.checks?.some(c => c.level === 'runtime' && c.result === 'pending'));
  return { version: 1, taskRevision: task.revision, reviewCapturedAt: review?.capturedAt ?? null, reviewDigest: review ? digest(review) : null, reviewCurrent, rows, counts, complete,
    delivery: scriptReady ? 'script_ready' : !complete ? 'not_ready' : mode === 'investigation' ? 'investigation_reviewed'
      : task.implementationContract?.plan.sqlDelivery.kind === 'scripts' ? 'script_ready' : 'implementation_reviewed',
    limitations: ['reviewed = agent review with bound evidence, not semantic machine PASS or human approval. machine=current is only the specific structural/receipt check.', 'No proof of unreported workspace writes, visual comprehension, Designer execution, SQL deployment or business acceptance. Evidence locators are agent-authored.'] };
}

export async function checklistStillCurrent(resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[], expectedDigest: string | null): Promise<boolean> {
  if (!expectedDigest) return false;
  try {
    const snapshot = await readEngineeringScope(resolved.lineage);
    const latest = snapshot.tasks.find(t => t.key === task.key);
    const review = snapshot.linkqChecklistReviews?.find(r => r.taskKey === task.key);
    return Boolean(latest && review && latest.revision === task.revision && digest(review) === expectedDigest
      && basis(latest, await captureFiles(resolved, latest, roots)) === review.basisHash
      && (await verifyTaskSemanticReviews(resolved,latest,roots,[],review.semanticReviews)).current);
  } catch { return false; }
}
