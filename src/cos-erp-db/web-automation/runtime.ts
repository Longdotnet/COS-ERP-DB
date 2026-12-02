import { randomUUID } from 'node:crypto';
import { readDurable, writeDurableNow, writeDurableSnapshotSoon } from '../../main/durable.js';
import type { ToolResult } from '../../main/mcp/kernel.js';
import type {
  WebAutomationGuard,
  WebAutomationInterruption,
  WebAutomationEvent,
  WebAutomationFinalResult,
  WebAutomationManagedTab,
  WebAutomationObservation,
  WebAutomationOutcomeFence,
  WebAutomationOutputSpec,
  WebAutomationRiskClass,
  WebAutomationRiskPending,
  WebAutomationRunView,
  WebAutomationState,
  WebAutomationStep,
  WebAutomationStepAction,
  WebAutomationTarget
} from './contracts.js';
import {
  preferredSemanticCandidate,
  recordSemanticResolutionFailure,
  recordSemanticResolutionSuccess,
  resetSemanticSkillMemoryForTests,
  semanticCandidateKey,
  semanticSkillKey
} from './skill-memory.js';
import {
  findSemanticNodes,
  parseBrowserSemanticTree,
  semanticNodeView,
  type OperatorSemanticNode
} from '../operator/semantic.js';

export type BrowserToolInvoker = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

interface RunRecord {
  runId: string;
  ownerSessionId: string;
  goal: string;
  state: WebAutomationState;
  tabs: Record<string, ManagedTabRecord>;
  activeAlias: string;
  stepIndex: number;
  stepCount: number;
  steps: WebAutomationStep[];
  obstacle: string | null;
  outcomeFence: WebAutomationOutcomeFence | null;
  riskPending: WebAutomationRiskPending | null;
  riskApproval: WebAutomationRiskPending | null;
  outputSpec: WebAutomationOutputSpec | null;
  result: WebAutomationFinalResult | null;
  observation: WebAutomationObservation | null;
  adoptionBaseline: string[] | null;
  burstTabBaseline: string[] | null;
  interruption: WebAutomationInterruption | null;
  nestedCalls: number;
  observations: number;
  actions: number;
  events: WebAutomationEvent[];
  startedAt: number;
  updatedAt: number;
  requiresResume: boolean;
  cancelRequested: boolean;
}

interface ManagedTabRecord {
  alias: string;
  tabId: string;
  pageId: string | null;
  needsAttach: boolean;
}

const runs = new Map<string, RunRecord>();
const DURABLE_STATE = 'cos-web-automation';
const BROWSER_PREFERENCES_STATE = 'cos-web-browser-preferences';
const DURABLE_VERSION = 2;
const BROWSER_PREFERENCES_VERSION = 1;
const MAX_RUNS = 64;
const MAX_EVENTS = 32;
const TERMINAL = new Set<WebAutomationState>(['COMPLETED', 'FAILED', 'CANCELLED']);
const VERIFY_DELAYS = [0, 120, 250, 500, 900] as const;
const UNKNOWN_DISPATCH_CODES = [
  'BROWSER_RESULT_UNCONFIRMED:', 'BROWSER_RESULT_TOO_LARGE:', 'BROWSER_CDP_TIMEOUT:',
  'BROWSER_DETACHED:', 'BROWSER_EXPIRED:',
  'BROWSER_PERMISSION_REVOKED: remaining input was not dispatched.'
] as const;
const EVENT_WAIT_ERRORS = ['BROWSER_NAVIGATING:', 'BROWSER_PAGE_STALE:', 'BROWSER_CREATED_TAB_LOADING:'] as const;
const DURABLE_STATES = new Set<WebAutomationState>(['STARTING', 'RUNNING', 'NEEDS_MODEL', 'NEEDS_USER', 'TAKEOVER', 'PAUSED']);
const ACTION_TYPES = new Set<Exclude<WebAutomationStepAction['type'], 'checkpoint'>>([
  'navigate', 'back', 'forward', 'reload', 'click', 'hover', 'fill', 'type', 'select', 'key', 'scroll', 'drag', 'dialog', 'close_tab'
]);
const EVENT_TYPES = new Set<WebAutomationEvent['type']>([
  'started', 'attached', 'reused', 'opened', 'observed', 'tab_adopted', 'tab_switched', 'tab_closed', 'watch', 'step', 'checkpoint', 'risk_checkpoint', 'risk_approved', 'outcome_unknown',
  'outcome_verified', 'skill_learned', 'skill_replay', 'interruption', 'obstacle', 'takeover', 'resumed', 'recovered', 'cancel_requested', 'completed', 'cancelled'
]);
const OUTPUT_TYPES = new Set(['string', 'number', 'boolean', 'string[]']);
const TAB_HANDLE = /^([a-f\d-]{36}):(\d+)$/i;
let restored = false;
let restoring: Promise<void> | null = null;
let browserPreferencesLoaded = false;
const browserPreferences = new Map<string, string>();
const jobs = new Map<string, Promise<void>>();
const waiters = new Map<string, Set<() => void>>();

class DispatchedUnknownError extends Error {}
class StaleBeforeDispatchError extends Error {}

function durableGuard(guard?: WebAutomationGuard): WebAutomationGuard | undefined {
  if (!guard) return undefined;
  const safe: WebAutomationGuard = {};
  if (guard.urlContains) safe.urlContains = guard.urlContains;
  if (guard.titleContains) safe.titleContains = guard.titleContains;
  if (guard.readyState) safe.readyState = guard.readyState;
  return Object.keys(safe).length ? safe : undefined;
}

function durableFence(fence: WebAutomationOutcomeFence | null): WebAutomationOutcomeFence | null {
  if (!fence) return null;
  return {
    stepIndex: fence.stepIndex,
    ...(fence.stepId ? { stepId: fence.stepId } : {}),
    action: fence.action,
    tabAlias: fence.tabAlias,
    phase: fence.phase,
    ...(durableGuard(fence.after) ? { after: durableGuard(fence.after) } : {}),
    ...(fence.error ? { error: fence.error.slice(0, 500) } : {})
  };
}

function durableTabs(record: RunRecord): Array<{ alias: string; tabId: string; pageId: string | null }> {
  return Object.values(record.tabs).slice(0, 16).map(tab => ({ alias: tab.alias, tabId: tab.tabId, pageId: tab.pageId }));
}

function durableOutputSpec(spec: WebAutomationOutputSpec | null): WebAutomationOutputSpec | null {
  if (!spec) return null;
  return { fields: spec.fields.slice(0, 20).map(field => ({ key: field.key.slice(0, 80), type: field.type, ...(field.required ? { required: true } : {}) })) };
}

function durableSnapshot(): unknown {
  const active = [...runs.values()].filter(record => !TERMINAL.has(record.state));
  if (!active.length) return null;
  return {
    version: DURABLE_VERSION,
    runs: active.slice(-MAX_RUNS).map(record => ({
      runId: record.runId,
      ownerSessionId: record.ownerSessionId,
      goal: record.goal.slice(0, 2000),
      state: record.state,
      activeAlias: record.activeAlias,
      tabs: durableTabs(record),
      stepIndex: record.stepIndex,
      stepCount: record.stepCount,
      outcomeFence: durableFence(record.outcomeFence),
      riskPending: record.riskPending,
      adoptionBaseline: record.adoptionBaseline?.slice(0, 100) ?? null,
      outputSpec: durableOutputSpec(record.outputSpec),
      nestedCalls: record.nestedCalls,
      observations: record.observations,
      actions: record.actions,
      events: record.events.slice(-MAX_EVENTS).map(item => ({ at: item.at, type: item.type })),
      startedAt: record.startedAt,
      updatedAt: record.updatedAt
    }))
  };
}

function persistSoon(): void {
  writeDurableSnapshotSoon(DURABLE_STATE, durableSnapshot);
}

async function persistNow(): Promise<void> {
  await writeDurableNow(DURABLE_STATE, durableSnapshot());
}

function restoredEventMessage(type: WebAutomationEvent['type']): string {
  return type === 'outcome_unknown' ? 'Recovered an unconfirmed browser outcome.' : `Recovered ${type} event metadata.`;
}

function restoreFence(value: unknown, defaultAlias = 'main'): WebAutomationOutcomeFence | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!Number.isInteger(row.stepIndex) || Number(row.stepIndex) < 0 || typeof row.action !== 'string' ||
      !ACTION_TYPES.has(row.action as Exclude<WebAutomationStepAction['type'], 'checkpoint'>) ||
      (row.phase !== 'armed' && row.phase !== 'unknown')) return null;
  const tabAlias = typeof row.tabAlias === 'string' && row.tabAlias ? row.tabAlias.slice(0, 32) : defaultAlias;
  const afterRow = row.after && typeof row.after === 'object' && !Array.isArray(row.after) ? row.after as Record<string, unknown> : null;
  const after: WebAutomationGuard = {};
  if (typeof afterRow?.urlContains === 'string') after.urlContains = afterRow.urlContains.slice(0, 1000);
  if (typeof afterRow?.titleContains === 'string') after.titleContains = afterRow.titleContains.slice(0, 500);
  if (['loading', 'interactive', 'complete'].includes(String(afterRow?.readyState))) after.readyState = afterRow!.readyState as WebAutomationGuard['readyState'];
  return {
    stepIndex: Number(row.stepIndex),
    ...(typeof row.stepId === 'string' ? { stepId: row.stepId.slice(0, 80) } : {}),
    action: row.action as Exclude<WebAutomationStepAction['type'], 'checkpoint'>,
    tabAlias,
    phase: row.phase,
    ...(Object.keys(after).length ? { after } : {}),
    ...(typeof row.error === 'string' ? { error: row.error.slice(0, 500) } : {})
  };
}

function restoreTabs(row: Record<string, unknown>, version: number): { tabs: Record<string, ManagedTabRecord>; activeAlias: string } | null {
  const tabs: Record<string, ManagedTabRecord> = {};
  if (version === 1 && typeof row.tabId === 'string') {
    tabs.main = { alias: 'main', tabId: row.tabId, pageId: typeof row.pageId === 'string' ? row.pageId : null, needsAttach: true };
    return { tabs, activeAlias: 'main' };
  }
  if (!Array.isArray(row.tabs) || !row.tabs.length || row.tabs.length > 16) return null;
  for (const value of row.tabs) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const tab = value as Record<string, unknown>;
    if (typeof tab.alias !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(tab.alias) || tabs[tab.alias] || typeof tab.tabId !== 'string') return null;
    tabs[tab.alias] = { alias: tab.alias, tabId: tab.tabId, pageId: typeof tab.pageId === 'string' ? tab.pageId : null, needsAttach: true };
  }
  const activeAlias = typeof row.activeAlias === 'string' && tabs[row.activeAlias] ? row.activeAlias : (tabs.main ? 'main' : Object.keys(tabs)[0]!);
  return { tabs, activeAlias };
}

function restoreRiskPending(value: unknown): WebAutomationRiskPending | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const risks = new Set<WebAutomationRiskClass>(['submit', 'purchase', 'delete', 'send', 'upload', 'credential', 'security']);
  if (!Number.isInteger(row.stepIndex) || Number(row.stepIndex) < 0 || typeof row.tabAlias !== 'string' ||
      typeof row.risk !== 'string' || !risks.has(row.risk as WebAutomationRiskClass)) return null;
  return {
    stepIndex: Number(row.stepIndex),
    ...(typeof row.stepId === 'string' ? { stepId: row.stepId.slice(0, 80) } : {}),
    tabAlias: row.tabAlias.slice(0, 32),
    risk: row.risk as WebAutomationRiskClass
  };
}

function restoreOutputSpec(value: unknown): WebAutomationOutputSpec | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = (value as Record<string, unknown>).fields;
  if (!Array.isArray(fields) || !fields.length || fields.length > 20) return null;
  const restoredFields: WebAutomationOutputSpec['fields'] = [];
  const seen = new Set<string>();
  for (const value of fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (typeof row.key !== 'string' || !row.key || row.key.length > 80 || seen.has(row.key) ||
        typeof row.type !== 'string' || !OUTPUT_TYPES.has(row.type)) return null;
    seen.add(row.key);
    restoredFields.push({ key: row.key, type: row.type as WebAutomationOutputSpec['fields'][number]['type'], ...(row.required === true ? { required: true } : {}) });
  }
  return { fields: restoredFields };
}

function restoreRecord(value: unknown, version: number): RunRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.runId !== 'string' || typeof row.ownerSessionId !== 'string' || typeof row.goal !== 'string' ||
      typeof row.state !== 'string' || !DURABLE_STATES.has(row.state as WebAutomationState)) return null;
  const number = (key: string) => Number.isFinite(row[key]) && Number(row[key]) >= 0 ? Number(row[key]) : 0;
  const restoredTabs = restoreTabs(row, version);
  if (!restoredTabs) return null;
  const state = row.state === 'STARTING' || row.state === 'RUNNING' ? 'NEEDS_MODEL' : row.state as WebAutomationState;
  const events = Array.isArray(row.events) ? row.events.flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const eventRow = value as Record<string, unknown>;
    if (!Number.isFinite(eventRow.at) || typeof eventRow.type !== 'string' || !EVENT_TYPES.has(eventRow.type as WebAutomationEvent['type'])) return [];
    const type = eventRow.type as WebAutomationEvent['type'];
    return [{ at: Number(eventRow.at), type, message: restoredEventMessage(type) }];
  }).slice(-MAX_EVENTS + 1) : [];
  const record: RunRecord = {
    runId: row.runId,
    ownerSessionId: row.ownerSessionId,
    goal: row.goal.slice(0, 2000),
    state,
    tabs: restoredTabs.tabs,
    activeAlias: restoredTabs.activeAlias,
    stepIndex: number('stepIndex'),
    stepCount: number('stepCount'),
    steps: [],
    obstacle: 'Run metadata recovered after app restart. Resume the exact tab for a fresh observation before any automated input.',
    outcomeFence: restoreFence(row.outcomeFence, restoredTabs.activeAlias),
    riskPending: restoreRiskPending(row.riskPending),
    riskApproval: null,
    outputSpec: restoreOutputSpec(row.outputSpec),
    result: null,
    observation: null,
    adoptionBaseline: Array.isArray(row.adoptionBaseline)
      ? row.adoptionBaseline.filter((value): value is string => typeof value === 'string').slice(0, 100)
      : null,
    burstTabBaseline: null,
    interruption: null,
    nestedCalls: number('nestedCalls'),
    observations: number('observations'),
    actions: number('actions'),
    events,
    startedAt: number('startedAt') || Date.now(),
    updatedAt: number('updatedAt') || Date.now(),
    requiresResume: true,
    cancelRequested: false
  };
  record.events.push({ at: Date.now(), type: 'recovered', message: 'Run metadata recovered; fresh browser observation is required before input.' });
  return record;
}

async function ensureRestored(): Promise<void> {
  if (restored) return;
  if (!restoring) restoring = (async () => {
    const snapshot = await readDurable<unknown>(DURABLE_STATE);
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      const root = snapshot as Record<string, unknown>;
      const version = root.version === 1 ? 1 : root.version === DURABLE_VERSION ? DURABLE_VERSION : 0;
      if (version && Array.isArray(root.runs)) {
        for (const value of root.runs.slice(-MAX_RUNS)) {
          const record = restoreRecord(value, version);
          if (record && !runs.has(record.runId)) runs.set(record.runId, record);
        }
      }
    }
    restored = true;
  })().finally(() => { restoring = null; });
  await restoring;
}

async function ensureBrowserPreferences(): Promise<void> {
  if (browserPreferencesLoaded) return;
  const snapshot = await readDurable<unknown>(BROWSER_PREFERENCES_STATE);
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    const root = snapshot as Record<string, unknown>;
    if (root.version === BROWSER_PREFERENCES_VERSION && Array.isArray(root.sites)) {
      for (const value of root.sites.slice(0, 100)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const row = value as Record<string, unknown>;
        if (typeof row.host !== 'string' || typeof row.browserId !== 'string') continue;
        if (!/^[a-z0-9.-]{1,253}$/i.test(row.host) || !/^[a-f\d-]{36}$/i.test(row.browserId)) continue;
        browserPreferences.set(row.host.toLocaleLowerCase(), row.browserId);
      }
    }
  }
  browserPreferencesLoaded = true;
}

async function preferredBrowserId(host: string): Promise<string | undefined> {
  await ensureBrowserPreferences();
  return browserPreferences.get(host.toLocaleLowerCase());
}

async function rememberBrowserId(host: string, browserId: string): Promise<void> {
  await ensureBrowserPreferences();
  browserPreferences.set(host.toLocaleLowerCase(), browserId);
  while (browserPreferences.size > 100) browserPreferences.delete(browserPreferences.keys().next().value!);
  await writeDurableNow(BROWSER_PREFERENCES_STATE, {
    version: BROWSER_PREFERENCES_VERSION,
    sites: [...browserPreferences].map(([savedHost, savedBrowserId]) => ({ host: savedHost, browserId: savedBrowserId }))
  });
}

function signal(record: RunRecord): void {
  const listeners = waiters.get(record.runId);
  if (!listeners?.size) return;
  waiters.delete(record.runId);
  for (const resolve of listeners) resolve();
}

function touch(record: RunRecord): void { record.updatedAt = Date.now(); persistSoon(); signal(record); }

function event(record: RunRecord, type: WebAutomationEvent['type'], message: string): void {
  record.events.push({ at: Date.now(), type, message: message.slice(0, 500) });
  if (record.events.length > MAX_EVENTS) record.events.splice(0, record.events.length - MAX_EVENTS);
  touch(record);
}

function runView(record: RunRecord): WebAutomationRunView {
  const active = activeTab(record);
  const tabs: WebAutomationManagedTab[] = Object.values(record.tabs).map(tab => ({
    alias: tab.alias, tabId: tab.tabId, pageId: tab.pageId, active: tab.alias === record.activeAlias, needsAttach: tab.needsAttach
  }));
  return {
    runId: record.runId, goal: record.goal, state: record.state, browserId: active ? browserIdOfTabId(active.tabId) : null,
    activeTabAlias: record.activeAlias, tabs,
    tabId: active?.tabId ?? null, pageId: active?.pageId ?? null,
    stepIndex: record.stepIndex, stepCount: record.stepCount, obstacle: record.obstacle, outcomeFence: record.outcomeFence,
    riskPending: record.riskPending, interruption: record.interruption,
    outputSpec: record.outputSpec, result: record.result,
    observation: record.observation,
    events: [...record.events],
    metrics: {
      nestedCalls: record.nestedCalls, observations: record.observations, actions: record.actions,
      startedAt: record.startedAt, updatedAt: record.updatedAt, elapsedMs: Math.max(0, record.updatedAt - record.startedAt)
    }
  };
}

function browserIdOfTabId(tabId: string): string | null {
  return TAB_HANDLE.exec(tabId)?.[1] ?? null;
}

function activeTab(record: RunRecord): ManagedTabRecord | null {
  return record.tabs[record.activeAlias] ?? null;
}

function tabByAlias(record: RunRecord, alias: string): ManagedTabRecord {
  const tab = record.tabs[alias];
  if (!tab) throw new Error(`WEB_AUTOMATION_TAB_ALIAS_NOT_FOUND: no managed tab alias ${JSON.stringify(alias)}.`);
  return tab;
}

function addManagedTab(record: RunRecord, alias: string, tabId: string, pageId: string | null): ManagedTabRecord {
  if (record.tabs[alias]) throw new Error(`WEB_AUTOMATION_TAB_ALIAS_EXISTS: alias ${JSON.stringify(alias)} is already managed.`);
  if (Object.values(record.tabs).some(tab => tab.tabId === tabId)) throw new Error('WEB_AUTOMATION_TAB_ALREADY_MANAGED: this browser tab already belongs to the run.');
  if (Object.keys(record.tabs).length >= 16) throw new Error('WEB_AUTOMATION_TAB_LIMIT: this run already manages 16 tabs.');
  const tab = { alias, tabId, pageId, needsAttach: false };
  record.tabs[alias] = tab;
  return tab;
}

function removeManagedTab(record: RunRecord, alias: string): void {
  delete record.tabs[alias];
  if (record.activeAlias === alias) {
    record.activeAlias = record.tabs.main ? 'main' : (Object.keys(record.tabs)[0] ?? 'main');
    record.observation = null;
  }
}

function unknownDispatchMessage(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return UNKNOWN_DISPATCH_CODES.some(code => message.startsWith(code)) ? message : null;
}

function staleBeforeDispatchMessage(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith('BROWSER_PAGE_STALE:') || message.startsWith('BROWSER_REF_STALE') ? message : null;
}

function canWaitForTabEvent(message: string): boolean {
  return EVENT_WAIT_ERRORS.some(code => message.startsWith(code));
}

async function dispatchAction(record: RunRecord, invoke: BrowserToolInvoker, step: WebAutomationStep, name: 'browser_action' | 'browser_fill_form' | 'browser_navigate' | 'browser_tabs', args: Record<string, unknown>, tabAlias = record.activeAlias): Promise<Record<string, unknown>> {
  const approvedRisk = record.riskPending && sameRisk(record.riskApproval, record.riskPending)
    ? record.riskPending
    : null;
  record.outcomeFence = {
    stepIndex: record.stepIndex,
    ...(step.id ? { stepId: step.id } : {}),
    action: step.action.type as Exclude<WebAutomationStepAction['type'], 'checkpoint'>,
    tabAlias,
    phase: 'armed',
    ...(step.after ? { after: step.after } : {})
  };
  if (approvedRisk) {
    record.riskPending = null;
    record.riskApproval = null;
    event(record, 'risk_approved', `Approved ${approvedRisk.risk} action is armed for one dispatch on tab ${approvedRisk.tabAlias}.`);
  }
  // Commit the intent before dispatch. A crash after the website accepts input but before the
  // receipt arrives then restores a conservative fence instead of replaying the side effect.
  await persistNow();
  try {
    const result = await call(record, invoke, name, args);
    record.actions += 1;
    record.outcomeFence = null;
    persistSoon();
    return result;
  } catch (error) {
    const stale = staleBeforeDispatchMessage(error);
    if (stale) {
      // The browser extension validates pageId and resolves DOM refs before dispatching input.
      // These stale-state failures therefore prove this exact action did not run and can be
      // safely reacquired once from fresh semantic state.
      record.outcomeFence = null;
      await persistNow();
      throw new StaleBeforeDispatchError(stale);
    }
    const message = unknownDispatchMessage(error);
    if (!message) {
      record.outcomeFence = null;
      await persistNow();
      throw error;
    }
    // The broker is authoritative that this request was claimed/dispatched. Count the attempt,
    // then fence it so no higher-level retry can blindly repeat the side effect.
    record.actions += 1;
    record.outcomeFence = { ...record.outcomeFence!, phase: 'unknown', error: message };
    await persistNow();
    throw new DispatchedUnknownError(message);
  }
}

function nestedValue(result: ToolResult): Record<string, unknown> {
  if (result.isError) {
    const row = result.content.find(item => item.type === 'text');
    throw new Error(row?.type === 'text' ? row.text : 'Nested browser tool failed.');
  }
  const value = result.structuredContent?.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('BROWSER_RESULT_INVALID: nested browser tool returned no structured value.');
  }
  return value as Record<string, unknown>;
}

async function call(record: RunRecord, invoke: BrowserToolInvoker, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  record.nestedCalls += 1;
  touch(record);
  return nestedValue(await invoke(name, args));
}

function observationOf(value: Record<string, unknown>, tabAlias: string): WebAutomationObservation {
  const read = (key: string) => typeof value[key] === 'string' ? value[key] as string : '';
  const tabId = read('tabId'), pageId = read('pageId');
  if (!tabId || !pageId) throw new Error('BROWSER_OBSERVATION_INVALID: interactive snapshot did not return tabId/pageId.');
  return {
    tabAlias, tabId, pageId, url: read('url'), title: read('title'), readyState: read('readyState'), text: read('text'),
    truncated: value.truncated === true
  };
}

async function observe(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  filter?: string,
  alias = record.activeAlias,
  options: { format?: 'text' | 'dom'; includeFileInputs?: boolean } = {}
): Promise<WebAutomationObservation> {
  const tab = tabByAlias(record, alias);
  if (tab.needsAttach) throw new Error(`WEB_AUTOMATION_TAB_REATTACH_REQUIRED: managed tab ${JSON.stringify(alias)} must be reattached before inspection.`);
  const value = await call(record, invoke, 'browser_snapshot', {
    tabId: tab.tabId, mode: 'auto', format: options.format ?? 'text', ...(filter ? { filter } : {}),
    ...(options.includeFileInputs ? { includeFileInputs: true } : {}),
    maxNodes: filter ? 80 : 220, maxChars: filter ? 6000 : 14000
  });
  const observation = observationOf(value, alias);
  tab.pageId = observation.pageId;
  if (alias === record.activeAlias) record.observation = observation;
  record.observations += 1;
  event(record, 'observed', `${alias}: ${(observation.title || '(untitled)')} — ${(observation.url || '(no url)')}`);
  touch(record);
  return observation;
}

async function observeSettled(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  filter?: string,
  alias = record.activeAlias,
  timeoutMs = 1800,
  options: { format?: 'text' | 'dom'; includeFileInputs?: boolean } = {}
): Promise<WebAutomationObservation> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  for (const delay of VERIFY_DELAYS) {
    if (delay) await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    try {
      return await observe(record, invoke, filter, alias, options);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !canWaitForTabEvent(message)) throw error;
      const tab = tabByAlias(record, alias);
      try {
        await call(record, invoke, 'browser_tabs', { action: 'wait', tabId: tab.tabId, timeoutMs: Math.min(1500, remaining) });
      } catch (waitError) {
        lastError = waitError;
      }
    }
    if (Date.now() >= deadline) break;
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'BROWSER_OBSERVATION_UNAVAILABLE'));
}

function cachedObservation(record: RunRecord): WebAutomationObservation | null {
  const tab = activeTab(record);
  const observation = record.observation;
  if (!tab || tab.needsAttach || !observation) return null;
  if (observation.tabAlias !== record.activeAlias || observation.tabId !== tab.tabId || observation.pageId !== tab.pageId) return null;
  return observation;
}

async function currentObservation(record: RunRecord, invoke: BrowserToolInvoker): Promise<WebAutomationObservation> {
  return cachedObservation(record) ?? observeSettled(record, invoke);
}

function contains(haystack: string, needle: string): boolean {
  return haystack.toLocaleLowerCase().includes(needle.toLocaleLowerCase());
}

function guardMismatch(observation: WebAutomationObservation, guard?: WebAutomationGuard): string | null {
  if (!guard) return null;
  if (guard.urlContains && !contains(observation.url, guard.urlContains)) return `url does not contain ${JSON.stringify(guard.urlContains)}`;
  if (guard.titleContains && !contains(observation.title, guard.titleContains)) return `title does not contain ${JSON.stringify(guard.titleContains)}`;
  if (guard.readyState && observation.readyState !== guard.readyState) return `readyState is ${JSON.stringify(observation.readyState)}, expected ${JSON.stringify(guard.readyState)}`;
  for (const text of guard.textIncludes ?? []) if (!contains(observation.text, text)) return `page text does not contain ${JSON.stringify(text)}`;
  for (const text of guard.textExcludes ?? []) if (contains(observation.text, text)) return `page text unexpectedly contains ${JSON.stringify(text)}`;
  return null;
}

type SemanticCandidate = OperatorSemanticNode & { ref: string };

interface SemanticResolution {
  ref: string;
  skillKey: string;
  candidateKey: string;
  replayed: boolean;
  explicitContext: boolean;
}

interface ActionExecution {
  semanticResolution: SemanticResolution | null;
  actionResult: Record<string, unknown> | null;
}

function semanticCandidates(observation: WebAutomationObservation): SemanticCandidate[] {
  return parseBrowserSemanticTree(observation.text).map(node => ({ ...node, ref: node.id })) as SemanticCandidate[];
}

function candidateView(candidate: SemanticCandidate): string {
  return semanticNodeView(candidate);
}

async function targetResolution(observation: WebAutomationObservation, target: WebAutomationTarget, actionKind: string): Promise<SemanticResolution> {
  const matches = findSemanticNodes(semanticCandidates(observation), target) as SemanticCandidate[];
  const targetText = `${target.role ?? 'element'} ${JSON.stringify(target.name)}${target.context?.length ? ` in context ${JSON.stringify(target.context)}` : ''}`;
  if (!matches.length) throw new Error(`WEB_AUTOMATION_TARGET_NOT_FOUND: no current ${targetText} matches the semantic observation.`);
  const skillKey = semanticSkillKey(observation.url, actionKind, target);
  if (matches.length === 1) {
    const candidate = matches[0]!;
    return { ref: candidate.ref, skillKey, candidateKey: semanticCandidateKey(candidate), replayed: false, explicitContext: !!target.context?.length };
  }
  if (!target.context?.length) {
    const preferred = await preferredSemanticCandidate(skillKey);
    if (preferred) {
      const remembered = matches.filter(candidate => semanticCandidateKey(candidate) === preferred);
      if (remembered.length === 1) {
        const candidate = remembered[0]!;
        return { ref: candidate.ref, skillKey, candidateKey: preferred, replayed: true, explicitContext: false };
      }
    }
  }
  if (matches.length > 1) {
    const candidates = matches.slice(0, 5).map(candidateView).join('; ');
    throw new Error(`WEB_AUTOMATION_TARGET_AMBIGUOUS: ${matches.length} current elements match ${targetText}. Candidates: ${candidates}. Add target.context or a more specific role/name instead of guessing.`);
  }
  throw new Error(`WEB_AUTOMATION_TARGET_NOT_FOUND: no current ${targetText} matches the semantic observation.`);
}

function isTargetResolutionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith('WEB_AUTOMATION_TARGET_NOT_FOUND:');
}

async function targetObservation(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  initial: WebAutomationObservation,
  target: WebAutomationTarget,
  actionKind: string
): Promise<{ observation: WebAutomationObservation; resolution: SemanticResolution }> {
  try {
    return { observation: initial, resolution: await targetResolution(initial, target, actionKind) };
  } catch (error) {
    if (!isTargetResolutionError(error)) throw error;
  }
  const tab = activeTab(record);
  if (!tab?.pageId) throw new Error('WEB_AUTOMATION_TARGET_NOT_FOUND: no current interactive page is available for scoped find.');
  const value = await call(record, invoke, 'browser_find', {
    tabId: tab.tabId,
    pageId: tab.pageId,
    ...(target.role ? { role: target.role } : {}),
    name: target.name,
    match: target.match ?? 'exact',
    waitFor: 'present',
    timeoutMs: 450,
    limit: 8
  });
  record.observations += 1;
  const raw = Array.isArray(value.matches) ? value.matches : [];
  const matches = raw.flatMap(row => {
    if (!row || typeof row !== 'object') return [];
    const item = row as Record<string, unknown>;
    if (typeof item.ref !== 'string' || typeof item.role !== 'string' || typeof item.name !== 'string') return [];
    return [{
      id: item.ref,
      ref: item.ref,
      role: item.role,
      name: item.name,
      context: Array.isArray(item.context) ? item.context.filter((entry): entry is string => typeof entry === 'string').slice(0, 8) : []
    } as SemanticCandidate];
  });
  if (!matches.length) throw new Error(`WEB_AUTOMATION_TARGET_NOT_FOUND: no current ${target.role ?? 'element'} ${JSON.stringify(target.name)} matches the scoped semantic find.`);
  const narrowed = findSemanticNodes(matches, target) as SemanticCandidate[];
  if (!narrowed.length) throw new Error(`WEB_AUTOMATION_TARGET_NOT_FOUND: scoped candidates did not satisfy the requested context for ${JSON.stringify(target.name)}.`);
  const focused: WebAutomationObservation = {
    ...initial,
    text: narrowed.map(candidate => `[${candidate.ref}] ${candidate.role} ${JSON.stringify(candidate.name)}`).join('\n')
  };
  const skillKey = semanticSkillKey(initial.url, actionKind, target);
  if (narrowed.length === 1) {
    const candidate = narrowed[0]!;
    return {
      observation: focused,
      resolution: { ref: candidate.ref, skillKey, candidateKey: semanticCandidateKey(candidate), replayed: false, explicitContext: !!target.context?.length }
    };
  }
  if (!target.context?.length) {
    const preferred = await preferredSemanticCandidate(skillKey);
    if (preferred) {
      const remembered = narrowed.filter(candidate => semanticCandidateKey(candidate) === preferred);
      if (remembered.length === 1) {
        return {
          observation: focused,
          resolution: { ref: remembered[0]!.ref, skillKey, candidateKey: preferred, replayed: true, explicitContext: false }
        };
      }
    }
  }
  throw new Error(`WEB_AUTOMATION_TARGET_AMBIGUOUS: ${narrowed.length} scoped elements match ${target.role ?? 'element'} ${JSON.stringify(target.name)}. Candidates: ${narrowed.slice(0, 5).map(candidateView).join('; ')}.`);
}

async function waitForSemanticTarget(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  target: WebAutomationTarget,
  waitFor: 'present' | 'absent',
  timeoutMs: number
): Promise<string | null> {
  let tab = activeTab(record);
  if (!tab) return 'no active tab';
  if (!tab.pageId) {
    await observeSettled(record, invoke);
    tab = activeTab(record);
  }
  if (!tab?.pageId) return 'no interactive pageId';
  try {
    const value = await call(record, invoke, 'browser_find', {
      tabId: tab.tabId,
      pageId: tab.pageId,
      ...(target.role ? { role: target.role } : {}),
      name: target.name,
      match: target.match ?? 'exact',
      waitFor,
      timeoutMs: Math.max(0, Math.min(5000, timeoutMs)),
      limit: 8
    });
    record.observations += 1;
    const raw = Array.isArray(value.matches) ? value.matches : [];
    const candidates = raw.flatMap(row => {
      if (!row || typeof row !== 'object') return [];
      const item = row as Record<string, unknown>;
      if (typeof item.ref !== 'string' || typeof item.role !== 'string' || typeof item.name !== 'string') return [];
      return [{
        id: item.ref,
        role: item.role,
        name: item.name,
        context: Array.isArray(item.context) ? item.context.filter((entry): entry is string => typeof entry === 'string') : []
      } as OperatorSemanticNode];
    });
    const present = findSemanticNodes(candidates, target).length > 0;
    if (waitFor === 'present') return present ? null : `target not present: ${target.role ?? 'element'} ${JSON.stringify(target.name)}`;
    return present ? `target still present: ${target.role ?? 'element'} ${JSON.stringify(target.name)}` : null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function guardNeedsFullText(guard?: WebAutomationGuard): boolean {
  return !!(guard?.textIncludes?.length || guard?.textExcludes?.length);
}

async function observationForStep(record: RunRecord, invoke: BrowserToolInvoker, step: WebAutomationStep): Promise<WebAutomationObservation> {
  const cached = cachedObservation(record);
  if (cached) return cached;
  if (guardNeedsFullText(step.before)) return observeSettled(record, invoke);
  const target = targetOf(step.action);
  if (step.action.type === 'upload') {
    return observeSettled(record, invoke, target?.name, record.activeAlias, 1800, { format: 'text', includeFileInputs: true });
  }
  if (target && !target.context?.length) {
    return observeSettled(record, invoke, target.name, record.activeAlias, 1800, { format: 'text' });
  }
  return observeSettled(record, invoke);
}

async function resolveUploadTarget(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  initial: WebAutomationObservation,
  target?: WebAutomationTarget
): Promise<{ observation: WebAutomationObservation; resolution: SemanticResolution }> {
  const observation = initial.text.includes(' file ') || /^\[[^\]]+\] file /m.test(initial.text)
    ? initial
    : await observeSettled(record, invoke, target?.name, record.activeAlias, 1800, { format: 'text', includeFileInputs: true });
  if (target) return { observation, resolution: await targetResolution(observation, target, 'upload') };
  const files = semanticCandidates(observation).filter(candidate => candidate.role.toLocaleLowerCase() === 'file');
  if (!files.length) throw new Error('WEB_AUTOMATION_FILE_INPUT_NOT_FOUND: no current file input is available.');
  if (files.length > 1) {
    throw new Error(`WEB_AUTOMATION_FILE_INPUT_AMBIGUOUS: ${files.length} file inputs are available. Candidates: ${files.slice(0, 5).map(candidateView).join('; ')}. Add upload.target instead of guessing.`);
  }
  const candidate = files[0]!;
  const syntheticTarget: WebAutomationTarget = { role: 'file', name: candidate.name, match: 'exact' };
  return { observation, resolution: {
    ref: candidate.ref,
    skillKey: semanticSkillKey(observation.url, 'upload', syntheticTarget),
    candidateKey: semanticCandidateKey(candidate),
    replayed: false,
    explicitContext: false
  } };
}

function targetOf(action: WebAutomationStepAction): WebAutomationTarget | undefined {
  return 'target' in action ? action.target : undefined;
}

function riskOf(action: WebAutomationStepAction): WebAutomationRiskClass | null {
  const target = targetOf(action);
  const name = target?.name.toLocaleLowerCase() ?? '';
  if (action.type === 'fill_form' && action.fields.some(field => /(password|passcode|one[- ]?time|\botp\b|\bpin\b|\bcvv\b|api[ _-]?key|secret|mật khẩu|mã otp|mã pin)/i.test(field.target.name))) return 'credential';
  if ((action.type === 'fill' || action.type === 'type') && /(password|passcode|one[- ]?time|\botp\b|\bpin\b|\bcvv\b|api[ _-]?key|secret|mật khẩu|mã otp|mã pin)/i.test(name)) return 'credential';
  if (action.type === 'upload') return 'upload';
  if (action.type !== 'click') return null;
  if (/(delete|remove permanently|erase|xóa|xoá|xóa vĩnh viễn|xoá vĩnh viễn)/i.test(name)) return 'delete';
  if (/(purchase|place order|checkout|\bbuy\b|\bpay\b|payment|thanh toán|mua hàng|chuyển tiền|transfer funds?)/i.test(name)) return 'purchase';
  if (/(send (message|email|mail)|publish|post now|gửi( tin nhắn| email)?|đăng bài|xuất bản)/i.test(name)) return 'send';
  if (/(upload|attach file|choose file|tải lên|đính kèm|chọn tệp)/i.test(name)) return 'upload';
  if (/(change password|reset password|enable .*2fa|disable .*2fa|two[- ]factor|authorize|grant access|allow access|revoke access|đổi mật khẩu|đặt lại mật khẩu|cấp quyền|thu hồi quyền)/i.test(name)) return 'security';
  if (/(submit|confirm|approve|xác nhận|duyệt).*(order|payment|transfer|purchase|request|application|transaction|đơn hàng|thanh toán|chuyển tiền|giao dịch|yêu cầu)/i.test(name)) return 'submit';
  return null;
}

function sameRisk(left: WebAutomationRiskPending | null, right: WebAutomationRiskPending): boolean {
  return !!left && left.stepIndex === right.stepIndex && left.tabAlias === right.tabAlias && left.risk === right.risk && left.stepId === right.stepId;
}

async function adoptNewTab(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  action: Extract<WebAutomationStepAction, { type: 'adopt_tab' }>
): Promise<void> {
  if (record.tabs[action.alias]) throw new Error(`WEB_AUTOMATION_TAB_ALIAS_EXISTS: alias ${JSON.stringify(action.alias)} is already managed.`);
  if (!record.adoptionBaseline && !record.interruption) throw new Error('WEB_AUTOMATION_TAB_BASELINE_REQUIRED: adopt_tab must immediately follow the step expected to open the new tab or a detected new-tab interruption.');
  const browserId = browserIdOfTabId(tabByAlias(record, record.activeAlias).tabId);
  if (!browserId) throw new Error('WEB_AUTOMATION_BROWSER_INVALID: active tab has no valid browser incarnation.');
  const filter = action.urlContains ?? action.titleContains;
  const listed = await call(record, invoke, 'browser_tabs', { action: 'list', browserId, ...(filter ? { filter } : {}), offset: 0, limit: 100 });
  const known = new Set(Object.values(record.tabs).map(tab => tab.tabId));
  const baseline = new Set(record.adoptionBaseline ?? []);
  const interruptionTabId = record.interruption?.type === 'new_tab' ? record.interruption.tabId : null;
  const rows = Array.isArray(listed.tabs)
    ? listed.tabs.filter(value => value && typeof value === 'object') as Record<string, unknown>[]
    : [];
  const candidates = rows.filter(tab => {
    if (!usableTab(tab) || typeof tab.tabId !== 'string' || known.has(tab.tabId)) return false;
    if (interruptionTabId ? tab.tabId !== interruptionTabId : baseline.has(tab.tabId)) return false;
    const url = typeof tab.url === 'string' ? tab.url : '';
    const title = typeof tab.title === 'string' ? tab.title : '';
    if (action.urlContains && !contains(url, action.urlContains)) return false;
    if (action.titleContains && !contains(title, action.titleContains)) return false;
    return true;
  });
  if (!candidates.length) throw new Error(`WEB_AUTOMATION_TAB_NOT_FOUND: no new unmanaged tab matches alias ${JSON.stringify(action.alias)}.`);
  if (candidates.length > 1) throw new Error(`WEB_AUTOMATION_TAB_AMBIGUOUS: ${candidates.length} unmanaged tabs match alias ${JSON.stringify(action.alias)}; narrow urlContains/titleContains.`);
  const candidate = candidates[0]!;
  const attached = await call(record, invoke, 'browser_tabs', { action: 'attach', tabId: candidate.tabId });
  const tabId = typeof attached.tabId === 'string' ? attached.tabId : null;
  if (!tabId || tabId !== candidate.tabId) throw new Error('WEB_AUTOMATION_TAB_UNAVAILABLE: browser did not attach the selected unmanaged tab.');
  addManagedTab(record, action.alias, tabId, typeof attached.pageId === 'string' ? attached.pageId : null);
  record.adoptionBaseline = null;
  record.burstTabBaseline = null;
  record.interruption = null;
  record.activeAlias = action.alias;
  record.observation = null;
  event(record, 'tab_adopted', `Adopted browser tab as ${action.alias} and made it active.`);
}

async function captureAdoptionBaseline(record: RunRecord, invoke: BrowserToolInvoker): Promise<void> {
  const browserId = browserIdOfTabId(tabByAlias(record, record.activeAlias).tabId);
  if (!browserId) throw new Error('WEB_AUTOMATION_BROWSER_INVALID: active tab has no valid browser incarnation.');
  const listed = await call(record, invoke, 'browser_tabs', { action: 'list', browserId, offset: 0, limit: 100 });
  record.adoptionBaseline = Array.isArray(listed.tabs)
    ? listed.tabs.flatMap(value => value && typeof value === 'object' && typeof (value as Record<string, unknown>).tabId === 'string'
      ? [(value as Record<string, unknown>).tabId as string]
      : []).slice(0, 100)
    : [];
  touch(record);
}

function shouldCaptureBurstTabBaseline(record: RunRecord): boolean {
  const remaining = record.steps.slice(record.stepIndex).filter(step => step.action.type !== 'checkpoint');
  const hasClick = remaining.some(step => step.action.type === 'click');
  if (!hasClick) return false;
  return remaining.length >= 3 || remaining.some(step => step.action.type === 'click' && !step.after);
}

async function captureBurstTabBaseline(record: RunRecord, invoke: BrowserToolInvoker): Promise<void> {
  if (record.burstTabBaseline) return;
  const browserId = browserIdOfTabId(tabByAlias(record, record.activeAlias).tabId);
  if (!browserId) return;
  const listed = await call(record, invoke, 'browser_tabs', { action: 'list', browserId, offset: 0, limit: 100 });
  record.burstTabBaseline = Array.isArray(listed.tabs)
    ? listed.tabs.flatMap(value => value && typeof value === 'object' && typeof (value as Record<string, unknown>).tabId === 'string'
      ? [(value as Record<string, unknown>).tabId as string]
      : []).slice(0, 100)
    : [];
  touch(record);
}

async function detectNewTabInterruption(record: RunRecord, invoke: BrowserToolInvoker): Promise<boolean> {
  const baseline = record.burstTabBaseline;
  if (!baseline) return false;
  const browserId = browserIdOfTabId(tabByAlias(record, record.activeAlias).tabId);
  if (!browserId) return false;
  const listed = await call(record, invoke, 'browser_tabs', { action: 'list', browserId, offset: 0, limit: 100 });
  const known = new Set(Object.values(record.tabs).map(tab => tab.tabId));
  const before = new Set(baseline);
  const rows = Array.isArray(listed.tabs)
    ? listed.tabs.filter(value => value && typeof value === 'object') as Record<string, unknown>[]
    : [];
  const candidates = rows.filter(tab => typeof tab.tabId === 'string' && !before.has(tab.tabId) && !known.has(tab.tabId));
  record.burstTabBaseline = null;
  if (!candidates.length) return false;
  if (candidates.length > 1) {
    record.state = 'NEEDS_MODEL';
    record.interruption = null;
    record.obstacle = `WEB_AUTOMATION_INTERRUPTION_AMBIGUOUS: ${candidates.length} new browser tabs appeared during the local burst. Inspect tabs and choose deliberately; no new tab was attached automatically.`;
    event(record, 'interruption', record.obstacle);
    return true;
  }
  const candidate = candidates[0]!;
  const tabId = candidate.tabId as string;
  record.interruption = {
    type: 'new_tab',
    tabId,
    title: typeof candidate.title === 'string' ? candidate.title.slice(0, 500) : '',
    url: typeof candidate.url === 'string' ? candidate.url.slice(0, 2000) : ''
  };
  record.state = 'NEEDS_MODEL';
  record.obstacle = 'A new browser tab appeared during the local burst. No input was sent to it. Continue with adopt_tab to accept this detected interruption, or inspect/take over if it is unexpected.';
  event(record, 'interruption', record.obstacle);
  return true;
}

function switchManagedTab(record: RunRecord, alias: string): void {
  const tab = tabByAlias(record, alias);
  if (tab.needsAttach) throw new Error(`WEB_AUTOMATION_TAB_REATTACH_REQUIRED: managed tab ${JSON.stringify(alias)} must be reattached before switching.`);
  record.activeAlias = alias;
  record.observation = null;
  event(record, 'tab_switched', `Active browser tab is now ${alias}.`);
}

async function closeManagedTab(record: RunRecord, invoke: BrowserToolInvoker, step: WebAutomationStep, alias: string): Promise<void> {
  if (Object.keys(record.tabs).length <= 1) throw new Error('WEB_AUTOMATION_LAST_TAB: close_tab cannot close the run\'s last managed tab.');
  const tab = tabByAlias(record, alias);
  await dispatchAction(record, invoke, step, 'browser_tabs', { action: 'close', tabId: tab.tabId }, alias);
  removeManagedTab(record, alias);
  event(record, 'tab_closed', `Closed managed browser tab ${alias}.`);
}

async function executeAction(record: RunRecord, invoke: BrowserToolInvoker, step: WebAutomationStep, initial: WebAutomationObservation): Promise<ActionExecution> {
  const action = step.action;
  if (action.type === 'checkpoint') return { semanticResolution: null, actionResult: null };
  if (action.type === 'navigate') {
    const actionResult = await dispatchAction(record, invoke, step, 'browser_navigate', { tabId: initial.tabId, pageId: initial.pageId, action: 'url', url: action.url });
    record.observation = null;
    return { semanticResolution: null, actionResult };
  }
  if (action.type === 'back' || action.type === 'forward' || action.type === 'reload') {
    const actionResult = await dispatchAction(record, invoke, step, 'browser_navigate', { tabId: initial.tabId, pageId: initial.pageId, action: action.type });
    record.observation = null;
    return { semanticResolution: null, actionResult };
  }
  if (action.type === 'adopt_tab') {
    await adoptNewTab(record, invoke, action);
    return { semanticResolution: null, actionResult: null };
  }
  if (action.type === 'switch_tab') {
    switchManagedTab(record, action.alias);
    return { semanticResolution: null, actionResult: null };
  }
  if (action.type === 'close_tab') {
    await closeManagedTab(record, invoke, step, action.alias);
    return { semanticResolution: null, actionResult: null };
  }
  if (action.type === 'fill_form') {
    let observation = initial;
    const resolveAll = async (source: WebAutomationObservation) => Promise.all(action.fields.map(async field => ({
      field,
      resolution: await targetResolution(source, field.target, `fill_form:${field.type}`)
    })));
    let resolved;
    try {
      resolved = await resolveAll(observation);
    } catch (error) {
      if (!isTargetResolutionError(error)) throw error;
      observation = await observeSettled(record, invoke);
      resolved = await resolveAll(observation);
    }
    const fields = resolved.map(({ field, resolution }) => field.type === 'fill'
      ? { action: 'fill', ref: resolution.ref, text: field.text }
      : { action: 'select', ref: resolution.ref, values: field.values });
    const actionResult = await dispatchAction(record, invoke, step, 'browser_fill_form', {
      tabId: observation.tabId,
      pageId: observation.pageId,
      fields
    });
    record.observation = null;
    if (actionResult.stopped && typeof actionResult.completedCount === 'number' && actionResult.completedCount < action.fields.length) {
      throw new Error(`WEB_AUTOMATION_FILL_FORM_STOPPED: ${actionResult.completedCount}/${action.fields.length} fields completed. Do not replay completed fields; inspect fresh state and continue only the remaining fields. ${JSON.stringify(actionResult.stopped)}`);
    }
    return { semanticResolution: null, actionResult };
  }
  const target = targetOf(action);
  let observation = initial;
  let resolution: SemanticResolution | null = null;
  if (action.type === 'upload') {
    const resolved = await resolveUploadTarget(record, invoke, initial, action.target);
    observation = resolved.observation;
    resolution = resolved.resolution;
  } else if (target && action.type !== 'drag') {
    const resolved = await targetObservation(record, invoke, initial, target, action.type);
    observation = resolved.observation;
    resolution = resolved.resolution;
  }
  const ref = resolution?.ref;
  const base = { tabId: observation.tabId, pageId: observation.pageId };
  let uploadFileRefs: string[] | null = null;
  if (action.type === 'upload') {
    if (action.fileRefs?.length) uploadFileRefs = action.fileRefs;
    else if (action.source === 'current_screen') {
      const staged = await call(record, invoke, 'browser_files', { action: 'capture_screen' });
      if (typeof staged.fileRef !== 'string' || !/^attachment:[a-f\d-]{36}$/i.test(staged.fileRef)) {
        throw new Error('WEB_AUTOMATION_FILE_REF_INVALID: browser_files returned no usable fileRef.');
      }
      uploadFileRefs = [staged.fileRef];
    }
    if (!uploadFileRefs?.length) throw new Error('WEB_AUTOMATION_UPLOAD_SOURCE_REQUIRED: upload needs fileRefs or current_screen.');
  }
  let args: Record<string, unknown>;
  switch (action.type) {
    case 'click': args = { ...base, action: 'click', ref, button: action.button ?? 'left', clickCount: action.clickCount ?? 1 }; break;
    case 'hover': args = { ...base, action: 'hover', ref }; break;
    case 'fill': args = { ...base, action: 'fill', ref, text: action.text }; break;
    case 'type': args = { ...base, action: 'type', ref, text: action.text }; break;
    case 'select': args = { ...base, action: 'select', ref, values: action.values }; break;
    case 'upload': args = { ...base, action: 'upload', ref, fileRefs: uploadFileRefs! }; break;
    case 'key': args = { ...base, action: 'key', ...(ref ? { ref } : {}), key: action.key, ...(action.holdMs !== undefined ? { holdMs: action.holdMs } : {}) }; break;
    case 'scroll': args = { ...base, action: 'scroll', ref, deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 0 }; break;
    case 'drag': {
      const from = await targetResolution(observation, action.target, 'drag:from');
      const to = await targetResolution(observation, action.toTarget, 'drag:to');
      resolution = from;
      args = { ...base, action: 'drag', ref: from.ref, toRef: to.ref };
      break;
    }
    case 'dialog': args = { ...base, action: 'dialog', accept: action.accept, ...(action.text !== undefined ? { text: action.text } : {}) }; break;
  }
  const actionResult = await dispatchAction(record, invoke, step, 'browser_action', args);
  record.observation = null;
  return { semanticResolution: resolution, actionResult };
}

async function executeActionWithRecovery(
  record: RunRecord,
  invoke: BrowserToolInvoker,
  step: WebAutomationStep,
  initial: WebAutomationObservation
): Promise<ActionExecution> {
  try {
    return await executeAction(record, invoke, step, initial);
  } catch (error) {
    if (!(error instanceof StaleBeforeDispatchError)) throw error;
    const fresh = await observeSettled(record, invoke);
    event(record, 'recovered', `Step ${record.stepIndex + 1}${step.id ? ` (${step.id})` : ''} reacquired fresh browser state after pre-dispatch stale page/ref state.`);
    return executeAction(record, invoke, step, fresh);
  }
}

const sleep = (ms: number) => ms <= 0 ? Promise.resolve() : new Promise<void>(resolve => setTimeout(resolve, ms));

function actionResultProvesGuard(action: WebAutomationStepAction, result: Record<string, unknown> | null, guard?: WebAutomationGuard): boolean {
  if (!guard || !result) return false;
  const evidence = result.evidence && typeof result.evidence === 'object' && !Array.isArray(result.evidence)
    ? result.evidence as Record<string, unknown>
    : null;
  if (!evidence) return false;
  if (guard.readyState || guard.textExcludes?.length || guard.targetExists?.length || guard.targetAbsent?.length) return false;
  if (guard.urlContains && !(typeof evidence.url === 'string' && contains(evidence.url, guard.urlContains))) return false;
  if (guard.titleContains && !(typeof evidence.title === 'string' && contains(evidence.title, guard.titleContains))) return false;
  if (guard.textIncludes?.length) {
    if (action.type !== 'upload') return false;
    const upload = evidence.upload && typeof evidence.upload === 'object' && !Array.isArray(evidence.upload)
      ? evidence.upload as Record<string, unknown>
      : null;
    const names = upload && Array.isArray(upload.fileNames)
      ? upload.fileNames.filter((name): name is string => typeof name === 'string')
      : [];
    if (!guard.textIncludes.every(text => names.some(name => contains(name, text)))) return false;
  }
  return !!(guard.urlContains || guard.titleContains || guard.textIncludes?.length);
}

async function verify(record: RunRecord, invoke: BrowserToolInvoker, guard: WebAutomationGuard | undefined, timeoutMs: number): Promise<string | null> {
  const scalar = !!(guard?.urlContains || guard?.titleContains || guard?.readyState || guard?.textIncludes?.length || guard?.textExcludes?.length);
  if (guard && !scalar && ((guard.targetExists?.length ?? 0) + (guard.targetAbsent?.length ?? 0) > 0)) {
    const deadline = Date.now() + timeoutMs;
    for (const target of guard.targetExists ?? []) {
      const mismatch = await waitForSemanticTarget(record, invoke, target, 'present', Math.max(0, deadline - Date.now()));
      if (mismatch) return mismatch;
    }
    for (const target of guard.targetAbsent ?? []) {
      const mismatch = await waitForSemanticTarget(record, invoke, target, 'absent', Math.max(0, deadline - Date.now()));
      if (mismatch) return mismatch;
    }
    return null;
  }
  const deadline = Date.now() + timeoutMs;
  let last = 'no observation';
  let eventWaited = false;
  for (const delay of VERIFY_DELAYS) {
    if (delay && !eventWaited) await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    eventWaited = false;
    try {
      const observation = await observe(record, invoke);
      last = guardMismatch(observation, guard) ?? '';
      if (!last && guard?.targetExists?.length) {
        for (const target of guard.targetExists) {
          const mismatch = await waitForSemanticTarget(record, invoke, target, 'present', Math.min(450, Math.max(0, deadline - Date.now())));
          if (mismatch) { last = mismatch; break; }
        }
      }
      if (!last && guard?.targetAbsent?.length) {
        for (const target of guard.targetAbsent) {
          const mismatch = await waitForSemanticTarget(record, invoke, target, 'absent', Math.min(450, Math.max(0, deadline - Date.now())));
          if (mismatch) { last = mismatch; break; }
        }
      }
      if (!last) return null;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      const remaining = deadline - Date.now();
      const tab = activeTab(record);
      if (tab && remaining > 0 && canWaitForTabEvent(last)) {
        try {
          await call(record, invoke, 'browser_tabs', { action: 'wait', tabId: tab.tabId, timeoutMs: Math.min(1500, remaining) });
          eventWaited = true;
        } catch (waitError) {
          last = waitError instanceof Error ? waitError.message : String(waitError);
        }
      }
    }
    if (Date.now() >= deadline) break;
  }
  return last;
}

function fenceUnknownOutcome(record: RunRecord, step: WebAutomationStep, error: DispatchedUnknownError): void {
  record.outcomeFence = { ...record.outcomeFence!, phase: 'unknown', error: error.message };
  event(record, 'outcome_unknown', `Step ${record.stepIndex + 1}${step.id ? ` (${step.id})` : ''} was dispatched but its result is unconfirmed. Replay is fenced.`);
}

async function verifyUnknownOutcome(record: RunRecord, invoke: BrowserToolInvoker, laterAttempt: boolean): Promise<boolean> {
  const fence = record.outcomeFence;
  if (!fence) return true;
  let mismatch = 'the step has no postcondition capable of proving the side effect';
  if (fence.action === 'close_tab') {
    const tab = record.tabs[fence.tabAlias];
    if (!tab) mismatch = '';
    else {
      try {
        const listed = await call(record, invoke, 'browser_tabs', { action: 'list', offset: 0, limit: 500 });
        const exists = Array.isArray(listed.tabs) && listed.tabs.some(value => value && typeof value === 'object' && (value as Record<string, unknown>).tabId === tab.tabId);
        if (exists) mismatch = 'the tab is still present';
        else {
          removeManagedTab(record, fence.tabAlias);
          event(record, 'tab_closed', `Verified managed browser tab ${fence.tabAlias} closed without replay.`);
          mismatch = '';
        }
      } catch (error) { mismatch = error instanceof Error ? error.message : String(error); }
    }
  } else {
    if (!record.tabs[fence.tabAlias]) mismatch = `managed tab alias ${JSON.stringify(fence.tabAlias)} is no longer available`;
    else {
      record.activeAlias = fence.tabAlias;
      record.observation = null;
      if (fence.after) mismatch = await verify(record, invoke, fence.after, 1800) ?? '';
      else {
        try { await observe(record, invoke); }
        catch (error) { mismatch = error instanceof Error ? error.message : String(error); }
      }
    }
  }
  if (mismatch) {
    record.state = 'NEEDS_MODEL';
    const boundary = fence.phase === 'armed' ? 'around the previous crash/dispatch boundary' : 'after dispatch';
    record.obstacle = `Step ${fence.stepIndex + 1}${fence.stepId ? ` (${fence.stepId})` : ''} outcome is still unconfirmed ${boundary}: ${mismatch}. Do not repeat this action; only observation/verification is safe.${laterAttempt ? ' Submitted continuation steps were not executed.' : ''}`;
    event(record, 'obstacle', record.obstacle);
    touch(record);
    return false;
  }
  record.outcomeFence = null;
  event(record, 'outcome_verified', `Step ${fence.stepIndex + 1}${fence.stepId ? ` (${fence.stepId})` : ''} was verified from fresh browser state without replay.`);
  touch(record);
  return true;
}

function outputMismatch(spec: WebAutomationOutputSpec, data: Record<string, unknown>): string | null {
  const allowed = new Set(spec.fields.map(field => field.key));
  for (const key of Object.keys(data)) if (!allowed.has(key)) return `unexpected output field ${JSON.stringify(key)}`;
  for (const field of spec.fields) {
    const value = data[field.key];
    if (value === undefined) {
      if (field.required) return `required output field ${JSON.stringify(field.key)} is missing`;
      continue;
    }
    const valid = field.type === 'string' ? typeof value === 'string'
      : field.type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : field.type === 'boolean' ? typeof value === 'boolean'
      : Array.isArray(value) && value.length <= 100 && value.every(item => typeof item === 'string');
    if (!valid) return `output field ${JSON.stringify(field.key)} must be ${field.type}`;
  }
  return null;
}

async function finishRun(record: RunRecord, data: WebAutomationFinalResult['data'], invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  const observation = await currentObservation(record, invoke);
  await releaseManagedTabs(record, invoke);
  record.result = {
    data,
    evidence: {
      tabAlias: observation.tabAlias,
      tabId: observation.tabId,
      pageId: observation.pageId,
      finalUrl: observation.url,
      title: observation.title,
      readyState: observation.readyState,
      observations: record.observations,
      actions: record.actions
    },
    completedAt: Date.now()
  };
  record.state = 'COMPLETED';
  record.steps = [];
  record.outcomeFence = null;
  record.riskPending = null;
  record.riskApproval = null;
  record.adoptionBaseline = null;
  record.burstTabBaseline = null;
  record.interruption = null;
  record.obstacle = null;
  event(record, 'completed', 'Goal completed with fresh local browser evidence.');
  return runView(record);
}

async function execute(record: RunRecord, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  if (record.cancelRequested) return runView(record);
  record.state = 'RUNNING';
  record.obstacle = null;
  touch(record);
  try {
    while (record.stepIndex < record.steps.length) {
      if (record.state !== 'RUNNING') return runView(record);
      const step = record.steps[record.stepIndex]!;
      const observation = await observationForStep(record, invoke, step);
      const before = guardMismatch(observation, step.before);
      if (before) {
        if (await detectNewTabInterruption(record, invoke)) return runView(record);
        record.burstTabBaseline = null;
        record.state = 'NEEDS_MODEL';
        record.obstacle = `Step ${record.stepIndex + 1}${step.id ? ` (${step.id})` : ''} precondition failed: ${before}.`;
        event(record, 'obstacle', record.obstacle);
        touch(record);
        return runView(record);
      }
      if (step.action.type === 'checkpoint') {
        record.burstTabBaseline = null;
        record.stepIndex += 1;
        record.state = 'NEEDS_USER';
        record.obstacle = step.action.reason;
        event(record, 'checkpoint', step.action.reason);
        touch(record);
        return runView(record);
      }
      const risk = riskOf(step.action);
      if (risk) {
        const pending: WebAutomationRiskPending = {
          stepIndex: record.stepIndex,
          ...(step.id ? { stepId: step.id } : {}),
          tabAlias: record.activeAlias,
          risk
        };
        if (!sameRisk(record.riskApproval, pending)) {
          record.burstTabBaseline = null;
          record.riskApproval = null;
          record.riskPending = pending;
          record.state = 'NEEDS_USER';
          record.obstacle = `Sensitive ${risk} action requires user confirmation before browser input. Use Watch/Take over if needed, then Resume to approve this exact step once.`;
          event(record, 'risk_checkpoint', record.obstacle);
          touch(record);
          return runView(record);
        }
      } else {
        record.riskApproval = null;
      }
      if (record.steps[record.stepIndex + 1]?.action.type === 'adopt_tab' && step.action.type !== 'adopt_tab') {
        await captureAdoptionBaseline(record, invoke);
      }
      if (!record.burstTabBaseline && shouldCaptureBurstTabBaseline(record)) {
        await captureBurstTabBaseline(record, invoke);
      }
      event(record, 'step', 'Step ' + (record.stepIndex + 1) + (step.id ? ' (' + step.id + ')' : '') + ': ' + step.action.type);
      let execution: ActionExecution = { semanticResolution: null, actionResult: null };
      try {
        execution = await executeActionWithRecovery(record, invoke, step, observation);
      } catch (error) {
        if (!(error instanceof DispatchedUnknownError)) throw error;
        fenceUnknownOutcome(record, step, error);
        if (!await verifyUnknownOutcome(record, invoke, false)) return runView(record);
        record.stepIndex += 1;
        touch(record);
        continue;
      }
      if (record.state !== 'RUNNING') return runView(record);
      const mismatch = step.after && !actionResultProvesGuard(step.action, execution.actionResult, step.after)
        ? await verify(record, invoke, step.after, step.verifyTimeoutMs ?? 1800)
        : null;
      if (record.state !== 'RUNNING') return runView(record);
      if (mismatch) {
        if (execution.semanticResolution?.replayed) await recordSemanticResolutionFailure(execution.semanticResolution.skillKey, execution.semanticResolution.candidateKey);
        if (await detectNewTabInterruption(record, invoke)) return runView(record);
        record.burstTabBaseline = null;
        record.state = 'NEEDS_MODEL';
        record.obstacle = `Step ${record.stepIndex + 1}${step.id ? ` (${step.id})` : ''} postcondition not verified: ${mismatch}.`;
        event(record, 'obstacle', record.obstacle);
        touch(record);
        return runView(record);
      }
      if (execution.semanticResolution) {
        await recordSemanticResolutionSuccess(execution.semanticResolution.skillKey, execution.semanticResolution.candidateKey, execution.semanticResolution.explicitContext);
        event(record, execution.semanticResolution.replayed ? 'skill_replay' : 'skill_learned', execution.semanticResolution.replayed
          ? 'Reused a previously verified semantic target resolution.'
          : 'Recorded a verified semantic target resolution for future local reuse.');
      }
      record.stepIndex += 1;
      touch(record);
    }
    if (await detectNewTabInterruption(record, invoke)) return runView(record);
    record.burstTabBaseline = null;
    if (record.outputSpec) {
      record.state = 'NEEDS_MODEL';
      record.obstacle = 'Browser actions are verified. Submit action=complete with structured data matching outputSpec; the runtime will capture fresh page evidence before completion.';
      event(record, 'obstacle', record.obstacle);
      return runView(record);
    }
    return finishRun(record, {}, invoke);
  } catch (error) {
    if (record.state !== 'RUNNING') return runView(record);
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith('WEB_AUTOMATION_TAB_')) {
      try {
        if (await detectNewTabInterruption(record, invoke)) return runView(record);
      } catch {
        record.burstTabBaseline = null;
      }
    }
    record.state = 'NEEDS_MODEL';
    record.obstacle = message;
    event(record, 'obstacle', record.obstacle);
    touch(record);
    return runView(record);
  }
}

function owned(runId: string, ownerSessionId: string): RunRecord {
  const record = runs.get(runId);
  if (!record) throw new Error('WEB_AUTOMATION_RUN_NOT_FOUND');
  if (record.ownerSessionId !== ownerSessionId) throw new Error('WEB_AUTOMATION_RUN_OWNER_MISMATCH');
  return record;
}

function admitRun(): void {
  if (runs.size < MAX_RUNS) return;
  const terminal = [...runs.values()]
    .filter(record => TERMINAL.has(record.state))
    .sort((left, right) => left.updatedAt - right.updatedAt)[0];
  if (terminal) runs.delete(terminal.runId);
  if (runs.size >= MAX_RUNS) throw new Error('WEB_AUTOMATION_RUN_LIMIT: finish or cancel an existing run before starting another.');
}

function usableTab(tab: Record<string, unknown>): boolean {
  const access = tab.access && typeof tab.access === 'object' ? tab.access as Record<string, unknown> : null;
  return access?.input === 'available' || access?.input === 'attach-required';
}

function tabScore(tab: Record<string, unknown>, target: URL): number {
  if (!usableTab(tab) || typeof tab.url !== 'string') return -1;
  let current: URL;
  try { current = new URL(tab.url); } catch { return -1; }
  let score = 0;
  if (current.href === target.href) score += 8;
  if (current.origin === target.origin) score += 4;
  if (current.hostname === target.hostname) score += 2;
  if (tab.active === true) score += 1;
  const access = tab.access as Record<string, unknown>;
  if (access.input === 'available') score += 2;
  return score;
}

async function releaseManagedTabs(record: RunRecord, invoke: BrowserToolInvoker): Promise<void> {
  for (const tab of Object.values(record.tabs)) {
    try { await call(record, invoke, 'browser_tabs', { action: 'release', tabId: tab.tabId }); }
    catch { /* Lease cleanup is best effort; subsequent resume always reattaches explicitly. */ }
    tab.needsAttach = true;
  }
}

function browserChoiceMessage(value: Record<string, unknown>): string | null {
  if (!Array.isArray(value.browsers) || !value.browsers.length) return null;
  const choices = value.browsers.slice(0, 8).flatMap(browser => {
    if (!browser || typeof browser !== 'object' || Array.isArray(browser)) return [];
    const row = browser as Record<string, unknown>;
    if (typeof row.id !== 'string') return [];
    const name = typeof row.name === 'string' ? row.name.slice(0, 80) : 'Browser';
    return [`${name} (${row.id})${row.enabled === false ? ' [disabled]' : ''}`];
  });
  return choices.length ? choices.join(', ') : null;
}

async function attachOrOpen(record: RunRecord, input: { url?: string; tabId?: string; browserId?: string }, invoke: BrowserToolInvoker): Promise<void> {
  if (input.tabId) {
    const tabBrowserId = browserIdOfTabId(input.tabId);
    if (input.browserId && tabBrowserId !== input.browserId) {
      throw new Error('WEB_AUTOMATION_BROWSER_MISMATCH: browserId does not match the explicit tabId browser incarnation.');
    }
    const attached = await call(record, invoke, 'browser_tabs', { action: 'attach', tabId: input.tabId });
    const tabId = typeof attached.tabId === 'string' ? attached.tabId : null;
    if (!tabId) throw new Error('WEB_AUTOMATION_TAB_UNAVAILABLE: browser did not return the requested tab.');
    addManagedTab(record, 'main', tabId, typeof attached.pageId === 'string' ? attached.pageId : null);
    event(record, 'attached', 'Attached existing local tab.');
    return;
  }
  if (!input.url) throw new Error('WEB_AUTOMATION_TARGET_REQUIRED: run requires url or tabId.');
  const target = new URL(input.url);
  const listed = await call(record, invoke, 'browser_tabs', {
    action: 'list', ...(input.browserId ? { browserId: input.browserId } : {}), filter: target.hostname, offset: 0, limit: 50
  });
  const choices = browserChoiceMessage(listed);
  if (!input.browserId && choices) {
    throw new Error('WEB_AUTOMATION_BROWSER_REQUIRED: multiple local browsers are connected. Retry run with browserId from: ' + choices + '.');
  }
  const tabs = Array.isArray(listed.tabs)
    ? listed.tabs.filter(tab => tab && typeof tab === 'object') as Record<string, unknown>[]
    : [];
  const candidate = tabs
    .map(tab => ({ tab, score: tabScore(tab, target) }))
    .filter(item => item.score >= 2)
    .sort((left, right) => right.score - left.score)[0]?.tab;
  if (candidate && typeof candidate.tabId === 'string') {
    const attached = await call(record, invoke, 'browser_tabs', { action: 'attach', tabId: candidate.tabId });
    const tabId = typeof attached.tabId === 'string' ? attached.tabId : null;
    if (tabId) {
      addManagedTab(record, 'main', tabId, typeof attached.pageId === 'string' ? attached.pageId : null);
      event(record, 'reused', 'Reused an existing local tab for ' + target.hostname + '.');
      return;
    }
  }
  const opened = await call(record, invoke, 'browser_tabs', { action: 'new', ...(input.browserId ? { browserId: input.browserId } : {}), url: input.url });
  const tabId = typeof opened.tabId === 'string' ? opened.tabId : null;
  if (!tabId) throw new Error('WEB_AUTOMATION_TAB_UNAVAILABLE: browser did not return an owned tab.');
  let pageId = typeof opened.pageId === 'string' ? opened.pageId : null;
  if (opened.attached === false) {
    const attachmentError = String(opened.attachmentError ?? 'new tab was not attached');
    if (!canWaitForTabEvent(attachmentError)) throw new Error('WEB_AUTOMATION_ATTACH_FAILED: ' + attachmentError);
    await call(record, invoke, 'browser_tabs', { action: 'wait', tabId, timeoutMs: 5000 });
    const attached = await call(record, invoke, 'browser_tabs', { action: 'attach', tabId });
    if (attached.tabId !== tabId) throw new Error('WEB_AUTOMATION_TAB_UNAVAILABLE: browser did not attach the newly opened tab.');
    pageId = typeof attached.pageId === 'string' ? attached.pageId : null;
  }
  addManagedTab(record, 'main', tabId, pageId);
  event(record, 'opened', 'Opened a local tab for ' + target.hostname + '.');
}

export async function startWebAutomation(ownerSessionId: string, input: { goal: string; url?: string; tabId?: string; browserId?: string; rememberBrowser?: boolean; steps?: WebAutomationStep[]; outputSpec?: WebAutomationOutputSpec }, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  admitRun();
  const startedAt = Date.now();
  const steps = input.steps ?? [];
  const record: RunRecord = {
    runId: randomUUID(), ownerSessionId, goal: input.goal, state: 'STARTING', tabs: {}, activeAlias: 'main', stepIndex: 0,
    stepCount: steps.length, steps: [...steps], obstacle: null, outcomeFence: null, riskPending: null, riskApproval: null,
    outputSpec: input.outputSpec ?? null, result: null, observation: null, adoptionBaseline: null, burstTabBaseline: null, interruption: null,
    nestedCalls: 0, observations: 0, actions: 0, events: [], startedAt, updatedAt: startedAt, requiresResume: false, cancelRequested: false
  };
  runs.set(record.runId, record);
  event(record, 'started', 'Goal accepted.');
  try {
    const target = input.url ? new URL(input.url) : null;
    const selectedBrowserId = input.browserId ?? (target ? await preferredBrowserId(target.hostname) : undefined);
    await attachOrOpen(record, { ...input, ...(selectedBrowserId ? { browserId: selectedBrowserId } : {}) }, invoke);
    if (input.rememberBrowser && target) {
      const actualBrowserId = browserIdOfTabId(tabByAlias(record, 'main').tabId);
      if (!actualBrowserId) throw new Error('WEB_AUTOMATION_BROWSER_INVALID: attached tab has no browser incarnation to remember.');
      await rememberBrowserId(target.hostname, actualBrowserId);
    }
    if (!record.steps.length) {
      await observe(record, invoke);
      record.state = 'NEEDS_MODEL';
      record.obstacle = 'Initial live page captured. Plan a short guarded semantic burst (normally 3-5 steps) for this goal and call action=continue; use fewer steps when the state is ambiguous or sensitive.';
      event(record, 'obstacle', record.obstacle);
      return runView(record);
    }
    return await execute(record, invoke);
  } catch (error) {
    record.state = 'NEEDS_MODEL';
    record.obstacle = error instanceof Error ? error.message : String(error);
    event(record, 'obstacle', record.obstacle);
    touch(record);
    return runView(record);
  }
}

export async function getWebAutomation(runId: string, ownerSessionId: string): Promise<WebAutomationRunView> {
  await ensureRestored();
  return runView(owned(runId, ownerSessionId));
}

export async function diagnoseWebAutomation(
  runId: string,
  ownerSessionId: string,
  options: { consoleLimit?: number; networkLimit?: number },
  invoke: BrowserToolInvoker
): Promise<Record<string, unknown>> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  const tab = activeTab(record);
  if (!tab) throw new Error('WEB_AUTOMATION_NO_TAB: run has no active browser tab.');
  if (tab.needsAttach) throw new Error('WEB_AUTOMATION_TAB_REATTACH_REQUIRED: resume the run before reading captured diagnostics.');
  const consoleLimit = Math.max(1, Math.min(50, options.consoleLimit ?? 20));
  const networkLimit = Math.max(1, Math.min(100, options.networkLimit ?? 50));
  const [consoleValue, networkValue] = await Promise.all([
    call(record, invoke, 'browser_console', { tabId: tab.tabId, after: 0, limit: consoleLimit, level: 'all', clear: false }),
    call(record, invoke, 'browser_network', { tabId: tab.tabId, after: 0, limit: networkLimit, clear: false })
  ]);
  const consoleEntries = Array.isArray(consoleValue.entries)
    ? consoleValue.entries.filter(value => value && typeof value === 'object') as Record<string, unknown>[]
    : [];
  const networkEntries = Array.isArray(networkValue.entries)
    ? networkValue.entries.filter(value => value && typeof value === 'object') as Record<string, unknown>[]
    : [];
  const levels: Record<string, number> = { error: 0, warning: 0, info: 0, debug: 0, other: 0 };
  for (const entry of consoleEntries) {
    const level = typeof entry.level === 'string' && entry.level in levels ? entry.level : 'other';
    levels[level] = (levels[level] ?? 0) + 1;
  }
  const consoleProblems = consoleEntries
    .filter(entry => entry.level === 'error' || entry.level === 'warning')
    .slice(0, 12)
    .map(entry => ({
      level: typeof entry.level === 'string' ? entry.level : 'unknown',
      message: typeof entry.message === 'string' ? entry.message.slice(0, 1000) : '',
      ...(typeof entry.url === 'string' ? { url: entry.url.slice(0, 1000) } : {})
    }));
  const networkProblems = networkEntries.filter(entry =>
    typeof entry.failed === 'string' || (typeof entry.status === 'number' && entry.status >= 400)
  );
  const requestView = (entry: Record<string, unknown>) => ({
    url: typeof entry.url === 'string' ? entry.url.slice(0, 1500) : '',
    method: typeof entry.method === 'string' ? entry.method.slice(0, 20) : '',
    ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
    ...(typeof entry.failed === 'string' ? { failed: entry.failed.slice(0, 500) } : {}),
    ...(typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) ? { durationMs: entry.durationMs } : {}),
    ...(typeof entry.type === 'string' ? { type: entry.type.slice(0, 30) } : {})
  });
  const slowest = networkEntries
    .filter(entry => typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs))
    .sort((left, right) => Number(right.durationMs) - Number(left.durationMs))
    .slice(0, 10)
    .map(requestView);
  return {
    runId,
    tabAlias: record.activeAlias,
    tabId: tab.tabId,
    pageId: tab.pageId,
    console: {
      total: consoleEntries.length,
      levels,
      problems: consoleProblems,
      dropped: typeof consoleValue.dropped === 'number' ? consoleValue.dropped : 0,
      truncated: consoleValue.truncated === true
    },
    network: {
      total: networkEntries.length,
      failed: networkProblems.slice(0, 12).map(requestView),
      failedCount: networkProblems.length,
      slowest,
      dropped: typeof networkValue.dropped === 'number' ? networkValue.dropped : 0,
      truncated: networkValue.truncated === true
    },
    capture: 'Captured since debugger attachment; response bodies and sensitive headers are not included in this summary.'
  };
}

export async function findWebAutomation(
  runId: string,
  ownerSessionId: string,
  options: { query: string; scope?: 'active' | 'all'; maxChars?: number },
  invoke: BrowserToolInvoker
): Promise<Record<string, unknown>> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  const scope = options.scope ?? 'active';
  const targets = scope === 'all'
    ? Object.values(record.tabs).slice(0, 16)
    : [tabByAlias(record, record.activeAlias)];
  if (targets.some(tab => tab.needsAttach)) {
    throw new Error('WEB_AUTOMATION_TAB_REATTACH_REQUIRED: resume the run before searching managed browser context.');
  }
  const totalBudget = Math.max(1000, Math.min(12000, options.maxChars ?? 6000));
  const perTab = Math.max(100, Math.floor(totalBudget / Math.max(1, targets.length)));
  const matches: Array<Record<string, unknown>> = [];
  for (const tab of targets) {
    const value = await call(record, invoke, 'browser_snapshot', {
      tabId: tab.tabId,
      mode: 'inspect',
      format: 'text',
      filter: options.query,
      maxNodes: 80,
      maxChars: perTab
    });
    const text = typeof value.text === 'string' ? value.text.slice(0, perTab) : '';
    matches.push({
      tabAlias: tab.alias,
      tabId: tab.tabId,
      text,
      truncated: value.truncated === true || text.length >= perTab,
      ...(typeof value.documentId === 'string' ? { documentId: value.documentId } : {})
    });
  }
  return {
    runId,
    query: options.query,
    scope,
    matches,
    message: 'Read-only filtered DOM context. No browser input refs were created.'
  };
}

export async function waitWebAutomation(runId: string, ownerSessionId: string, timeoutMs = 5000): Promise<WebAutomationRunView> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  const deadline = Date.now() + Math.max(1, Math.min(10000, timeoutMs));
  while ((record.state === 'RUNNING' || jobs.has(runId)) && Date.now() < deadline) {
    await new Promise<void>(resolve => {
      const listeners = waiters.get(runId) ?? new Set<() => void>();
      waiters.set(runId, listeners);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        listeners.delete(finish);
        if (!listeners.size && waiters.get(runId) === listeners) waiters.delete(runId);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
      timer.unref?.();
      listeners.add(finish);
    });
  }
  return runView(record);
}

async function focusNativeWindowForWatch(record: RunRecord, invoke: BrowserToolInvoker): Promise<boolean> {
  const title = record.observation?.title.trim();
  if (!title) return false;
  try {
    record.nestedCalls += 1;
    touch(record);
    const listed = await invoke('list_windows', {});
    if (listed.isError) return false;
    const windows = listed.structuredContent?.value;
    if (!Array.isArray(windows)) return false;
    const candidates = windows.filter((value): value is Record<string, unknown> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const app = typeof value.app === 'string' ? value.app.toLocaleLowerCase() : '';
      const windowTitle = typeof value.title === 'string' ? value.title : '';
      return /(chrome|edge|brave)/.test(app) && contains(windowTitle, title);
    });
    if (candidates.length !== 1) return false;
    const candidate = candidates[0]!;
    if (typeof candidate.app !== 'string' || typeof candidate.id !== 'number') return false;
    record.nestedCalls += 1;
    touch(record);
    const activated = await invoke('activate_window', {
      window: {
        app: candidate.app,
        id: candidate.id,
        ...(typeof candidate.title === 'string' ? { title: candidate.title } : {})
      }
    });
    return activated.isError !== true;
  } catch {
    // Native focus is a Windows UX fallback. Browser-level watch remains authoritative.
    return false;
  }
}

export async function watchWebAutomation(runId: string, ownerSessionId: string, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  const tab = activeTab(record);
  if (!tab) throw new Error('WEB_AUTOMATION_NO_TAB: run has no active browser tab.');
  await call(record, invoke, 'browser_tabs', { action: 'watch', tabId: tab.tabId });
  const nativeFocused = await focusNativeWindowForWatch(record, invoke);
  event(record, 'watch', nativeFocused
    ? 'Browser tab activated and its native browser window brought to foreground.'
    : 'Browser tab activated for user watch; native window focus was unavailable or ambiguous.');
  return runView(record);
}

async function continueRecord(record: RunRecord, steps: WebAutomationStep[], invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  if (TERMINAL.has(record.state)) throw new Error(`WEB_AUTOMATION_TERMINAL: run is ${record.state}.`);
  if (record.cancelRequested) throw new Error('WEB_AUTOMATION_CANCEL_PENDING: wait for cancellation to settle before continuing.');
  if (record.requiresResume) {
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Recovered run requires action=resume before any new browser input. Submitted continuation steps were not executed.';
    event(record, 'obstacle', record.obstacle);
    return runView(record);
  }
  if (record.outcomeFence) {
    record.state = 'RUNNING';
    record.obstacle = null;
    if (!await verifyUnknownOutcome(record, invoke, true)) return runView(record);
    // A model turn happened while the side effect was uncertain. Even after proof arrives, do not
    // consume the submitted plan in the same call: require one fresh plan from the proven state.
    record.steps = [];
    record.stepIndex = 0;
    record.stepCount = 0;
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Previously unconfirmed action is now verified from fresh browser state. No continuation steps were executed; plan the remaining work from this observation.';
    event(record, 'obstacle', record.obstacle);
    touch(record);
    return runView(record);
  }
  if (record.riskPending) {
    record.state = 'NEEDS_USER';
    record.obstacle = `Sensitive ${record.riskPending.risk} action is waiting for user confirmation. Submitted continuation steps were not executed; use Resume or Take over.`;
    event(record, 'risk_checkpoint', record.obstacle);
    return runView(record);
  }
  if (record.interruption && steps[0]?.action.type !== 'adopt_tab') {
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'A detected new-tab interruption is still pending. Submitted continuation steps were not executed; adopt_tab first or take over/cancel deliberately.';
    event(record, 'interruption', record.obstacle);
    return runView(record);
  }
  record.steps = [...steps];
  record.stepCount = steps.length;
  record.stepIndex = 0;
  record.obstacle = null;
  return execute(record, invoke);
}

export async function continueWebAutomation(runId: string, ownerSessionId: string, steps: WebAutomationStep[], invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  if (jobs.has(runId)) throw new Error('WEB_AUTOMATION_RUNNING: this run already has background browser work.');
  return continueRecord(owned(runId, ownerSessionId), steps, invoke);
}

async function finalizeCancellation(record: RunRecord, invoke: BrowserToolInvoker): Promise<void> {
  await releaseManagedTabs(record, invoke);
  record.state = 'CANCELLED';
  record.steps = [];
  record.outcomeFence = null;
  record.riskPending = null;
  record.riskApproval = null;
  record.adoptionBaseline = null;
  record.burstTabBaseline = null;
  record.interruption = null;
  record.obstacle = null;
  record.cancelRequested = false;
  event(record, 'cancelled', 'Run cancelled; browser page left open.');
}

export async function queueWebAutomation(runId: string, ownerSessionId: string, steps: WebAutomationStep[], invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  if (jobs.has(runId)) throw new Error('WEB_AUTOMATION_RUNNING: this run already has background browser work.');
  if (TERMINAL.has(record.state)) throw new Error(`WEB_AUTOMATION_TERMINAL: run is ${record.state}.`);
  if (record.requiresResume) throw new Error('WEB_AUTOMATION_RESUME_REQUIRED: resume the recovered tab before queueing browser work.');
  record.state = 'RUNNING';
  record.obstacle = null;
  touch(record);
  const task = Promise.resolve().then(async () => {
    try { await continueRecord(record, steps, invoke); }
    finally {
      if (record.cancelRequested) await finalizeCancellation(record, invoke);
      jobs.delete(runId);
      signal(record);
    }
  }).catch(error => {
    jobs.delete(runId);
    if (!TERMINAL.has(record.state)) {
      record.state = 'NEEDS_MODEL';
      record.obstacle = error instanceof Error ? error.message : String(error);
      event(record, 'obstacle', record.obstacle);
    }
    signal(record);
  });
  jobs.set(runId, task);
  return runView(record);
}

export async function completeWebAutomation(runId: string, ownerSessionId: string, data: Record<string, unknown>, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  if (jobs.has(runId)) throw new Error('WEB_AUTOMATION_RUNNING: wait for background browser work before completing the run.');
  const record = owned(runId, ownerSessionId);
  if (TERMINAL.has(record.state)) throw new Error(`WEB_AUTOMATION_TERMINAL: run is ${record.state}.`);
  if (record.requiresResume) throw new Error('WEB_AUTOMATION_RESUME_REQUIRED: resume the recovered tab before completing the run.');
  if (record.outcomeFence) throw new Error('WEB_AUTOMATION_OUTCOME_UNCONFIRMED: inspect/verify the fenced browser action before completing the run.');
  if (!record.outputSpec) throw new Error('WEB_AUTOMATION_OUTPUT_NOT_REQUESTED: this run has no structured output contract.');
  const mismatch = outputMismatch(record.outputSpec, data);
  if (mismatch) throw new Error('WEB_AUTOMATION_OUTPUT_INVALID: ' + mismatch + '.');
  return finishRun(record, data as WebAutomationFinalResult['data'], invoke);
}

export async function takeOverWebAutomation(runId: string, ownerSessionId: string, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  if (jobs.has(runId)) throw new Error('WEB_AUTOMATION_RUNNING: cancel or wait for background browser work before takeover.');
  const record = owned(runId, ownerSessionId);
  if (TERMINAL.has(record.state)) throw new Error(`WEB_AUTOMATION_TERMINAL: run is ${record.state}.`);
  const interruptedRisk = record.riskPending !== null;
  await releaseManagedTabs(record, invoke);
  record.requiresResume = true;
  record.burstTabBaseline = null;
  record.interruption = null;
  if (interruptedRisk) {
    record.riskPending = null;
    record.riskApproval = null;
    record.steps = [];
    record.stepIndex = 0;
    record.stepCount = 0;
  }
  record.state = 'TAKEOVER';
  record.obstacle = 'User takeover requested. The browser page remains open; resume will observe it again before any automated input.';
  event(record, 'takeover', 'Automation released browser input custody to the user.');
  touch(record);
  return runView(record);
}

export async function resumeWebAutomation(runId: string, ownerSessionId: string, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  if (jobs.has(runId)) throw new Error('WEB_AUTOMATION_RUNNING: wait for background browser work before resume.');
  const record = owned(runId, ownerSessionId);
  if (TERMINAL.has(record.state)) throw new Error(`WEB_AUTOMATION_TERMINAL: run is ${record.state}.`);
  try {
    for (const tab of Object.values(record.tabs)) {
      const attached = await call(record, invoke, 'browser_tabs', { action: 'attach', tabId: tab.tabId });
      if (attached.tabId !== tab.tabId) throw new Error(`WEB_AUTOMATION_TAB_UNAVAILABLE: reattach returned a different tab for ${tab.alias}.`);
      tab.pageId = typeof attached.pageId === 'string' ? attached.pageId : null;
      tab.needsAttach = false;
    }
  } catch (error) {
    record.requiresResume = true;
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Could not reattach every managed browser tab after recovery/takeover: ' + (error instanceof Error ? error.message : String(error));
    event(record, 'obstacle', record.obstacle);
    return runView(record);
  }
  await observe(record, invoke);
  record.requiresResume = false;
  if (record.riskPending && !record.steps.length) {
    record.riskPending = null;
    record.riskApproval = null;
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Recovered sensitive-action checkpoint has no persisted browser input. Fresh state is captured; submit a new micro-plan and the risk policy will classify it again.';
    event(record, 'resumed', 'Recovered sensitive action was not replayed after restart.');
    touch(record);
    return runView(record);
  }
  if (record.riskPending) record.riskApproval = { ...record.riskPending };
  event(record, 'resumed', 'Fresh local browser state captured after user control.');
  record.obstacle = null;
  if (record.outcomeFence) {
    record.state = 'RUNNING';
    if (!await verifyUnknownOutcome(record, invoke, true)) return runView(record);
    record.steps = [];
    record.stepIndex = 0;
    record.stepCount = 0;
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Previously unconfirmed action is now verified after takeover. No automated input was replayed; supply a fresh remaining plan.';
    event(record, 'obstacle', record.obstacle);
    touch(record);
    return runView(record);
  }
  if (record.stepIndex >= record.steps.length) {
    record.state = 'NEEDS_MODEL';
    record.obstacle = 'Fresh browser state captured after takeover. Supply the remaining micro-plan with action=continue.';
    touch(record);
    return runView(record);
  }
  return execute(record, invoke);
}

export async function cancelWebAutomation(runId: string, ownerSessionId: string, invoke: BrowserToolInvoker): Promise<WebAutomationRunView> {
  await ensureRestored();
  const record = owned(runId, ownerSessionId);
  if (record.state === 'CANCELLED') return runView(record);
  if (TERMINAL.has(record.state)) throw new Error('WEB_AUTOMATION_TERMINAL: run is ' + record.state + '.');
  if (jobs.has(runId)) {
    record.cancelRequested = true;
    record.state = 'PAUSED';
    record.obstacle = 'Cancellation requested. No new step will start; the current browser operation is allowed to settle before custody is released.';
    event(record, 'cancel_requested', record.obstacle);
    await persistNow();
    return runView(record);
  }
  await finalizeCancellation(record, invoke);
  return runView(record);
}

export function resetWebAutomationForTests(skipDurableRestore = true): void {
  runs.clear();
  jobs.clear();
  for (const listeners of waiters.values()) for (const resolve of listeners) resolve();
  waiters.clear();
  browserPreferences.clear();
  browserPreferencesLoaded = false;
  resetSemanticSkillMemoryForTests();
  restored = skipDurableRestore;
  restoring = null;
}
