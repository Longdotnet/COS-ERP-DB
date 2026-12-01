import { z } from 'zod';
import type { EngineeringConventionInput, EngineeringTaskInput } from '../engineering/contracts.js';
import { getEngineeringConventionHistory, getEngineeringConventions, putEngineeringConvention, searchEngineeringConventions } from '../engineering/convention-service.js';
import { discoverEngineeringAnalogues } from '../engineering/discovery.js';
import { engineeringKnowledgeScope, resolveEngineeringLineage } from '../engineering/lineage.js';
import { engineeringProfile } from '../engineering/profiles/index.js';
import { engineeringPrepareInputSchema, prepareEngineeringTask } from '../engineering/prepare-service.js';
import { getEngineeringPerformance, observeEngineeringInvocation } from '../engineering/performance.js';
import { engineeringQualityGate } from '../engineering/quality-gate.js';
import { collectDatabaseHistoryBenchmark, databaseHistoryBenchmarkSchema } from '../engineering/evals/database-history.js';
import { collectCodexHistory, codexHistorySchema } from '../engineering/evals/codex-history.js';
import { currentCaller } from '../../main/mcp/call-context.js';
import { provenSession } from '../../main/codex/ownership.js';
import { getSession } from '../../main/session/store.js';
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
import { extractVisibleWorkbook, readWorkbookFile, readWorkbookPicture, workbookInventory } from '../knowledge/xlsx-workbook.js';
import { renderWorkbookRange } from '../knowledge/xlsx-render.js';
import { checkImplementationContract, putImplementationContract } from '../engineering/implementation-contract-service.js';
import { putLinkqChecklist } from '../engineering/linkq-checklist-service.js';

type EngineeringAction =
  | 'context'
  | 'profile_get'
  | 'prepare'
  | 'discover'
  | 'task_put'
  | 'task_get'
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
  | 'contract_put'
  | 'contract_check'
  | 'checklist_put'
  | 'quality_gate';

const workbookInspectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inventory'), path: z.string().min(1).max(4096),
    taskKey: z.string().min(1).max(160).optional() }).strict(),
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

export function registerEngineeringTool(reg: SurfaceRegistrar): void {
  if (!reg.exposedCaps.read) return;
  reg.register(
    'engineering',
    toolDeclaration('engineering', () => ({
      title: 'Project-Native Engineering',
      description: 'Project-bound task prep, evidence, impact review, incident verification, learning, validation, profiles and quality gates. prepare accepts workbookPaths for explicit task-bound XLSX, including approved Downloads. workbook_inspect item JSON: mode inventory, scan, sheet, picture, or render; path; taskKey for task binding; sourceHash for non-inventory; scan uses sheetIndex/offset cursor; sheet name for sheet/picture/render; visualId for picture; bounded A1 range for native Excel render (Windows, command permission). Only visible sheets; picture and render return images. Mapped LinkQ prepare returns implementation contract request schema; contract_put item JSON {taskKey,expectedRevision,plan}, then contract_check {taskKey,phase:before|after}; resolve blockers before edits. history_benchmark reads aggregate metrics from recorded COS chats with explicit scope. codex_history_benchmark reads aggregate metrics for explicitly selected local Codex sessionIds (item JSON).',
      inputSchema: z.object({
        action: z.enum([
          'context', 'profile_get', 'prepare', 'discover',
          'task_put', 'task_get', 'task_history',
          'convention_put', 'convention_search', 'convention_get', 'convention_history',
          'validation_run', 'validation_get', 'impact_get', 'impact_put', 'incident_verify', 'performance_get',
          'history_benchmark', 'codex_history_benchmark', 'workbook_inspect', 'contract_put', 'contract_check', 'checklist_put', 'quality_gate'
        ] satisfies EngineeringAction[]),
        profile: z.string().trim().min(1).max(80).optional(),
        runtimeFamily: z.string().trim().min(1).max(120).optional(),
        sourceRevision: z.string().trim().min(1).max(160).optional(),
        item: z.string().min(1).max(64_000).optional(),
        items: z.array(z.string().trim().min(1).max(160)).min(1).max(20).optional(),
        query: z.string().trim().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional()
      }).strict().superRefine((input, ctx) => {
        const put = input.action === 'prepare' || input.action === 'task_put' || input.action === 'convention_put'
          || input.action === 'validation_run' || input.action === 'impact_put' || input.action === 'incident_verify' || input.action === 'history_benchmark' || input.action === 'codex_history_benchmark' || input.action === 'workbook_inspect' || input.action === 'contract_put' || input.action === 'contract_check' || input.action === 'checklist_put';
        const search = input.action === 'discover' || input.action === 'convention_search';
        const keyed = ['task_get', 'task_history', 'convention_get', 'convention_history', 'validation_get', 'impact_get', 'performance_get', 'quality_gate'].includes(input.action);
        if (put !== (input.item !== undefined)) {
          ctx.addIssue({ code: 'custom', path: ['item'], message: put ? 'item is required for put actions' : 'item is only valid for put actions' });
        }
        if (search !== (input.query !== undefined)) {
          ctx.addIssue({ code: 'custom', path: ['query'], message: search ? 'query is required for search/discover actions' : 'query is only valid for search/discover actions' });
        }
        if (keyed && !input.items?.length) ctx.addIssue({ code: 'custom', path: ['items'], message: 'items is required for keyed actions' });
        if (!keyed && input.items !== undefined) ctx.addIssue({ code: 'custom', path: ['items'], message: 'items is only valid for keyed actions' });
        if ((input.action === 'task_history' || input.action === 'convention_history' || input.action === 'validation_get'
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
          if (input.action === 'workbook_inspect') {
            const request = workbookInspectionSchema.parse(parseJson<unknown>(input.item, 'workbook_inspect'));
            const file = await resolvePath(reg.ctx.roots, request.path);
            if (!file.real.toLowerCase().endsWith('.xlsx')) throw new Error('Workbook inspection requires an XLSX file.');
            const buffer = await readWorkbookFile(file.real);
            const inventory = workbookInventory(buffer);
            if (request.taskKey) {
              const owner = await resolveEngineeringLineage();
              const task = (await getEngineeringTasks(owner.lineage, [request.taskKey]))[0];
              const binding = task?.workbookBindings.find(item => item.virtualPath === file.virtual);
              if (!binding) throw new Error('Workbook is not bound to this project task. Use prepare with workbookPaths first.');
              if (binding.sourceHash !== inventory.sourceHash) throw new Error('Task workbook changed; re-prepare the task.');
            }
            if (request.mode === 'inventory') return result({ path: file.virtual, ...inventory });
            if (request.mode === 'scan') {
              if (inventory.sourceHash !== request.sourceHash) throw new Error('Workbook changed since inventory; inspect it again.');
              if (request.sheetIndex >= inventory.visible.length) throw new Error('Scan cursor is outside visible sheet inventory.');
              const names = inventory.visible.slice(request.sheetIndex, request.sheetIndex + 6).map(sheet => sheet.name);
              const sheets = extractVisibleWorkbook(buffer, names).sheets;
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
            const sheet = extractVisibleWorkbook(buffer, request.sheet).sheets[0]!;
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
          const resolved = await resolveEngineeringLineage({
            profile: input.profile,
            runtimeFamily: input.runtimeFamily,
            sourceRevision: input.sourceRevision
          });
          const lineage = resolved.lineage;
          if (input.action === 'context') {
            return result({ lineage, knowledgeScope: engineeringKnowledgeScope(lineage), profile: engineeringProfile(lineage.profile) });
          }
          if (input.action === 'performance_get') {
            return result(await getEngineeringPerformance(lineage.key, input.items![0]!));
          }
          const execute = async (): Promise<ToolResult> => {
          if (input.action === 'prepare') {
            const parsed = engineeringPrepareInputSchema.parse(parseJson<unknown>(input.item, 'prepare'));
            return result(await prepareEngineeringTask(resolved, parsed, reg.ctx.roots));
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
            const request = z.object({ taskKey: z.string().min(1).max(160), phase: z.enum(['before', 'after']).default('before') }).strict().parse(parseJson<unknown>(input.item, 'contract_check'));
            const task = (await getEngineeringTasks(lineage, [request.taskKey]))[0];
            if (!task) throw new Error('Engineering task not found.');
            return result(await checkImplementationContract(resolved, task, reg.ctx.roots, request.phase));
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
          return result(await engineeringQualityGate(lineage, input.items![0]!, reg.ctx.roots, resolved.workspace));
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
          return observeEngineeringInvocation(lineage.key, taskKey, input.action, execute, value => {
            const body = value.structuredContent as { revision?: number; task?: { revision?: number } } | undefined;
            return body?.task?.revision ?? body?.revision ?? null;
          });
        } catch (error) {
          return fail(`engineering failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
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
