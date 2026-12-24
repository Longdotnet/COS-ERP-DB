import type { EngineeringTask, EngineeringProjectLineage, EngineeringScopeSnapshot } from './contracts.js';
import type { AdaptivePhasePlan } from './adaptive-phase-schema.js';
import { readEngineeringScope } from './store.js';
import type { EngineeringImplementationPlan } from './implementation-contract.js';

export const phasePathKey = (p: string) => process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p.replace(/\\/g, '/');
export function phaseError(message: string): never { throw new Error('LINKQ_ADAPTIVE_PHASE: ' + message); }
export function phaseRequirements(plan: AdaptivePhasePlan, phase: AdaptivePhasePlan['phases'][number]) {
  return phase.requirements.map(id => plan.requirements.find(r => r.id === id)!);
}
export function findPhaseOwner(snapshot: EngineeringScopeSnapshot, taskKey: string) {
  for (const plan of snapshot.adaptivePhasePlans ?? []) {
    const phase = plan.phases.find(p => p.taskKey === taskKey || p.retiredTaskKeys.includes(taskKey) || p.history.some(c => c.taskKey === taskKey));
    if (phase) return { plan, phase };
  }
  return undefined;
}

// The engineering contract remains the only file-patch grant. This guard only
// narrows it to a claimed phase, without affecting unrelated direct tasks.
export function assertPhaseScope(snapshot: EngineeringScopeSnapshot, task: EngineeringTask, paths: readonly string[]) {
  const owner = findPhaseOwner(snapshot, task.key);
  if (owner) {
    const { plan, phase } = owner;
    if (plan.status !== 'active' || phase.state !== 'in_progress' || phase.taskKey !== task.key) phaseError('Task does not own the current active phase: ' + task.key);
    const allowed = new Set(phase.files.map(phasePathKey));
    if (paths.some(p => !allowed.has(phasePathKey(p)))) phaseError('Contract exceeds the claimed phase files.');
    const requirements = phaseRequirements(plan, phase);
    const expected = new Set(requirements.map(r => r.text));
    if (task.requirements.length !== expected.size || new Set(task.requirements).size !== expected.size || task.requirements.some(r => !expected.has(r))) phaseError('Task requirements do not match the phase requirement partition.');
    if (plan.workbook && !task.workbookBindings.some(b => b.virtualPath === plan.workbook!.path && b.sourceHash === plan.workbook!.sourceHash)) {
      phaseError('Phase task must retain the exact original workbook binding.');
    }
  }
  for (const plan of snapshot.adaptivePhasePlans ?? []) {
    if (plan.status !== 'active' || plan.id === owner?.plan.id) continue;
    const reserved = new Set(plan.phases.flatMap(p => p.files.map(phasePathKey)));
    if (paths.some(p => reserved.has(phasePathKey(p)))) phaseError('File reserved by another active phase plan: ' + plan.id);
  }
  return owner;
}
export async function assertAdaptivePhaseScope(lineage: EngineeringProjectLineage, task: EngineeringTask, paths: readonly string[]) {
  return assertPhaseScope(await readEngineeringScope(lineage), task, paths);
}

export function assertPhaseContract(owner: ReturnType<typeof findPhaseOwner>, plan: EngineeringImplementationPlan, sourcePaths: readonly string[], plannedPaths: readonly string[]) {
  if (!owner) return;
  const { plan: phasePlan, phase } = owner;
  const covered = new Set([...sourcePaths, ...plannedPaths].map(phasePathKey));
  if (phase.files.some(p => !covered.has(phasePathKey(p)))) phaseError('Every phase file must be bound as current source evidence or a planned file.');
  if (phasePlan.workbook) {
    const review = plan.workbookReview.find(r => r.path === phasePlan.workbook!.path && r.sourceHash === phasePlan.workbook!.sourceHash);
    if (!review || phaseRequirements(phasePlan, phase).some(r => !review.requirementTrace?.some(t => t.requirement === r.text && t.sheet === r.sheet && t.locator === r.locator))) {
      phaseError('Phase trace must match the original workbook requirement anchors.');
    }
  }
}

