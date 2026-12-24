import type { EngineeringTask, EngineeringProjectLineage } from './contracts.js';
import { readEngineeringScope } from './store.js';

// A prior task is historical context, never a promoted rule or proof that its
// implementation was correct. Exact project and file overlap avoids copying
// another customer's business decisions or unrelated fuzzy search results.
export function relatedTaskHistory(tasks: readonly EngineeringTask[], taskKey: string, targetPaths: readonly string[]) {
  const identity = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const targets = new Set(targetPaths.map(identity));
  return tasks.filter(t => t.key !== taskKey && t.changedFiles.some(p => targets.has(identity(p))))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key))
    .slice(0, 5).map(t => ({
      taskKey: t.key, revision: t.revision, goal: t.goal.slice(0, 600), updatedAt: t.updatedAt,
      overlappingFiles: t.changedFiles.filter(p => targets.has(identity(p))),
      remainingRisks: t.remainingRisks.slice(0, 4),
      recordedDecisions: t.decisions.slice(0, 4),
      validationStatus: t.validations.map(v => ({ name: v.name, status: v.status })).slice(0, 6),
      authority: 'historical_context_only' as const
    }));
}

export async function discoverRelatedTaskHistory(lineage: EngineeringProjectLineage, taskKey: string, targetPaths: readonly string[]) {
  if (!targetPaths.length) return [];
  return relatedTaskHistory((await readEngineeringScope(lineage)).tasks, taskKey, targetPaths);
}

// Workbook provenance follows an exact target across refactors, not fuzzy
// project-wide matches. The newest explicit binding per path wins; the
// current bytes must still match before an inherited binding can be used.
export function relatedWorkbookBindings(tasks: readonly EngineeringTask[], taskKey: string, targetPaths: readonly string[]) {
  const identity = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const targets = new Set(targetPaths.map(identity));
  const bindings = new Map<string, EngineeringTask['workbookBindings'][number]>();
  for (const task of [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (task.key !== taskKey && !task.changedFiles.some(p => targets.has(identity(p)))
      && !task.implementationContract?.files.some(f => targets.has(identity(f.path)))) continue;
    for (const binding of task.workbookBindings) {
      const key = identity(binding.virtualPath);
      if (!bindings.has(key)) bindings.set(key, binding);
    }
  }
  return [...bindings.values()];
}

export async function discoverRelatedWorkbookBindings(lineage: EngineeringProjectLineage, taskKey: string, targetPaths: readonly string[]) {
  return relatedWorkbookBindings((await readEngineeringScope(lineage)).tasks, taskKey, targetPaths);
}
