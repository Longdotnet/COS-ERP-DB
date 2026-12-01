import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Root } from '../../shared/types.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { executeDatabaseAction } from '../../main/database/service.js';
import { verifyKnowledgeEvidence } from '../knowledge/service.js';
import { readKnowledgeScope } from '../knowledge/store.js';
import { readWorkbookFile } from '../knowledge/xlsx-workbook.js';
import type { EngineeringTask } from './contracts.js';
import { implementationContractRequestSchema, type EngineeringImplementationContract } from './implementation-contract.js';
import { engineeringKnowledgeScope, type ResolvedEngineeringLineage } from './lineage.js';
import { engineeringReferenceKnowledgeScope, verifyEngineeringAuthorizedReference } from './reference-service.js';
import { engineeringDeliberationBasisHash, engineeringSolutionReviewBasisHash, getEngineeringTasks, putEngineeringTask } from './task-service.js';
import { detectMappedLinkqWorkspace } from './profiles/linkq.js';
import { isLinkqGeneratedAnalogue, linkqAnalogueKey } from './discovery.js';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const identitySql = "SELECT DB_NAME() AS DatabaseName, CONVERT(nvarchar(256), SERVERPROPERTY('ServerName')) AS ServerName";
type DatabaseQuery = typeof executeDatabaseAction;
const digest = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

export async function fileHash(real: string): Promise<string | null> {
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
    return digest(bytes);
  } finally { await handle.close(); }
}
function basis(task: EngineeringTask): string {
  // The implementation plan is stored separately; ordinary code/validation updates must not stale it.
  return digest(JSON.stringify({
    review: engineeringSolutionReviewBasisHash(task), deliberation: engineeringDeliberationBasisHash(task),
    solutionReviewStatus: task.solutionReviewStatus, solutionReviewRequired: task.solutionReviewRequired,
    prepared: task.prepared
  }));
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
async function captureDatabaseObject(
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
  return { connection: object.connection, schema: object.schema, name: object.name,
    sha256: digest(JSON.stringify({ row, columns })) };
}

function reviewBlockers(task: EngineeringTask): string[] {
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
  if (task.deliberationStatus === 'pending' || task.deliberationBasisHash !== engineeringDeliberationBasisHash(task)
    || (task.deliberationStatus === 'not_required' && (!task.deliberationSummary.trim() || task.solutionOptions.length || task.selectedOptionKey || task.deliberationQuestion.trim() || task.deliberationTriggers.length))
    || (task.deliberationStatus === 'decided' && (task.solutionOptions.length < 2 || !task.selectedOptionKey
      || !task.solutionOptions.some(o => o.key === task.selectedOptionKey) || !task.deliberationDecisionNote.trim()
      || !task.deliberationQuestion.trim() || !task.deliberationTriggers.length || !task.deliberationSummary.trim()
      || new Set(task.solutionOptions.map(o => o.key)).size !== task.solutionOptions.length
      || task.solutionOptions.some(o => !o.tradeoffs.length || (o.key !== task.selectedOptionKey && !o.rejectedReason.trim()))))) {
    blockers.push('Complete the existing deliberation decision on the current basis.');
  }
  return blockers;
}

// Review evidence describing the old implementation must be verified BEFORE edits.
// Only receipts for exact planned source bytes can stand as historical evidence
// after edits. Other evidence retains the ordinary live freshness requirement.
async function verifyPreCodeEvidence(
  resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[],
  files: EngineeringImplementationContract['files']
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
    const items = [...refs.values()];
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
    if (digest(await readWorkbookFile(workbook.real)) !== binding.sourceHash) throw new Error('Task workbook changed; re-prepare.');
  }
  const files: EngineeringImplementationContract['files'] = [];
  for (const item of plan.files) {
    const file = await resolvePath(roots, item.path, { allowMissing: item.action === 'create', base: resolved.workspace.virtual });
    if (!isContained(current, file.real) || references.some(ref => isContained(ref.real, file.real))) throw new Error('Planned change outside writable target or inside read-only reference: ' + item.path);
    const realIdentity = nativePathIdentity(file.real);
    if (files.some(f => f.realIdentity === realIdentity)) throw new Error('Duplicate planned change: ' + item.path);
    const beforeSha256 = await fileHash(file.real);
    if ((item.action === 'create') !== (beforeSha256 === null)) throw new Error('Planned action does not match existing file state: ' + item.path);
    if (item.action !== 'create' && !sources.some(s => s.realIdentity === realIdentity)) throw new Error('Read existing file before planning its modification or deletion: ' + item.path);
    files.push({ path: file.virtual, realIdentity, beforeSha256, action: item.action, layer: item.layer });
  }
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
  query: DatabaseQuery = executeDatabaseAction
): Promise<{ status: 'not_required' | 'ready_for_implementation' | 'review_ready' | 'blocked'; blockers: string[] }> {
  if (!task.implementationContractRequired) return await detectMappedLinkqWorkspace(resolved.workspace.real)
    ? { status: 'blocked', blockers: ['Mapped LinkQ task requires prepare and a pre-code implementation contract.'] }
    : { status: 'not_required', blockers: [] };
  const contract = task.implementationContract;
  if (!contract) return { status: 'blocked', blockers: ['Missing LinkQ pre-code implementation contract.'] };
  const blockers: string[] = [];
  if (contract.basisHash !== basis(task)) blockers.push('Implementation contract is stale: task requirements, review, references or decisions changed.');
  if (phase === 'before') blockers.push(...reviewBlockers(task));
  if (phase === 'before') {
    try { await verifyPreCodeEvidence(resolved, task, roots, contract.files); }
    catch (error) { blockers.push(error instanceof Error ? error.message : String(error)); }
  }
  const actualChanges = new Set<string>();
  const plannedByIdentity = new Map(contract.files.map(f => [f.realIdentity, f]));
  for (const file of contract.files) {
    try {
      const current = await resolvePath(roots, file.path, { allowMissing: true });
      if (!isContained(resolved.workspace.real, current.real) || nativePathIdentity(current.real) !== file.realIdentity) throw new Error('path identity changed');
      const hash = await fileHash(current.real);
      if (hash !== file.beforeSha256) actualChanges.add(file.realIdentity);
      if (phase === 'before' && hash !== file.beforeSha256) blockers.push('Planned file changed before implementation check: ' + file.path);
      if (phase === 'after' && hash !== file.beforeSha256 && ((file.action === 'delete') !== (hash === null))) blockers.push('Actual file operation does not match plan: ' + file.path);
      if (phase === 'after' && hash === file.beforeSha256) blockers.push('Planned file has no observed implementation delta: ' + file.path);
    } catch (error) { blockers.push('Planned file unavailable: ' + file.path + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  for (const source of contract.sources) {
    try {
      const file = await resolvePath(roots, source.path, { allowMissing: phase === 'after' && plannedByIdentity.has(source.realIdentity) });
      if (nativePathIdentity(file.real) !== source.realIdentity) throw new Error('path identity changed');
      if (source.referenceRootIdentity || phase === 'before' || !plannedByIdentity.has(source.realIdentity)) {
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
      if (digest(await readWorkbookFile(file.real)) !== binding.sourceHash) throw new Error('source changed');
    } catch { blockers.push('Task workbook stale or unavailable: ' + binding.virtualPath); }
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
      const current = await captureDatabaseObject(object, db.expectedDatabase, query);
      if (current.sha256 !== object.sha256) throw new Error('definition or columns changed');
    } catch (error) { blockers.push('Contract SQL object stale or unavailable: ' + object.connection + ':' + object.schema + '.' + object.name + ' (' + (error instanceof Error ? error.message : String(error)) + ')'); }
  }
  return { status: blockers.length ? 'blocked' : phase === 'before' ? 'ready_for_implementation' : 'review_ready', blockers };
}
