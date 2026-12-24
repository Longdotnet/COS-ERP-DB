import { createHash } from 'node:crypto';
import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import type { ResolvedEngineeringLineage } from './lineage.js';
import type { AdaptivePhasePlan } from './adaptive-phase-schema.js';
import type { EngineeringScopeSnapshot } from './contracts.js';
import { fileHash } from './implementation-contract-service.js';
import { readWorkbookFile } from '../knowledge/xlsx-workbook.js';
import { getEngineeringPerformance } from './performance.js';
import { findPhaseOwner } from './adaptive-phase-guard.js';
import { readEngineeringScope } from './store.js';

/** Reuse exact immutable evidence from accepted phases, not an old PASS.
 * All source bytes are checked live under the current approved project roots. */
export async function phaseEvidenceReuse(resolved: ResolvedEngineeringLineage, roots: readonly Root[], snapshot: EngineeringScopeSnapshot, plan: AdaptivePhasePlan) {
  const active = plan.phases.find(p => p.state === 'in_progress');
  if (!active) return null;
  const accepted = plan.phases.filter(p => p.state === 'passed' && p.checkpoint).sort((a,b) => b.checkpoint!.acceptedAt.localeCompare(a.checkpoint!.acceptedAt));
  const currentWorkbook = plan.workbook && accepted.length ? await (async () => {
    try {
      const file = await resolvePath(roots, plan.workbook!.path);
      return createHash('sha256').update(await readWorkbookFile(file.real)).digest('hex') === plan.workbook!.sourceHash;
    } catch { return false; }
  })() : null;
  const candidates = accepted.flatMap(p => {
    const checkpoint = p.checkpoint!;
    const task = snapshot.tasks.find(t => t.key === checkpoint.taskKey && t.revision === checkpoint.taskRevision);
    return task?.implementationContract ? [{ phaseId: p.id, task, contract: task.implementationContract }] : [];
  });
  const sources = new Map<string, { path: string; sha256: string; role: string; note: string; phaseId: string; classification?: string }>();
  const hashes = new Map<string, string | null>();
  for (const candidate of candidates) {
    for (const source of candidate.contract.sources) {
      if (sources.size >= 12) break;
      if (source.referenceRootIdentity || sources.has(source.realIdentity)) continue;
      // The analogue must still be a candidate for this phase; no cross-customer reuse.
      if (!['analogue','runtime','caller','target'].includes(source.role)) continue;
      try {
        const file = await resolvePath(roots, source.path);
        if (!isContained(resolved.workspace.real, file.real) || nativePathIdentity(file.real) !== source.realIdentity) continue;
        if (!hashes.has(source.realIdentity)) hashes.set(source.realIdentity, await fileHash(file.real));
        if (hashes.get(source.realIdentity) !== source.sha256) continue;
        const evidence = candidate.contract.plan.sourceEvidence.find(e => e.path === source.path && e.role === source.role);
        sources.set(source.realIdentity, { path: source.path, sha256: source.sha256, role: source.role,
          note: (evidence?.note ?? '').slice(0, 500), phaseId: candidate.phaseId, ...(evidence?.classification ? { classification: evidence.classification } : {}) });
      } catch { /* unavailable evidence must not be reused */ }
    }
  }
  const decisions = new Map<string, { phaseId: string; findingId: string; disposition: string; reason: string; evidence: unknown[] }>();
  if (currentWorkbook) for (const candidate of candidates) {
    const review = candidate.contract.plan.workbookReview.find(r => r.path === plan.workbook!.path && r.sourceHash === plan.workbook!.sourceHash);
    for (const decision of review?.auditDecisions ?? []) {
      if (decisions.size >= 20 || decisions.has(decision.findingId) || decision.disposition === 'deferred') continue;
      // Only self-contained workbook anchors or recorded decisions are candidates.
      // Live DB/source-dependent resolutions must be re-established in the new contract.
      if (decision.evidence.some(e => e.kind !== 'workbook' && e.kind !== 'recorded_decision')) continue;
      decisions.set(decision.findingId, { phaseId: candidate.phaseId, findingId: decision.findingId,
        disposition: decision.disposition, reason: decision.reason.slice(0, 800), evidence: decision.evidence });
    }
  }
  return { acceptedPhases: accepted.length, sourceCandidates: [...sources.values()], workbookCurrent: currentWorkbook,
    workbookDecisionCandidates: [...decisions.values()],
    instruction: 'Reuse current exact source anchors and reviewed decisions where applicable; no need to rediscover the same native API. Rebind evidence to this phase and review changed/affected requirements. These are candidates, not inherited checklist PASS. Recheck database, runtime, permission and current task acceptance.' };
}

type Invocation = Awaited<ReturnType<typeof getEngineeringPerformance>>['invocations'][number];
export function evaluatePhaseWatchdog(phase: AdaptivePhasePlan['phases'][number], snapshot: EngineeringScopeSnapshot, invocations: readonly Invocation[], at = Date.now()) {
  if (phase.state !== 'in_progress' || !phase.startedAt) return null;
  const started = Date.parse(phase.startedAt);
  const elapsedMs = Math.max(0, at - started);
  const calls = invocations.filter(r => Date.parse(r.startedAt) >= started);
  const task = snapshot.tasks.find(t => t.key === phase.taskKey);
  // Repeated success on the same name+source+revision is not new progress.
  const firstByProof = new Map<string, number>();
  const currentProofs = new Set<string>();
  for (const v of snapshot.verifications) {
    if (v.taskKey !== phase.taskKey || v.taskRevision!==task?.revision || !v.success || Date.parse(v.createdAt) < started) continue;
    const proof = JSON.stringify([v.name, v.kind, v.fileSnapshots]);
    currentProofs.add(proof);
    const time = Date.parse(v.createdAt);
    firstByProof.set(proof, Math.min(time, firstByProof.get(proof) ?? time));
  }
  const lastProgress = Math.max(started, ...firstByProof.values());
  const noNewProofMs = Math.max(0, at - lastProgress);
  const recent = calls.filter(r => at - Date.parse(r.startedAt) <= 10 * 60_000);
  const repeated: Array<{ action: string; count: number;patternLength?:number }> = [];
  for (const action of ['prepare','contract_check','quality_gate','checklist_put','task_next']) {
    const matching = recent.filter(r => r.action === action && (r.revision === null || r.revision === task?.revision));
    // Count a consecutive run of the same observed outcome for this action.
    // Before/after checks, changed blockers and successful progress must not
    // look like a loop merely because they use the same tool name.
    const latest = matching.at(-1);
    let count = 0;
    if (latest) for (const call of [...matching].reverse()) {
      if (call.outcomeSignature !== latest.outcomeSignature || call.success !== latest.success) break;
      count++;
    }
    if (count >= 3) repeated.push({ action, count });
    else {
      const signatures=matching.map(c=>c.outcomeSignature?c.outcomeSignature+':'+c.success:null);
      // Detect bounded repeated cycles, not arbitrary changed outcomes.
      for(let period=2;period<=4;period++){
        const tail=signatures.slice(-period*3);
        if(tail.length===period*3&&tail.every(Boolean)&&new Set(tail.slice(0,period)).size>1
          &&tail.every((v,i)=>v===tail[i%period])){
          repeated.push({action,count:tail.length,patternLength:period});break;
        }
      }
    }
  }
  const warnings: string[] = [];
  if (noNewProofMs >= 10 * 60_000) warnings.push('10 phút chưa có bằng chứng kiểm chứng mới ở revision hiện tại.');
  if (repeated.length) warnings.push('Lặp lại bước engineering với kết quả không đổi (lịch sử cũ có thể thiếu fingerprint): ' + repeated.map(r => r.action + ' ×' + r.count).join(', '));
  return { phaseId: phase.id, taskKey: phase.taskKey, elapsedMs, noNewProofMs, observedCalls: calls.length,
    successfulProofsAtCurrentRevision: currentProofs.size, repeated, warnings,
    next: warnings.length ? 'Đọc đúng blocker/delta hiện tại, tái sử dụng evidence còn hiệu lực, chạy test đúng phạm vi. Nếu thiếu quyết định hoặc triển khai SQL thì block phase có lý do; không reset task, không tiếp tục vòng review vô ích.' : 'Tiếp tục phạm vi phase hiện tại.',
    limitation: 'Advisory from recorded engineering calls and receipts; generic reads, model thinking and wall-clock agent execution are not fully observed. No timeout or automatic PASS.' };
}

export async function phaseWatchdogForTask(lineage: ResolvedEngineeringLineage['lineage'], taskKey: string) {
  const snapshot = await readEngineeringScope(lineage);
  const owner = findPhaseOwner(snapshot, taskKey);
  if (!owner || owner.phase.taskKey !== taskKey || owner.plan.status !== 'active' || owner.phase.state !== 'in_progress') return null;
  const performance = await getEngineeringPerformance(lineage.key, taskKey, 100);
  return evaluatePhaseWatchdog(owner.phase, snapshot, performance.invocations);
}

