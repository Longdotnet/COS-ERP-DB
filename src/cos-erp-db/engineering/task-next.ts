import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { readKnowledgeScope } from '../knowledge/store.js';
import { engineeringKnowledgeScope, type ResolvedEngineeringLineage } from './lineage.js';
import type { EngineeringScopeSnapshot, EngineeringQualityGateResult } from './contracts.js';
import { readEngineeringScope } from './store.js';
import { assertPhaseScope, findPhaseOwner, phaseRequirements } from './adaptive-phase-guard.js';
import { checkImplementationContract, fileHash, implementationContractBasisCurrent, reviewBlockers } from './implementation-contract-service.js';
import { patchRecoveryCandidate } from './patch-admission.js';
import { verifyTaskSemanticReviews, semanticReceiptCandidates } from './semantic-review-service.js';
import { captureEngineeringTaskFiles, verifyEngineeringVerification } from './verification-service.js';
import { inferEngineeringValidationPurpose } from './validation-purpose.js';
import { createHash } from 'node:crypto';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Navigation only. This packet never grants a patch, executes a validation,
// advances a phase or substitutes for a fresh quality gate.
export async function taskNext(resolved: ResolvedEngineeringLineage, roots: readonly Root[], taskKey: string,
  snapshot?: EngineeringScopeSnapshot) {
  const state = snapshot ?? await readEngineeringScope(resolved.lineage);
  const owner = findPhaseOwner(state, taskKey);
  const task = state.tasks.find(t => t.key === taskKey);
  const phase = owner ? { planId: owner.plan.id, planRevision: owner.plan.revision, planStatus: owner.plan.status,
    phaseId: owner.phase.id, phaseState: owner.phase.state, currentTaskKey: owner.phase.taskKey,
    acceptance: owner.phase.acceptance, blocker: owner.phase.blocker } : null;
  const identity = { taskKey, revision: task?.revision ?? null, phase, workspace: resolved.workspace.virtual, lineageKey: resolved.lineage.key };
  const next = (action: string, reason: string, item?: unknown) => ({ action, reason, ...(item ? { item } : {}) });
  const limitation = 'Navigation only. For a complete reported delta, the current post-code contract (including its bound read-only DB checks) is inspected. Receipt candidates use the last indexed generation, not a fresh full index. No runtime, patch authorization or full gate is asserted. Never recapture an edited baseline.';
  if (owner && (owner.plan.status !== 'active' || owner.phase.state !== 'in_progress' || owner.phase.taskKey !== taskKey))
    return { ...identity, next: next('adaptive_phase', 'Task is not the active phase owner. Read status; resume/reopen only with actual evidence.', { op: 'status', id: owner.plan.id }), limitation };
  if (!task && !owner) throw new Error('ENGINEERING_TASK_NOT_FOUND: ' + taskKey);
  if (!task?.prepared)
    return { ...identity, next: next('prepare', 'Task has not been prepared. Retain its existing key and exact requirements.', {
      taskKey, ...(task ? { expectedRevision: task.revision, goal: task.goal, requirements: task.requirements } : {}), ...(owner ? {
        goal: owner.phase.title, requirements: phaseRequirements(owner.plan, owner.phase).map(r => r.text),
        analogueTargetPaths: owner.phase.files, ...(owner.plan.workbook ? { workbookPaths: [owner.plan.workbook.path] } : {})
      } : {}) }), limitation };
  const contract = task.implementationContract;
  const context = { goal: task.goal, requirements: task.requirements, decisions: task.decisions, openQuestions: task.openQuestions,
    authorizedReferences: task.authorizedReferences.map(r => ({ path: r.virtualPath, reason: r.reason })),
    workbookBindings: task.workbookBindings.map(b => ({ path: b.virtualPath, sourceHash: b.sourceHash })),
    contract: contract ? { mode: contract.plan.mode, owningProject: contract.plan.owningProject, runtime: contract.plan.runtime,
      preservedBehavior: contract.plan.preservedBehavior, businessFlow: contract.plan.businessFlow, validation: contract.plan.validation,
      sqlDelivery: contract.plan.sqlDelivery, sources: contract.sources.map(s => ({ path: s.path, role: s.role, sha256: s.sha256 })),
      files: contract.files.map(f => ({ path: f.path, action: f.action, layer: f.layer, beforeSha256: f.beforeSha256 })) } : null };
  const review = reviewBlockers(task);
  if (!contract) {
    return { ...identity, context, next: !task.implementationContractRequired
      ? next('task_get', 'No LinkQ implementation contract is required by the stored task; review the actual task scope.')
      : review.length ? next('task_put', 'Complete pending pre-code review at this revision.', { key: taskKey, expectedRevision: task.revision })
      : next('contract_put', 'Pre-code review is structurally recorded. Bind actual source, DB and planned files.', { taskKey, expectedRevision: task.revision }),
      reviewBlockers: review, limitation };
  }
  if (!implementationContractBasisCurrent(task)) review.push('Implementation contract basis changed; reconcile the original contract without resetting an edited baseline.');
  try { assertPhaseScope(state, task, contract.files.map(f => f.path)); }
  catch (error) { review.push(String(error)); }
  const files = await Promise.all(contract.files.map(async f => {
    try {
      const current = await resolvePath(roots, f.path, { allowMissing: true });
      if (!isContained(resolved.workspace.real, current.real) || nativePathIdentity(current.real) !== f.realIdentity) throw new Error('Path identity changed.');
      const sha256 = await fileHash(current.real);
      const delta = sha256 !== f.beforeSha256;
      const operationMatches = !delta || (f.action === 'delete' ? sha256 === null : sha256 !== null);
      return { path: f.path, sha256, delta, operationMatches, error: null };
    } catch (error) { return { path: f.path, sha256: null, delta: false, operationMatches: false, error: String(error) }; }
  }));
  const reported = new Set<string>();
  const reportErrors: string[] = [];
  for (const p of task.changedFiles) {
    try {
      const f = await resolvePath(roots, p, { allowMissing: true, base: resolved.workspace.virtual });
      const planned = contract.files.find(x => x.realIdentity === nativePathIdentity(f.real));
      if (!planned) reportErrors.push('Reported file outside contract: ' + p);
      else reported.add(planned.path);
    } catch { reportErrors.push('Reported file unavailable: ' + p); }
  }
  const unreported = files.filter(f => f.delta && !reported.has(f.path)).map(f => f.path);
  const unchangedReported = files.filter(f => !f.delta && reported.has(f.path)).map(f => f.path);
  const base = { ...identity, context, files, unreported, unchangedReported, reviewBlockers: review, reportErrors, limitation };
  if (files.some(f => f.error || !f.operationMatches) || reportErrors.length || unchangedReported.length)
    return { ...base, next: next('reconcile_scope', 'Resolve actual file operation, identity or reported-scope mismatch. Do not recapture the baseline.') };
  if (review.length)
    return { ...base, next: next('task_get', 'Review basis or decisions require reconciliation. Do not re-prepare an edited contract.') };
  // Before suggesting another mutation or report, detect immutable donor/caller
  // drift. A completed delta uses the authoritative after check below instead.
  if(unreported.length||files.some(f=>!f.delta)){
    const plannedIds=new Set(contract.files.map(f=>f.realIdentity));
    const staleDependencies:string[]=[];
    for(const source of contract.sources){
      if(!source.referenceRootIdentity&&plannedIds.has(source.realIdentity))continue;
      try{
        const current=await resolvePath(roots,source.path);
        if(nativePathIdentity(current.real)!==source.realIdentity||await fileHash(current.real)!==source.sha256)throw new Error('drift');
      }catch{staleDependencies.push(source.path)}
    }
    if(staleDependencies.length)return {...base,staleDependencies,next:next('reconcile_scope','Immutable contract source changed. Resolve the exact dependency before proceeding.')};
  }
  if (unreported.length)
    return { ...base, next: next('task_put', 'Review and record observed file deltas before validation; this packet does not prove who wrote them.', { key: taskKey, expectedRevision: task.revision }) };
  if (contract.plan.mode !== 'investigation' && files.some(f => !f.delta)){
    const recovery=await patchRecoveryCandidate(resolved,task);
    if(!files.some(f=>f.delta)&&recovery==='unavailable')return {...base,next:next('contract_check','No planned delta yet. Verify current admission before patching.',{taskKey,phase:'before'})};
    return {...base,patchRecovery:recovery,next:recovery==='active_grant'
      ?next('continue_implementation','Current caller has an admission candidate. Every patch still rechecks exact bytes.')
      :recovery==='journal_candidate'
        ?next('contract_check','Recover the exact durable session journal without changing the original baseline.',{taskKey,phase:'resume',expectedRevision:task.revision})
        :next('contract_check','Request local approval to hand off the existing task without changing its original baseline.',{taskKey,phase:'handoff',expectedRevision:task.revision})};
  }
  const postCode=await checkImplementationContract(resolved,task,roots,'after');
  if(postCode.status!=='review_ready'){
    if(postCode.databaseDrift?.length&&postCode.blockers.every(b=>b.startsWith('Contract SQL object stale or unavailable:'))){
      const recovery=await patchRecoveryCandidate(resolved,task);
      const phase = recovery === 'journal_candidate' || recovery === 'active_grant' ? 'resume' : 'handoff';
      return {...base,postCode,patchRecovery:recovery,next:next('contract_check',
        'Review only the listed DB changes against the original contract and consumers. Submit databaseReview with exact before/observed hashes and a compatibility note per object. A changed procedure requires its exact previous definition. Handoff also requires local approval.',
        {taskKey,phase,expectedRevision:task.revision})};
    }
    return {...base,postCode,next:next('resolve_post_code_blockers','Resolve actual post-code contract blockers before build or test.')};
  }

  // The authoritative verification service compares receipt provenance, revision,
  // file snapshots and generation. Here generation is deliberately last indexed,
  // so candidates can prevent needless reruns but cannot certify final freshness.
  const records = state.verifications.filter(v => v.taskKey === taskKey).sort((a,b) => a.createdAt.localeCompare(b.createdAt));
  const knowledgeGeneration = records.length ? (await readKnowledgeScope(engineeringKnowledgeScope(resolved.lineage))).generation : null;
  const checks: { name: string; purpose: string; status: string; id: string | null; reason: string | null }[] = [];
  const currentFiles = records.length ? await captureEngineeringTaskFiles(task, resolved, roots).catch(() => undefined) : undefined;
  for (const v of task.validations) {
    const purpose = v.purpose ?? inferEngineeringValidationPurpose(v.name);
    const r = [...records].reverse().find(c => c.kind === 'command' && c.name === v.name && c.command?.purpose === purpose);
    if (!r) { checks.push({ name: v.name, purpose, status: 'missing', id: null, reason: 'No matching Core receipt.' }); continue; }
    const current = currentFiles && knowledgeGeneration ? await verifyEngineeringVerification(r, task, resolved, roots, knowledgeGeneration, currentFiles)
      : { current: false, reason: 'Current implementation file snapshot unavailable.' };
    checks.push({ name: v.name, purpose, status: !current.current ? 'stale' : r.success ? 'candidate_pass' : 'failed', id: r.id, reason: current.reason });
  }
  const reviewRecord = state.linkqChecklistReviews?.find(r => r.taskKey === taskKey);
  const checklistBound = Boolean(reviewRecord && reviewRecord.taskRevision === task.revision &&
    digest({ task, files: files.map(f => ({ path: f.path, sha256: f.sha256 })) }) === reviewRecord.basisHash);
  const checklist = { boundToCurrentTaskAndPlannedFiles: checklistBound,
    submitted: reviewRecord?.assessments.length ?? 0,
    unresolved: checklistBound ? reviewRecord!.assessments.filter(a => a.status !== 'reviewed').map(a => ({ id: a.id, status: a.status, note: a.note })) : [] };
  const evidence = { ...base, postCode,validations: checks, checklist, impactReviewStatus: task.impactReviewStatus,
    knowledgeGeneration, generationIsLastIndexed: true,
    requiredBeforeVerification: 'The current post-code contract was checked for this navigation packet. Do not repeat it without a change; the final gate independently rechecks acceptance.' };
  if (task.impactReviewRequired && task.changedFiles.length && task.impactReviewStatus !== 'reviewed')
    return { ...evidence, next: next('impact_get', 'Inspect required impact before validation; do not submit an empty review merely to advance.') };
  const missing = checks.filter(c => c.status !== 'candidate_pass');
  if (!checks.length && (contract.plan.mode !== 'investigation' || owner))
    return { ...evidence, next: next('task_put', 'Record required owning-project build and actual behavior validations as applicable before running them.', { key: taskKey, expectedRevision: task.revision }) };
  const semanticPaths=postCode.semanticReviewPaths??[];
  const semanticReceipts=semanticPaths.length?await semanticReceiptCandidates(resolved,task,roots):[];
  // No automatic selection of a partial snapshot as a passed review.
  const withoutReceipt=semanticPaths.filter(p=>!semanticReceipts.some(r=>r.status==='candidate'&&r.coverage.some(c=>c.path===p)));
  if(withoutReceipt.length){
    const reviewPaths=withoutReceipt.slice(0,16);
    const paths=[...new Set([...reviewPaths,...contract.sources.filter(s=>!s.referenceRootIdentity&&/\.cs$/i.test(s.path)&&!contract.files.some(f=>f.path===s.path&&f.action==='delete')).map(s=>s.path)])].slice(0,64);
    return {...evidence,semanticReceiptCandidates:semanticReceipts,
      next:next(semanticReceipts.some(r=>r.status==='incomplete')?'resolve_semantic_context':'roslyn_query',
        'Capture current semantic review before Q21/Q23. Resolve missing or stale inputs; supplied paths are candidates, select actual native declarations and approved metadata dependencies.',
        {paths,reviewPaths,projectPath:contract.plan.owningProject,taskReview:{taskKey,expectedRevision:task.revision,phase:'after'}})};
  }
  if (missing.length)
    return { ...evidence, next: next('validation_run', 'Resolve only missing, stale or failed recorded checks. Reuse candidate receipts unless final freshness fails.', { names: missing.map(c => c.name) }) };
  const semanticBound=await verifyTaskSemanticReviews(resolved,task,roots,semanticPaths,checklistBound?reviewRecord?.semanticReviews:undefined);
  if (!checklistBound||!semanticBound.current)
    return { ...evidence, semanticReceiptCandidates:semanticReceipts,
      semanticReviewErrors:semanticBound.errors,next: next('checklist_put', 'Review current receipt findings and semantic coverage, then submit applicable checklist. If coverage is incomplete or stale, resolve its exact inputs first.', { taskKey, expectedRevision: task.revision }) };
  return { ...evidence, next: next('quality_gate', 'Inspect current full gate for pending criteria, missing behavior proof or changed external evidence. Candidate receipts are not PASS.') };
}

// Use the actual just-returned gate result; no second graph/index or verification.
// A checkpoint still independently runs its existing authoritative gate.
export function nextFromGate(gate: EngineeringQualityGateResult) {
  const unresolved = gate.linkqChecklist?.rows.filter(r => !['reviewed', 'not_applicable'].includes(r.status))
    .map(r => ({ id: r.id, status: r.status, machine: r.machine, note: r.note })) ?? [];
  const validation = gate.assurance.commandVerifications.filter(v => v.status !== 'current-pass');
  const scriptReady = gate.linkqChecklist?.delivery === 'script_ready' && gate.status !== 'pass';
  return { taskKey: gate.task.key, revision: gate.task.revision, unresolved, validation,
    next: scriptReady ? 'await_sql_deployment_and_runtime_evidence'
      : gate.status === 'pass' && gate.assurance.machineVerified ? 'checkpoint_or_handoff'
      : gate.blockers.length ? 'resolve_exact_gate_blockers'
      : validation.length ? 'run_only_missing_or_stale_validation'
      : 'review_remaining_criteria_and_attention',
    instruction: 'Reuse this gate result for planning. Do not repeat it without a material change or required checkpoint; no new approval or completion is implied.' };
}
