import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { executeDatabaseAction } from '../../main/database/service.js';
import { verifyKnowledgeEvidence } from '../knowledge/service.js';
import { readKnowledgeScope } from '../knowledge/store.js';
import { readWorkbookFile } from '../knowledge/xlsx-workbook.js';
import { inspectAuditedWorkbook } from './tlgp-audit.js';
import { discoverRelatedWorkbookBindings } from './review-history.js';
import { assertAdaptivePhaseScope, assertPhaseContract } from './adaptive-phase-guard.js';
import type { EngineeringTask } from './contracts.js';
import { implementationContractRequestSchema, type DatabaseReconciliation, type DatabaseReconciliationRequest, type EngineeringImplementationContract, type EngineeringImplementationPlan } from './implementation-contract.js';
import { engineeringKnowledgeScope, type ResolvedEngineeringLineage } from './lineage.js';
import { engineeringReferenceKnowledgeScope, verifyEngineeringAuthorizedReference } from './reference-service.js';
import { engineeringDeliberationBasisHash, engineeringSolutionReviewBasisHash, getEngineeringTasks, putEngineeringTask } from './task-service.js';
import { detectMappedLinkqWorkspace } from './profiles/linkq.js';
import { isLinkqGeneratedAnalogue, linkqAnalogueKey } from './discovery.js';
import { namedSqlConstraints, sqlConstraintKey, sqlText } from './linkq-sql-style.js';
import { designerText, formBaseType, isMatchingDesigner, isWinFormsDesigner, maskSource, nativeDesignerFindings, sameFormBase } from './linkq-form-style.js';
import { privateStaticMethods, privateInstanceMethods, undeclaredNativeHelpers } from './linkq-native-reuse.js';
import { formDataAccessFindings, introducedFormDataAccess } from './linkq-form-data-access.js';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const identitySql = "SELECT DB_NAME() AS DatabaseName, CONVERT(nvarchar(256), SERVERPROPERTY('ServerName')) AS ServerName";
type DatabaseQuery = typeof executeDatabaseAction;
const digest = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

function cellPoint(ref: string): [number, number] | undefined {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(ref);
  if (!match) return;
  const col = [...match[1]!.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (col > 16384 || row > 1048576) return;
  return [col, row];
}
function locatorIncludes(locator: string, cell: string): boolean {
  const point = cellPoint(cell);
  if (!point) return false;
  for (const m of locator.matchAll(/(?<![A-Za-z0-9_])\$?[A-Z]{1,3}\$?[1-9]\d*(?:\s*[:–—-]\s*\$?[A-Z]{1,3}\$?[1-9]\d*)?(?![A-Za-z0-9_])/gi)) {
    const ends = m[0].split(/\s*[:–—-]\s*/);
    const a = cellPoint(ends[0]!), b = cellPoint(ends[1] ?? ends[0]!);
    if (a && b && point.every((value, i) => value >= Math.min(a[i]!, b[i]!) && value <= Math.max(a[i]!, b[i]!))) return true;
  }
  return false;
}

// Recompute from the actual bound workbook, not the agent's claimed list.
// The gate verifies coverage and evidence identity, not the semantic truth
// of a human/agent interpretation. Unrelated phase findings may be deferred
// with an explicit reason; they are not silently accepted or implemented.
export function workbookConsistencyBlockers(
  buffer: Buffer, review: EngineeringImplementationPlan['workbookReview'][number],
  plan: EngineeringImplementationPlan, task: Pick<EngineeringTask, 'decisions'>
): string[] {
  if (plan.mode === 'investigation' && !review.requirementTrace?.length) return [];
  const scope = [...new Set((review.requirementTrace ?? []).map(trace => trace.sheet))];
  const { inventory, sheets, findings } = inspectAuditedWorkbook(buffer, scope);
  if (inventory.sourceHash !== review.sourceHash) return ['LINKQ_TLGP_AUDIT: workbook changed.'];
  const decisions = review.auditDecisions ?? [];
  const byId = new Map(decisions.map(d => [d.findingId, d]));
  const expected = new Set(findings.map(f => f.id));
  const blockers: string[] = [];
  if (byId.size !== decisions.length) blockers.push('LINKQ_TLGP_AUDIT: duplicate finding decision.');
  const missing = findings.filter(f => !byId.has(f.id));
  if (missing.length) blockers.push('LINKQ_TLGP_AUDIT: ' + missing.length + ' findings require a recorded disposition. Run workbook_inspect mode audit for requirementTrace sheets. First IDs: ' + missing.slice(0, 6).map(f => f.id).join(', '));
  const knownSource = new Set(plan.sourceEvidence.map(s => s.path));
  const actualCells = new Map(sheets.map(s => [s.name, new Set(s.cells.map(c => c.ref))]));
  for (const decision of decisions) {
    if (!expected.has(decision.findingId)) { blockers.push('LINKQ_TLGP_AUDIT: unknown or out-of-scope finding ' + decision.findingId); continue; }
    for (const ref of decision.evidence) {
      const bound = ref.kind === 'workbook' ? actualCells.get(ref.sheet)?.has(ref.cell)
        : ref.kind === 'source' ? knownSource.has(ref.path)
        : ref.kind === 'database' ? plan.database.status === 'required' && plan.database.objects.some(o =>
            o.connection === ref.connection && o.schema === ref.schema && o.name === ref.name)
        : task.decisions.includes(ref.decision);
      if (!bound) blockers.push('LINKQ_TLGP_AUDIT: unbound resolution evidence for ' + decision.findingId);
    }
    // An unresolved missing formula must not be claimed as resolved merely
    // by citing the original cell that explicitly says it is unavailable.
    const finding = findings.find(f => f.id === decision.findingId)!;
    const touchesChange = (review.requirementTrace ?? []).some(trace => trace.disposition !== 'keep'
      && finding.anchors.some(a => a.sheet === trace.sheet && locatorIncludes(trace.locator, a.cell)));
    if (touchesChange && decision.disposition === 'deferred') {
      blockers.push('LINKQ_TLGP_AUDIT: deferred finding overlaps an implemented requirement: ' + decision.findingId);
    }
    if (finding.kind === 'missing_formula' && decision.disposition === 'resolved'
      && decision.evidence.every(ref => ref.kind === 'workbook' && finding.anchors.some(a => a.sheet === ref.sheet && a.cell === ref.cell))) {
      blockers.push('LINKQ_TLGP_AUDIT: missing formula needs independent evidence or a recorded decision: ' + decision.findingId);
    }
    if (touchesChange && decision.disposition === 'not_applicable'
      && decision.evidence.every(ref => ref.kind === 'workbook' && finding.anchors.some(a => a.sheet === ref.sheet && a.cell === ref.cell))) {
      blockers.push('LINKQ_TLGP_AUDIT: dismissing an overlapping finding requires independent evidence: ' + decision.findingId);
    }
  }
  return blockers;
}

async function contractFileBytes(real: string): Promise<Buffer | null> {
  let handle;
  try { handle = await fs.open(real, 'r'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_SOURCE_BYTES) throw new Error('Contract evidence must be a bounded regular file: ' + real);
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (before.size !== bytes.length || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size) {
      throw new Error('Contract evidence changed during capture: ' + real);
    }
    return bytes;
  } finally { await handle.close(); }
}
export async function fileHash(real: string): Promise<string | null> {
  const bytes = await contractFileBytes(real);
  return bytes === null ? null : digest(bytes);
}
function basis(task: EngineeringTask): string {
  // The implementation plan is stored separately; ordinary code/validation updates must not stale it.
  return digest(JSON.stringify({
    review: engineeringSolutionReviewBasisHash(task), deliberation: engineeringDeliberationBasisHash(task),
    solutionReviewStatus: task.solutionReviewStatus, solutionReviewRequired: task.solutionReviewRequired,
    prepared: task.prepared
  }));
}
export function implementationContractBasisCurrent(task: EngineeringTask): boolean {
  return task.implementationContract?.basisHash === basis(task);
}
async function captureDatabase(connection: string, expected: string, role: 'target' | 'reference', query: DatabaseQuery) {
  const result = await query({ action: 'query', connection, sql: identitySql });
  if (result.action !== 'query' || result.truncated || result.rows.length !== 1) throw new Error('Database identity query did not return one complete row.');
  const database = result.rows[0]?.DatabaseName, server = result.rows[0]?.ServerName;
  if (typeof database !== 'string' || typeof server !== 'string' || !server.trim()) throw new Error('Database identity query returned incomplete identity.');
  if (database.toUpperCase() !== expected.toUpperCase()) throw new Error('Database identity mismatch: expected ' + expected + ', actual ' + database + ' (' + connection + ').');
  return { connection: result.connection, database, server, role };
}

// Fingerprint the declared live objects, not table contents. Read-only catalog queries
// preserve compatibility with older SQL Server versions (no JSON or HASHBYTES size dependency).
async function captureDatabaseObjectSnapshot(
  object: { connection: string; schema: string; name: string },
  database: string, query: DatabaseQuery
) {
  const literal = (value: string) => "N'" + value.replaceAll("'", "''") + "'";
  const filter = 's.name = ' + literal(object.schema) + ' AND o.name = ' + literal(object.name);
  const label = object.schema + '.' + object.name;
  const read = async (sql: string) => {
    const result = await query({ action: 'query', connection: object.connection, sql });
    if (result.action !== 'query' || result.truncated || result.database.toUpperCase() !== database.toUpperCase()) {
      throw new Error('Incomplete or wrong-database catalog evidence: ' + label);
    }
    return result.rows;
  };
  const rows = await read(`SELECT o.type AS ObjectType, m.definition AS Definition,
    DATALENGTH(m.definition) AS DefinitionBytes, m.uses_ansi_nulls AS AnsiNulls,
    m.uses_quoted_identifier AS QuotedIdentifier, sy.base_object_name AS SynonymTarget
    FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
    LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
    LEFT JOIN sys.synonyms sy ON sy.object_id = o.object_id
    WHERE ${filter} AND o.is_ms_shipped = 0`);
  if (rows.length !== 1 || typeof rows[0]?.ObjectType !== 'string') throw new Error('Missing or ambiguous SQL object: ' + label);
  const row = rows[0]!;
  const type = String(row.ObjectType).trim();
  if (!['U', 'P', 'V', 'FN', 'IF', 'TF', 'TR', 'SN'].includes(type)) throw new Error('Unsupported SQL object type: ' + label);
  if (type !== 'U' && type !== 'SN' && (typeof row.Definition !== 'string'
      || String(Buffer.byteLength(row.Definition, 'utf16le')) !== String(row.DefinitionBytes))) {
    throw new Error('SQL definition missing or truncated: ' + label);
  }
  if (type === 'SN' && typeof row.SynonymTarget !== 'string') throw new Error('Synonym target unavailable: ' + label);
  const columns = await read(`SELECT c.column_id, c.name, ts.name AS type_schema,
    t.name AS type_name, c.max_length, c.precision, c.scale, c.is_nullable, c.collation_name,
    c.is_identity, c.is_computed, dc.definition AS default_definition, cc.definition AS computed_definition
    FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
    JOIN sys.columns c ON c.object_id = o.object_id
    JOIN sys.types t ON t.user_type_id = c.user_type_id
    JOIN sys.schemas ts ON ts.schema_id = t.schema_id
    LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
    LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
    WHERE ${filter} ORDER BY c.column_id`);
  if (type === 'U' && !columns.length) throw new Error('Table columns unavailable: ' + label);
  return { row, columns, sha256: digest(JSON.stringify({ row, columns })) };
}

async function captureDatabaseObject(object: { connection: string; schema: string; name: string }, database: string, query: DatabaseQuery) {
  const { sha256,row } = await captureDatabaseObjectSnapshot(object, database, query);
  const definition=boundedProcedureDefinition(row);
  return { connection: object.connection, schema: object.schema, name: object.name, sha256, ...(definition?{definition}:{}) };
}

function boundedProcedureDefinition(row:Awaited<ReturnType<typeof captureDatabaseObjectSnapshot>>['row']){
  return String(row.ObjectType).trim()==='P'&&typeof row.Definition==='string'&&row.Definition.length<=256*1024?row.Definition:undefined;
}
const sameDatabaseObject = (a: {connection:string;schema:string;name:string}, b: {connection:string;schema:string;name:string}) =>
  a.connection === b.connection && a.schema === b.schema && a.name === b.name;
type DatabaseDrift = Pick<DatabaseReconciliationRequest, 'connection'|'schema'|'name'|'beforeSha256'|'observedSha256'> & {
  compatibility: 'additive_columns' | 'review_required'; addedColumns: string[];
};

// Older contracts contain only the exact catalog hash. Reconstruct the old
// table snapshot from an unchanged prefix, never from guessed column names.
// Defaults/nullable columns do not prove positional INSERT or SELECT * safety;
// the owning session still needs to review affected consumers.
function additiveColumns(snapshot: Awaited<ReturnType<typeof captureDatabaseObjectSnapshot>>, previous: string): string[] {
  if (String(snapshot.row.ObjectType).trim() !== 'U') return [];
  for (let count = snapshot.columns.length - 1; count > 0; count--) {
    if (digest(JSON.stringify({row:snapshot.row,columns:snapshot.columns.slice(0,count)})) !== previous) continue;
    const added = snapshot.columns.slice(count);
    if (added.every(c => typeof c.name === 'string' && c.is_identity === false && c.is_computed === false
      && (c.is_nullable === true || typeof c.default_definition === 'string')
      && !['timestamp','rowversion'].includes(String(c.type_name).toLowerCase()))) return added.map(c => String(c.name));
    break;
  }
  return [];
}

// A changed procedure is not an additive schema change. The supplied old
// definition must reproduce the original digest, including its SET options
// and columns; a conservative signature check rejects changed interfaces.
// Business/permission semantics still require the recorded review and tests.
function reviewedModule(snapshot: Awaited<ReturnType<typeof captureDatabaseObjectSnapshot>>, previous: string, definition?: string): boolean {
  if (!definition || String(snapshot.row.ObjectType).trim() !== 'P' || typeof snapshot.row.Definition !== 'string') return false;
  const old = {...snapshot.row, Definition:definition,
    DefinitionBytes: typeof snapshot.row.DefinitionBytes === 'string' ? String(Buffer.byteLength(definition,'utf16le')) : Buffer.byteLength(definition,'utf16le')};
  if (digest(JSON.stringify({row:old,columns:snapshot.columns})) !== previous) return false;
  const signature = (text:string) => /^\s*(?:CREATE(?:\s+OR\s+ALTER)?|ALTER)\s+PROC(?:EDURE)?\s+([\s\S]*?)^\s*AS\s*$/im.exec(text)?.[1]?.trim();
  const before = signature(definition);
  return Boolean(before && before === signature(snapshot.row.Definition));
}

export function reviewBlockers(task: EngineeringTask): string[] {
  const blockers: string[] = [];
  if (!task.prepared) blockers.push('Run prepare before designing the implementation.');
  if (task.openQuestions.length) blockers.push('Resolve outstanding task questions first.');
  if (task.solutionReviewRequired && (task.solutionReviewStatus !== 'reviewed'
    || task.solutionReviewBasisHash !== engineeringSolutionReviewBasisHash(task)
    || !task.solutionReviewSummary.trim()
    || task.requirements.some(requirement => !task.requirementComparisons.some(c => c.requirement === requirement
      && c.status !== 'investigate' && c.proposedDisposition !== 'investigate')))) blockers.push('Complete the current requirement comparison and solution review.');
  if (task.solutionFindings.some(f => ((f.disposition === 'decision_required' || f.disposition === 'must_address' || f.disposition === 'investigate') && f.decision === 'pending')
    || (f.disposition === 'must_address' && f.decision === 'rejected'))) blockers.push('Resolve material findings before implementation.');
  if (task.deliberationStatus === 'pending' || task.deliberationBasisHash !== engineeringDeliberationBasisHash(task)) {
    blockers.push('Complete the existing deliberation decision on the current basis using task_put and the current revision (pending or stale basis).');
  }
  if (task.deliberationStatus === 'not_required') {
    const fields = [
      !task.deliberationSummary.trim() && 'nonempty deliberationSummary',
      task.solutionOptions.length && 'empty solutionOptions',
      task.selectedOptionKey && 'null selectedOptionKey',
      task.deliberationQuestion.trim() && 'empty deliberationQuestion',
      task.deliberationTriggers.length && 'empty deliberationTriggers'
    ].filter(Boolean);
    if (fields.length) blockers.push('Deliberation not_required requires: ' + fields.join(', ') + '.');
  } else if (task.deliberationStatus === 'decided') {
    const fields = [
      (task.solutionOptions.length < 2 || new Set(task.solutionOptions.map(o => o.key)).size !== task.solutionOptions.length) && '2–3 distinct solutionOptions',
      (!task.selectedOptionKey || !task.solutionOptions.some(o => o.key === task.selectedOptionKey)) && 'selectedOptionKey matching an option',
      !task.deliberationDecisionNote.trim() && 'deliberationDecisionNote',
      !task.deliberationQuestion.trim() && 'deliberationQuestion',
      !task.deliberationTriggers.length && 'deliberationTriggers',
      !task.deliberationSummary.trim() && 'deliberationSummary',
      task.solutionOptions.some(o => !o.tradeoffs.length || (o.key !== task.selectedOptionKey && !o.rejectedReason.trim())) && 'tradeoffs for each option and rejectedReason for alternatives'
    ].filter(Boolean);
    if (fields.length) blockers.push('Deliberation decided requires: ' + fields.join(', ') + '.');
  }
  return blockers;
}

// Review evidence describing the old implementation must be verified BEFORE edits.
// Only receipts for exact planned source bytes can stand as historical evidence
// after edits. Other evidence retains the ordinary live freshness requirement.
async function verifyPreCodeEvidence(
  resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[],
  files: EngineeringImplementationContract['files'],
  historical:EngineeringImplementationContract['preCodeEvidence']=[]
): Promise<EngineeringImplementationContract['preCodeEvidence']> {
  const localScope = engineeringKnowledgeScope(resolved.lineage);
  const grouped = new Map<string, Map<string, { evidenceId: string; contentHash: string }>>();
  const add = (scope: string, ref: { evidenceId: string; contentHash: string }) => {
    const group = grouped.get(scope) ?? new Map();
    group.set(ref.evidenceId + ':' + ref.contentHash, { evidenceId: ref.evidenceId, contentHash: ref.contentHash });
    grouped.set(scope, group);
  };
  for (const ref of [...task.evidence, ...task.analogueEvidence]) add(localScope, ref);
  for (const ref of [
    ...task.referenceAnalogueEvidence,
    ...task.requirementComparisons.flatMap(c => [...c.currentEvidence, ...c.referenceEvidence]),
    ...task.solutionFindings.flatMap(f => f.evidence),
    ...task.solutionOptions.flatMap(o => o.evidence)
  ]) {
    if (ref.origin === 'current_project' && ref.referenceRootIdentity === null) add(localScope, ref);
    else if (ref.origin === 'authorized_reference' && ref.referenceRootIdentity
      && task.authorizedReferences.some(r => r.rootIdentity === ref.referenceRootIdentity)) {
      add(engineeringReferenceKnowledgeScope(ref.referenceRootIdentity), ref);
    } else throw new Error('Invalid pre-code review evidence provenance.');
  }
  if ([...grouped.values()].reduce((sum, refs) => sum + refs.size, 0) > 512) throw new Error('Pre-code review evidence exceeds bounded capture; narrow task scope.');
  const receipts: EngineeringImplementationContract['preCodeEvidence'] = [];
  for (const [scope, refs] of grouped) {
    // On journal-backed resume only, already captured original planned-file
    // evidence is historical. The planned current bytes are checked separately
    // against the server-owned journal. All other dependencies stay live.
    const items = [...refs.values()].filter(ref=>scope!==localScope||!historical.some(h=>
      h.evidenceId===ref.evidenceId&&h.contentHash===ref.contentHash&&files.some(f=>f.realIdentity===h.realIdentity&&f.beforeSha256===h.sourceHash)));
    const snapshot = await readKnowledgeScope(scope);
    const indexed = new Map(snapshot.evidence.map(item => [item.id, item]));
    for (let offset = 0; offset < items.length; offset += 20) {
      const batch = items.slice(offset, offset + 20);
      const checked = await verifyKnowledgeEvidence({ scope, evidence: batch }, roots);
      if (!checked.allCurrent) throw new Error('Pre-code review evidence stale or unavailable; refresh review.');
      if (scope !== localScope) continue;
      for (const ref of batch) {
        const item = indexed.get(ref.evidenceId);
        if (!item || item.kind !== 'source' || !item.locator.path || item.contentHash !== ref.contentHash) continue;
        const file = await resolvePath(roots, item.locator.path);
        const planned = files.find(f => f.realIdentity === nativePathIdentity(file.real));
        if (planned && planned.beforeSha256 === item.sourceHash) {
          receipts.push({ ...ref, realIdentity: planned.realIdentity, sourceHash: item.sourceHash });
        }
      }
    }
  }
  return receipts;
}

export async function putImplementationContract(
  resolved: ResolvedEngineeringLineage, raw: unknown, roots: readonly Root[], query: DatabaseQuery = executeDatabaseAction
) {
  const input = implementationContractRequestSchema.parse(raw);
  const task = (await getEngineeringTasks(resolved.lineage, [input.taskKey]))[0];
  if (!task || task.revision !== input.expectedRevision) throw new Error('ENGINEERING_CONTRACT_REVISION: reload the current task.');
  if (!task.implementationContractRequired) throw new Error('Implementation contract is not enabled for this task; prepare a mapped LinkQ task.');
  if (task.changedFiles.length) throw new Error('The pre-code contract must be recorded before implementation files are reported.');
  if (task.implementationContract) {
    const prior = await checkImplementationContract(resolved, task, roots, 'before', query);
    if (prior.blockers.some(message => message.startsWith('Planned file changed before implementation') || message.startsWith('Planned file unavailable'))) {
      throw new Error('Cannot replace the pre-code baseline after a planned file changed. Review the existing contract and record scope changes explicitly.');
    }
  }
  const blockers = reviewBlockers(task);
  if (blockers.length) throw new Error(blockers.join(' '));
  const plan = input.plan;
  const phaseOwner = await assertAdaptivePhaseScope(resolved.lineage, task, []);
  if (task.workbookBindings.length && (plan.mode !== 'investigation' || phaseOwner)) {
    if (!task.requirements.length) throw new Error('LINKQ_TLGP_TRACE: record explicit scoped workbook requirements before implementation.');
    const covered = new Set<string>();
    const sourcePaths = new Set([...plan.sourceEvidence.map(s => s.path), ...plan.files.map(f => f.path)]);
    const planned = new Set(plan.files.map(f => f.path));
    for (const review of plan.workbookReview) {
      const binding = task.workbookBindings.find(b => b.virtualPath === review.path && b.sourceHash === review.sourceHash);
      if (!binding) throw new Error('LINKQ_TLGP_TRACE: trace must use a task-bound workbook.');
      for (const trace of review.requirementTrace ?? []) {
        if (!task.requirements.includes(trace.requirement) || !binding.visibleSheets.includes(trace.sheet)) {
          throw new Error('LINKQ_TLGP_TRACE: unknown scoped requirement or non-visible sheet: ' + trace.sheet);
        }
        const comparison = task.requirementComparisons.find(c => c.requirement === trace.requirement);
        if (!comparison || comparison.proposedDisposition !== trace.disposition) throw new Error('LINKQ_TLGP_TRACE: disposition must match reviewed requirement comparison: ' + trace.requirement);
        if (trace.sourcePaths.some(p => !sourcePaths.has(p))) throw new Error('LINKQ_TLGP_TRACE: unbound source or planned path: ' + trace.requirement);
        if (trace.databaseObjects.some(o => plan.database.status !== 'required' || !plan.database.objects.some(d =>
          d.connection === o.connection && d.schema === o.schema && d.name === o.name))) {
          throw new Error('LINKQ_TLGP_TRACE: unbound database object: ' + trace.requirement);
        }
        if (!trace.sourcePaths.length && !trace.databaseObjects.length) throw new Error('LINKQ_TLGP_TRACE: map a requirement to actual source or database evidence: ' + trace.requirement);
        if (trace.disposition !== 'keep' && !trace.sourcePaths.some(p => planned.has(p))) throw new Error('LINKQ_TLGP_TRACE: implementation must map to a planned change: ' + trace.requirement);
        covered.add(trace.requirement);
      }
    }
    const missing = task.requirements.filter(r => !covered.has(r));
    if (missing.length) throw new Error('LINKQ_TLGP_TRACE: missing requirement mapping: ' + missing.slice(0, 5).join('; '));
  }
  if (plan.mode === 'reference_port' || task.authorizedReferences.some(r => r.role === 'implementation_reference')) {
    for (const addition of plan.additions) {
      const proof = addition.scopeProof;
      const finding = proof && task.solutionFindings.find(f => f.key === proof.findingKey);
      const addressed = finding?.disposition === 'must_address' || (proof?.basis === 'explicit_user_scope' && finding?.disposition === 'decision_required');
      const accepted = finding?.decision === 'accepted' || (proof?.basis !== 'explicit_user_scope' && finding?.decision === 'not_required');
      if (!proof || !finding || !addressed || !accepted || !finding.evidence.length
        || !finding.affectedRequirements.some(r => task.requirements.includes(r))) {
        throw new Error('Reference-port addition requires a reviewed, in-scope evidence-backed finding (not an advisory risk): ' + addition.symbol);
      }
      if (proof.basis === 'reference_behavior' && !finding.evidence.some(e => e.origin === 'authorized_reference')) {
        throw new Error('Reference behavior addition requires evidence from the designated reference: ' + addition.symbol);
      }
      if (proof.basis === 'required_target_incompatibility' && !finding.evidence.some(e => e.origin === 'current_project')) {
        throw new Error('Target incompatibility addition requires current-project evidence: ' + addition.symbol);
      }
    }
  }
  const references = [];
  for (const ref of task.authorizedReferences) {
    const checked = await verifyEngineeringAuthorizedReference(ref, roots);
    if (!checked.current) throw new Error('Authorized reference unavailable: ' + ref.virtualPath);
    references.push({ ...checked, identity: ref.rootIdentity });
  }
  const current = resolved.workspace.real;
  const sources: EngineeringImplementationContract['sources'] = [];
  const sourceKeys = new Set<string>();
  for (const evidence of plan.sourceEvidence) {
    const file = await resolvePath(roots, evidence.path);
    const realIdentity = nativePathIdentity(file.real);
    const ref = references.find(item => isContained(item.real, file.real));
    const inTarget = isContained(current, file.real);
    if (!inTarget && !ref) throw new Error('Contract evidence outside current project or explicit reference: ' + evidence.path);
    if (ref && evidence.role !== 'analogue') throw new Error('Reference files may only be classified as analogues: ' + evidence.path);
    if (evidence.role === 'analogue' && !evidence.classification) throw new Error('Classify each analogue: ' + evidence.path);
    const key = realIdentity + ':' + evidence.role;
    if (sourceKeys.has(key)) throw new Error('Duplicate source evidence: ' + evidence.path);
    sourceKeys.add(key);
    const sha256 = await fileHash(file.real);
    if (!sha256) throw new Error('Missing source evidence: ' + evidence.path);
    sources.push({ path: file.virtual, realIdentity, sha256, role: evidence.role, referenceRootIdentity: ref?.identity ?? null });
  }
  if (!sources.some(s => s.role === 'target' && !s.referenceRootIdentity)) throw new Error('Read the exact current target (or new-project owning configuration).');
  if (!sources.some(s => s.role === 'tfvc' && !s.referenceRootIdentity)) throw new Error('Bind the current TFVC source evidence and record pending changes in the TFVC note.');
  if (plan.mode !== 'sql_only' && plan.mode !== 'investigation') {
    if (!plan.owningProject) throw new Error('Identify the owning csproj.');
    const project = await resolvePath(roots, plan.owningProject);
    if (!isContained(current, project.real) || path.extname(project.real).toLowerCase() !== '.csproj'
      || !sources.some(s => s.realIdentity === nativePathIdentity(project.real) && s.role === 'runtime')) throw new Error('Bind the exact owning csproj as runtime evidence.');
    if (!sources.some(s => s.role === 'caller' && !s.referenceRootIdentity)) throw new Error('Read the current caller/lifecycle before planning implementation.');
  }
  const analogues = sources.filter(s => s.role === 'analogue');
  const independentKeys = new Set(analogues.map(s => linkqAnalogueKey(s.realIdentity)));
  const targetKeys = new Set(sources.filter(s => s.role === 'target' || s.role === 'caller')
    .map(s => linkqAnalogueKey(s.realIdentity)));
  if (analogues.some(s => isLinkqGeneratedAnalogue(s.path)
    || (!s.referenceRootIdentity && targetKeys.has(linkqAnalogueKey(s.realIdentity))))) {
    throw new Error('Target/caller and generated files are supporting evidence, not independent analogues.');
  }
  if (references.length) {
    for (const ref of references) if (!analogues.some(s => s.referenceRootIdentity === ref.identity)) throw new Error('Read the exact designated reference: ' + ref.virtual);
    if (!analogues.some(s => !s.referenceRootIdentity) && plan.mode !== 'new_customer') throw new Error('Read a current-project analogue or counterpart.');
  } else if (Math.min(independentKeys.size, new Set(analogues.map(s => s.sha256)).size) < 3
    && !(plan.analogueException && ['sql_only', 'investigation'].includes(plan.mode))) {
    throw new Error('Read at least three independent current-project analogue files (distinct contents).');
  }
  if (new Set(analogues.map(s => s.sha256)).size > 7) throw new Error('Use at most seven independent implementation analogues.');
  if (['reference_port', 'new_customer'].includes(plan.mode) && !references.length) throw new Error('Port/new-customer mode requires an explicit authorized reference.');
  // Existing prepared knowledge references must still be live; the contract adds exact file evidence.
  if ([...task.analogueEvidence, ...task.referenceAnalogueEvidence].some(ref =>
    !task.analogueAssessments.some(a => a.evidenceId === ref.evidenceId && a.contentHash === ref.contentHash))) {
    throw new Error('Classify the existing prepared analogue evidence first.');
  }
  if (plan.workbookReview.length !== task.workbookBindings.length) throw new Error('Record review of every task-bound workbook.');
  for (const binding of task.workbookBindings) {
    const review = plan.workbookReview.find(r => r.path === binding.virtualPath && r.sourceHash === binding.sourceHash);
    if (!review || new Set(review.reviewedSheets).size !== binding.visibleSheets.length
      || review.reviewedSheets.length !== binding.visibleSheets.length
      || binding.visibleSheets.some(sheet => !review.reviewedSheets.includes(sheet))) throw new Error('Review all and only visible sheets of ' + binding.virtualPath);
    const workbook = await resolvePath(roots, binding.virtualPath);
    const bytes = await readWorkbookFile(workbook.real);
    if (digest(bytes) !== binding.sourceHash) throw new Error('Task workbook changed; re-prepare.');
    const auditBlockers = workbookConsistencyBlockers(bytes, review, plan, task);
    if (auditBlockers.length) throw new Error(auditBlockers.join(' '));
  }
  const files: EngineeringImplementationContract['files'] = [];
  for (const item of plan.files) {
    const file = await resolvePath(roots, item.path, { allowMissing: item.action === 'create', base: resolved.workspace.virtual });
    if (!isContained(current, file.real) || references.some(ref => isContained(ref.real, file.real))) throw new Error('Planned change outside writable target or inside read-only reference: ' + item.path);
    const realIdentity = nativePathIdentity(file.real);
    if (files.some(f => f.realIdentity === realIdentity)) throw new Error('Duplicate planned change: ' + item.path);
    const bytes = await contractFileBytes(file.real);
    const beforeSha256 = bytes === null ? null : digest(bytes);
    if ((item.action === 'create') !== (beforeSha256 === null)) throw new Error('Planned action does not match existing file state: ' + item.path);
    if (item.action !== 'create' && !sources.some(s => s.realIdentity === realIdentity)) throw new Error('Read existing file before planning its modification or deletion: ' + item.path);
    const beforeSqlConstraintKeys = item.action === 'modify' && bytes && /\.sql$/i.test(file.virtual)
      && ['sql', 'metadata'].includes(item.layer)
      ? namedSqlConstraints(sqlText(bytes)).map(d => sqlConstraintKey(d.schema, d.table, d.name, d.type))
      : undefined;
    const beforeDesignerFindingKeys = item.action === 'modify' && bytes && item.layer === 'form' && isWinFormsDesigner(file.virtual)
      ? nativeDesignerFindings(designerText(bytes)).map(f => f.key) : undefined;
    const formScope = item.layer === 'form' || /^frm[^\\/]*\.cs$/i.test(path.basename(file.virtual))
      || (plan.form.kind !== 'none' && sources.some(s=>s.realIdentity===realIdentity&&s.role==='target'));
    const beforePrivateStaticMethods = formScope && /\.cs$/i.test(file.virtual)
      && !isLinkqGeneratedAnalogue(file.virtual) && item.action !== 'delete'
      ? bytes ? privateStaticMethods(designerText(bytes)) : [] : undefined;
    const beforeFormDataAccessKeys = beforePrivateStaticMethods !== undefined
      ? bytes ? formDataAccessFindings(designerText(bytes)).map(f => f.key) : [] : undefined;
    const beforePrivateInstanceMethods = beforePrivateStaticMethods !== undefined
      ? bytes ? privateInstanceMethods(designerText(bytes)) : [] : undefined;
    files.push({ path: file.virtual, realIdentity, beforeSha256, action: item.action, layer: item.layer,
      beforeSqlConstraintKeys, beforeDesignerFindingKeys, beforePrivateStaticMethods, beforePrivateInstanceMethods, beforeFormDataAccessKeys });
  }
  if (plan.mode !== 'investigation' && !task.workbookBindings.length) {
    const inherited = await discoverRelatedWorkbookBindings(resolved.lineage, task.key, files.map(f => f.path));
    if (inherited.length) throw new Error('LINKQ_TLGP_BINDING: exact target has prior workbook provenance; prepare with the target paths or explicit current workbook: ' + inherited.map(b => b.virtualPath).join(', '));
  }
  await assertAdaptivePhaseScope(resolved.lineage, task, files.map(f => f.path));
  assertPhaseContract(phaseOwner, plan, sources.map(s => s.path), files.map(f => f.path));
  if (plan.mode === 'investigation' ? files.length !== 0 : files.length === 0) throw new Error('Investigation must have no changes; implementation must list exact planned files.');
  if (plan.mode === 'investigation' && Object.values(plan.layerDecisions).some(item => item.disposition === 'apply')) {
    throw new Error('Investigation cannot authorize implementation layers.');
  }
  if (plan.mode === 'sql_only' && (plan.database.status !== 'required' || plan.form.kind !== 'none'
    || plan.layerDecisions.csharp.disposition === 'apply' || plan.layerDecisions.sharedFramework.disposition === 'apply')) {
    throw new Error('SQL-only mode requires database evidence and cannot plan C# or form changes.');
  }
  const planned = async (filePath: string, action?: string) => {
    const f = await resolvePath(roots, filePath, { allowMissing: true, base: resolved.workspace.virtual });
    return files.find(item => item.realIdentity === nativePathIdentity(f.real) && (!action || item.action === action));
  };
  if (plan.form.kind === 'new') {
    const { code, designer, resource } = plan.form;
    if (!/\.cs$/i.test(code) || !/\.designer\.cs$/i.test(designer) || !/\.resx$/i.test(resource)
      || code.slice(0, -3).toLowerCase() !== designer.slice(0, -12).toLowerCase()
      || code.slice(0, -3).toLowerCase() !== resource.slice(0, -5).toLowerCase()
      || (await planned(code, 'create'))?.layer !== 'form'
      || (await planned(designer, 'create'))?.layer !== 'form'
      || (await planned(resource, 'create'))?.layer !== 'form') {
      throw new Error('New WinForms form requires matching planned .cs/.Designer.cs/.resx files.');
    }
  }
  // A template is a real same-family triplet, not a free-text promise or
  // three independent analogues. Freeze companion bytes with the contract.
  const templateTargets = new Set<string>();
  for (const template of plan.nativeFormTemplates ?? []) {
    const targetDesigner = await planned(template.designer);
    if (!targetDesigner || targetDesigner.action === 'delete' || targetDesigner.layer !== 'form'
        || !isWinFormsDesigner(targetDesigner.path) || templateTargets.has(targetDesigner.realIdentity)) {
      throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: bind one template to each planned Designer: ' + template.designer);
    }
    templateTargets.add(targetDesigner.realIdentity);
    const code = await resolvePath(roots, template.codeTemplate, { base: resolved.workspace.virtual });
    const designer = await resolvePath(roots, template.designerTemplate, { base: resolved.workspace.virtual });
    const resource = await resolvePath(roots, template.resourceTemplate, { base: resolved.workspace.virtual });
    const codeId = nativePathIdentity(code.real);
    const codeIndex = sources.findIndex((s, i) => s.realIdentity === codeId && s.role === 'analogue'
      && plan.sourceEvidence[i]?.classification === 'convention');
    const codeSource = sources[codeIndex];
    if (!codeSource || !/\.cs$/i.test(code.real) || isWinFormsDesigner(code.real)
        || !isWinFormsDesigner(designer.real)
        || nativePathIdentity(designer.real).replace(/\.designer\.cs$/i, '') !== codeId.replace(/\.cs$/i, '')
        || !/\.resx$/i.test(resource.real)
        || nativePathIdentity(resource.real).replace(/\.resx$/i, '') !== codeId.replace(/\.cs$/i, '')) {
      throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: select a bound convention analogue and its matching Designer/resource triplet.');
    }
    const templateBytes = await contractFileBytes(code.real);
    const baseType = templateBytes && formBaseType(designerText(templateBytes), path.basename(code.real, path.extname(code.real)));
    if (!templateBytes || digest(templateBytes) !== codeSource.sha256 || !baseType) {
      throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: template code is stale or does not declare a partial form base type.');
    }
    for (const companion of [designer, resource]) {
      const identity = nativePathIdentity(companion.real);
      if (files.some(f => f.realIdentity === identity || f.realIdentity === codeId)) {
        throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: template triplet must remain immutable.');
      }
      const bytes = await contractFileBytes(companion.real);
      if (!bytes) throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: companion file missing: ' + companion.virtual);
      if (companion === designer && !isMatchingDesigner(designerText(bytes), path.basename(code.real, path.extname(code.real)))) {
        throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: template Designer must declare the matching partial class and InitializeComponent.');
      }
      const sha256 = digest(bytes);
      const previous = sources.find(s => s.realIdentity === identity);
      if (previous && previous.sha256 !== sha256) throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: companion changed: ' + companion.virtual);
      if (!previous) sources.push({ path: companion.virtual, realIdentity: identity, sha256,
        role: 'runtime', referenceRootIdentity: codeSource.referenceRootIdentity });
    }
    targetDesigner.nativeFormTemplate = { code: codeSource.path, designer: designer.virtual, resource: resource.virtual, baseType };
  }
  if (sources.length > 32) throw new Error('Bound source and template evidence exceeds 32 files; split independent form work.');
  for (const file of files) {
    if (file.action !== 'create' || file.layer !== 'form' || !isWinFormsDesigner(file.path)) continue;
    if (!templateTargets.has(file.realIdentity)) {
      throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: new Designer requires a bound native template triplet: ' + file.path);
    }
    const stem = file.realIdentity.replace(/\.designer\.cs$/i, '');
    if (!files.some(f => f.realIdentity === stem + '.cs' && f.action === 'create' && f.layer === 'form')
      || !files.some(f => f.realIdentity === stem + '.resx' && f.action === 'create' && f.layer === 'form')) {
      throw new Error('LINKQ_NATIVE_FORM_TEMPLATE: new Designer requires planned matching code and resource files: ' + file.path);
    }
  }
  for (const file of files) {
    const csharpFile = /\.(cs|csproj|sln|slnx|props|targets|resx)$/i.test(file.path);
    if (csharpFile && plan.mode === 'sql_only') {
      throw new Error('SQL-only mode cannot plan C# or project/resource changes: ' + file.path);
    }
    if (csharpFile && !['form', 'framework', 'configuration', 'test'].includes(file.layer)) {
      throw new Error('C# or project/resource file has an incompatible layer: ' + file.path);
    }
    if (/\.(cs|resx)$/i.test(file.path) && file.layer === 'configuration') {
      throw new Error('C# source/resource cannot be classified as configuration: ' + file.path);
    }
    if (csharpFile && file.layer === 'test' && sources.some(s => s.realIdentity === file.realIdentity && ['target', 'caller'].includes(s.role))) {
      throw new Error('Production C# target/caller cannot be reclassified as a test artifact: ' + file.path);
    }
    if (csharpFile && file.layer === 'configuration' && plan.layerDecisions.csharp.disposition !== 'apply' && plan.layerDecisions.sharedFramework.disposition !== 'apply') {
      throw new Error('C# project configuration change requires a C# or shared-framework layer decision: ' + file.path);
    }
    if (/\.sql$/i.test(file.path) && !['sql', 'metadata', 'test'].includes(file.layer)) {
      throw new Error('SQL file must be classified in the SQL, metadata or test layer: ' + file.path);
    }
    const layer = file.layer === 'metadata' ? 'metadata' : file.layer === 'sql' ? 'sql'
      : file.layer === 'form' ? 'csharp' : file.layer === 'framework' ? 'sharedFramework' : null;
    if (layer && plan.layerDecisions[layer].disposition !== 'apply') throw new Error('Planned file contradicts layer decision: ' + file.path);
  }
  if (plan.layerDecisions.metadata.disposition === 'apply' || plan.layerDecisions.sql.disposition === 'apply' || files.some(f => f.layer === 'sql' || f.layer === 'metadata')) {
    if (plan.database.status !== 'required') throw new Error('SQL/metadata changes require a verified database identity.');
    if (plan.sqlDelivery.kind !== 'scripts') throw new Error('SQL/metadata changes require separate BACKUP and NEW script delivery.');
  }
  if (plan.sqlDelivery.kind === 'scripts') {
    const backup = await planned(plan.sqlDelivery.backup), next = await planned(plan.sqlDelivery.newScript);
    if (!backup || !next || backup.realIdentity === next.realIdentity || !/\.sql$/i.test(backup.path) || !/\.sql$/i.test(next.path)
      || !['sql', 'metadata'].includes(backup.layer) || !['sql', 'metadata'].includes(next.layer)
      || backup.action === 'delete' || next.action === 'delete') throw new Error('Plan distinct SQL BACKUP and NEW files.');
  }
  const databaseIdentities: EngineeringImplementationContract['databaseIdentities'] = [];
  const databaseObjects: EngineeringImplementationContract['databaseObjects'] = [];
  if (plan.database.status === 'required') {
    if (plan.database.connections.filter(db => db.role === 'target').length !== 1) throw new Error('Exactly one explicit target database is required.');
    if (new Set(plan.database.connections.map(db => db.connection.toLowerCase())).size !== plan.database.connections.length) throw new Error('Duplicate database connection.');
    for (const db of plan.database.connections) {
      if (!plan.database.objects.some(o => o.connection === db.connection)) throw new Error('Bind live SQL object evidence for ' + db.connection);
      databaseIdentities.push(await captureDatabase(db.connection, db.expectedDatabase, db.role, query));
    }
    const seen = new Set<string>();
    for (const object of plan.database.objects) {
      const db = plan.database.connections.find(item => item.connection === object.connection);
      if (!db) throw new Error('SQL object connection is not declared: ' + object.connection);
      const key = JSON.stringify([object.connection, object.schema, object.name]).toLowerCase();
      if (seen.has(key)) throw new Error('Duplicate SQL object evidence: ' + object.name);
      seen.add(key);
      databaseObjects.push(await captureDatabaseObject(object, db.expectedDatabase, query));
    }
  }
  const preCodeEvidence = await verifyPreCodeEvidence(resolved, task, roots, files);
  const contract: EngineeringImplementationContract = { version: 1, basisHash: basis(task),
    capturedAt: new Date().toISOString(), plan, sources, files, databaseIdentities, databaseObjects, preCodeEvidence };
  const saved = await putEngineeringTask(resolved.lineage, { key: task.key, expectedRevision: input.expectedRevision }, { implementationContract: contract });
  return { task: saved, status: 'ready_for_implementation', limitations: ['Core captured declared source bytes, planned files, database identities and SQL definitions/columns. Runtime/TFVC notes, completeness of evidence, business interpretation, metadata rows, keys/indexes and style still require agent review. No global write interceptor.'] };
}

export async function checkImplementationContract(
  resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[], phase: 'before' | 'after',
  query: DatabaseQuery = executeDatabaseAction,
  resumeExpected?:ReadonlyMap<string,string|null>,
  databaseReview?:readonly DatabaseReconciliationRequest[]
): Promise<{ status: 'not_required' | 'ready_for_implementation' | 'review_ready' | 'blocked'; blockers: string[]; codeReview?: string[]; semanticReviewPaths?: string[]; databaseDrift?:DatabaseDrift[]; databaseReconciliations?:DatabaseReconciliation[] }> {
  if (!task.implementationContractRequired) return await detectMappedLinkqWorkspace(resolved.workspace.real)
    ? { status: 'blocked', blockers: ['Mapped LinkQ task requires prepare and a pre-code implementation contract.'] }
    : { status: 'not_required', blockers: [] };
  const contract = task.implementationContract;
  if (!contract) return { status: 'blocked', blockers: ['Missing LinkQ pre-code implementation contract.'] };
  const blockers: string[] = [];
  const databaseDrift:DatabaseDrift[]=[];
  const databaseReconciliations:DatabaseReconciliation[]=[];
  if(databaseReview && (phase!=='before'||!resumeExpected))
    return {status:'blocked',blockers:['Database reconciliation requires journal-backed recovery.']};
  if(resumeExpected&&(phase!=='before'||resumeExpected.size!==contract.files.length||contract.files.some(f=>!resumeExpected.has(f.realIdentity))))
    return {status:'blocked',blockers:['Invalid internal patch journal scope.']};
  const codeReview: string[] = [];
  const semanticReviewPaths = new Set<string>();
  if (contract.basisHash !== basis(task)) blockers.push('Implementation contract is stale: task requirements, review, references or decisions changed.');
  if (phase === 'before') blockers.push(...reviewBlockers(task));
  if (phase === 'before') {
    try {
      const owner = await assertAdaptivePhaseScope(resolved.lineage, task, contract.files.map(f => f.path));
      assertPhaseContract(owner, contract.plan, contract.sources.map(s => s.path), contract.files.map(f => f.path));
    } catch (error) { blockers.push(error instanceof Error ? error.message : String(error)); }
    try { await verifyPreCodeEvidence(resolved, task, roots, contract.files,resumeExpected?contract.preCodeEvidence:[]); }
    catch (error) { blockers.push(error instanceof Error ? error.message : String(error)); }
  }
  const actualChanges = new Set<string>();
  const plannedByIdentity = new Map(contract.files.map(f => [f.realIdentity, f]));
  // Read immutable, explicitly bound SQL source only when an introduced name needs
  // evidence. An edited source or unrelated table cannot justify its own new name.
  let sourceConstraintKeys: Set<string> | undefined;
  const readSourceConstraintKeys = async () => {
    if (sourceConstraintKeys) return sourceConstraintKeys;
    const keys = new Set<string>();
    for (const [index, source] of contract.sources.entries()) {
      const classification = contract.plan.sourceEvidence[index]?.classification;
      if (!/\.sql$/i.test(source.path) || plannedByIdentity.has(source.realIdentity)
        || (source.role !== 'target' && !(source.role === 'analogue'
          && (classification === 'convention' || classification === 'business_rule')))) continue;
      const file = await resolvePath(roots, source.path);
      if (nativePathIdentity(file.real) !== source.realIdentity) throw new Error('SQL source identity changed: ' + source.path);
      const bytes = await contractFileBytes(file.real);
      if (!bytes || digest(bytes) !== source.sha256) throw new Error('SQL source content changed: ' + source.path);
      for (const d of namedSqlConstraints(sqlText(bytes))) {
        if (d.schema && d.table) keys.add(sqlConstraintKey(d.schema, d.table, d.name, d.type));
      }
    }
    sourceConstraintKeys = keys;
    return keys;
  };
  for (const file of contract.files) {
    try {
      const current = await resolvePath(roots, file.path, { allowMissing: true });
      if (!isContained(resolved.workspace.real, current.real) || nativePathIdentity(current.real) !== file.realIdentity) throw new Error('path identity changed');
      const hash = await fileHash(current.real);
      if (hash !== file.beforeSha256) actualChanges.add(file.realIdentity);
      if (phase === 'before' && hash !== (resumeExpected?resumeExpected.get(file.realIdentity):file.beforeSha256))
        blockers.push((resumeExpected?'Planned file changed outside recorded patch journal: ':'Planned file changed before implementation check: ') + file.path);
      if (phase === 'after' && hash !== file.beforeSha256 && ((file.action === 'delete') !== (hash === null))) blockers.push('Actual file operation does not match plan: ' + file.path);
      const formScope = file.layer==='form' || /^frm[^\\/]*\.cs$/i.test(path.basename(file.path))
        || (contract.plan.form.kind!=='none'&&contract.sources.some(s=>s.realIdentity===file.realIdentity&&s.role==='target'));
      if (phase === 'after' && hash && hash!==file.beforeSha256 && formScope && /\.cs$/i.test(file.path) && !isLinkqGeneratedAnalogue(file.path)) {
        const bytes = await contractFileBytes(current.real);
        if (!bytes || digest(bytes) !== hash) throw new Error('C# changed during native helper review');
        const sourceText=designerText(bytes);
        const declared = contract.plan.additions.filter(a => a.kind === 'helper').map(a => a.symbol);
        for (const helper of file.beforePrivateStaticMethods===undefined ? []
          : undeclaredNativeHelpers(file.beforePrivateStaticMethods, privateStaticMethods(sourceText), declared)) {
          blockers.push('LINKQ_UNDECLARED_HELPER: ' + file.path + ' — ' + helper + ': new private static method was not declared in the admitted plan. Reuse the native API or document why this method is required before editing.');
        }
        const findings=formDataAccessFindings(sourceText);
        const introduced=introducedFormDataAccess(file.beforeFormDataAccessKeys??[],findings);
        const instanceCandidates=undeclaredNativeHelpers(file.beforePrivateInstanceMethods??[],privateInstanceMethods(sourceText),[]);
        if(instanceCandidates.length){
          semanticReviewPaths.add(file.path);
          codeReview.push('LINKQ_INSTANCE_METHOD_CANDIDATE: '+file.path+' — '+instanceCandidates.slice(0,20).join(', ')+'; distinguish lifecycle/event handlers from unnecessary helpers.');
        }
        // Genuine WinForms code-behind needs a current semantic review even
        // when the lexical prefilter finds nothing. Never rely on a layer label
        // alone to exclude a form target. Do not force Designer boilerplate.
        const actualForm=/^frm[^\\/]*\.cs$/i.test(path.basename(file.path))
          || /\bclass\s+\w+\s*:\s*(?:[\w.]+\.)?(?:frm\w+|Form)\b/.test(maskSource(sourceText));
        if(actualForm||introduced.length||sourceText.includes('"""')) semanticReviewPaths.add(file.path);
        for(const finding of introduced.slice(0,20)){
          codeReview.push('LINKQ_FORM_DATA_ACCESS_CANDIDATE: '+file.path+':'+finding.line+' — '+finding.api+'; resolve against the actual semantic snapshot and original delta.');
        }
        if(introduced.length>20)codeReview.push('LINKQ_FORM_DATA_ACCESS_CANDIDATE: '+file.path+' — additional occurrences require semantic review.');
      }
      if (phase === 'after' && hash === file.beforeSha256) blockers.push('Planned file has no observed implementation delta: ' + file.path);
      if (phase === 'after' && hash && file.layer === 'form' && isWinFormsDesigner(file.path)
        && (file.action === 'create' || file.beforeDesignerFindingKeys !== undefined || file.nativeFormTemplate)) {
        const bytes = await contractFileBytes(current.real);
        if (!bytes || digest(bytes) !== hash) throw new Error('Designer changed during native-style review');
        const previous = new Set(file.nativeFormTemplate || file.action === 'create' ? [] : file.beforeDesignerFindingKeys ?? []);
        const findings = nativeDesignerFindings(designerText(bytes)).filter(f => !previous.has(f.key));
        for (const finding of findings.slice(0, 20)) {
          blockers.push('LINKQ_FORM_NATIVE_STYLE: ' + file.path + ':' + finding.line + ' — ' + finding.message);
        }
        if (findings.length > 20) blockers.push('LINKQ_FORM_NATIVE_STYLE: ' + file.path + ' — ' + (findings.length - 20) + ' additional structural omissions; review entire Designer.');
        if (file.nativeFormTemplate) {
          const codePath = file.path.replace(/\.designer\.cs$/i, '.cs');
          const code = await resolvePath(roots, codePath);
          const codeBytes = await contractFileBytes(code.real);
          const className = path.basename(code.real, path.extname(code.real));
          const baseType = codeBytes && formBaseType(designerText(codeBytes), className);
          if (!baseType || !sameFormBase(file.nativeFormTemplate.baseType, baseType)) {
            blockers.push('LINKQ_FORM_NATIVE_STYLE: ' + codePath + ' — expected native base ' + file.nativeFormTemplate.baseType + ', actual ' + (baseType ?? 'missing') + '.');
          }
          if (!isMatchingDesigner(designerText(bytes), className)) blockers.push('LINKQ_FORM_NATIVE_STYLE: ' + file.path + ' — partial class/InitializeComponent must match code-behind.');
        }
      }
      if (phase === 'after' && (file.action === 'create' || file.beforeSqlConstraintKeys !== undefined) && hash && /\.sql$/i.test(file.path)
        && ['sql', 'metadata'].includes(file.layer)) {
        const bytes = await contractFileBytes(current.real);
        if (!bytes || digest(bytes) !== hash) throw new Error('SQL changed during native-style review');
        const key = sqlConstraintKey;
        const previous = new Set(file.beforeSqlConstraintKeys ?? []);
        let declarations = namedSqlConstraints(sqlText(bytes))
          .filter(d => !previous.has(key(d.schema, d.table, d.name, d.type)));
        if (declarations.length) {
          const sources = await readSourceConstraintKeys();
          declarations = declarations.filter(d => !sources.has(key(d.schema, d.table, d.name, d.type)));
        }
        const evidenced = new Set<string>();
        // Only look up existing constraints on explicitly bound objects. Do not infer a
        // naming convention from a constraint on an unrelated table or customer.
        const literal = (value: string) => "N'" + value.replaceAll("'", "''") + "'";
        for (const db of contract.databaseIdentities) {
          const relevant = declarations.filter(d => contract.databaseObjects.some(o =>
            o.connection === db.connection && o.schema.toUpperCase() === d.schema.toUpperCase()
            && o.name.toUpperCase() === d.table.toUpperCase()));
          if (!relevant.length) continue;
          const filter = [...new Set(relevant.map(d => '(s.name = ' + literal(d.schema)
            + ' AND t.name = ' + literal(d.table) + ' AND o.name = ' + literal(d.name)
            + ' AND o.type = ' + literal(d.type) + ')'))].join(' OR ');
          const proof = await query({ action: 'query', connection: db.connection, sql:
            'SELECT s.name AS SchemaName, t.name AS TableName, o.name AS ConstraintName, o.type AS ConstraintType'
            + ' FROM sys.objects o JOIN sys.tables t ON t.object_id = o.parent_object_id'
            + ' JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE ' + filter });
          if (proof.action !== 'query' || proof.truncated || proof.database.toUpperCase() !== db.database.toUpperCase()) {
            throw new Error('Named constraint evidence incomplete or wrong database');
          }
          for (const row of proof.rows) {
            if (typeof row.SchemaName === 'string' && typeof row.TableName === 'string'
              && typeof row.ConstraintName === 'string' && typeof row.ConstraintType === 'string') {
              evidenced.add(key(row.SchemaName, row.TableName, row.ConstraintName, row.ConstraintType.trim()));
            }
          }
        }
        for (const d of declarations) if (!evidenced.has(key(d.schema, d.table, d.name, d.type))) {
          blockers.push('LINKQ_SQL_NATIVE_STYLE: ' + file.path + ':' + d.line + ' — named '
            + (d.type === 'PK' ? 'PRIMARY KEY' : 'DEFAULT') + ' ' + d.name
            + ' has no same-table bound SQL source or live constraint evidence. Follow the actual native declaration; preserve evidenced existing names.');
        }
      }
    } catch (error) { blockers.push('Planned file unavailable: ' + file.path + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  for (const source of contract.sources) {
    try {
      const file = await resolvePath(roots, source.path, { allowMissing: (phase === 'after'||Boolean(resumeExpected)) && plannedByIdentity.has(source.realIdentity) });
      if (nativePathIdentity(file.real) !== source.realIdentity) throw new Error('path identity changed');
      if (source.referenceRootIdentity || (phase === 'before'&&!resumeExpected) || !plannedByIdentity.has(source.realIdentity)) {
        if (await fileHash(file.real) !== source.sha256) throw new Error('source content changed');
      }
    } catch (error) { blockers.push('Contract source stale or unavailable: ' + source.path + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  if (phase === 'after') {
    const reported = new Set<string>();
    for (const changed of task.changedFiles) {
      try {
        const file = await resolvePath(roots, changed, { allowMissing: true, base: resolved.workspace.virtual });
        const id = nativePathIdentity(file.real);
        reported.add(id);
        if (!plannedByIdentity.has(id)) blockers.push('Reported file outside contract: ' + changed);
        else if (!actualChanges.has(id)) blockers.push('Reported file does not differ from its pre-code snapshot: ' + changed);
      } catch { blockers.push('Reported changed file cannot be resolved: ' + changed); }
    }
    for (const id of actualChanges) if (!reported.has(id)) blockers.push('Contract file changed but was not reported: ' + plannedByIdentity.get(id)?.path);
    if (contract.plan.mode !== 'investigation' && !actualChanges.size) blockers.push('No planned implementation delta has been observed.');
  }
  for (const binding of task.workbookBindings) {
    try {
      const file = await resolvePath(roots, binding.virtualPath);
      const bytes = await readWorkbookFile(file.real);
      if (digest(bytes) !== binding.sourceHash) throw new Error('source changed');
      const review = contract.plan.workbookReview.find(r => r.path === binding.virtualPath && r.sourceHash === binding.sourceHash);
      if (!review) blockers.push('LINKQ_TLGP_AUDIT: missing workbook review: ' + binding.virtualPath);
      else blockers.push(...workbookConsistencyBlockers(bytes, review, contract.plan, task));
    } catch { blockers.push('Task workbook stale or unavailable: ' + binding.virtualPath); }
  }
  if (phase === 'before' && contract.plan.mode !== 'investigation' && !task.workbookBindings.length) {
    const inherited = await discoverRelatedWorkbookBindings(resolved.lineage, task.key, contract.files.map(f => f.path));
    if (inherited.length) blockers.push('LINKQ_TLGP_BINDING: prior workbook provenance is missing from this contract.');
  }
  for (const db of contract.databaseIdentities) {
    try {
      const current = await captureDatabase(db.connection, db.database, db.role, query);
      if (current.server.toLowerCase() !== db.server.toLowerCase()) throw new Error('server identity changed');
    } catch (error) { blockers.push('Contract database stale or unavailable: ' + db.connection + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  for (const object of contract.databaseObjects) {
    try {
      const db = contract.plan.database.status === 'required'
        ? contract.plan.database.connections.find(item => item.connection === object.connection) : undefined;
      if (!db) throw new Error('connection not declared');
      const history=(contract.databaseReconciliations??[]).filter(r=>sameDatabaseObject(r,object));
      let expected=object.sha256;
      for(const entry of history){
        if(entry.beforeSha256!==expected)throw new Error('database reconciliation history is inconsistent');
        expected=entry.observedSha256;
      }
      const current = await captureDatabaseObjectSnapshot(object, db.expectedDatabase, query);
      if (current.sha256 !== expected) {
        const addedColumns=additiveColumns(current,expected);
        const drift:DatabaseDrift={connection:object.connection,schema:object.schema,name:object.name,beforeSha256:expected,
          observedSha256:current.sha256,compatibility:addedColumns.length?'additive_columns':'review_required',addedColumns};
        databaseDrift.push(drift);
        const reviews=databaseReview?.filter(r=>sameDatabaseObject(r,object))??[];
        const review=reviews[0];
        if(db.role!=='target'||reviews.length!==1||!review||review.beforeSha256!==expected||review.observedSha256!==current.sha256)
          throw new Error('definition or columns changed');
        const previousDefinition=review.previousDefinition??(history.length?history.at(-1)?.observedDefinition:object.definition);
        const compatibility=addedColumns.length?'additive_columns':reviewedModule(current,expected,previousDefinition)?'reviewed_module':null;
        if(!compatibility)throw new Error('compatibility not established against the original snapshot');
        databaseReconciliations.push({connection:object.connection,schema:object.schema,name:object.name,beforeSha256:expected,
          observedSha256:current.sha256,reviewNote:review.reviewNote,compatibility,addedColumns,recordedAt:new Date().toISOString(),
          ...(compatibility==='reviewed_module'?{previousDefinition,observedDefinition:boundedProcedureDefinition(current.row)}:{})});
      }
    } catch (error) { blockers.push('Contract SQL object stale or unavailable: ' + object.connection + ':' + object.schema + '.' + object.name + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  if(databaseReview && (databaseReview.length!==databaseReconciliations.length
    || (contract.databaseReconciliations?.length??0)+databaseReconciliations.length>256))
    blockers.push('Database reconciliation must cover exactly the reviewed changed target objects; no stale or unbound review is accepted.');
  return { status: blockers.length ? 'blocked' : phase === 'before' ? 'ready_for_implementation' : 'review_ready', blockers,
    ...(databaseDrift.length?{databaseDrift}:{}),
    ...(!blockers.length&&databaseReconciliations.length?{databaseReconciliations}:{}),
    ...(codeReview.length ? { codeReview } : {}), ...(semanticReviewPaths.size ? { semanticReviewPaths:[...semanticReviewPaths] } : {}) };
}
