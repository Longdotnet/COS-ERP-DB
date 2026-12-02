import type { ToolResult } from '../../main/mcp/kernel.js';
import {
  findSemanticNodes,
  parseWindowsSemanticTree,
  semanticNodeView,
  type OperatorSemanticNode,
  type OperatorSemanticTarget
} from './semantic.js';

export interface WindowsOperatorWindow {
  app: string;
  id: number;
  title?: string;
}

export interface WindowsOperatorScreenshot {
  id: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  zIndex: number;
}

export interface WindowsOperatorObservation {
  surface: 'windows';
  window: WindowsOperatorWindow;
  focused: boolean | null;
  tree: string;
  truncated: boolean | null;
  nodes: OperatorSemanticNode[];
  screenshots: WindowsOperatorScreenshot[];
}

export interface WindowsOperatorResolvedTarget {
  target: OperatorSemanticTarget;
  node: OperatorSemanticNode;
  elementIndex: number;
}

export interface WindowsOperatorSemanticActionResult {
  before: WindowsOperatorObservation;
  resolved: WindowsOperatorResolvedTarget;
  recoveredStale: boolean;
  dispatched: true;
  after: WindowsOperatorObservation | null;
  verificationError: string | null;
}

export interface WindowsOperatorDirectActionResult {
  dispatched: true;
  after: WindowsOperatorObservation | null;
  verificationError: string | null;
}

export type WindowsOperatorToolInvoker = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

interface ObserveOptions {
  includeScreenshot?: boolean;
  query?: string;
  role?: string;
  maxElements?: number;
}

const SAFE_SEMANTIC_REACQUIRE = new Set(['STALE_WINDOW_STATE', 'ELEMENT_NOT_FOUND']);

function failureText(result: ToolResult): string {
  const row = result.content.find(item => item.type === 'text');
  return row?.type === 'text' ? row.text : 'Nested Windows tool failed.';
}

function errorCode(message: string): string | null {
  return /^(?:PARTIAL_BATCH:[^\r\n]*?\. )?([A-Z][A-Z0-9_]*):/.exec(message)?.[1] ?? null;
}

function record(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  return value as Record<string, unknown>;
}

function readWindow(value: unknown): WindowsOperatorWindow {
  const row = record(value, 'WINDOWS_OPERATOR_OBSERVATION_INVALID: missing window identity.');
  if (typeof row.app !== 'string' || typeof row.id !== 'number') {
    throw new Error('WINDOWS_OPERATOR_OBSERVATION_INVALID: missing window app/id.');
  }
  return {
    app: row.app,
    id: row.id,
    ...(typeof row.title === 'string' ? { title: row.title } : {})
  };
}

function readScreenshots(value: unknown): WindowsOperatorScreenshot[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (
      typeof row.id !== 'string' ||
      typeof row.width !== 'number' ||
      typeof row.height !== 'number' ||
      typeof row.originX !== 'number' ||
      typeof row.originY !== 'number' ||
      typeof row.zIndex !== 'number'
    ) return [];
    return [{
      id: row.id,
      width: row.width,
      height: row.height,
      originX: row.originX,
      originY: row.originY,
      zIndex: row.zIndex
    }];
  });
}

async function invokeValue(
  invoke: WindowsOperatorToolInvoker,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const result = await invoke(name, args);
  if (result.isError) throw new Error(failureText(result));
  return result.structuredContent?.value ?? null;
}

function resolveFromObservation(
  observation: WindowsOperatorObservation,
  target: OperatorSemanticTarget
): WindowsOperatorResolvedTarget {
  const matches = findSemanticNodes(observation.nodes, target);
  if (matches.length === 0) {
    throw new Error(
      `WINDOWS_OPERATOR_TARGET_NOT_FOUND: no current element matches ${target.role ? `${target.role} ` : ''}${JSON.stringify(target.name)}.`
    );
  }
  if (matches.length > 1) {
    const evidence = matches.slice(0, 8).map(semanticNodeView).join('; ');
    throw new Error(
      `WINDOWS_OPERATOR_TARGET_AMBIGUOUS: ${matches.length} current elements match ${target.role ? `${target.role} ` : ''}${JSON.stringify(target.name)}. Candidates: ${evidence}. Add target.context or a more specific role/name instead of guessing.`
    );
  }
  const node = matches[0]!;
  const elementIndex = Number.parseInt(node.id, 10);
  if (!Number.isSafeInteger(elementIndex) || elementIndex < 0) {
    throw new Error('WINDOWS_OPERATOR_TARGET_INVALID: resolved Windows element index is invalid.');
  }
  return { target, node, elementIndex };
}

export function createWindowsOperatorDriver(invoke: WindowsOperatorToolInvoker) {
  async function observe(window: WindowsOperatorWindow, options: ObserveOptions = {}): Promise<WindowsOperatorObservation> {
    const value = record(await invokeValue(invoke, 'get_window_state', {
      window,
      include_screenshot: options.includeScreenshot ?? false,
      include_text: true,
      ...(options.query ? { query: options.query } : {}),
      ...(options.role ? { role: options.role } : {}),
      ...(options.maxElements ? { max_elements: options.maxElements } : {})
    }), 'WINDOWS_OPERATOR_OBSERVATION_INVALID: get_window_state returned no value.');
    const accessibility = value.accessibility;
    if (!accessibility || typeof accessibility !== 'object' || Array.isArray(accessibility)) {
      const unavailable = value.accessibility_error;
      const detail = unavailable && typeof unavailable === 'object' && !Array.isArray(unavailable)
        ? String((unavailable as Record<string, unknown>).message ?? (unavailable as Record<string, unknown>).code ?? 'unavailable')
        : 'unavailable';
      throw new Error('WINDOWS_OPERATOR_ACCESSIBILITY_UNAVAILABLE: ' + detail);
    }
    const access = accessibility as Record<string, unknown>;
    const tree = typeof access.tree === 'string' ? access.tree : '';
    return {
      surface: 'windows',
      window: readWindow(value.window),
      focused: typeof value.focused === 'boolean' ? value.focused : null,
      tree,
      truncated: typeof access.truncated === 'boolean' ? access.truncated : null,
      nodes: parseWindowsSemanticTree(tree),
      screenshots: readScreenshots(value.screenshots)
    };
  }

  async function resolveFresh(
    window: WindowsOperatorWindow,
    target: OperatorSemanticTarget
  ): Promise<{ observation: WindowsOperatorObservation; resolved: WindowsOperatorResolvedTarget }> {
    let observation = await observe(window, { maxElements: 100 });
    try {
      return { observation, resolved: resolveFromObservation(observation, target) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !message.startsWith('WINDOWS_OPERATOR_TARGET_NOT_FOUND:') ||
        observation.truncated !== true ||
        target.context?.length
      ) throw error;
      observation = await observe(window, {
        query: target.name,
        ...(target.role ? { role: target.role } : {}),
        maxElements: 100
      });
      return { observation, resolved: resolveFromObservation(observation, target) };
    }
  }

  async function afterAction(window: WindowsOperatorWindow): Promise<Pick<WindowsOperatorDirectActionResult, 'after' | 'verificationError'>> {
    try {
      return { after: await observe(window, { maxElements: 100 }), verificationError: null };
    } catch (error) {
      // Dispatch already succeeded. A closed/replaced window is outcome evidence, not
      // authorization to replay the completed native input.
      return { after: null, verificationError: error instanceof Error ? error.message : String(error) };
    }
  }

  async function semanticAction(
    window: WindowsOperatorWindow,
    target: OperatorSemanticTarget,
    toolName: 'click' | 'set_value' | 'perform_secondary_action',
    argsFor: (resolved: WindowsOperatorResolvedTarget) => Record<string, unknown>
  ): Promise<WindowsOperatorSemanticActionResult> {
    let current = await resolveFresh(window, target);
    let recoveredStale = false;
    try {
      await invokeValue(invoke, toolName, { window: current.observation.window, ...argsFor(current.resolved) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCode(message);
      if (!code || !SAFE_SEMANTIC_REACQUIRE.has(code)) throw error;
      // The upstream Windows API emits these codes before dispatch. Reobserve and
      // resolve semantically once; never retry an unknown/partial native outcome.
      recoveredStale = true;
      current = await resolveFresh(window, target);
      await invokeValue(invoke, toolName, { window: current.observation.window, ...argsFor(current.resolved) });
    }
    const verification = await afterAction(current.observation.window);
    return {
      before: current.observation,
      resolved: current.resolved,
      recoveredStale,
      dispatched: true,
      ...verification
    };
  }

  async function directAction(
    window: WindowsOperatorWindow,
    toolName: 'press_key' | 'type_text' | 'scroll' | 'drag',
    args: Record<string, unknown>
  ): Promise<WindowsOperatorDirectActionResult> {
    await invokeValue(invoke, toolName, { window, ...args });
    return { dispatched: true, ...(await afterAction(window)) };
  }

  return {
    observe,
    resolve(observation: WindowsOperatorObservation, target: OperatorSemanticTarget): WindowsOperatorResolvedTarget {
      return resolveFromObservation(observation, target);
    },
    resolveFresh,
    click(window: WindowsOperatorWindow, target: OperatorSemanticTarget, options: { button?: 'left' | 'right' | 'middle'; clickCount?: number } = {}) {
      return semanticAction(window, target, 'click', resolved => ({
        element_index: resolved.elementIndex,
        ...(options.button ? { mouse_button: options.button } : {}),
        ...(options.clickCount ? { click_count: options.clickCount } : {})
      }));
    },
    setValue(window: WindowsOperatorWindow, target: OperatorSemanticTarget, value: string) {
      return semanticAction(window, target, 'set_value', resolved => ({
        element_index: resolved.elementIndex,
        value
      }));
    },
    performSecondaryAction(window: WindowsOperatorWindow, target: OperatorSemanticTarget, action: string) {
      return semanticAction(window, target, 'perform_secondary_action', resolved => ({
        element_index: resolved.elementIndex,
        action
      }));
    },
    pressKey(window: WindowsOperatorWindow, key: string) {
      return directAction(window, 'press_key', { key });
    },
    typeText(window: WindowsOperatorWindow, text: string) {
      return directAction(window, 'type_text', { text });
    },
    scroll(window: WindowsOperatorWindow, input: { x: number; y: number; scrollX: number; scrollY: number; screenshotId?: string }) {
      return directAction(window, 'scroll', input);
    },
    drag(window: WindowsOperatorWindow, input: { fromX: number; fromY: number; toX: number; toY: number; screenshotId?: string }) {
      return directAction(window, 'drag', {
        from_x: input.fromX,
        from_y: input.fromY,
        to_x: input.toX,
        to_y: input.toY,
        ...(input.screenshotId ? { screenshotId: input.screenshotId } : {})
      });
    }
  };
}

export type WindowsOperatorDriver = ReturnType<typeof createWindowsOperatorDriver>;
