import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { EngineeringConventionInput, EngineeringTaskInput } from '../engineering/contracts.js';
import { getEngineeringConventionHistory, getEngineeringConventions, putEngineeringConvention, searchEngineeringConventions } from '../engineering/convention-service.js';
import { discoverEngineeringAnalogues } from '../engineering/discovery.js';
import { engineeringKnowledgeScope, rememberExplicitEngineeringTarget, resolveEngineeringLineage } from '../engineering/lineage.js';
import { engineeringProfile } from '../engineering/profiles/index.js';
import { compactEngineeringPreparation, engineeringPhaseSchema, engineeringPrepareInputSchema, prepareEngineeringTask } from '../engineering/prepare-service.js';
import { getEngineeringPerformance, observeEngineeringInvocation } from '../engineering/performance.js';
import { engineeringQualityGate } from '../engineering/quality-gate.js';
import { collectDatabaseHistoryBenchmark, databaseHistoryBenchmarkSchema } from '../engineering/evals/database-history.js';
import { collectCodexHistory, codexHistorySchema } from '../engineering/evals/codex-history.js';
import { currentCaller } from '../../main/mcp/call-context.js';
import { provenSession } from '../../main/codex/ownership.js';
import { getSession } from '../../main/session/store.js';
import { resolveProjectEngineeringWorkflow } from '../../main/projects.js';
import { getEngineeringImpact, putEngineeringImpactReview } from '../engineering/impact-service.js';
import { recordIncidentMachineVerification } from '../engineering/incident-verification-service.js';
import { getEngineeringTaskHistory, getEngineeringTasks, putEngineeringTask } from '../engineering/task-service.js';
import {
  engineeringValidationRunInputSchema,
  getEngineeringVerifications,
  runEngineeringValidation
} from '../engineering/verification-service.js';
import { fail, type SurfaceRegistrar, type ToolAnnotations, type ToolResult } from '../../main/mcp/kernel.js';
import { toolDeclaration } from '../../main/mcp/tool-declarations.js';
import { resolvePath } from '../../main/sandbox.js';
import { validateImageBytes } from '../../main/codex/view-image.js';
import { inspectVisibleWorkbookCached, readWorkbookFile, readWorkbookPicture, workbookInventory } from '../knowledge/xlsx-workbook.js';
import { auditWorkbook } from '../engineering/tlgp-audit.js';
import { inspectSsmsResult, ssmsInspectionSchema, sqlReviewPacketSchema } from '../engineering/ssms-inspection.js';
import { inspectReviewEvidence } from '../engineering/sql-review-evidence.mjs';
import { renderWorkbookRange } from '../knowledge/xlsx-render.js';
import { checkImplementationContract, putImplementationContract } from '../engineering/implementation-contract-service.js';
import { databaseReconciliationRequestSchema } from '../engineering/implementation-contract.js';
import { putLinkqChecklist } from '../engineering/linkq-checklist-service.js';
import { orchestrationRequestSchema, runEngineeringOrchestration } from '../engineering/orchestration.js';
import { issueEngineeringPatchGrant, revokeCurrentEngineeringPatchGrant, resumeEngineeringPatchGrant, serializeEngineeringPatch, type ConfirmPatchHandoff } from '../engineering/patch-admission.js';
import { LINKQ_STANDARD_POLICY, LINKQ_TASK_POLICY } from '../engineering/profiles/linkq-policy.js';
import { detectMappedLinkqWorkspace } from '../engineering/profiles/linkq.js';
import { adaptivePhaseRequestSchema } from '../engineering/adaptive-phase-schema.js';
import { runAdaptivePhase } from '../engineering/adaptive-phase.js';
import { phaseWatchdogForTask } from '../engineering/phase-efficiency.js';
import { queryRoslyn, roslynQuerySchema } from '../engineering/roslyn-query.js';
import { runTaskSemanticReview } from '../engineering/semantic-review-service.js';
import { taskNext, nextFromGate } from '../engineering/task-next.js';
import { updateSessionPlan } from '../../main/session/store.js';
import { agentPlanUpdateSchema } from '../../shared/agent-plan.js';

type EngineeringAction =
  | 'context'
  | 'profile_get'
  | 'prepare'
  | 'schema_get'
  | 'discover'
  | 'task_put'
  | 'task_get'
  | 'task_next'
  | 'task_history'
  | 'convention_put'
  | 'convention_search'
  | 'convention_get'
  | 'convention_history'
  | 'validation_run'
  | 'validation_get'
  | 'impact_get'
  | 'impact_put'
  | 'incident_verify'
  | 'performance_get'
  | 'history_benchmark'
  | 'codex_history_benchmark'
  | 'workbook_inspect'
  | 'result_inspect'
  | 'roslyn_query'
  | 'contract_put'
  | 'contract_check'
  | 'checklist_put'
  | 'quality_gate'
  | 'adaptive_phase'
  | 'orchestration';

const workbookInspectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inventory'), path: z.string().min(1).max(4096),
    taskKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({ mode: z.literal('audit'), path: z.string().min(1).max(4096),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/), sheets: z.array(z.string().min(1).max(128)).min(1).max(512),
    offset: z.number().int().min(0).default(0), taskKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({ mode: z.literal('scan'), path: z.string().min(1).max(4096),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/), sheetIndex: z.number().int().min(0).default(0),
    offset: z.number().int().min(0).default(0), taskKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({ mode: z.literal('sheet'), path: z.string().min(1).max(4096),
    sheet: z.string().min(1).max(128), sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().int().min(0).default(0), visualOffset: z.number().int().min(0).default(0),
    taskKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({ mode: z.literal('picture'), path: z.string().min(1).max(4096),
    sheet: z.string().min(1).max(128), sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    visualId: z.string().min(1).max(128),
    taskKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({ mode: z.literal('render'), path: z.string().min(1).max(4096),
    sheet: z.string().min(1).max(128), sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    range: z.string().min(3).max(32), taskKey: z.string().min(1).max(160).optional() }).strict()
]);
// Compatibility for a provider that still caches the original tool schema (item exists,
// projectRoot does not). The only accepted context item is the exact target selector.
const contextSelector = z.object({ projectRoot: z.string().trim().min(1).max(4096) }).strict();

function result(value: unknown): ToolResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>
  };
}

function parseJson<T>(value: string | undefined, label: string): T {
  if (!value) throw new Error(`${label} requires item JSON.`);
  try { return JSON.parse(value) as T; }
  catch { throw new Error(`${label} item must be valid JSON.`); }
}

const confirmLocalPatchHandoff: ConfirmPatchHandoff = async handoff => {
  const { dialog } = await import('electron');
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'Approve source handoff',
    message: 'Allow this connector call to continue the existing LinkQ task?',
    detail: [
      handoff.projectRoot,
      `${JSON.stringify(handoff.taskKey)} (revision ${handoff.revision})`,
      handoff.recordedJournal
        ? 'Approval replaces the previous write grant for this task.'
        : 'Review the existing file changes before approving. Approval records the reviewed changes and keeps the original baseline.',
      ...handoff.files.map(file => `${file.action} ${JSON.stringify(file.path)}${file.changed ? ' (already changed)' : ''}`)
    ].join('\n'),
    buttons: ['Cancel', 'Approve handoff'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  return response === 1;
};

export function registerEngineeringTool(reg: SurfaceRegistrar, confirmPatchHandoff = confirmLocalPatchHandoff): void {
  if (!reg.exposedCaps.read) return;
  reg.register(
    'engineering',
    toolDeclaration('engineering', () => ({
      title: 'Project-Native Engineering',
      description: 'Project-bound task prep, evidence, impact review, incident verification, learning, validation, profiles and quality gates. Codex/external callers must pass the actual owning project directory as top-level projectRoot on every project-bound action; context normally uses no item; a cached direct schema may use item JSON {"projectRoot":"absolute approved target"} instead. A verified COS conversation pins an explicit context root; external callers still pass projectRoot per call. Context returns the live LinkQ workflow mode, policy and prepareSchema. In Guided, contract_check(before) authorizes exact source patches. Standard uses ordinary Core patches without a permit. prepare item JSON requires taskKey and goal; optional requirements, analogueQuery, analogueScope, analogueTargetPaths, authorizedReferences, attachmentPaths, workbookPaths, analogueLimit, contextLimit, expectedRevision. workbook_inspect item JSON: mode inventory, scan, sheet, picture, or render; path; taskKey for task binding; sourceHash for non-inventory; scan uses sheetIndex/offset cursor; sheet name for sheet/picture/render; visualId for picture; bounded A1 range for native Excel render (Windows, command permission). Only visible sheets; picture and render return images. result_inspect item JSON: mode all or inventory and path; table mode adds sourceHash, tableIndex and optional offset/limit; compare mode adds tableIndex, group, variant, baseline, metrics and optional sourceHash, returning exact cells and deterministic percentage deltas. Review mode adds explicit item projectRoot, scriptPath, ranges ([[first,last],...]), tableIndex, group, variant, baseline, metrics; optional sourceHash/scriptHash. Returns one compact read-only lineage and exact SSMS/script evidence packet; no edit admission. Exact SSMS text cells and source line anchors, no SQL execution or business verification. For Guided LinkQ tasks, prepare returns the implementation contract request schema; contract_put item JSON {taskKey,expectedRevision,plan}, then contract_check {taskKey,phase:before|after}; resolve blockers before edits. orchestration item JSON: op schema (no run required), or create {workbookPath,selectedSheets,goal,workers}; durable per-sheet review and dependency queue, worker claim/submit, Lead review/plan/finalize, never replaces P3/P4. Use native workers for execution; only exact selected sheets are implementation scope. history_benchmark reads aggregate metrics from recorded COS chats with explicit scope. codex_history_benchmark reads aggregate metrics for explicitly selected local Codex sessionIds (item JSON).',
      inputSchema: z.object({
        action: z.enum([
          'context', 'profile_get', 'prepare', 'schema_get', 'discover',
          'task_put', 'task_get', 'task_next', 'task_history',
          'convention_put', 'convention_search', 'convention_get', 'convention_history',
          'validation_run', 'validation_get', 'impact_get', 'impact_put', 'incident_verify', 'performance_get',
          'history_benchmark', 'codex_history_benchmark', 'workbook_inspect', 'result_inspect', 'roslyn_query', 'contract_put', 'contract_check', 'checklist_put', 'quality_gate', 'orchestration', 'adaptive_phase'
        ] satisfies EngineeringAction[]),
        profile: z.string().trim().min(1).max(80).optional(),
        runtimeFamily: z.string().trim().min(1).max(120).optional(),
        sourceRevision: z.string().trim().min(1).max(160).optional(),
        projectRoot: z.string().trim().min(1).max(4096).optional().describe('Absolute approved owning project directory, required for project-bound Codex/external calls. Pass outside item; cannot override a bound COS project or verified worker checkout.'),
        item: z.string().min(1).max(64_000).optional(),
        items: z.array(z.string().trim().min(1).max(160)).min(1).max(20).optional(),
        query: z.string().trim().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional()
      }).strict().superRefine((input, ctx) => {
        const put = input.action === 'prepare' || input.action === 'schema_get' || input.action === 'task_put' || input.action === 'convention_put'
          || input.action === 'validation_run' || input.action === 'impact_put' || input.action === 'incident_verify' || input.action === 'history_benchmark' || input.action === 'codex_history_benchmark' || input.action === 'workbook_inspect' || input.action === 'result_inspect' || input.action === 'contract_put' || input.action === 'contract_check' || input.action === 'checklist_put' || input.action === 'orchestration' || input.action === 'adaptive_phase';
        const itemRequired = put || input.action === 'roslyn_query';
        const search = input.action === 'discover' || input.action === 'convention_search';
        const keyed = ['task_get', 'task_next', 'task_history', 'convention_get', 'convention_history', 'validation_get', 'impact_get', 'performance_get', 'quality_gate'].includes(input.action);
        if (input.action === 'context' && input.item !== undefined) {
          let valid = false;
          try { valid = !input.projectRoot && contextSelector.safeParse(JSON.parse(input.item)).success; } catch { /* invalid */ }
          if (!valid) ctx.addIssue({ code: 'custom', path: ['item'], message: 'context item accepts only {"projectRoot":"absolute approved target"} when top-level projectRoot is unavailable' });
        } else if (itemRequired !== (input.item !== undefined)) {
          ctx.addIssue({ code: 'custom', path: ['item'], message: itemRequired ? 'item JSON is required for this action' : 'item is not valid for this action; use top-level projectRoot to select an unbound project' });
        }
        if (search !== (input.query !== undefined)) {
          ctx.addIssue({ code: 'custom', path: ['query'], message: search ? 'query is required for search/discover actions' : 'query is only valid for search/discover actions' });
        }
        if (keyed && !input.items?.length) ctx.addIssue({ code: 'custom', path: ['items'], message: 'items is required for keyed actions' });
        if (!keyed && input.items !== undefined) ctx.addIssue({ code: 'custom', path: ['items'], message: 'items is only valid for keyed actions' });
        if ((input.action === 'task_next' || input.action === 'task_history' || input.action === 'convention_history' || input.action === 'validation_get'
          || input.action === 'impact_get' || input.action === 'performance_get' || input.action === 'quality_gate') && input.items?.length !== 1) {
          ctx.addIssue({ code: 'custom', path: ['items'], message: `${input.action} requires exactly one key` });
        }
        if (input.limit !== undefined && !search) ctx.addIssue({ code: 'custom', path: ['limit'], message: 'limit is only valid for search/discover actions' });
        if (input.action === 'discover' && input.limit !== undefined && (input.limit < 3 || input.limit > 7)) {
          ctx.addIssue({ code: 'custom', path: ['limit'], message: 'discover limit must be between 3 and 7' });
        }
      }),
      annotations: { readOnlyHint: false, destructiveHint: false } as ToolAnnotations
    })),
    async input => {
      const run = async (): Promise<ToolResult> => {
        try {
          if (input.action === 'profile_get') return result(engineeringProfile(input.profile));
          if (input.action === 'schema_get') return result(engineeringPhaseSchema(parseJson<unknown>(input.item, 'schema_get')));
          if (input.action === 'adaptive_phase' && parseJson<{ op?: string }>(input.item, 'adaptive_phase').op === 'schema') {
            return result({ requestSchema: z.toJSONSchema(adaptivePhaseRequestSchema) });
          }
          if (input.action === 'result_inspect') {
            const raw = parseJson<unknown>(input.item, 'result_inspect');
            if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'review') {
              const request = sqlReviewPacketSchema.parse(raw);
              if (input.projectRoot !== undefined || input.profile !== undefined || input.runtimeFamily !== undefined || input.sourceRevision !== undefined)
                throw new Error('Review requires its explicit item projectRoot; lineage overrides are not accepted.');
              const resolved = await resolveEngineeringLineage({ projectRoot: request.projectRoot }, reg.ctx.roots);
              const [file, script] = await Promise.all([resolvePath(reg.ctx.roots, request.path), resolvePath(reg.ctx.roots, request.scriptPath)]);
              if (file.root.remote || script.root.remote || !/\.(?:txt|rpt|log)$/i.test(file.real) || !/\.sql$/i.test(script.real))
                throw new Error('Review requires approved local SSMS text and SQL source files.');
              const packet = await inspectReviewEvidence(file.real, script.real, request);
              if ((request.sourceHash && request.sourceHash !== packet.raw.sourceHash) || (request.scriptHash && request.scriptHash !== packet.script.sha256))
                throw new Error('Review input changed; re-inspect the current source.');
              // Read-only lineage verification; neither pin nor revoke any existing edit permit.
              // Return one compact representation, not the same evidence in text and structuredContent.
              const body = JSON.stringify({ mode: 'review', workspace: resolved.workspace.virtual, lineage: resolved.lineage,
                rawPath: file.virtual, scriptPath: script.virtual, ...packet,
                review: 'Read-only review of supplied historical evidence. No SQL execution, current DB verification, semantic acceptance or edit admission. Use the database tool to verify current DB identity and deployed hashes/SET options if relevant. Inspect omitted script ranges as needed; distinguish scope, warnings and performance from business correctness. Before any implementation or scope change obtain full engineering context and applicable contract/quality gates.' });
              if (Buffer.byteLength(body, 'utf8') > 38_000) throw new Error('Review response exceeds 38KB; split source ranges without dropping necessary evidence.');
              return { content: [{ type: 'text' as const, text: body }] };
            }
            const request = ssmsInspectionSchema.parse(raw);
            const file = await resolvePath(reg.ctx.roots, request.path);
            return result(await inspectSsmsResult(file.real, file.virtual, request));
          }
          if (input.action === 'orchestration' && (parseJson<{ op?: string }>(input.item, 'orchestration')).op === 'schema') {
            return result({ requestSchema: z.toJSONSchema(orchestrationRequestSchema) });
          }
          if (input.action === 'workbook_inspect') {
            const request = workbookInspectionSchema.parse(parseJson<unknown>(input.item, 'workbook_inspect'));
            const file = await resolvePath(reg.ctx.roots, request.path);
            if (!file.real.toLowerCase().endsWith('.xlsx')) throw new Error('Workbook inspection requires an XLSX file.');
            const buffer = await readWorkbookFile(file.real);
            const inventory = workbookInventory(buffer);
            if (request.taskKey) {
              const owner = await resolveEngineeringLineage({ projectRoot: input.projectRoot }, reg.ctx.roots);
              const task = (await getEngineeringTasks(owner.lineage, [request.taskKey]))[0];
              const binding = task?.workbookBindings.find(item => item.virtualPath === file.virtual);
              if (!binding) throw new Error('Workbook is not bound to this project task. Use prepare with workbookPaths first.');
              if (binding.sourceHash !== inventory.sourceHash) throw new Error('Task workbook changed; re-prepare the task.');
            }
            if (request.mode === 'inventory') return result({ path: file.virtual, ...inventory });
            if (request.mode === 'audit') {
              if (inventory.sourceHash !== request.sourceHash) throw new Error('Workbook changed since inventory; inspect it again.');
              const audit = auditWorkbook(buffer, request.sheets);
              if (request.offset > audit.findings.length) throw new Error('Audit offset is outside findings.');
              const end = Math.min(audit.findings.length, request.offset + 15);
              return result({ path: file.virtual, sourceHash: audit.sourceHash, visibleCount: audit.visibleCount,
                scope: request.sheets, findingCount: audit.findings.length, findings: audit.findings.slice(request.offset, end),
                nextOffset: end < audit.findings.length ? end : null,
                review: 'Deterministic candidate checks, not semantic approval. Resolve with actual Core/DB/workbook evidence or a recorded business decision. Inspect additional semantic and visual conflicts independently.' });
            }
            if (request.mode === 'scan') {
              if (inventory.sourceHash !== request.sourceHash) throw new Error('Workbook changed since inventory; inspect it again.');
              if (request.sheetIndex >= inventory.visible.length) throw new Error('Scan cursor is outside visible sheet inventory.');
              const names = inventory.visible.slice(request.sheetIndex, request.sheetIndex + 6).map(sheet => sheet.name);
              const sheets = inspectVisibleWorkbookCached(buffer, names).sheets;
              const blocks: Array<{ name: string; sheetIndex: number; offset: number; text: string; visualCount: number; complete: boolean }> = [];
              let remaining = 24_000;
              let next: { sheetIndex: number; offset: number } | null = null;
              for (const [index, sheet] of sheets.entries()) {
                const sheetIndex = request.sheetIndex + index, offset = index === 0 ? request.offset : 0;
                if (offset >= sheet.text.length) throw new Error('Scan offset is outside sheet text.');
                const end = Math.min(sheet.text.length, offset + remaining);
                blocks.push({ name: sheet.name, sheetIndex, offset, text: sheet.text.slice(offset, end), visualCount: sheet.visuals.length, complete: end === sheet.text.length });
                remaining -= end - offset;
                if (end < sheet.text.length) { next = { sheetIndex, offset: end }; break; }
                next = sheetIndex + 1 < inventory.visible.length ? { sheetIndex: sheetIndex + 1, offset: 0 } : null;
                if (!remaining) break;
              }
              return result({ path: file.virtual, sourceHash: inventory.sourceHash, visibleCount: inventory.visible.length, blocks, next, review: 'Follow next until null; inspect each visual separately. Text delivery does not establish semantic review.' });
            }
            if (request.mode === 'render') {
              return reg.guarded('command', 'engineering', async () => {
                const rendered = await renderWorkbookRange(buffer, request.sheet, request.sourceHash, request.range);
                const mimeType = await validateImageBytes(rendered.bytes);
                return { content: [
                  { type: 'text' as const, text: JSON.stringify({ path: file.virtual, sheet: request.sheet, range: rendered.range, sourceHash: rendered.sourceHash, renderer: rendered.renderer, review: 'Native print-layout preview of the selected range; inspect the image, not just its delivery. Split large areas and include all relevant anchors.' }) },
                  { type: 'image' as const, data: rendered.bytes.toString('base64'), mimeType }
                ] };
              });
            }
            if (request.mode === 'picture') {
              const picture = readWorkbookPicture(buffer, request.sheet, request.visualId, request.sourceHash);
              const mimeType = await validateImageBytes(picture.bytes);
              return { content: [
                { type: 'text' as const, text: JSON.stringify({ path: file.virtual, sheet: request.sheet, sourceHash: picture.inventory.sourceHash, visual: picture.visual, review: 'Image delivered; visual interpretation is not automatically verified.' }) },
                { type: 'image' as const, data: picture.bytes.toString('base64'), mimeType }
              ] };
            }
            if (inventory.sourceHash !== request.sourceHash) throw new Error('Workbook changed since inventory; inspect it again.');
            const sheet = inspectVisibleWorkbookCached(buffer, request.sheet).sheets[0]!;
            const end = Math.min(sheet.text.length, request.offset + 12_000);
            const visuals = sheet.visuals.slice(request.visualOffset, request.visualOffset + 25);
            return result({ path: file.virtual, sourceHash: inventory.sourceHash, name: sheet.name, id: sheet.id,
              meaningfulCells: sheet.meaningfulCells, text: sheet.text.slice(request.offset, end),
              nextOffset: end < sheet.text.length ? end : null, visualCount: sheet.visuals.length,
              visuals: visuals.map(visual => ({ ...visual, text: visual.text.slice(0, 500), textTruncated: visual.text.length > 500 })),
              nextVisualOffset: request.visualOffset + visuals.length < sheet.visuals.length ? request.visualOffset + visuals.length : null,
              limitations: sheet.limitations.slice(0, 50), limitationsTruncated: sheet.limitations.length > 50 });
          }
          if (input.action === 'codex_history_benchmark') {
            const request = codexHistorySchema.parse(parseJson<unknown>(input.item, 'codex_history_benchmark'));
            return result(await collectCodexHistory(request));
          }
          if (input.action === 'history_benchmark') {
            const request = databaseHistoryBenchmarkSchema.parse(parseJson<unknown>(input.item, 'history_benchmark'));
            const caller = currentCaller();
            const sessionId = provenSession(caller.requestId, caller.sessionId ?? null);
            if (!sessionId) throw new Error('History benchmark requires a proven local chat session.');
            const session = await getSession(sessionId);
            if (!session) throw new Error('Current local session is unavailable.');
            return result(await collectDatabaseHistoryBenchmark(request, session.projectId ?? null));
          }
          const explicitRoot = input.projectRoot ?? (input.action === 'context' && input.item ? contextSelector.parse(parseJson<unknown>(input.item, 'context')).projectRoot : undefined);
          const resolved = await resolveEngineeringLineage({
            profile: input.profile,
            runtimeFamily: input.runtimeFamily,
            sourceRevision: input.sourceRevision,
            projectRoot: explicitRoot
          }, reg.ctx.roots);
          const lineage = resolved.lineage;
          if (input.action === 'roslyn_query') {
            const request = roslynQuerySchema.parse(parseJson<unknown>(input.item, 'roslyn_query'));
            return reg.guarded('command', 'engineering', async () => {
              const runQuery = async () => {
                const output = request.taskReview
                  ? await runTaskSemanticReview(resolved, reg.ctx.roots, request)
                  : await queryRoslyn(reg.ctx.roots, { ...resolved.workspace, runtimeFamily: lineage.runtimeFamily }, request);
                return { content: [{ type: 'text' as const, text: JSON.stringify(output) }] };
              };
              return request.taskReview ? reg.guarded('edit','engineering',runQuery) : runQuery();
            });
          }
          if (input.action === 'adaptive_phase') {
            const request = adaptivePhaseRequestSchema.parse(parseJson<unknown>(input.item, 'adaptive_phase'));
            const outcome = await runAdaptivePhase(resolved, reg.ctx.roots, request);
            // Reuse the existing session plan renderer; durable phase state stays
            // in Engineering, and a missing UI binding cannot change acceptance.
            if ('uiPlan' in outcome && request.op !== 'status') {
              const caller = currentCaller();
              if (caller.sessionId && caller.conversationId) {
                const projected = agentPlanUpdateSchema.safeParse(outcome.uiPlan);
                if (projected.success) {
                  const updated = await updateSessionPlan(caller.sessionId, caller.conversationId, projected.data, Date.now()).catch(() => false);
                  return result({ ...outcome, planDisplayed: updated });
                }
              }
            }
            return result(outcome);
          }
          if (input.action === 'orchestration') {
            const request = orchestrationRequestSchema.parse(parseJson<unknown>(input.item, 'orchestration'));
            return result(await runEngineeringOrchestration(resolved, reg.ctx.roots, request));
          }
          if (input.action === 'context') {
            const explicitTargetPinned = explicitRoot ? rememberExplicitEngineeringTarget(resolved) : false;
            if (explicitRoot) revokeCurrentEngineeringPatchGrant(lineage.key);
            const mapped = await detectMappedLinkqWorkspace(resolved.workspace.real);
            const workflowMode = mapped
              ? await resolveProjectEngineeringWorkflow(null, resolved.workspace.real)
              : await resolveProjectEngineeringWorkflow(lineage.projectId);
            const standard = workflowMode === 'standard';
            return result({ lineage, workspace: resolved.workspace.virtual, knowledgeScope: engineeringKnowledgeScope(lineage), profile: engineeringProfile(lineage.profile), workflowMode,
              explicitTargetPinned, ...(mapped ? {
                sourceAdmissionRequired: !standard,
                policy: standard ? LINKQ_STANDARD_POLICY : LINKQ_TASK_POLICY,
                prepareSchema: z.toJSONSchema(engineeringPrepareInputSchema),
                roslynQuerySchema: z.toJSONSchema(roslynQuerySchema),
                next: standard
                  ? 'Verify the current source, then use Core apply_patch within approved scope. No Engineering task or patch permit is needed.'
                  : 'For an existing task use task_next and its current revision. Use contract_check(resume) for the owning local session or contract_check(handoff) with local approval to change callers. Only a new task needs prepare, contract_put and contract_check(before). If the provider caches old actions, call the live Core exec tool with tools.engineering.'
              } : {}) });
          }
          if (input.action === 'performance_get') {
            return result(await getEngineeringPerformance(lineage.key, input.items![0]!));
          }
          const execute = async (): Promise<ToolResult> => {
          if (input.action === 'task_next') return result(await taskNext(resolved, reg.ctx.roots, input.items![0]!));
          if (input.action === 'prepare') {
            const parsed = engineeringPrepareInputSchema.parse(parseJson<unknown>(input.item, 'prepare'));
            const prepared = await prepareEngineeringTask(resolved, parsed, reg.ctx.roots);
            return result(parsed.responseDetail === 'compact' ? compactEngineeringPreparation(prepared) : prepared);
          }
          if (input.action === 'discover') {
            return result(await discoverEngineeringAnalogues(resolved, input.query!, reg.ctx.roots, input.limit ?? 7));
          }
          if (input.action === 'task_put') {
            return result(await putEngineeringTask(lineage, parseJson<EngineeringTaskInput>(input.item, 'task_put')));
          }
          if (input.action === 'contract_put') return result(await putImplementationContract(resolved, parseJson<unknown>(input.item, 'contract_put'), reg.ctx.roots));
          if (input.action === 'checklist_put') return result(await putLinkqChecklist(resolved, parseJson<unknown>(input.item, 'checklist_put'), reg.ctx.roots));
          if (input.action === 'contract_check') {
            const request = z.object({ taskKey: z.string().min(1).max(160), phase: z.enum(['before', 'after', 'resume', 'handoff']).default('before'),
              expectedRevision:z.number().int().positive().optional(),
              databaseReview:z.array(databaseReconciliationRequestSchema).min(1).max(32).optional() }).strict()
              .refine(r => (r.phase !== 'resume' && r.phase !== 'handoff') || r.expectedRevision !== undefined, 'Resume and handoff require the current task revision.')
              .refine(r => !r.databaseReview || r.phase === 'resume' || r.phase === 'handoff', 'Database reconciliation requires phase resume or handoff.')
              .parse(parseJson<unknown>(input.item, 'contract_check'));
            const inspect=async()=>{
              const task = (await getEngineeringTasks(lineage, [request.taskKey]))[0];
              if (!task) throw new Error('Engineering task not found.');
              if(request.expectedRevision!==undefined&&task.revision!==request.expectedRevision)throw new Error('Contract check revision changed.');
              if(request.phase==='before'||request.phase==='resume')revokeCurrentEngineeringPatchGrant();
              const check=request.phase==='resume'||request.phase==='handoff'
                ?await resumeEngineeringPatchGrant(resolved,task,reg.ctx.roots,request.databaseReview,undefined,
                  request.phase==='handoff'?confirmPatchHandoff:undefined)
                :await checkImplementationContract(resolved,task,reg.ctx.roots,request.phase);
              const state={taskKey:task.key,revision:task.revision,...check,phase:request.phase,
                ...(check.databaseReconciliations?{databaseReconciliations:check.databaseReconciliations.map(
                  ({previousDefinition,observedDefinition,...reconciliation})=>reconciliation)}:{})};
              return result(request.phase==='before'&&check.status==='ready_for_implementation'
                ?{...state,...await issueEngineeringPatchGrant(resolved,task)}:state);
            };
            return request.phase==='after'?inspect():reg.guarded('edit','engineering',()=>serializeEngineeringPatch(inspect));
          }
          if (input.action === 'task_get') {
            const tasks = await getEngineeringTasks(lineage, input.items!);
            return result({
              lineage,
              tasks,
              performance: await Promise.all(input.items!.map(taskKey => getEngineeringPerformance(lineage.key, taskKey, 10)))
            });
          }
          if (input.action === 'task_history') return result({ lineage, history: await getEngineeringTaskHistory(lineage, input.items![0]!) });
          if (input.action === 'convention_put') {
            return result(await putEngineeringConvention(lineage, parseJson<EngineeringConventionInput>(input.item, 'convention_put'), reg.ctx.roots));
          }
          if (input.action === 'convention_search') {
            return result({ lineage, hits: await searchEngineeringConventions(lineage, input.query!, input.limit ?? 12) });
          }
          if (input.action === 'convention_get') return result({ lineage, conventions: await getEngineeringConventions(lineage, input.items!) });
          if (input.action === 'convention_history') return result({ lineage, history: await getEngineeringConventionHistory(lineage, input.items![0]!) });
          if (input.action === 'validation_run') {
            const parsed = engineeringValidationRunInputSchema.parse(parseJson<unknown>(input.item, 'validation_run'));
            return result(await runEngineeringValidation(resolved, parsed, reg.ctx.roots));
          }
          if (input.action === 'validation_get') {
            const all = await getEngineeringVerifications(lineage, input.items![0]!);
            const verifications = all.slice(-50);
            return result({ lineage, verifications, total: all.length, truncated: all.length > verifications.length });
          }
          if (input.action === 'impact_get') {
            return result(await getEngineeringImpact(resolved, input.items![0]!, reg.ctx.roots));
          }
          if (input.action === 'impact_put') {
            return result(await putEngineeringImpactReview(resolved, parseJson<unknown>(input.item, 'impact_put'), reg.ctx.roots));
          }
          if (input.action === 'incident_verify') {
            return result(await recordIncidentMachineVerification(resolved, parseJson<unknown>(input.item, 'incident_verify'), reg.ctx.roots));
          }
          const gate = await engineeringQualityGate(lineage, input.items![0]!, reg.ctx.roots, resolved.workspace);
          return result({ ...gate, nextWork: nextFromGate(gate) });
          };
          let taskKey = input.items?.[0] ?? '__unattributed__';
          if (input.action === 'prepare' || input.action === 'task_put' || input.action === 'validation_run'
            || input.action === 'impact_put' || input.action === 'incident_verify' || input.action === 'contract_put' || input.action === 'contract_check' || input.action === 'checklist_put') {
            try {
              const parsed = JSON.parse(input.item ?? '{}') as { taskKey?: unknown; key?: unknown };
              const selected = parsed.taskKey ?? parsed.key;
              if (typeof selected === 'string' && selected.trim()) taskKey = selected.trim();
            } catch { /* Original input validation remains authoritative. */ }
          }
          if (input.action === 'discover' || input.action === 'convention_search') taskKey = '__unattributed__';
          const response = await observeEngineeringInvocation(lineage.key, taskKey, input.action, execute, value => {
            const body = value.structuredContent as { revision?: number; task?: { revision?: number } } | undefined;
            return body?.task?.revision ?? body?.revision ?? null;
          }, value => {
            const body = value.structuredContent;
            if (!body || !['prepare','contract_check','quality_gate','checklist_put','task_next'].includes(input.action)) return null;
            // Persist only a digest, not blocker messages, source, grants or credentials.
            const task = body.task as {revision?: number; knowledgeGeneration?: string} | undefined;
            const gate = body.linkqChecklist as {rows?: Array<{id: string; status: string; machine: string; note: string}>} | undefined;
            const review = body.review as {basisHash?: string; assessments?: unknown[]} | undefined;
            return createHash('sha256').update(JSON.stringify([input.action, body.phase, task?.revision ?? body.revision,
              task?.knowledgeGeneration, body.status, body.blockers, body.attention, body.codeReview,body.next,body.files,body.postCode,
              gate?.rows?.map(r => [r.id, r.status, r.machine, r.note]), review?.basisHash, review?.assessments])).digest('hex');
          });
          if (taskKey !== '__unattributed__' && ['prepare','contract_check','checklist_put','quality_gate','validation_run'].includes(input.action)) {
            // Advisory only: a telemetry read must not change admission, a gate or execution result.
            const watchdog = await phaseWatchdogForTask(lineage, taskKey).catch(() => null);
            if (watchdog?.warnings.length && response.structuredContent && !response.isError) {
              return result({ ...response.structuredContent, progressWatchdog: watchdog });
            }
          }
          return response;
        } catch (error) {
          return fail(`engineering failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      if (input.action === 'orchestration') {
        let op: unknown;
        try { op = (JSON.parse(input.item ?? '{}') as { op?: unknown }).op; } catch { op = null; }
        return reg.guarded(op === 'schema' || op === 'status' || op === 'suggest_plan' ? 'read' : 'edit', 'engineering', run);
      }
      if (input.action === 'adaptive_phase') {
        let op: unknown;
        try { op = (JSON.parse(input.item ?? '{}') as { op?: unknown }).op; } catch { op = null; }
        return reg.guarded(op === 'schema' || op === 'status' || op === 'suggest' ? 'read' : 'edit', 'engineering', run);
      }
      if (input.action === 'prepare' || input.action === 'task_put' || input.action === 'convention_put'
        || input.action === 'impact_put' || input.action === 'incident_verify' || input.action === 'contract_put' || input.action === 'checklist_put') return reg.guarded('edit', 'engineering', run);
      if (input.action === 'validation_run') {
        let kind: unknown;
        try { kind = (JSON.parse(input.item ?? '{}') as { kind?: unknown }).kind; } catch { kind = null; }
        return kind === 'sql_scale'
          ? reg.guarded('read', 'engineering', run)
          : reg.guarded('command', 'engineering', run);
      }
      return reg.guarded('read', 'engineering', run);
    }
  );
}
