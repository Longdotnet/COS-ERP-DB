import { describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../src/main/mcp/kernel.js';
import { createWindowsOperatorDriver, type WindowsOperatorToolInvoker } from '../src/cos-erp-db/operator/windows-driver.js';

const WINDOW = { app: 'LinkQ ERP', id: 42, title: 'Phiếu nhập' };

function ok(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { value } };
}

function failed(message: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function state(tree: string, truncated = false): ToolResult {
  return ok({
    window: WINDOW,
    focused: true,
    screenshots: [],
    accessibility: { tree, truncated }
  });
}

describe('COS Windows operator driver', () => {
  it('resolves the same generic semantic context against a real Windows tree shape', async () => {
    const invoke = vi.fn(async (name: string) => {
      if (name !== 'get_window_state') throw new Error('unexpected tool ' + name);
      return state([
        '0: window "LinkQ ERP"',
        '\t1: group "Phiếu nhập"',
        '\t\t2: button "Lưu"',
        '\t3: group "Phiếu xuất"',
        '\t\t4: button "Lưu"'
      ].join('\n'));
    }) as WindowsOperatorToolInvoker;
    const driver = createWindowsOperatorDriver(invoke);

    const observation = await driver.observe(WINDOW);
    const resolved = driver.resolve(observation, {
      role: 'button',
      name: 'Lưu',
      context: ['Phiếu nhập']
    });

    expect(resolved.elementIndex).toBe(2);
    expect(resolved.node.context.join(' ')).toContain('Phiếu nhập');
  });

  it('stops on semantic ambiguity instead of guessing an indexed native control', async () => {
    const invoke = vi.fn(async (name: string) => {
      if (name !== 'get_window_state') throw new Error('unexpected tool ' + name);
      return state([
        '0: window "LinkQ ERP"',
        '\t1: group "Phiếu nhập"',
        '\t\t2: button "Lưu"',
        '\t3: group "Phiếu xuất"',
        '\t\t4: button "Lưu"'
      ].join('\n'));
    }) as WindowsOperatorToolInvoker;
    const driver = createWindowsOperatorDriver(invoke);
    const observation = await driver.observe(WINDOW);

    expect(() => driver.resolve(observation, { role: 'button', name: 'Lưu' }))
      .toThrow(/WINDOWS_OPERATOR_TARGET_AMBIGUOUS/);
  });

  it('reobserves and semantically resolves once after proven pre-dispatch stale state', async () => {
    let observations = 0;
    let clicks = 0;
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_window_state') {
        observations += 1;
        if (observations === 1) {
          return state([
            '0: window "LinkQ ERP"',
            '\t1: group "Phiếu nhập"',
            '\t\t2: button "Lưu"'
          ].join('\n'));
        }
        return state([
          '0: window "LinkQ ERP"',
          '\t1: group "Phiếu nhập"',
          '\t\t2: text "Đã cập nhật"',
          '\t\t3: button "Lưu"'
        ].join('\n'));
      }
      if (name === 'click') {
        clicks += 1;
        if (clicks === 1) return failed('STALE_WINDOW_STATE: call get_window_state before using indexes or coordinates.');
        expect(args.element_index).toBe(3);
        return ok(null);
      }
      throw new Error('unexpected tool ' + name);
    }) as WindowsOperatorToolInvoker;
    const driver = createWindowsOperatorDriver(invoke);

    const result = await driver.click(WINDOW, {
      role: 'button',
      name: 'Lưu',
      context: ['Phiếu nhập']
    });

    expect(result.recoveredStale).toBe(true);
    expect(result.resolved.elementIndex).toBe(3);
    expect(result.after).not.toBeNull();
    expect(clicks).toBe(2);
    expect(observations).toBe(3);
  });

  it('never replays an unknown native action failure', async () => {
    let clicks = 0;
    const invoke = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        return state([
          '0: window "LinkQ ERP"',
          '\t1: group "Phiếu nhập"',
          '\t\t2: button "Lưu"'
        ].join('\n'));
      }
      if (name === 'click') {
        clicks += 1;
        return failed('FOCUS_FAILED: native input outcome is not safe to replay blindly.');
      }
      throw new Error('unexpected tool ' + name);
    }) as WindowsOperatorToolInvoker;
    const driver = createWindowsOperatorDriver(invoke);

    await expect(driver.click(WINDOW, {
      role: 'button',
      name: 'Lưu',
      context: ['Phiếu nhập']
    })).rejects.toThrow(/FOCUS_FAILED/);
    expect(clicks).toBe(1);
  });

  it('uses bounded query fallback only when a truncated tree misses a context-free target', async () => {
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name !== 'get_window_state') throw new Error('unexpected tool ' + name);
      if (args.query === 'Mã chứng từ') {
        return state('7: textbox "Mã chứng từ"', false);
      }
      return state([
        '0: window "LinkQ ERP"',
        '\t1: group "Phiếu nhập"'
      ].join('\n'), true);
    });
    const driver = createWindowsOperatorDriver(invoke as WindowsOperatorToolInvoker);

    const resolved = await driver.resolveFresh(WINDOW, {
      role: 'textbox',
      name: 'Mã chứng từ'
    });

    expect(resolved.resolved.elementIndex).toBe(7);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]?.[1]).toMatchObject({
      query: 'Mã chứng từ',
      role: 'textbox',
      max_elements: 100
    });
  });

  it('treats failed post-action reobservation as verification evidence, not permission to replay', async () => {
    let observations = 0;
    let sets = 0;
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_window_state') {
        observations += 1;
        if (observations > 1) return failed('WINDOW_NOT_FOUND: the dialog closed.');
        return state([
          '0: window "LinkQ ERP"',
          '\t1: group "Phiếu nhập"',
          '\t\t2: textbox "Mã chứng từ"'
        ].join('\n'));
      }
      if (name === 'set_value') {
        sets += 1;
        expect(args.element_index).toBe(2);
        return ok(null);
      }
      throw new Error('unexpected tool ' + name);
    }) as WindowsOperatorToolInvoker;
    const driver = createWindowsOperatorDriver(invoke);

    const result = await driver.setValue(WINDOW, {
      role: 'textbox',
      name: 'Mã chứng từ',
      context: ['Phiếu nhập']
    }, 'PN001');

    expect(result.dispatched).toBe(true);
    expect(result.after).toBeNull();
    expect(result.verificationError).toContain('WINDOW_NOT_FOUND');
    expect(sets).toBe(1);
  });
});
