import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Root } from '../../shared/types.js';
import { resolvePath } from '../../main/sandbox.js';
import { extractVisibleWorkbook, readWorkbookFile, workbookInventory } from '../knowledge/xlsx-workbook.js';
import type { ResolvedEngineeringLineage } from './lineage.js';
import { getEngineeringTasks } from './task-service.js';
import { checkImplementationContract } from './implementation-contract-service.js';
import { engineeringQualityGate } from './quality-gate.js';
import type { EngineeringTask } from './contracts.js';

// The scheduler is a project-bound, durable pull queue, not a second worker broker.
// A worker slot credential grants only queue operations, never filesystem/SQL permission.
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().min(1).max(128);
const key = z.string().min(1).max(160);
const note = z.string().trim().min(1).max(4000);
const sheetList = z.array(name).max(512);
const access = z.object({ runId: z.string().uuid(), access: sha });
const lease = z.string().uuid();
const visualReview = z.object({ id: name, note }).strict();
const analysisReport = z.object({
  findings: note, anchors: z.array(note).min(1).max(40),
  relatedSheets: sheetList, visuals: z.array(visualReview).max(500),
  // A related sheet is context, not necessarily a prerequisite. Require explicit directional
  // evidence before scheduling one selected sheet behind another.
  dependencies: z.array(z.object({ sheet: name, reason: note }).strict()).max(128).optional(),
  blockers: z.array(note).max(40)
}).strict();
const jobSpec = z.object({
  taskKey: key, sheets: sheetList.min(1), dependsOn: z.array(key).max(128),
  objective: note
}).strict();
export const orchestrationRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create'), workbookPath: z.string().min(1).max(4096),
    selectedSheets: sheetList.min(1), goal: note, workers: z.number().int().min(1).max(5).default(5) }).strict(),
  access.extend({ op: z.literal('status'), sheet: name.optional(), taskKey: key.optional() }).strict(),
  access.extend({ op: z.literal('claim') }).strict(),
  access.extend({ op: z.literal('submit_analysis'), lease, report: analysisReport }).strict(),
  access.extend({ op: z.literal('submit_implementation'), lease, summary: note }).strict(),
  access.extend({ op: z.literal('review_analysis'), sheet: name, accepted: z.boolean(), review: note }).strict(),
  access.extend({ op: z.literal('review_analysis_batch'), reviews: z.array(z.object({ sheet: name, accepted: z.boolean(), review: note }).strict()).min(1).max(20) }).strict(),
  access.extend({ op: z.literal('suggest_plan') }).strict(),
  access.extend({ op: z.literal('plan'), sharedContract: note, jobs: z.array(jobSpec).min(1).max(128) }).strict(),
  access.extend({ op: z.literal('admit') }).strict(),
  access.extend({ op: z.literal('review_implementation'), taskKey: key, accepted: z.boolean(), review: note }).strict(),
  access.extend({ op: z.literal('retry_implementation'), taskKey: key, stoppedWorkerConfirmed: z.literal(true), reason: note }).strict(),
  access.extend({ op: z.literal('recover'), lease, stoppedWorkerConfirmed: z.literal(true), reason: note }).strict(),
  access.extend({ op: z.literal('replace_slot'), slot: z.number().int().min(0).max(4), stoppedWorkerConfirmed: z.literal(true) }).strict(),
  access.extend({ op: z.literal('abandon'), stoppedWorkersConfirmed: z.literal(true), reason: note }).strict(),
  access.extend({ op: z.literal('finalize'), integrationReview: note }).strict()
]);
type Request = z.infer<typeof orchestrationRequestSchema>;
const state = z.enum(['pending', 'active', 'submitted', 'accepted', 'blocked']);
const assignment = z.object({ state, slot: z.number().int().nullable(), lease: lease.nullable(),
  attempts: z.number().int().nonnegative(), review: note.nullable() });
const sheetSchema = assignment.extend({
  name, assigned: z.boolean(), report: analysisReport.nullable()
}).strict();
const jobSchema = assignment.extend({
  ...jobSpec.shape, resources: z.array(z.string().min(1).max(8192)).max(128),
  basisHash: sha.nullable(), summary: note.nullable(), acceptedRevision: z.number().int().positive().nullable(),
  retry: z.boolean().default(false)
}).strict();
const runSchema = z.object({
  version: z.literal(1), id: z.string().uuid(), lineageKey: sha, leadDigest: sha,
  slotDigests: z.array(sha).min(1).max(5), workbookPath: z.string().min(1).max(4096),
  sourceHash: sha, excludedCount: z.number().int().nonnegative(),
  goal: note, sheets: z.array(sheetSchema).min(1).max(512),
  jobs: z.array(jobSchema).max(128), sharedContract: note.nullable(),
  integrationReview: note.nullable(), revision: z.number().int().positive(),
  admitted: z.boolean().default(false),
  phase: z.enum(['analysis', 'implementation', 'complete', 'abandoned'])
}).strict();
type Run = z.infer<typeof runSchema>;
type Job = z.infer<typeof jobSchema>;
type Assignment = z.infer<typeof assignment>;
type JobSpec = z.infer<typeof jobSpec>;
const catalogSchema = z.array(runSchema).max(100);
const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
let storeRoot = '';
const queues = new Map<string, Promise<void>>();
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const credential = () => randomBytes(32).toString('hex');
const initial = (): Assignment => ({ state: 'pending', slot: null, lease: null, attempts: 0, review: null });
function fail(message: string): never { throw new Error('ENGINEERING_ORCHESTRATION: ' + message); }

export function initEngineeringOrchestration(userDataDir: string): void {
  storeRoot = path.join(userDataDir, 'engineering-orchestration');
  queues.clear();
}
function catalogFile(lineage: string): string {
  if (!storeRoot) fail('orchestration store is not initialized');
  return path.join(storeRoot, sha.parse(lineage) + '.json');
}
async function readCatalog(lineage: string): Promise<Run[]> {
  try {
    const file = catalogFile(lineage);
    if ((await fs.stat(file)).size > MAX_CATALOG_BYTES) fail('project orchestration catalog exceeds its size limit');
    const runs = catalogSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
    if (runs.some(r => r.lineageKey !== lineage)) fail('persisted project identity mismatch');
    return runs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
async function writeCatalog(lineage: string, runs: Run[]): Promise<void> {
  const file = catalogFile(lineage);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const serialized = JSON.stringify(catalogSchema.parse(runs)) + '\n';
    if (Buffer.byteLength(serialized) > MAX_CATALOG_BYTES) fail('project orchestration catalog exceeds its size limit');
    await fs.writeFile(temp, serialized, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}
function serialize<T>(lineage: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(lineage) ?? Promise.resolve();
  const result = previous.then(fn);
  const tracked = result.then(() => undefined, () => undefined);
  queues.set(lineage, tracked);
  void tracked.finally(() => { if (queues.get(lineage) === tracked) queues.delete(lineage); });
  return result;
}
function publicRun(run: Run) {
  const { leadDigest: _lead, slotDigests: _slots, sheets, jobs, ...rest } = run;
  return { ...rest, workers: run.slotDigests.length,
    sheets: sheets.map(({ report, review, ...s }) => ({ ...s, hasReport: !!report, blockers: report?.blockers.length ?? 0, reviewed: !!review })),
    jobs: jobs.map(({ resources, summary, review, ...j }) => ({ ...j, resourceCount: resources.length, hasSummary: !!summary, reviewed: !!review })),
    progress: { visible: run.sheets.length, selected: run.sheets.filter(s => s.assigned).length,
      analyzed: run.sheets.filter(s => s.state === 'accepted').length,
      implemented: run.jobs.filter(j => j.state === 'accepted').length, jobs: run.jobs.length },
    limitations: ['Queue ownership protects claims and reports, not native shell/TFVC writes. Workers must edit only the contract scope; Lead independently inspects actual diff.',
      'Worker reports are semantic review, not machine proof. Final completion requires fresh per-task quality gates; SQL deployment and customer runtime may remain blocked.'] };
}
function principal(run: Run, supplied: string): number {
  const d = digest(supplied);
  if (d === run.leadDigest) return -1;
  const index = run.slotDigests.indexOf(d);
  if (index < 0) fail('invalid run access');
  return index;
}
function requireLead(slot: number) { if (slot !== -1) fail('Lead access required'); }
function requireWorker(slot: number) { if (slot < 0) fail('worker slot access required'); }
function workerBrief(run: Run, workspace: string, slot: number, workerAccess: string) {
  return { label: 'TLGP worker ' + (slot + 1), task:
    'LinkQ ERP Agent V2 worker slot ' + (slot + 1) + '. Project root: ' + workspace + '. Run ID: ' + run.id +
    '. Your queue access: ' + workerAccess + '. Before the first claim and each new assignment/wake, call engineering context with this exact top-level projectRoot, verify LinkQ profile and read its current policy and prepareSchema. If missing or mismatched, stop and report; do not infer target from cwd. Use engineering action orchestration, top-level projectRoot, item JSON with runId/access and op. ' +
    'Loop claim -> inspect/implement only the returned assignment -> submit with its lease -> claim again. ' +
    'Analysis: use workbook_inspect sheet mode and follow both text/visual offsets; read actual pictures/render where needed. ' +
    'Submit findings, cell anchors, exact visual IDs with notes, related visible sheets, directed dependencies with reasons, blockers. No edits in analysis. ' +
    'Implementation: use the claimed taskKey and frozen P3 contract, run contract_check(before) as your own caller, use your own patchPermit if returned, obey P0-P5, edit only reserved files, prepare SQL BACKUP/NEW but never execute writes. ' +
    'Do not run shared solution builds concurrently; Lead coordinates integration tests. Submit a factual summary, not a gate result. ' +
    'If claim returns no ready assignment, report blockers/phase to Lead and finish or yield to your native host. Never delegate or reveal queue access.' };
}
function ownsLease<T extends Assignment>(items: T[], slot: number, id: string): T {
  const row = items.find(x => x.slot === slot && x.lease === id && x.state === 'active');
  if (!row) fail('lease is stale or belongs to another slot');
  return row;
}
function assign<T extends Assignment>(row: T, slot: number): T {
  row.state = 'active'; row.slot = slot; row.lease = randomUUID(); row.attempts++; return row;
}
function unique(values: string[], label: string) {
  if (new Set(values).size !== values.length) fail('duplicate ' + label);
}
export function validateOrchestrationGraph(jobs: JobSpec[], assigned: string[]): void {
  unique(jobs.map(j => j.taskKey), 'task key');
  const names = jobs.flatMap(j => j.sheets);
  unique(names, 'assigned sheet');
  if (names.length !== assigned.length || names.some(n => !assigned.includes(n))) fail('jobs must cover exactly the selected sheets; context-only sheets cannot be implemented');
  const map = new Map(jobs.map(j => [j.taskKey, j]));
  const visiting = new Set<string>(), done = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) fail('dependency cycle: ' + id);
    if (done.has(id)) return;
    const job = map.get(id); if (!job) fail('unknown dependency: ' + id);
    unique(job.dependsOn, 'dependency'); visiting.add(id);
    job.dependsOn.forEach(visit);
    visiting.delete(id); done.add(id);
  };
  jobs.forEach(j => visit(j.taskKey));
}
/** Collapse strongly connected selected sheets into one job; then emit their dependency DAG.
 * Never infer direction from a title, cell proximity, or an undirected related-sheet link. */
function suggestJobs(run: Run): JobSpec[] {
  const selected = run.sheets.filter(s => s.assigned);
  const selectedNames = new Set(selected.map(s => s.name));
  const edges = new Map(selected.map(s => [s.name, (s.report?.dependencies ?? [])
    .map(d => d.sheet).filter(n => selectedNames.has(n))]));
  const reach = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (edges.get(from) ?? []).some(next => reach(next, target, seen));
  };
  const groups: string[][] = [];
  const assigned = new Set<string>();
  for (const s of selected) {
    if (assigned.has(s.name)) continue;
    const group = selected.map(x => x.name).filter(n => !assigned.has(n) && reach(s.name, n) && reach(n, s.name));
    group.forEach(n => assigned.add(n));
    groups.push(group);
  }
  if (groups.length > 128) fail('too many independent jobs; combine selected sheets into meaningful groups');
  const jobKeys = new Map(groups.flatMap((g, i) => g.map(n => [n, run.id + '-' + (i + 1)] as const)));
  return groups.map((sheets, i) => {
    const taskKey = run.id + '-' + (i + 1);
    return { taskKey, sheets, objective: 'Implement verified requirements for ' + sheets.join(', '),
      dependsOn: [...new Set(sheets.flatMap(n => edges.get(n) ?? []).map(n => jobKeys.get(n)!).filter(k => k !== taskKey))] };
  });
}
function validateReportedDependencies(run: Run, jobs: JobSpec[]): void {
  const bySheet = new Map(jobs.flatMap(j => j.sheets.map(s => [s, j] as const)));
  const byKey = new Map(jobs.map(j => [j.taskKey, j]));
  const depends = (job: JobSpec, target: string, seen = new Set<string>()): boolean => {
    if (job.taskKey === target) return true;
    if (seen.has(job.taskKey)) return false;
    seen.add(job.taskKey);
    return job.dependsOn.some(id => depends(byKey.get(id)!, target, seen));
  };
  for (const s of run.sheets.filter(s => s.assigned)) {
    const job = bySheet.get(s.name)!;
    for (const edge of s.report?.dependencies ?? []) {
      const prerequisite = bySheet.get(edge.sheet);
      if (prerequisite && !depends(job, prerequisite.taskKey)) fail('plan omits reviewed dependency: ' + s.name + ' -> ' + edge.sheet);
    }
  }
}
async function currentWorkbook(run: Run, roots: readonly Root[]) {
  const file = await resolvePath(roots, run.workbookPath);
  const bytes = await readWorkbookFile(file.real);
  if (createHash('sha256').update(bytes).digest('hex') !== run.sourceHash) fail('workbook changed; create a new run and review its scope again');
  return bytes;
}
function resources(task: EngineeringTask): string[] {
  const contract = task.implementationContract;
  if (!contract) fail('missing P3 contract');
  const files = contract.files.map(f => 'file:' + f.realIdentity);
  const sql = contract.databaseObjects.flatMap(o => {
    const db = contract.databaseIdentities.find(d => d.connection === o.connection && d.role === 'target');
    return db ? ['sql:' + JSON.stringify([db.server, db.database, o.schema, o.name].map(x => x.toLowerCase()))] : [];
  });
  return [...new Set([...files, ...sql])];
}
function contractFingerprint(task: EngineeringTask): string {
  // basisHash covers the reviewed requirements, not the captured plan or pre-code file hashes.
  // Bind the entire persisted contract, otherwise recapturing the same files could silently
  // replace a baseline while keeping the same requirement basis.
  return digest(JSON.stringify(task.implementationContract));
}
async function boundTask(resolved: ResolvedEngineeringLineage, run: Run, job: Job) {
  const task = (await getEngineeringTasks(resolved.lineage, [job.taskKey]))[0];
  if (!task?.implementationContractRequired || !task.implementationContract) fail('prepare and capture the P3 contract for ' + job.taskKey);
  if (!task.workbookBindings.some(b => b.virtualPath === run.workbookPath && b.sourceHash === run.sourceHash)) fail('task is not bound to this workbook revision');
  return task;
}
function acceptedGate(gate: Awaited<ReturnType<typeof engineeringQualityGate>>) {
  return gate.status === 'pass' && gate.assurance.machineVerified === true && gate.linkqChecklist?.rows.length === 30
    && gate.linkqChecklist.complete && gate.linkqChecklist.reviewCurrent;
}

export async function runEngineeringOrchestration(resolved: ResolvedEngineeringLineage, roots: readonly Root[], request: Request) {
  const lineage = resolved.lineage.key;
  return serialize(lineage, async () => {
    const runs = await readCatalog(lineage);
    if (request.op === 'create') {
      if (resolved.lineage.profile !== 'linkq') fail('LinkQ profile required');
      const file = await resolvePath(roots, request.workbookPath);
      if (!file.real.toLowerCase().endsWith('.xlsx')) fail('expected an XLSX workbook');
      const inventory = workbookInventory(await readWorkbookFile(file.real));
      unique(request.selectedSheets, 'selected sheet');
      unique(inventory.visible.map(s => s.name), 'visible sheet name');
      if (request.selectedSheets.some(n => !inventory.visible.some(s => s.name === n))) fail('selected sheet is not visible or does not exist');
      const leadAccess = credential(), workerAccess = Array.from({ length: request.workers }, credential);
      const run: Run = { version: 1, id: randomUUID(), lineageKey: lineage, leadDigest: digest(leadAccess),
        slotDigests: workerAccess.map(digest), workbookPath: file.virtual, sourceHash: inventory.sourceHash,
        excludedCount: inventory.excludedCount, goal: request.goal,
        sheets: inventory.visible.map(s => ({ ...initial(), name: s.name, assigned: request.selectedSheets.includes(s.name), report: null })),
        jobs: [], sharedContract: null, integrationReview: null, revision: 1, phase: 'analysis', admitted: false };
      if (runs.length >= 100) fail('project orchestration catalog capacity reached');
      await writeCatalog(lineage, [...runs, run]);
      return { run: publicRun(run), leadAccess, workerAccess,
        workerBriefs: workerAccess.map((token, slot) => workerBrief(run, resolved.workspace.virtual, slot, token)) };
    }
    const run = runs.find(r => r.id === request.runId);
    if (!run) fail('run not found in this project');
    const slot = principal(run, request.access);
    if (request.op === 'status') {
      if (request.sheet && request.taskKey) fail('select one detail at a time');
      if (request.sheet) {
        const sheet = run.sheets.find(s => s.name === request.sheet);
        if (!sheet) fail('unknown visible sheet');
        return { runId: run.id, sourceHash: run.sourceHash, sheet };
      }
      if (request.taskKey) {
        const job = run.jobs.find(j => j.taskKey === request.taskKey);
        if (!job) fail('unknown implementation task');
        return { runId: run.id, sourceHash: run.sourceHash, job };
      }
      const sourceCurrent = await currentWorkbook(run, roots).then(() => true, () => false);
      return { ...publicRun(run), sourceCurrent };
    }
    if (run.phase === 'complete' || run.phase === 'abandoned') fail('run already terminal');
    // A changed/missing workbook may prevent normal work, but must not permanently
    // lock an abandoned run. Release only after the Lead confirms workers stopped.
    if (request.op === 'abandon') {
      requireLead(slot);
      run.phase = 'abandoned'; run.integrationReview = request.reason; run.revision++;
      await writeCatalog(lineage, runs); return publicRun(run);
    }
    const bytes = await currentWorkbook(run, roots);
    const save = async () => { run.revision++; await writeCatalog(lineage, runs); };
    const view = async () => { await save(); return publicRun(run); };
    switch (request.op) {
      case 'claim': {
        requireWorker(slot);
        const active = [...run.sheets, ...run.jobs].find(x => x.state === 'active' && x.slot === slot);
        if (active) return { phase: run.phase, assignment: active, workbookPath: run.workbookPath, sourceHash: run.sourceHash, sharedContract: run.sharedContract };
        if (run.phase === 'analysis') {
          const next = run.sheets.find(s => s.state === 'pending' && s.assigned) ?? run.sheets.find(s => s.state === 'pending');
          if (!next) return { phase: run.phase, assignment: null, reason: 'No pending analysis; Lead must review submissions or plan.' };
          assign(next, slot); await save();
          return { phase: run.phase, assignment: next, workbookPath: run.workbookPath, sourceHash: run.sourceHash };
        }
        if (!run.admitted) return { phase: run.phase, assignment: null, reason: 'Lead must admit the entire P3 resource plan before any implementation.', waiting: ['P3 contracts and resource preflight not admitted'] };
        const waiting: string[] = [];
        for (const job of run.jobs.filter(j => j.state === 'pending')) {
          if (job.dependsOn.some(d => run.jobs.find(x => x.taskKey === d)?.state !== 'accepted')) continue;
          try {
            const task = await boundTask(resolved, run, job);
            const claims = resources(task);
            if (JSON.stringify(claims.sort()) !== JSON.stringify([...job.resources].sort())) {
              waiting.push(job.taskKey + ': scope differs from admitted plan'); continue;
            }
            const conflict = runs.flatMap(r => r.jobs.map(j => ({ run: r, job: j }))).find(x =>
              (x.run.id !== run.id || x.job.taskKey !== job.taskKey) &&
              (x.run.phase !== 'complete' && x.run.phase !== 'abandoned' && x.job.resources.length > 0) &&
              x.job.resources.some(c => claims.includes(c)));
            if (conflict) { waiting.push(job.taskKey + ': overlapping contract resource with ' + conflict.job.taskKey); continue; }
            if (job.retry) {
              if (contractFingerprint(task) !== job.basisHash || JSON.stringify(claims.sort()) !== JSON.stringify([...job.resources].sort())) {
                waiting.push(job.taskKey + ': recovery contract changed; Lead must reconcile'); continue;
              }
            } else {
              const before = await checkImplementationContract(resolved, task, roots, 'before');
              if (before.status !== 'ready_for_implementation') { waiting.push(job.taskKey + ': ' + before.blockers.join('; ')); continue; }
            }
            const latest = await boundTask(resolved, run, job);
            if (latest.revision !== task.revision || contractFingerprint(latest) !== contractFingerprint(task)) {
              waiting.push(job.taskKey + ': task changed during admission; retry with current evidence'); continue;
            }
            job.resources = claims; job.basisHash = contractFingerprint(task);
            assign(job, slot); await save();
            return { phase: run.phase, assignment: job, workbookPath: run.workbookPath, sourceHash: run.sourceHash, sharedContract: run.sharedContract };
          } catch (e) { waiting.push(job.taskKey + ': ' + (e instanceof Error ? e.message : String(e))); }
        }
        return { phase: run.phase, assignment: null, waiting, reason: 'No ready implementation; resolve contract/dependency conflicts or review submitted work.' };
      }
      case 'submit_analysis': {
        requireWorker(slot);
        const sheet = ownsLease(run.sheets, slot, request.lease);
        const inspected = extractVisibleWorkbook(bytes, sheet.name).sheets[0]!;
        unique(request.report.visuals.map(v => v.id), 'visual review');
        const ids = inspected.visuals.map(v => v.id);
        if (ids.length !== request.report.visuals.length || request.report.visuals.some(v => !ids.includes(v.id))) fail('review every actual visual ID exactly once');
        if (request.report.relatedSheets.some(n => !run.sheets.some(s => s.name === n))) fail('related sheet must be visible');
        const dependencies = request.report.dependencies ?? [];
        unique(dependencies.map(d => d.sheet), 'dependency sheet');
        if (dependencies.some(d => d.sheet === sheet.name || !run.sheets.some(s => s.name === d.sheet))) fail('dependency must identify another visible sheet');
        sheet.report = request.report; sheet.state = 'submitted'; await save();
        return { runId: run.id, phase: run.phase, sheet: sheet.name, state: sheet.state, revision: run.revision,
          remaining: run.sheets.filter(s => s.state === 'pending').length };
      }
      case 'review_analysis':
      case 'review_analysis_batch': {
        requireLead(slot);
        const reviews = request.op === 'review_analysis' ? [request] : request.reviews;
        unique(reviews.map(r => r.sheet), 'sheet review');
        for (const review of reviews) {
          const sheet = run.sheets.find(s => s.name === review.sheet);
          if (!sheet || sheet.state !== 'submitted' || !sheet.report) fail('sheet has no submitted review: ' + review.sheet);
          if (review.accepted && sheet.report.blockers.length) fail('unresolved sheet blockers; return for correction: ' + review.sheet);
          sheet.review = review.review; sheet.state = review.accepted ? 'accepted' : 'pending';
          sheet.slot = null; sheet.lease = null;
        }
        return view();
      }
      case 'suggest_plan': {
        requireLead(slot);
        if (run.phase !== 'analysis' || run.sheets.some(s => s.state !== 'accepted')) fail('all visible sheet reviews must be accepted before suggesting implementation jobs');
        const jobs = suggestJobs(run);
        validateOrchestrationGraph(jobs, run.sheets.filter(s => s.assigned).map(s => s.name));
        return { runId: run.id, jobs, review: 'Suggested from explicitly reviewed directional sheet dependencies; Lead must consolidate shared file/SQL resources and approve the shared contract before plan.' };
      }
      case 'plan': {
        requireLead(slot);
        if (run.sheets.some(s => s.state !== 'accepted') || run.jobs.some(j => j.attempts > 0)) fail('all visible sheet reviews must be accepted and no implementation claimed before planning');
        validateOrchestrationGraph(request.jobs, run.sheets.filter(s => s.assigned).map(s => s.name));
        validateReportedDependencies(run, request.jobs);
        if (request.jobs.some(j => runs.some(r => r.id !== run.id && r.jobs.some(old => old.taskKey === j.taskKey)))) fail('task keys must be unique to this project orchestration history');
        run.jobs = request.jobs.map(j => ({ ...initial(), ...j, resources: [], basisHash: null, summary: null, acceptedRevision: null, retry: false }));
        run.sharedContract = request.sharedContract; run.phase = 'implementation'; run.admitted = false; return view();
      }
      case 'admit': {
        requireLead(slot);
        if (run.phase !== 'implementation' || run.admitted || run.jobs.some(j => j.attempts > 0)) fail('plan is not awaiting initial resource admission');
        const reserved = new Map<string, string>();
        for (const other of runs.filter(r => r.id !== run.id && r.phase !== 'complete' && r.phase !== 'abandoned')) {
          for (const job of other.jobs) for (const resource of job.resources) reserved.set(resource, job.taskKey);
        }
        const claims = new Map<string, string[]>();
        const blockers: string[] = [];
        for (const job of run.jobs) {
          try {
            const task = await boundTask(resolved, run, job);
            const keys = resources(task);
            for (const resource of keys) {
              const owner = reserved.get(resource);
              if (owner) blockers.push(job.taskKey + ': overlapping contract resource with ' + owner + ' (' + resource + ')');
              else reserved.set(resource, job.taskKey);
            }
            claims.set(job.taskKey, keys);
          } catch (error) {
            blockers.push(job.taskKey + ': ' + (error instanceof Error ? error.message : String(error)));
          }
        }
        if (blockers.length) return { run: publicRun(run), blockers };
        // No implementation is dispatched until every contract has a disjoint scope.
        // A dependent job can refresh its pre-code evidence after its predecessor, but
        // cannot silently change these admitted resources.
        for (const job of run.jobs) job.resources = claims.get(job.taskKey)!;
        run.admitted = true;
        return view();
      }
      case 'submit_implementation': {
        requireWorker(slot);
        const job = ownsLease(run.jobs, slot, request.lease);
        job.summary = request.summary; job.state = 'submitted'; await save();
        return { runId: run.id, phase: run.phase, taskKey: job.taskKey, state: job.state, revision: run.revision };
      }
      case 'review_implementation': {
        requireLead(slot);
        const job = run.jobs.find(j => j.taskKey === request.taskKey);
        if (!job || !['submitted', 'blocked'].includes(job.state)) fail('implementation is not awaiting review');
        job.review = request.review;
        if (!request.accepted) { job.state = 'blocked'; return view(); }
        const task = await boundTask(resolved, run, job);
        if (contractFingerprint(task) !== job.basisHash || JSON.stringify(resources(task).sort()) !== JSON.stringify([...job.resources].sort())) fail('contract scope changed after claim; stop and reconcile before review');
        const gate = await engineeringQualityGate(resolved.lineage, job.taskKey, roots, resolved.workspace);
        if (!acceptedGate(gate) || contractFingerprint(gate.task) !== job.basisHash) { job.state = 'blocked'; await save(); return { run: publicRun(run), gate }; }
        job.state = 'accepted'; job.acceptedRevision = gate.task.revision; job.slot = null; job.lease = null;
        return view();
      }
      case 'recover': {
        requireLead(slot);
        const row = [...run.sheets, ...run.jobs].find(x => x.lease === request.lease && ['active', 'blocked', 'submitted'].includes(x.state));
        if (!row) fail('lease unavailable');
        if ('taskKey' in row) {
          // Do not release a file/SQL reservation after a partial implementation. The same
          // contract must be reconciled by Lead; no retry can capture a new baseline silently.
          row.state = 'blocked'; row.review = request.reason; return view();
        }
        row.state = 'pending'; row.slot = null; row.lease = null; row.review = request.reason;
        return view();
      }
      case 'replace_slot': {
        requireLead(slot);
        if (request.slot >= run.slotDigests.length) fail('unknown worker slot');
        if ([...run.sheets, ...run.jobs].some(x => x.state === 'active' && x.slot === request.slot)) fail('recover the active assignment before replacing its stopped worker');
        const workerAccess = credential();
        run.slotDigests[request.slot] = digest(workerAccess);
        await save();
        return { runId: run.id, slot: request.slot, workerAccess,
          workerBrief: workerBrief(run, resolved.workspace.virtual, request.slot, workerAccess) };
      }
      case 'retry_implementation': {
        requireLead(slot);
        const job = run.jobs.find(j => j.taskKey === request.taskKey);
        if (!job || job.state !== 'blocked' || !job.basisHash) fail('only a blocked, previously claimed implementation can be retried');
        // Keep the existing resource reservation and baseline. A retry may only finish the same
        // contract; Lead confirms the old worker stopped and reviewed any partial changes.
        job.state = 'pending'; job.slot = null; job.lease = null; job.retry = true; job.review = request.reason;
        return view();
      }
      case 'finalize': {
        requireLead(slot);
        if (run.phase !== 'implementation' || !run.jobs.length || run.jobs.some(j => j.state !== 'accepted')) fail('all implementation jobs must pass independent review');
        const stale: string[] = [];
        for (const job of run.jobs) {
          const task = await boundTask(resolved, run, job);
          if (task.revision !== job.acceptedRevision || contractFingerprint(task) !== job.basisHash) { stale.push(job.taskKey); continue; }
          const gate = await engineeringQualityGate(resolved.lineage, job.taskKey, roots, resolved.workspace);
          if (!acceptedGate(gate) || gate.task.revision !== job.acceptedRevision) stale.push(job.taskKey);
        }
        if (stale.length) {
          for (const job of run.jobs.filter(j => stale.includes(j.taskKey))) {
            job.state = 'blocked'; job.acceptedRevision = null; job.review = 'Final recheck failed; renew evidence and review without silently recapturing the baseline.';
          }
          await save();
          return { run: publicRun(run), blockers: stale.map(k => 'Final recheck failed: ' + k) };
        }
        await currentWorkbook(run, roots);
        run.integrationReview = request.integrationReview; run.phase = 'complete'; return view();
      }
    }
  });
}
