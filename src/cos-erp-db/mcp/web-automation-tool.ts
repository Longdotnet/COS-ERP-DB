import { z } from 'zod';
import { getConfig } from '../../main/config.js';
import { currentCall, emptyEvidence, type CallContext } from '../../main/mcp/call-context.js';
import { fail, failIdentity, type SurfaceRegistrar, type ToolAnnotations, type ToolResult } from '../../main/mcp/kernel.js';
import { toolDeclaration } from '../../main/mcp/tool-declarations.js';
import type { WebAutomationOutputSpec, WebAutomationRunView, WebAutomationStep } from '../web-automation/contracts.js';
import { cancelWebAutomation, completeWebAutomation, continueWebAutomation, diagnoseWebAutomation, findWebAutomation, getWebAutomation, queueWebAutomation, resumeWebAutomation, startWebAutomation, takeOverWebAutomation, waitWebAutomation, watchWebAutomation } from '../web-automation/runtime.js';

const browserToolsDisabled = 'TOOL_DISABLED: CoS browser MCP tools are disabled in Settings.';

const tabId = z.string().regex(/^[a-f\d-]{36}:\d+$/i);
const browserId = z.string().uuid();
const target = z.object({
  role: z.string().max(50).optional(),
  name: z.string().min(1).max(500),
  match: z.enum(['exact', 'contains']).default('exact'),
  context: z.array(z.string().min(1).max(300)).max(4).optional()
}).strict();
const guard = z.object({
  urlContains: z.string().max(1000).optional(),
  titleContains: z.string().max(500).optional(),
  readyState: z.enum(['loading', 'interactive', 'complete']).optional(),
  textIncludes: z.array(z.string().min(1).max(500)).max(8).optional(),
  textExcludes: z.array(z.string().min(1).max(500)).max(8).optional(),
  targetExists: z.array(target).max(8).optional(),
  targetAbsent: z.array(target).max(8).optional()
}).strict();
const tabAlias = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);
const browserAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('checkpoint'), reason: z.string().min(1).max(1000) }).strict(),
  z.object({ type: z.literal('navigate'), url: z.string().url().max(8192) }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('forward') }).strict(),
  z.object({ type: z.literal('reload') }).strict(),
  z.object({ type: z.literal('click'), target, button: z.enum(['left', 'middle', 'right']).default('left'), clickCount: z.number().int().min(1).max(3).default(1) }).strict(),
  z.object({ type: z.literal('hover'), target }).strict(),
  z.object({ type: z.literal('fill'), target, text: z.string().max(24000) }).strict(),
  z.object({ type: z.literal('type'), target, text: z.string().max(24000) }).strict(),
  z.object({ type: z.literal('select'), target, values: z.array(z.string().max(1000)).min(1).max(50) }).strict(),
  z.object({ type: z.literal('fill_form'), fields: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('fill'), target, text: z.string().max(24000) }).strict(),
    z.object({ type: z.literal('select'), target, values: z.array(z.string().max(1000)).min(1).max(50) }).strict()
  ])).min(1).max(20) }).strict(),
  z.object({ type: z.literal('upload'), fileRefs: z.array(z.string().regex(/^attachment:[a-f\d-]{36}$/i)).min(1).max(10).optional(), source: z.literal('current_screen').optional(), target: target.optional() }).strict()
    .superRefine((value, ctx) => {
      if (!!value.fileRefs === !!value.source) ctx.addIssue({ code: 'custom', path: ['fileRefs'], message: 'upload requires exactly one of fileRefs or source' });
    }),
  z.object({ type: z.literal('key'), key: z.string().min(1).max(100), target: target.optional(), holdMs: z.number().int().min(0).max(2000).optional() }).strict(),
  z.object({ type: z.literal('scroll'), target, deltaX: z.number().finite().min(-10000).max(10000).default(0), deltaY: z.number().finite().min(-10000).max(10000).default(0) }).strict(),
  z.object({ type: z.literal('drag'), target, toTarget: target }).strict(),
  z.object({ type: z.literal('dialog'), accept: z.boolean(), text: z.string().max(24000).optional() }).strict(),
  z.object({ type: z.literal('adopt_tab'), alias: tabAlias, urlContains: z.string().min(1).max(1000).optional(), titleContains: z.string().min(1).max(500).optional() }).strict(),
  z.object({ type: z.literal('switch_tab'), alias: tabAlias }).strict(),
  z.object({ type: z.literal('close_tab'), alias: tabAlias }).strict()
]);
const step = z.object({
  id: z.string().min(1).max(80).optional(),
  before: guard.optional(),
  action: browserAction,
  after: guard.optional(),
  verifyTimeoutMs: z.number().int().min(250).max(5000).default(1800)
}).strict();
const outputField = z.object({
  key: z.string().min(1).max(80),
  type: z.enum(['string', 'number', 'boolean', 'string[]']),
  required: z.boolean().optional()
}).strict();
const outputSpec = z.object({ fields: z.array(outputField).min(1).max(20) }).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.fields.forEach((field, index) => {
    if (seen.has(field.key)) ctx.addIssue({ code: 'custom', path: ['fields', index, 'key'], message: 'Output field keys must be unique' });
    seen.add(field.key);
  });
});
const runPayload = z.object({
  goal: z.string().min(1).max(2000),
  url: z.string().url().max(8192).optional(),
  tabId: tabId.optional(),
  browserId: browserId.optional(),
  rememberBrowser: z.boolean().default(false),
  steps: z.array(step).min(1).max(12).optional(),
  outputSpec: outputSpec.optional()
}).strict().superRefine((input, ctx) => {
  if (!(input.url || input.tabId)) ctx.addIssue({ code: 'custom', path: ['url'], message: 'run requires url or tabId' });
  if (input.url && input.tabId) ctx.addIssue({ code: 'custom', path: ['tabId'], message: 'run accepts url or tabId, not both' });
  if (input.rememberBrowser && !input.url) ctx.addIssue({ code: 'custom', path: ['rememberBrowser'], message: 'rememberBrowser requires a URL hostname' });
});
const continuePayload = z.object({ steps: z.array(step).min(1).max(12), async: z.boolean().default(false) }).strict();
const outputValue = z.union([
  z.string().max(24000), z.number().finite(), z.boolean(), z.array(z.string().max(24000)).max(100)
]);
const completePayload = z.object({ data: z.record(z.string().min(1).max(80), outputValue) }).strict().superRefine((value, ctx) => {
  if (Object.keys(value.data).length > 20) ctx.addIssue({ code: 'custom', path: ['data'], message: 'At most 20 output fields' });
});
const diagnosticsPayload = z.object({
  consoleLimit: z.number().int().min(1).max(50).default(20),
  networkLimit: z.number().int().min(1).max(100).default(50)
}).strict();
const findPayload = z.object({
  query: z.string().min(1).max(200),
  scope: z.enum(['active', 'all']).default('active'),
  maxChars: z.number().int().min(1000).max(12000).default(6000)
}).strict();
const schema = z.object({
  action: z.enum(['run', 'status', 'wait', 'continue', 'complete', 'diagnostics', 'find', 'watch', 'take_over', 'resume', 'cancel']),
  runId: z.string().uuid().optional(),
  item: z.string().min(2).max(64000).optional()
}).strict().superRefine((input, ctx) => {
  const needsItem = input.action === 'run' || input.action === 'continue' || input.action === 'complete';
  const allowsItem = needsItem || input.action === 'diagnostics' || input.action === 'find';
  if (needsItem && input.item === undefined) ctx.addIssue({ code: 'custom', path: ['item'], message: 'item JSON is required for run/continue/complete' });
  if (input.action === 'find' && input.item === undefined) ctx.addIssue({ code: 'custom', path: ['item'], message: 'item JSON is required for find' });
  if (!allowsItem && input.item !== undefined) ctx.addIssue({ code: 'custom', path: ['item'], message: 'item is only valid for run/continue/complete/diagnostics/find' });
  if (input.action !== 'run' && !input.runId) ctx.addIssue({ code: 'custom', path: ['runId'], message: 'runId is required for this action' });
});

function parseItem<T>(value: string, contract: z.ZodType<T>): T {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new Error('item must be valid JSON.'); }
  return contract.parse(parsed);
}

function result(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> };
}

function lightStatus(value: WebAutomationRunView): Record<string, unknown> {
  const observation = value.observation;
  return {
    ...value,
    observation: observation ? {
      tabId: observation.tabId, pageId: observation.pageId, url: observation.url, title: observation.title,
      readyState: observation.readyState, truncated: observation.truncated
    } : null
  };
}

function detachedParent(parent: CallContext): CallContext {
  return {
    ...parent,
    publication: { completedAt: null, failed: false },
    startedAt: Date.now(),
    caller: { ...parent.caller },
    outcome: null,
    evidence: emptyEvidence()
  };
}

type BrowserOperatorInput = z.infer<typeof schema>;

async function runBrowserOperator(reg: SurfaceRegistrar, input: BrowserOperatorInput, toolName: 'browser_operator' | 'web_automation'): Promise<ToolResult> {
  if (getConfig().mcp.browserToolsEnabled === false) return fail(browserToolsDisabled);
  const parent = currentCall();
  const ownerSessionId = parent?.caller.sessionId;
  if (!parent || !ownerSessionId) {
    return failIdentity('WEB_AUTOMATION_IDENTITY_REQUIRED: an exact local session is required for a resumable browser run. No browser operation ran.');
  }
  const invoke = (name: string, args: Record<string, unknown>) => getConfig().mcp.browserToolsEnabled === false
    ? Promise.resolve(fail(browserToolsDisabled)) : reg.invokeNested(name, args, parent);
  try {
    if (input.action === 'run') {
      const payload = parseItem(input.item!, runPayload);
      return result(await startWebAutomation(ownerSessionId, {
        ...payload,
        steps: payload.steps as WebAutomationStep[] | undefined,
        outputSpec: payload.outputSpec as WebAutomationOutputSpec | undefined
      }, invoke));
    }
    if (input.action === 'status') return result(lightStatus(await getWebAutomation(input.runId!, ownerSessionId)));
    if (input.action === 'wait') return result(lightStatus(await waitWebAutomation(input.runId!, ownerSessionId)));
    if (input.action === 'diagnostics') {
      const payload = input.item ? parseItem(input.item, diagnosticsPayload) : diagnosticsPayload.parse({});
      return result(await diagnoseWebAutomation(input.runId!, ownerSessionId, payload, invoke));
    }
    if (input.action === 'find') {
      const payload = parseItem(input.item!, findPayload);
      return result(await findWebAutomation(input.runId!, ownerSessionId, payload, invoke));
    }
    if (input.action === 'watch') return result(await watchWebAutomation(input.runId!, ownerSessionId, invoke));
    if (input.action === 'continue') {
      const payload = parseItem(input.item!, continuePayload);
      if (payload.async) {
        const backgroundParent = detachedParent(parent);
        const backgroundInvoke = (name: string, args: Record<string, unknown>) => getConfig().mcp.browserToolsEnabled === false
          ? Promise.resolve(fail(browserToolsDisabled)) : reg.invokeNested(name, args, backgroundParent);
        return result(await queueWebAutomation(input.runId!, ownerSessionId, payload.steps as WebAutomationStep[], backgroundInvoke));
      }
      return result(await continueWebAutomation(input.runId!, ownerSessionId, payload.steps as WebAutomationStep[], invoke));
    }
    if (input.action === 'complete') {
      const payload = parseItem(input.item!, completePayload);
      return result(await completeWebAutomation(input.runId!, ownerSessionId, payload.data, invoke));
    }
    if (input.action === 'take_over') return result(await takeOverWebAutomation(input.runId!, ownerSessionId, invoke));
    if (input.action === 'resume') return result(await resumeWebAutomation(input.runId!, ownerSessionId, invoke));
    return result(await cancelWebAutomation(input.runId!, ownerSessionId, invoke));
  } catch (error) {
    return fail(`${toolName} failed: ` + (error instanceof Error ? error.message : String(error)));
  }
}

export function registerWebAutomationTool(reg: SurfaceRegistrar): void {
  if (getConfig().mcp.browserToolsEnabled === false || !(reg.exposedCaps.screen && reg.exposedCaps.control)) return;
  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as ToolAnnotations;
  reg.register('browser_operator', toolDeclaration('browser_operator', () => ({
    title: 'Adaptive Browser Operator',
    description: 'Preferred thin goal-level browser orchestrator for multi-step work in the user\'s existing logged-in browser. Give it short semantic micro-plans. It resolves targets with scoped browser_find, can batch known form fields with fill_form, consumes deterministic action evidence before extra verification, preserves no-replay/risk fences, and escalates ambiguity or unknown outcomes instead of guessing. Supports run/continue/complete, status/wait, find/diagnostics, watch/take_over/resume/cancel.',
    inputSchema: schema,
    annotations
  })), input => runBrowserOperator(reg, input, 'browser_operator'));
  reg.register('web_automation', toolDeclaration('web_automation', () => ({
    title: 'Web Automation (compatibility alias)',
    description: 'Compatibility alias for browser_operator. It uses the same adaptive browser runtime, runId and state. Prefer browser_operator for new multi-step browser workflows.',
    inputSchema: schema,
    annotations
  })), input => runBrowserOperator(reg, input, 'web_automation'));
}
