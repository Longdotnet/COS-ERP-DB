import { randomUUID } from 'node:crypto';
import type { Root } from '../../shared/types.js';
import { isContained, resolvePath } from '../../main/sandbox.js';
import { inspectVisibleWorkbookCached, readWorkbookFile } from '../knowledge/xlsx-workbook.js';
import { auditWorkbookSheets } from './tlgp-audit.js';
import type { ResolvedEngineeringLineage } from './lineage.js';
import type { EngineeringScopeSnapshot } from './contracts.js';
import { mutateEngineeringScope, readEngineeringScope } from './store.js';
import { engineeringQualityGate } from './quality-gate.js';
import { fileHash } from './implementation-contract-service.js';
import type { AdaptivePhasePlan, AdaptivePhaseRequest } from './adaptive-phase-schema.js';
import { assertPhaseScope, phaseError, phasePathKey, phaseRequirements } from './adaptive-phase-guard.js';
import { phaseEvidenceReuse, evaluatePhaseWatchdog } from './phase-efficiency.js';
import { getEngineeringPerformance } from './performance.js';
import { taskNext, nextFromGate } from './task-next.js';

type Create = Extract<AdaptivePhaseRequest, { op: 'create' }>;
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const sameSet = (a: readonly string[], b: readonly string[]) => unique(a) && unique(b) && a.length === b.length && a.every(x => b.includes(x));
const overlap = (a: readonly string[], b: readonly string[]) => a.some(x => b.some(y => phasePathKey(x) === phasePathKey(y)));
const taskKey = () => 'phase-' + randomUUID();
const now = () => new Date().toISOString();

export function validateAdaptivePhaseGraph(spec: Create) {
  if (!unique(spec.requirements.map(r => r.id)) || !unique(spec.requirements.map(r => r.text))) phaseError('Duplicate requirement id or text.');
  if (!unique(spec.phases.map(p => p.id))) phaseError('Duplicate phase id.');
  const byId = new Map(spec.phases.map(p => [p.id, p]));
  const allRequirements = spec.requirements.map(r => r.id);
  const business = spec.phases.filter(p => p.kind === 'business');
  const integration = spec.phases.filter(p => p.kind === 'integration');
  if (!business.length || integration.length !== 1) phaseError('Use business phases and one final integration phase.');
  if (!sameSet(business.flatMap(p => p.requirements), allRequirements)) phaseError('Business phases must partition every original requirement exactly once.');
  if (!sameSet(integration[0]!.requirements, allRequirements) || !sameSet(integration[0]!.dependsOn, business.map(p => p.id))) {
    phaseError('Integration must depend on every business phase and include every requirement for regression.');
  }
  if (business.some(p => p.files.some(f => !integration[0]!.files.some(x => phasePathKey(x) === phasePathKey(f))))) phaseError('Integration must cover all business phase files, including shared files.');
  const visiting = new Set<string>(), done = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) phaseError('Dependency cycle at ' + id);
    if (done.has(id)) return;
    const p = byId.get(id);
    if (!p) phaseError('Unknown dependency: ' + id);
    if (!unique(p.dependsOn) || !unique(p.requirements) || p.requirements.some(r => !allRequirements.includes(r))) phaseError('Invalid dependency/requirement list: ' + id);
    if (!unique(p.files.map(phasePathKey))) phaseError('Duplicate phase file: ' + id);
    visiting.add(id); p.dependsOn.forEach(visit); visiting.delete(id); done.add(id);
  };
  spec.phases.forEach(p => visit(p.id));
  if (spec.workbook) {
    if (!unique(spec.workbook.sheets)) phaseError('Duplicate assigned sheet.');
    if (spec.requirements.some(r => !r.sheet || !r.locator || !spec.workbook!.sheets.includes(r.sheet))) phaseError('Each workbook requirement must cite an assigned visible sheet and locator.');
    if (spec.workbook.sheets.some(sheet => !spec.requirements.some(r => r.sheet === sheet))) phaseError('Assigned sheet has no mapped requirement.');
  } else if (spec.requirements.some(r => r.sheet || r.locator)) phaseError('Workbook anchors require an exact workbook binding.');
}
async function loadWorkbook(roots: readonly Root[], binding: NonNullable<AdaptivePhasePlan['workbook']>) {
  const file = await resolvePath(roots, binding.path);
  if (!/\.xlsx$/i.test(file.real)) phaseError('Expected XLSX workbook.');
  const data = inspectVisibleWorkbookCached(await readWorkbookFile(file.real));
  if (data.inventory.sourceHash !== binding.sourceHash) phaseError('Workbook changed: explicitly reconcile the plan with the current document.');
  if (binding.sheets.some(s => !data.sheets.some(x => x.name === s))) phaseError('Phase plan references a non-visible sheet.');
  return { ...data, path: file.virtual };
}

export async function suggestAdaptivePhases(roots: readonly Root[], binding: NonNullable<AdaptivePhasePlan['workbook']>) {
  const data = await loadWorkbook(roots, binding);
  const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase().trim();
  // Section candidates are evidence, not an automatically inferred dependency graph.
  const sections = data.sheets.filter(s => binding.sheets.includes(s.name)).map(s => ({
    sheet: s.name, meaningfulCells: s.meaningfulCells, candidates: s.cells
      .filter(c => /^(?:(?:tab\b|luoi (?:danh sach|chi tiet)|thong tin (?:chung|header)|phan quyen|chuc nang)\b|(?:nguyen lieu|nguyen vat lieu|thanh pham)\s*:|nguyen vat lieu\s*[-–]\s*thanh pham$)/.test(norm(c.value)) && c.value.length <= 240)
      .map(c => ({ cell: c.ref, title: c.value })).slice(0, 50)
  }));
  const findings = auditWorkbookSheets(data.sheets, binding.sheets);
  return { path: data.path, sourceHash: data.inventory.sourceHash, visibleSheets: data.sheets.length, sections,
    findingCount: findings.length, findingAnchors: findings.slice(0, 30).map(f => ({ id: f.id, kind: f.kind, anchors: f.anchors.map(a => ({ sheet: a.sheet, cell: a.cell })) })),
    instruction: 'Use actual section/requirement anchors and reviewed dependency evidence to design business slices; share schema, keys, numbering and Save contract first. Do not assume one phase per worksheet or visual tab. Use one integration phase with all requirements. Run audit for full findings. This is not permission to edit.' };
}

function readyPhases(plan: AdaptivePhasePlan) {
  if (plan.status !== 'active' || plan.phases.some(p => p.state === 'in_progress')) return [];
  return plan.phases.filter(p => p.state === 'pending'
    && p.dependsOn.every(id => plan.phases.some(d => d.id === id && d.state === 'passed'))
    && !plan.phases.some(b => b.state === 'blocked' && overlap(b.files, p.files)));
}
function view(plan: AdaptivePhasePlan, phaseId?: string) {
  const active = plan.phases.find(p => p.state === 'in_progress');
  const ready = readyPhases(plan);
  const passed = plan.phases.filter(p => p.state === 'passed').length;
  const { requirements: _requirements, sharedContract: _shared, phases: _phases, ...summary } = plan;
  return { plan: { ...summary, requirementCount: plan.requirements.length, phases: plan.phases.map(p => ({
      id: p.id, title: p.title, kind: p.kind, taskKey: p.taskKey, attempt: p.attempt, state: p.state,
      dependsOn: p.dependsOn, requirementCount: p.requirements.length, blocker: p.blocker,
      checkpoint: p.checkpoint ? { acceptedAt: p.checkpoint.acceptedAt, taskRevision: p.checkpoint.taskRevision, reviewSteps: p.checkpoint.reviewSteps.slice(0, 800) } : null,
      historyCount: p.history.length
    })) }, progress: { passed, total: plan.phases.length, blocked: plan.phases.filter(p => p.state === 'blocked').length },
    active: active ? { id: active.id, title: active.title, taskKey: active.taskKey, attempt: active.attempt,
      files: active.files, acceptance: active.acceptance, dependsOn: active.dependsOn, requirements: phaseRequirements(plan, active), sharedContract: plan.sharedContract,
      workbook: plan.workbook, elapsedMs: active.startedAt ? Math.max(0, Date.now() - Date.parse(active.startedAt)) : 0 } : null,
    ...(phaseId ? { detail: { ...phaseAt(plan, phaseId), requirements: phaseRequirements(plan, phaseAt(plan, phaseId)), history: phaseAt(plan, phaseId).history.slice(-3) } } : {}),
    ready: ready.map(p => ({ id: p.id, title: p.title })),
    uiPlan: { explanation: plan.status === 'complete' ? 'All phases have verified checkpoints.' : plan.goal.slice(0, 1000),
      plan: plan.phases.map(p => ({ step: p.title, status: p.state === 'passed' ? 'completed' as const : p.state === 'in_progress' ? 'in_progress' as const : 'pending' as const,
        details: (p.state === 'blocked' ? 'BLOCKED: ' + p.blocker : p.state === 'passed' ? 'PASS — ' + p.checkpoint?.reviewSteps : p.acceptance).slice(0, 800) })) },
    limitations: ['Checkpoints are evidence of the accepted revision, not a guarantee that later overlapping changes preserve behavior. The integration gate covers all requirements. The existing patch boundary is not a global shell/TFVC interceptor.'] };
}
function planAt(snapshot: EngineeringScopeSnapshot, id: string) {
  const plan = snapshot.adaptivePhasePlans?.find(p => p.id === id);
  if (!plan) phaseError('Unknown phase plan: ' + id);
  return plan;
}
function phaseAt(plan: AdaptivePhasePlan, id: string) {
  const phase = plan.phases.find(p => p.id === id);
  if (!phase) phaseError('Unknown phase: ' + id);
  return phase;
}
async function activeView(resolved: ResolvedEngineeringLineage, roots: readonly Root[], snapshot: EngineeringScopeSnapshot, plan: AdaptivePhasePlan, phaseId?: string) {
  const result = view(plan, phaseId);
  if (!result.active) return result;
  const active = plan.phases.find(p => p.id === result.active!.id)!;
  const [reuse, performance, nextWork] = await Promise.all([
    phaseEvidenceReuse(resolved, roots, snapshot, plan),
    getEngineeringPerformance(resolved.lineage.key, result.active.taskKey, 100),
    taskNext(resolved, roots, result.active.taskKey, snapshot).catch(error => ({
      taskKey: result.active!.taskKey, navigationUnavailable: String(error),
      instruction: 'Use the existing task and contract state; do not reset preparation or assume acceptance.'
    }))
  ]);
  return { ...result, reuse, watchdog: evaluatePhaseWatchdog(active, snapshot, performance.invocations), nextWork };
}
function checkRevision(plan: AdaptivePhasePlan, revision: number) {
  if (plan.revision !== revision) phaseError('Plan revision changed; read status before retry.');
}
function writePlan(snapshot: EngineeringScopeSnapshot, plan: AdaptivePhasePlan) {
  return { ...snapshot, updatedAt: now(), adaptivePhasePlans: [...(snapshot.adaptivePhasePlans ?? []).filter(p => p.id !== plan.id), plan] };
}
async function captureFiles(resolved: ResolvedEngineeringLineage, roots: readonly Root[], paths: readonly string[]) {
  return Promise.all(paths.map(async p => {
    const file = await resolvePath(roots, p, { allowMissing: true, base: resolved.workspace.virtual });
    if (!isContained(resolved.workspace.real, file.real)) phaseError('File outside phase project: ' + p);
    return { path: file.virtual, sha256: await fileHash(file.real) };
  }));
}
function sameFiles(a: Awaited<ReturnType<typeof captureFiles>>, b: Awaited<ReturnType<typeof captureFiles>>) {
  return a.length === b.length && a.every(x => b.some(y => phasePathKey(x.path) === phasePathKey(y.path) && x.sha256 === y.sha256));
}
async function checkAcceptedBaseline(plan: AdaptivePhasePlan, resolved: ResolvedEngineeringLineage, roots: readonly Root[]) {
  const accepted = new Map<string, { path: string; sha256: string | null }>();
  const checkpoints = plan.phases.flatMap(p => p.checkpoint ? [p.checkpoint] : [])
    .sort((a,b) => a.acceptedAt.localeCompare(b.acceptedAt));
  for (const checkpoint of checkpoints) for (const f of checkpoint.files) {
    accepted.set(phasePathKey(f.path), { path: f.path, sha256: f.after });
  }
  // A blocked phase can contain partial edits; a reopened phase explicitly
  // invalidates its previous acceptance. Never compare those paths as PASS.
  for (const p of plan.phases) if (p.state === 'blocked' || (p.state === 'pending' && p.history.length)) {
    for (const f of p.files) accepted.delete(phasePathKey(f));
  }
  const expected = [...accepted.values()];
  if (!sameFiles(expected, await captureFiles(resolved, roots, expected.map(f => f.path)))) phaseError('Previously accepted source changed outside the recorded phase sequence. Reopen the affected phase with evidence.');
}

export async function runAdaptivePhase(resolved: ResolvedEngineeringLineage, roots: readonly Root[], request: AdaptivePhaseRequest) {
  const lineage = resolved.lineage;
  if (request.op === 'suggest') return suggestAdaptivePhases(roots, request.workbook);
  if (request.op === 'status') {
    const snapshot = await readEngineeringScope(lineage);
    if (request.phaseId && !request.id) phaseError('phaseId requires the plan id.');
    return request.id ? activeView(resolved, roots, snapshot, planAt(snapshot, request.id), request.phaseId) : { plans: (snapshot.adaptivePhasePlans ?? []).map(p => ({
      id: p.id, goal: p.goal, revision: p.revision, status: p.status, progress: view(p).progress, active: p.phases.find(x => x.state === 'in_progress')?.title ?? null
    })) };
  }
  if (request.op === 'create') {
    validateAdaptivePhaseGraph(request);
    const workbook = request.workbook ? await loadWorkbook(roots, request.workbook) : undefined;
    const phases = await Promise.all(request.phases.map(async p => ({ ...p, files: (await captureFiles(resolved, roots, p.files)).map(f => f.path),
      taskKey: taskKey(), attempt: 1, state: 'pending' as const, startedAt: null, blocker: null, checkpoint: null, history: [], retiredTaskKeys: [] })));
    const canonical = { ...request, phases, ...(workbook ? { workbook: { ...request.workbook!, path: workbook.path } } : {}) };
    validateAdaptivePhaseGraph(canonical);
    const { op: _op, ...spec } = canonical;
    const plan: AdaptivePhasePlan = { ...spec, revision: 1, status: 'active', updatedAt: now(), reason: null };
    const result = await mutateEngineeringScope(lineage, snapshot => {
      if (snapshot.adaptivePhasePlans?.some(p => p.id === plan.id)) phaseError('Plan id already exists; resume it instead of recreating.');
      for (const other of snapshot.adaptivePhasePlans ?? []) {
        if (other.status === 'active' && overlap(other.phases.flatMap(p => p.files), plan.phases.flatMap(p => p.files))) phaseError('Overlapping active plan: ' + other.id);
      }
      return writePlan(snapshot, plan);
    });
    return view(planAt(result, plan.id));
  }
  // Run a fresh real gate outside the store mutation. The transaction fences the
  // phase revision, task revision and file hashes again before persisting acceptance.
  let acceptance: { taskRevision: number; verificationIds: string[]; files: Awaited<ReturnType<typeof captureFiles>>; before: Map<string, string | null> } | undefined;
  const initial = await readEngineeringScope(lineage);
  const initialPlan = planAt(initial, request.id);
  checkRevision(initialPlan, request.expectedRevision);
  if (initialPlan.workbook && request.op !== 'abandon') await loadWorkbook(roots, initialPlan.workbook);
  if (request.op === 'checkpoint') {
    const phase = phaseAt(initialPlan, request.phaseId);
    if (phase.state !== 'in_progress' || initialPlan.status !== 'active') phaseError('Only the active phase can checkpoint.');
    const task = initial.tasks.find(t => t.key === phase.taskKey);
    if (!task?.implementationContractRequired || !task.implementationContract) phaseError('Missing task-bound implementation contract.');
    assertPhaseScope(initial, task, task.implementationContract.files.map(f => f.path));
    const gate = await engineeringQualityGate(lineage, phase.taskKey, roots, resolved.workspace);
    if (gate.status !== 'pass' || !gate.assurance.machineVerified || !gate.linkqChecklist?.complete) {
      return { ...view(initialPlan), checkpointAccepted: false, nextWork: nextFromGate(gate), gate: { status: gate.status, blockers: gate.blockers, attention: gate.attention,
        delivery: gate.linkqChecklist?.delivery, machineVerified: gate.assurance.machineVerified } };
    }
    const receipts = gate.assurance.commandVerifications.filter(v => v.status === 'current-pass' && v.verificationId);
    const behavior = gate.linkqChecklist.rows.find(r => r.id === 'Q27');
    if (behavior?.status !== 'reviewed' || !receipts.some(v => ['test', 'custom'].includes(v.purpose)
      && behavior.evidence.some(e => e.kind === 'verification' && e.id === v.verificationId))) {
      phaseError('A build alone does not establish phase behavior; run task-bound runtime tests and review Q27.');
    }
    const verificationIds = receipts.map(r => r.verificationId!);
    const scale = gate.assurance.scaleVerification.verificationId;
    if (scale && gate.assurance.scaleVerification.status === 'current-runtime') verificationIds.push(scale);
    const before = new Map(task.implementationContract.files.map(f => [phasePathKey(f.path), f.beforeSha256]));
    const files = await captureFiles(resolved, roots, phase.files);
    acceptance = { taskRevision: gate.task.revision, verificationIds: [...new Set(verificationIds)], files, before };
  }
  const result = await mutateEngineeringScope(lineage, async snapshot => {
    const original = planAt(snapshot, request.id);
    checkRevision(original, request.expectedRevision);
    const plan = structuredClone(original);
    if (plan.status !== 'active' && request.op !== 'reopen') phaseError('Phase plan is not active.');
    if (request.op === 'claim') {
      const active = plan.phases.find(p => p.state === 'in_progress');
      if (active) {
        if (request.phaseId && request.phaseId !== active.id) phaseError('Another phase is already active.');
        return snapshot; // idempotent resume, not a new task or a new baseline
      }
      const ready = readyPhases(plan);
      const phase = request.phaseId ? ready.find(p => p.id === request.phaseId) : ready[0];
      if (!phase) phaseError('No dependency-ready, non-overlapping phase. Resolve blockers first.');
      await checkAcceptedBaseline(plan, resolved, roots);
      phase.state = 'in_progress'; phase.startedAt = now();
    } else if (request.op === 'block') {
      const phase = phaseAt(plan, request.phaseId);
      if (phase.state !== 'in_progress') phaseError('Only active phase may be blocked.');
      phase.state = 'blocked'; phase.blocker = request.reason;
    } else if (request.op === 'resume') {
      const phase = phaseAt(plan, request.phaseId);
      if (phase.state !== 'blocked' || plan.phases.some(p => p.state === 'in_progress')) phaseError('Resume requires a blocked phase and no active phase.');
      if (!phase.dependsOn.every(id => phaseAt(plan, id).state === 'passed')) phaseError('Dependencies not passed.');
      phase.state = 'in_progress'; phase.blocker = null; phase.startedAt = now(); plan.reason = request.reason;
    } else if (request.op === 'checkpoint') {
      const phase = phaseAt(plan, request.phaseId);
      const task = snapshot.tasks.find(t => t.key === phase.taskKey);
      if (!acceptance || !task || phase.state !== 'in_progress' || task.revision !== acceptance.taskRevision) phaseError('Phase or task changed during the gate; retry with current evidence.');
      const files = await captureFiles(resolved, roots, acceptance.files.map(f => f.path));
      if (!sameFiles(files, acceptance.files)) phaseError('Implementation changed during checkpoint; rerun validation.');
      for (const id of acceptance.verificationIds) {
        const record = snapshot.verifications.find(v => v.id === id && v.taskKey === task.key && v.success);
        if (!record || record.taskRevision !== task.revision || !sameFiles(record.fileSnapshots, files)) phaseError('Validation receipt no longer matches all phase files.');
      }
      phase.checkpoint = { taskKey: task.key, taskRevision: task.revision, acceptedAt: now(), review: request.review, reviewSteps: request.reviewSteps,
        verificationIds: acceptance.verificationIds, files: files.map(f => ({ path: f.path, before: acceptance!.before.has(phasePathKey(f.path)) ? acceptance!.before.get(phasePathKey(f.path))! : f.sha256, after: f.sha256 })) };
      phase.state = 'passed'; phase.blocker = null;
      if (plan.phases.every(p => p.state === 'passed')) plan.status = 'complete';
    } else if (request.op === 'reopen') {
      if (plan.status === 'abandoned' || plan.phases.some(p => p.state === 'in_progress')) phaseError('Cannot reopen while a phase is active or plan abandoned.');
      if ((snapshot.adaptivePhasePlans ?? []).some(p => p.id !== plan.id && p.status === 'active' && overlap(p.phases.flatMap(x => x.files), plan.phases.flatMap(x => x.files)))) phaseError('Another active plan reserves these files.');
      const target = phaseAt(plan, request.phaseId);
      if (target.state !== 'passed') phaseError('Reopen is for an accepted phase; resume blocked work instead.');
      const affected = new Set([target.id]);
      let added = true;
      while (added) {
        added = false;
        for (const p of plan.phases) {
          if (affected.has(p.id)) continue;
          // Invalidate downstream or already accepted overlapping scope. Do not
          // invalidate a predecessor solely because it shares the form file.
          const downstream = p.dependsOn.some(d => affected.has(d));
          const laterOverlap = p.checkpoint && target.checkpoint && p.checkpoint.acceptedAt >= target.checkpoint.acceptedAt
            && overlap(p.files, plan.phases.filter(x => affected.has(x.id)).flatMap(x => x.files));
          if (downstream || laterOverlap) { affected.add(p.id); added = true; }
        }
      }
      for (const p of plan.phases.filter(x => affected.has(x.id))) {
        if (p.state === 'blocked') phaseError('Reconcile blocked downstream work before reopening accepted phase.');
        if (p.checkpoint) p.history.push(p.checkpoint);
        p.retiredTaskKeys.push(p.taskKey); p.taskKey = taskKey(); p.attempt++; p.state = 'pending';
        p.startedAt = null; p.blocker = null; p.checkpoint = null;
      }
      plan.status = 'active'; plan.reason = request.reason;
    } else if (request.op === 'abandon') {
      plan.status = 'abandoned'; plan.reason = request.reason;
    }
    plan.revision++; plan.updatedAt = now();
    return writePlan(snapshot, plan);
  });
  const saved = planAt(result, request.id);
  return { ...(request.op === 'claim' || request.op === 'resume' ? await activeView(resolved, roots, result, saved) : view(saved)), ...(request.op === 'checkpoint' ? { checkpointAccepted: true } : {}) };
}

