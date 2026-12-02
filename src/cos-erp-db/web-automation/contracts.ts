export type WebAutomationState =
  | 'STARTING'
  | 'RUNNING'
  | 'NEEDS_MODEL'
  | 'NEEDS_USER'
  | 'TAKEOVER'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface WebAutomationGuard {
  urlContains?: string;
  titleContains?: string;
  readyState?: 'loading' | 'interactive' | 'complete';
  textIncludes?: string[];
  textExcludes?: string[];
  /** Semantic postconditions. These use a bounded targeted re-observation when the full snapshot is truncated. */
  targetExists?: WebAutomationTarget[];
  targetAbsent?: WebAutomationTarget[];
}

export interface WebAutomationTarget {
  role?: string;
  name: string;
  match?: 'exact' | 'contains';
  /** Optional semantic ancestor/context hints used to disambiguate repeated controls. */
  context?: string[];
}

export type WebAutomationFormField =
  | { type: 'fill'; target: WebAutomationTarget; text: string }
  | { type: 'select'; target: WebAutomationTarget; values: string[] };

export type WebAutomationStepAction =
  | { type: 'checkpoint'; reason: string }
  | { type: 'navigate'; url: string }
  | { type: 'back' | 'forward' | 'reload' }
  | { type: 'click'; target: WebAutomationTarget; button?: 'left' | 'middle' | 'right'; clickCount?: number }
  | { type: 'hover'; target: WebAutomationTarget }
  | { type: 'fill'; target: WebAutomationTarget; text: string }
  | { type: 'type'; target: WebAutomationTarget; text: string }
  | { type: 'select'; target: WebAutomationTarget; values: string[] }
  | { type: 'fill_form'; fields: WebAutomationFormField[] }
  | { type: 'upload'; fileRefs?: string[]; source?: 'current_screen'; target?: WebAutomationTarget }
  | { type: 'key'; key: string; target?: WebAutomationTarget; holdMs?: number }
  | { type: 'scroll'; target: WebAutomationTarget; deltaX?: number; deltaY?: number }
  | { type: 'drag'; target: WebAutomationTarget; toTarget: WebAutomationTarget }
  | { type: 'dialog'; accept: boolean; text?: string }
  | { type: 'adopt_tab'; alias: string; urlContains?: string; titleContains?: string }
  | { type: 'switch_tab'; alias: string }
  | { type: 'close_tab'; alias: string };

export interface WebAutomationStep {
  id?: string;
  before?: WebAutomationGuard;
  action: WebAutomationStepAction;
  after?: WebAutomationGuard;
  verifyTimeoutMs?: number;
}

export interface WebAutomationObservation {
  tabAlias: string;
  tabId: string;
  pageId: string;
  url: string;
  title: string;
  readyState: string;
  text: string;
  truncated: boolean;
}

export interface WebAutomationMetrics {
  nestedCalls: number;
  observations: number;
  actions: number;
  startedAt: number;
  updatedAt: number;
}

export type WebAutomationOutputType = 'string' | 'number' | 'boolean' | 'string[]';

export interface WebAutomationOutputSpec {
  fields: Array<{ key: string; type: WebAutomationOutputType; required?: boolean }>;
}

export interface WebAutomationFinalResult {
  data: Record<string, string | number | boolean | string[]>;
  evidence: {
    tabAlias: string;
    tabId: string;
    pageId: string;
    finalUrl: string;
    title: string;
    readyState: string;
    observations: number;
    actions: number;
  };
  completedAt: number;
}

export interface WebAutomationOutcomeFence {
  stepIndex: number;
  stepId?: string;
  action: Exclude<WebAutomationStepAction['type'], 'checkpoint'>;
  tabAlias: string;
  phase: 'armed' | 'unknown';
  after?: WebAutomationGuard;
  error?: string;
}

export type WebAutomationRiskClass = 'submit' | 'purchase' | 'delete' | 'send' | 'upload' | 'credential' | 'security';

export interface WebAutomationRiskPending {
  stepIndex: number;
  stepId?: string;
  tabAlias: string;
  risk: WebAutomationRiskClass;
}

export interface WebAutomationEvent {
  at: number;
  type: 'started' | 'attached' | 'reused' | 'opened' | 'observed' | 'tab_adopted' | 'tab_switched' | 'tab_closed' | 'watch' | 'step' | 'checkpoint' | 'risk_checkpoint' | 'risk_approved' | 'outcome_unknown' | 'outcome_verified' | 'skill_learned' | 'skill_replay' | 'interruption' | 'obstacle' | 'takeover' | 'resumed' | 'recovered' | 'cancel_requested' | 'completed' | 'cancelled';
  message: string;
}

export interface WebAutomationManagedTab {
  alias: string;
  tabId: string;
  pageId: string | null;
  active: boolean;
  needsAttach: boolean;
}

export interface WebAutomationInterruption {
  type: 'new_tab';
  tabId: string;
  title: string;
  url: string;
}

export interface WebAutomationRunView {
  runId: string;
  goal: string;
  state: WebAutomationState;
  browserId: string | null;
  activeTabAlias: string;
  tabs: WebAutomationManagedTab[];
  tabId: string | null;
  pageId: string | null;
  stepIndex: number;
  stepCount: number;
  obstacle: string | null;
  outcomeFence: WebAutomationOutcomeFence | null;
  riskPending: WebAutomationRiskPending | null;
  interruption: WebAutomationInterruption | null;
  outputSpec: WebAutomationOutputSpec | null;
  result: WebAutomationFinalResult | null;
  observation: WebAutomationObservation | null;
  events: WebAutomationEvent[];
  metrics: WebAutomationMetrics & { elapsedMs: number };
}
