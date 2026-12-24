import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Root } from '../../shared/types.js';
import { isContained, resolvePath } from '../../main/sandbox.js';
import { indexKnowledge, searchKnowledge, verifyKnowledgeEvidence } from '../knowledge/service.js';
import { KNOWLEDGE_DOCUMENT_EXTENSIONS } from '../knowledge/document-text.js';
import { searchIncidentOutcomes } from '../knowledge/outcome-service.js';
import { searchIncidentPatterns } from '../knowledge/pattern-service.js';
import { searchBusinessProcessRecords } from '../knowledge/process-service.js';
import { discoverEngineeringAnalogues, discoverEngineeringAnaloguesInScope } from './discovery.js';
import { searchEngineeringConventions } from './convention-service.js';
import { engineeringKnowledgeScope, type ResolvedEngineeringLineage } from './lineage.js';
import { engineeringProfile } from './profiles/index.js';
import {
  engineeringReferenceKnowledgeScope,
  resolveEngineeringAuthorizedReferences
} from './reference-service.js';
import { putEngineeringTask } from './task-service.js';
import { engineeringTaskReviewInputSchema, readEngineeringScope } from './store.js';
import { findPhaseOwner, phaseRequirements } from './adaptive-phase-guard.js';
import { measureEngineeringPhase } from './performance.js';
import { summarizeVisibleWorkbook, readWorkbookFile } from '../knowledge/xlsx-workbook.js';
import type { EngineeringWorkbookBinding } from './contracts.js';
import { detectMappedLinkqWorkspace } from './profiles/linkq.js';
import { implementationContractRequestSchema } from './implementation-contract.js';
import { LINKQ_CRITERIA, checklistRequestSchema } from './linkq-checklist.js';
import { discoverNativeReuse } from './linkq-native-reuse.js';
import { discoverRelatedTaskHistory, discoverRelatedWorkbookBindings } from './review-history.js';

const authorizedReferenceRequestSchema = z.object({
  path: z.string().trim().min(1).max(4096),
  role: z.literal('implementation_reference').default('implementation_reference'),
  scope: z.array(z.string().trim().min(1).max(160)).min(1).max(32),
  reason: z.string().trim().min(1).max(2_000)
}).strict();

export const engineeringPrepareInputSchema = z.object({
  taskKey: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(12_000),
  requirements: z.array(z.string().trim().min(1).max(2_000)).max(200).default([]),
  attachmentPaths: z.array(z.string().trim().min(1).max(4096)).max(16).default([]),
  // Exact user-supplied workbook files may live outside the project (e.g. Downloads).
  // Keep these task-bound rather than importing foreign files into project Knowledge.
  workbookPaths: z.array(z.string().trim().min(1).max(4096)).max(4).optional(),
  authorizedReferences: z.array(authorizedReferenceRequestSchema).max(4).default([]),
  analogueQuery: z.string().trim().min(1).max(1000).optional(),
  analogueTargetPaths: z.array(z.string().trim().min(1).max(4096)).max(16).default([]),
  analogueScope: z.string().trim().min(1).max(4096).optional(),
  analogueKind: z.enum(['implementation', 'sql']).default('implementation'),
  nativeSymbols: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/).max(160)).max(12).default([]),
  analogueLimit: z.number().int().min(3).max(7).default(7),
  contextLimit: z.number().int().min(1).max(20).default(8),
  responseDetail: z.enum(['full', 'compact']).default('full'),
  expectedRevision: z.number().int().positive().optional()
}).strict();

export type EngineeringPrepareInput = z.infer<typeof engineeringPrepareInputSchema>;

export const engineeringSchemaSelector = z.object({
  phase: z.enum(['review', 'contract', 'checklist'])
}).strict();

export function engineeringPhaseSchema(raw: unknown) {
  const { phase } = engineeringSchemaSelector.parse(raw);
  const schema = phase === 'review' ? z.toJSONSchema(engineeringTaskReviewInputSchema, { io: 'input' })
    : phase === 'contract' ? z.toJSONSchema(implementationContractRequestSchema)
    : z.toJSONSchema(checklistRequestSchema);
  return { phase, action: phase === 'review' ? 'task_put' : phase === 'contract' ? 'contract_put' : 'checklist_put', requestSchema: schema };
}

// Only change presentation, not preparation, evidence selection or any gate.
// The caller can retrieve the exact authoritative schema without re-preparing
// the task, changing its revision, or revoking patch admission.
export function compactEngineeringPreparation(prepared: Awaited<ReturnType<typeof prepareEngineeringTask>>) {
  const { requestSchema: _contract, ...contract } = prepared.implementationContractPolicy;
  if (!contract.required || !prepared.qualityChecklistPolicy) return prepared;
  const { requestSchema: _checklist, ...checklist } = prepared.qualityChecklistPolicy;
  return {
    ...prepared,
    implementationContractPolicy: { ...contract, schemaRequest: { action: 'schema_get', item: JSON.stringify({ phase: 'contract' }) } },
    qualityChecklistPolicy: { ...checklist, schemaRequest: { action: 'schema_get', item: JSON.stringify({ phase: 'checklist' }) } }
  };
}

function queryFor(input: EngineeringPrepareInput): string {
  const query = input.analogueQuery?.trim()
    || [input.goal, ...input.requirements].filter(Boolean).join(' ');
  return query.slice(0, 1000);
}

function supportedDocument(pathname: string): boolean {
  return KNOWLEDGE_DOCUMENT_EXTENSIONS.has(path.extname(pathname).toLocaleLowerCase('en-US'));
}

function selectedPreparedAnalogues(
  current: Awaited<ReturnType<typeof discoverEngineeringAnalogues>>,
  references: Array<{
    reference: Awaited<ReturnType<typeof resolveEngineeringAuthorizedReferences>>[number];
    discovery: Awaited<ReturnType<typeof discoverEngineeringAnaloguesInScope>>;
  }>,
  limit: number
) {
  const selected: Array<{
    origin: 'current_project' | 'authorized_reference';
    referenceRootIdentity: string | null;
    candidate: (typeof current.candidates)[number];
  }> = [];
  const seenSourceHashes = new Set<string>();
  const add = (
    origin: 'current_project' | 'authorized_reference',
    referenceRootIdentity: string | null,
    candidate: (typeof current.candidates)[number] | undefined
  ) => {
    if (!candidate || selected.length >= limit || seenSourceHashes.has(candidate.sourceHash)) return;
    seenSourceHashes.add(candidate.sourceHash);
    selected.push({ origin, referenceRootIdentity, candidate });
  };

  if (!references.length) {
    for (const candidate of current.candidates) add('current_project', null, candidate);
    return selected;
  }

  add('current_project', null, current.candidates[0]);
  for (const item of references) add('authorized_reference', item.reference.rootIdentity, item.discovery.candidates[0]);
  const remainder = [
    ...current.candidates.slice(1).map(candidate => ({
      origin: 'current_project' as const,
      referenceRootIdentity: null,
      candidate
    })),
    ...references.flatMap(item => item.discovery.candidates.slice(1).map(candidate => ({
      origin: 'authorized_reference' as const,
      referenceRootIdentity: item.reference.rootIdentity,
      candidate
    })))
  ].sort((left, right) => right.candidate.score - left.candidate.score);
  for (const item of remainder) add(item.origin, item.referenceRootIdentity, item.candidate);
  return selected;
}

async function projectLocalAttachmentPaths(
  resolved: ResolvedEngineeringLineage,
  requestedPaths: readonly string[],
  roots: readonly Root[]
): Promise<string[]> {
  const paths: string[] = [];
  for (const requested of requestedPaths) {
    const file = await resolvePath(roots, requested);
    if (!isContained(resolved.workspace.real, file.real)) {
      throw new Error(`ENGINEERING_ATTACHMENT_OUTSIDE_PROJECT: ${requested}`);
    }
    const stat = await fs.stat(file.real);
    if (!stat.isFile()) throw new Error(`ENGINEERING_ATTACHMENT_NOT_FILE: ${requested}`);
    paths.push(file.virtual);
  }
  return paths;
}

export async function prepareEngineeringTask(
  resolved: ResolvedEngineeringLineage,
  rawInput: unknown,
  roots: readonly Root[]
) {
  const input = engineeringPrepareInputSchema.parse(rawInput);
  const implementationContractRequired = resolved.lineage.profile === 'linkq' && await detectMappedLinkqWorkspace(resolved.workspace.real);
  const engineeringSnapshot = await readEngineeringScope(resolved.lineage);
  const phaseOwner = findPhaseOwner(engineeringSnapshot, input.taskKey);
  if (phaseOwner) {
    const { plan, phase } = phaseOwner;
    if (plan.status !== 'active' || phase.state !== 'in_progress' || phase.taskKey !== input.taskKey) {
      throw new Error('LINKQ_PHASE_PREPARE: claim the active phase before preparing.');
    }
    const expected = new Set(phaseRequirements(plan, phase).map(r => r.text));
    if (input.requirements.length !== expected.size || new Set(input.requirements).size !== expected.size || input.requirements.some(r => !expected.has(r))) {
      throw new Error('LINKQ_PHASE_PREPARE: use the exact requirements from the claimed phase.');
    }
    const previous = engineeringSnapshot.tasks.find(t => t.key === input.taskKey);
    if (previous?.prepared && input.expectedRevision !== previous.revision) {
      throw new Error('LINKQ_PHASE_PREPARE: this phase is already prepared. Resume the existing task via task_get and adaptive_phase status; only explicitly refresh stale evidence using the current expectedRevision.');
    }
    if (previous?.implementationContract || previous?.changedFiles.length) {
      throw new Error('LINKQ_PHASE_PREPARE: preserve the existing implementation baseline. Resume through the admitted contract instead of preparing again.');
    }
    if (plan.workbook && !input.workbookPaths?.length) input.workbookPaths = [plan.workbook.path];
  }
  const scope = engineeringKnowledgeScope(resolved.lineage);
  const query = queryFor(input);
  const limitations: string[] = [];
  const analogueTargetPaths = await projectLocalAttachmentPaths(resolved, input.analogueTargetPaths, roots);
  let analogueScope: string | undefined;
  if (input.analogueScope) {
    const directory = await resolvePath(roots, input.analogueScope);
    if (!isContained(resolved.workspace.real, directory.real) || !(await fs.stat(directory.real)).isDirectory()) {
      throw new Error('Analogue scope must be a directory inside the current project.');
    }
    analogueScope = directory.virtual;
  }
  const authorizedReferences = await resolveEngineeringAuthorizedReferences(
    resolved,
    input.authorizedReferences,
    roots
  );
  const attachmentPaths = await projectLocalAttachmentPaths(resolved, input.attachmentPaths, roots);
  const documentPaths = attachmentPaths.filter(supportedDocument);
  const skippedAttachments = attachmentPaths.filter(item => !supportedDocument(item));
  const attachmentQuestions: string[] = [];
  const workbookBindings: EngineeringWorkbookBinding[] = [];
  const workbookContexts: Array<{
    path: string; sourceHash: string; excludedCount: number;
    sheets: Array<{ name: string; meaningfulCells: number; visualCount: number; limitations: string[] }>;
  }> = [];
  const boundPaths = new Set<string>();
  const inheritedWorkbooks = implementationContractRequired && !input.workbookPaths?.length
    ? await discoverRelatedWorkbookBindings(resolved.lineage, input.taskKey, analogueTargetPaths) : [];
  if (inheritedWorkbooks.length > 4) throw new Error('LINKQ_TLGP_BINDING: specify the current workbook paths for this target.');
  const workbookPaths = input.workbookPaths?.length ? input.workbookPaths : inheritedWorkbooks.map(b => b.virtualPath);
  for (const requested of workbookPaths) {
    const file = await resolvePath(roots, requested);
    if (!file.real.toLowerCase().endsWith('.xlsx')) throw new Error('ENGINEERING_WORKBOOK_TYPE: expected an explicit XLSX file.');
    const identity = process.platform === 'win32' ? file.real.toLowerCase() : file.real;
    if (boundPaths.has(identity)) continue;
    boundPaths.add(identity);
    const workbook = await measureEngineeringPhase('prepare.workbook_visible', async () =>
      summarizeVisibleWorkbook(await readWorkbookFile(file.real)));
    if (phaseOwner?.plan.workbook && file.virtual === phaseOwner.plan.workbook.path
        && workbook.inventory.sourceHash !== phaseOwner.plan.workbook.sourceHash) {
      throw new Error('LINKQ_PHASE_PREPARE: the phase workbook has changed. Reconcile the plan before preparing.');
    }
    const inherited = inheritedWorkbooks.find(b => b.virtualPath === file.virtual);
    if (inherited && inherited.sourceHash !== workbook.inventory.sourceHash) throw new Error('LINKQ_TLGP_BINDING: inherited workbook changed; explicitly bind the current revision: ' + file.virtual);
    workbookBindings.push({
      virtualPath: file.virtual,
      sourceHash: workbook.inventory.sourceHash,
      visibleSheets: workbook.inventory.visible.map(sheet => sheet.name),
      excludedCount: workbook.inventory.excludedCount,
      provenance: 'explicit_task_input'
    });
    workbookContexts.push({
      path: file.virtual, sourceHash: workbook.inventory.sourceHash, excludedCount: workbook.inventory.excludedCount,
      sheets: workbook.sheets
    });
    attachmentQuestions.push('Review every visible sheet in ' + file.virtual +
      ' using workbook_inspect with the task binding; run mode audit on assigned sheets, resolve its findings, and record relevant visual requirements and cross-sheet dependencies before implementing. Extraction does not prove review.');
  }
  if (phaseOwner?.plan.workbook && !workbookBindings.some(b => b.virtualPath === phaseOwner.plan.workbook!.path && b.sourceHash === phaseOwner.plan.workbook!.sourceHash)) {
    throw new Error('LINKQ_PHASE_PREPARE: the exact phase workbook must remain bound.');
  }
  if (skippedAttachments.length) {
    limitations.push(
      `Non-document attachments were not indexed (${skippedAttachments.join(', ')}). ` +
      'For screenshots/images, the agent must inspect the image and pass the extracted requirement as task requirements; image content is task input, not an automatically accepted durable standard.'
    );
  }
  if (documentPaths.length) {
    const indexed = await measureEngineeringPhase('prepare.document_index', () => indexKnowledge({
      scope,
      sources: documentPaths.map(documentPath => ({ kind: 'document' as const, path: documentPath })),
      mode: 'incremental'
    }, roots, { reuseUnchangedFiles: true }));
    limitations.push(...indexed.limitations);
    for (const source of indexed.sources.filter(source => source.kind === 'document' && source.evidenceCount === 0)) {
      const sourcePath = source.sourceKey.startsWith('document:') ? source.sourceKey.slice('document:'.length) : source.sourceKey;
      attachmentQuestions.push(
        `Attachment ${sourcePath} produced no extractable text; inspect the attachment directly and add its requirements before implementation.`
      );
    }
  }

  const [analogues, referenceAnalogues] = await Promise.all([
    measureEngineeringPhase('prepare.current_discovery', () =>
      discoverEngineeringAnalogues(resolved, query, roots, input.analogueLimit, {
        excludePaths: analogueTargetPaths, scopePath: analogueScope, kind: input.analogueKind
      })),
    Promise.all(authorizedReferences.map(async reference => ({
      reference,
      discovery: await measureEngineeringPhase('prepare.reference_discovery', () => discoverEngineeringAnaloguesInScope(
        resolved,
        reference.virtualPath,
        engineeringReferenceKnowledgeScope(reference.rootIdentity),
        query,
        roots,
        input.analogueLimit,
        'older reference binding',
        { kind: input.analogueKind }
      ))
    })))
  ]);
  limitations.push(...analogues.limitations);
  for (const item of referenceAnalogues) limitations.push(...item.discovery.limitations);
  const preparedAnalogues = selectedPreparedAnalogues(analogues, referenceAnalogues, input.analogueLimit);
  const nativeReuse = implementationContractRequired && input.analogueKind !== 'sql'
    ? await measureEngineeringPhase('prepare.native_reuse', () => discoverNativeReuse(scope, [query, input.goal, ...input.requirements].join(' '), roots, resolved.workspace, input.nativeSymbols))
    : null;
  const relatedTaskHistory = implementationContractRequired
    ? await discoverRelatedTaskHistory(resolved.lineage, input.taskKey, analogueTargetPaths)
    : [];
  const [documentContext, processContext, conventionCandidates, priorOutcomeState, patternState] = await measureEngineeringPhase('prepare.context_queries', () => Promise.all([
    searchKnowledge({ scope, query, kinds: ['document'], limit: input.contextLimit }),
    searchBusinessProcessRecords(scope, query, input.contextLimit),
    searchEngineeringConventions(resolved.lineage, query, input.contextLimit),
    searchIncidentOutcomes(scope, query, Math.min(4, input.contextLimit))
      .then(value => ({ value, error: null as string | null }))
      .catch(error => ({ value: null, error: error instanceof Error ? error.message : String(error) })),
    searchIncidentPatterns(scope, query, Math.min(4, input.contextLimit))
      .then(value => ({ value, error: null as string | null }))
      .catch(error => ({ value: null, error: error instanceof Error ? error.message : String(error) }))
  ]));
  if (priorOutcomeState.error) limitations.push('Prior incident outcomes unavailable: ' + priorOutcomeState.error);
  if (patternState.error) limitations.push('Cross-customer incident patterns unavailable: ' + patternState.error);
  // A reviewed record with stale source evidence is historical context, not a
  // reusable standard. Do not automatically bind fuzzy search hits to a task.
  const reviewedConventionContext = implementationContractRequired ? await Promise.all(
    conventionCandidates.filter(hit => hit.convention.status === 'reviewed').map(async hit => {
      const convention = hit.convention;
      if (convention.provenance === 'declared_policy') return { convention, freshness: 'declared_policy' as const };
      try {
        const refs = [...new Map(convention.evidence.map(e => [e.evidenceId, e])).values()];
        for (let offset = 0; offset < refs.length; offset += 20) {
          const proof = await verifyKnowledgeEvidence({ scope, evidence: refs.slice(offset, offset + 20) }, roots);
          if (!proof.allCurrent) return { convention, freshness: 'stale' as const };
        }
        return { convention, freshness: refs.length ? 'current' as const : 'stale' as const };
      } catch { return { convention, freshness: 'unavailable' as const }; }
    })
  ) : [];

  const documentEvidence = documentContext.hits.map(hit => ({
    evidenceId: hit.evidenceId,
    contentHash: hit.contentHash,
    relation: 'context' as const
  }));
  const analogueEvidence = preparedAnalogues
    .filter(item => item.origin === 'current_project')
    .map(item => ({
      evidenceId: item.candidate.evidenceId,
      contentHash: item.candidate.contentHash,
      relation: 'context' as const
    }));
  const referenceAnalogueEvidence = preparedAnalogues
    .filter(item => item.origin === 'authorized_reference')
    .map(item => ({
      evidenceId: item.candidate.evidenceId,
      contentHash: item.candidate.contentHash,
      relation: 'context' as const,
      origin: 'authorized_reference' as const,
      referenceRootIdentity: item.referenceRootIdentity
    }));
  const insufficientAnalogueQuestion = authorizedReferences.length
    ? [
        ...(!analogueEvidence.length ? ['Read the existing target counterpart before porting a reference.'] : []),
        ...authorizedReferences.filter(reference => !referenceAnalogueEvidence.some(ref => ref.referenceRootIdentity === reference.rootIdentity))
          .map(reference => `Read the designated implementation in ${reference.virtualPath} before coding.`)
      ]
    : preparedAnalogues.length >= 3 ? []
      : [`Only ${preparedAnalogues.length} independent authorized implementation analogue(s) were found; resolve the project-native pattern before coding.`];
  const requirementComparisons = input.requirements.map(requirement => ({
    requirement,
    status: 'investigate' as const,
    currentEvidence: [],
    referenceEvidence: [],
    findingKeys: [],
    proposedDisposition: 'investigate' as const,
    note: ''
  }));
  const discoveredLearningRefs = [
    ...(priorOutcomeState.value?.hits ?? [])
      .filter(hit => hit.provenance.liveStatus === 'accepted')
      .map(hit => ({ kind: 'incident_outcome' as const, key: hit.outcome.key, role: 'context' as const })),
    ...(patternState.value?.hits ?? [])
      .filter(hit => hit.provenance.liveStatus === 'promoted')
      .map(hit => ({ kind: 'incident_pattern' as const, key: hit.pattern.key, role: 'context' as const }))
  ].slice(0, 8);
  const task = await putEngineeringTask(resolved.lineage, {
    key: input.taskKey,
    goal: input.goal,
    requirements: input.requirements,
    evidence: documentEvidence,
    analogueEvidence,
    referenceAnalogueEvidence,
    analogueAssessments: [],
    solutionReviewStatus: input.requirements.length || workbookBindings.length ? 'pending' : 'not_required',
    solutionReviewSummary: '',
    requirementComparisons,
    solutionFindings: [],
    implementedFindingKeys: [],
    deliberationStatus: 'pending',
    deliberationQuestion: '',
    deliberationTriggers: [],
    deliberationSummary: '',
    deliberationAuthority: 'agent',
    solutionOptions: [],
    selectedOptionKey: null,
    deliberationDecisionNote: '',
    implementedOptionKey: null,
    openQuestions: [...insufficientAnalogueQuestion, ...attachmentQuestions],
    expectedRevision: input.expectedRevision
  }, {
    prepared: true,
    authorizedReferences,
    workbookBindings: workbookPaths.length || input.workbookPaths !== undefined ? workbookBindings : undefined,
    implementationContractRequired,
    solutionReviewRequired: input.requirements.length > 0 || workbookBindings.length > 0,
    impactReviewRequired: true,
    discoveredLearningRefs
  });

  return {
    lineage: resolved.lineage,
    profile: engineeringProfile(resolved.lineage.profile),
    knowledgeScope: scope,
    requirementPolicy: {
      durablePromotion: false,
      statement: 'New screenshots/documents/text remain task requirements/context until explicitly reviewed and accepted as a business-process record or Engineering convention.'
    },
    workbookContexts,
    inheritedWorkbookPaths: inheritedWorkbooks.map(b => b.virtualPath),
    nativeReuse,
    ...(nativeReuse ? { semanticQuery: { action: 'roslyn_query',
      suggestedPaths: [...new Set([...analogueTargetPaths, ...nativeReuse.candidates.map(c => c.path)].filter(p => /\.cs$/i.test(p)))].slice(0, 32),
      suggestedSymbols: input.nativeSymbols.length ? input.nativeSymbols : nativeReuse.symbols,
      statement: 'Select relevant suggestedPaths and symbols, add exact missing Core/caller files and query item {paths,symbols,types?,usages?}. Use for uncertain properties, overloads and inherited APIs; requires command permission and local .NET 10 SDK on Windows. Partial source snapshot, not complete project compilation or edit admission.' } } : {}),
    relatedTaskHistory,
    reviewedConventionContext,
    implementationContractPolicy: {
      required: implementationContractRequired,
      statement: 'For mapped LinkQ tasks, complete solution review/deliberation, then contract_put with current task revision and exact implementation plan; run contract_check before edits. The existing gate checks scope and baseline after implementation. The plan does not authorize database writes.',
      ...(implementationContractRequired ? { requestSchema: z.toJSONSchema(implementationContractRequestSchema) } : {})
    },
    ...(implementationContractRequired ? { qualityChecklistPolicy: {
      required: true, criteria: LINKQ_CRITERIA, requestSchema: z.toJSONSchema(checklistRequestSchema),
      statement: 'After implementation/impact/validation, submit checklist_put with current revision, criterion-specific evidence anchors and review notes. Missing, failed, blocked or stale criteria prevent gate pass. Core derives N/A; reviewed is agent review, not machine or human verification.'
    } } : {}),
    workbookPolicy: {
      statement: 'Explicit workbookPaths are task-bound even outside the project. Read all visible sheets with workbook_inspect using taskKey/path/sourceHash; inspect every relevant picture and render overlay shapes. Before implementation, record the exact scoped requirements in task_put, complete requirement comparisons and map each requirement to workbookReview.requirementTrace (visible sheet/locator, disposition, declared source paths and database objects, acceptance scenario). Context-only sheets must not be silently added to the implementation scope. Extraction and trace coverage are not semantic acceptance.'
    },
    classificationPolicy: {
      categories: ['convention', 'business_rule', 'legacy_debt', 'engineering_improvement'] as const,
      statement: 'Analogue repetition is evidence, not a standard. The engineering agent must classify relevant findings before copying them and persist only reviewed/accepted durable records.'
    },
    solutionReviewPolicy: {
      required: input.requirements.length > 0 || workbookBindings.length > 0,
      statement: 'Before coding explicit requirements, challenge the solution against accepted process/expected behavior, current project evidence, authorized references and prior incident learning. Keep requested behavior separate from required-by-evidence findings and proposed improvements; unresolved business/process choices require a recorded decision before completion.',
      ...(implementationContractRequired ? {
        action: 'task_put',
        requestSchema: z.toJSONSchema(engineeringTaskReviewInputSchema, { io: 'input' }),
        next: 'Use the current task key and expectedRevision. Update actual requirementComparisons and analogueAssessments, resolve only answered openQuestions, and record the review and deliberation in one update. For not_required, provide deliberationSummary, leave deliberationQuestion empty, deliberationTriggers and solutionOptions empty, selectedOptionKey null. For decided, provide question, triggers, summary, selected key, decision note, and 2–3 options with evidence, tradeoffs and reasons for rejecting alternatives.'
      } : {})
    },
    deliberationPolicy: {
      status: 'pending' as const,
      optionCount: { minimum: 2, maximum: 3 },
      statement: 'Before implementation, explicitly classify deliberation. Use not_required with a concrete evidence-based rationale when there is only one meaningful implementation path. Otherwise compare 2-3 concrete options with trade-offs/risks/evidence, select one, and record why. Technical choices supported by project evidence are agent-resolvable; business behavior, scope, destructive/external action, or unresolved requirement authority must be recorded as a user-authority decision.'
    },
    impactReviewPolicy: {
      requiredAfterChangedFiles: true,
      statement: 'After implementation files are recorded, run impact_get and review every high-confidence accepted Process / Rule / Expected Behavior and database contract impact. Draft/weak business records and medium-confidence graph links are advisory only and never become blockers by themselves.'
    },
    referencePolicy: {
      autoDiscovery: false,
      statement: 'Cross-project evidence is allowed only from explicit task-scoped authorizedReferences. Profile similarity or repository naming never grants reference authority. When the user directs parity with a working implementation, compare the exact reference and target counterpart, port its behavior using the target conventions, and record only necessary deviations. Do not introduce optional new architecture. A target counterpart and evidence from each designated reference are sufficient for the analogue coverage gate; relevance and classification still require review.'
    },
    executionCapsule: {
      taskKey: task.key,
      taskRevision: task.revision,
      knowledgeGeneration: task.knowledgeGeneration,
      query,
      analogues: preparedAnalogues.map(item => ({
        origin: item.origin,
        referenceRootIdentity: item.referenceRootIdentity,
        evidenceId: item.candidate.evidenceId,
        contentHash: item.candidate.contentHash,
        sourceHash: item.candidate.sourceHash,
        title: item.candidate.title,
        locator: item.candidate.locator,
        snippet: item.candidate.snippet
      })),
      documentContext: documentContext.hits.slice(0, input.contextLimit).map(hit => ({
        evidenceId: hit.evidenceId,
        contentHash: hit.contentHash,
        title: hit.title,
        locator: hit.locator,
        snippet: hit.snippet
      })),
      processKeys: processContext.hits.slice(0, input.contextLimit).map(hit => hit.record.key),
      conventionKeys: conventionCandidates.slice(0, input.contextLimit).map(hit => hit.convention.key),
      authorizedReferences: authorizedReferences.map(reference => ({
        rootIdentity: reference.rootIdentity,
        virtualPath: reference.virtualPath,
        scope: reference.scope,
        reason: reference.reason
      })),
      deliberation: {
        status: task.deliberationStatus,
        question: task.deliberationQuestion,
        triggers: task.deliberationTriggers,
        authority: task.deliberationAuthority,
        summary: task.deliberationSummary,
        options: task.solutionOptions,
        selectedOptionKey: task.selectedOptionKey,
        decisionNote: task.deliberationDecisionNote,
        implementedOptionKey: task.implementedOptionKey
      },
      learningRefs: task.learningRefs,
      openQuestions: [...task.openQuestions]
    },
    task,
    analogues,
    referenceAnalogues,
    preparedAnalogues,
    documentContext,
    processContext,
    priorConfirmedOutcomes: (priorOutcomeState.value?.hits ?? []).filter(hit => hit.provenance.liveStatus === 'accepted'),
    crossCustomerSuggestions: (patternState.value?.hits ?? []).filter(hit => hit.provenance.liveStatus === 'promoted'),
    conventionCandidates,
    limitations: [...new Set(limitations)]
  };
}
