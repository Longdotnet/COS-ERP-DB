import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SurfaceRegistrar } from '../src/main/mcp/kernel.js';
import type { Capabilities } from '../src/shared/types.js';
import { getConfig } from '../src/main/config.js';

const state = vi.hoisted(() => ({
  caller: { sessionId: 'session-a' } as { sessionId?: string } | null,
  events: [] as any[],
  inputs: [] as any[],
  staged: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'current-screen.png',
    size: 321,
    mimeType: 'image/png'
  },
  png: Buffer.from('native-png')
}));

vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ id: 7, size: { width: 1920, height: 1080 }, scaleFactor: 1.25 }) },
  desktopCapturer: {
    getSources: vi.fn(async () => [{
      display_id: '7',
      thumbnail: { isEmpty: () => false, toPNG: () => state.png }
    }])
  }
}));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => state.caller ? { caller: state.caller } : null }));
vi.mock('../src/main/session/store.js', () => ({ readEvents: async () => state.events }));
vi.mock('../src/main/session/input.js', () => ({ listInputs: async () => state.inputs }));
vi.mock('../src/main/session/input-attachments.js', () => ({
  stageInputAttachment: vi.fn(async () => state.staged)
}));

import { registerBrowserFilesTool } from '../src/cos-erp-db/mcp/browser-files-tool.js';

function registrar() {
  const tools = new Map<string, { handler: (input: any) => Promise<any> }>();
  const reg = {
    exposedCaps: { screen: true } as Capabilities,
    register: (name: string, _definition: unknown, handler: (input: any) => Promise<any>) => tools.set(name, { handler }),
    guarded: async (_cap: string, _name: string, fn: () => Promise<unknown>) => fn()
  } as unknown as SurfaceRegistrar;
  registerBrowserFilesTool(reg);
  return tools.get('browser_files')!.handler;
}

beforeEach(() => {
  state.caller = { sessionId: 'session-a' };
  state.events = [];
  state.inputs = [];
});

describe('COS browser file references', () => {
  it('does not expose or dispatch browser_files while browser tools are disabled', async () => {
    const handler = registrar();
    const config = getConfig();
    const previous = config.mcp;
    const register = vi.fn();
    try {
      config.mcp = { ...previous, browserToolsEnabled: false };
      registerBrowserFilesTool({ exposedCaps: { screen: true }, register } as unknown as SurfaceRegistrar);
      expect(register).not.toHaveBeenCalled();
      const response = await handler({ action: 'capture_screen' });
      expect(response.isError).toBe(true);
      expect(response.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('TOOL_DISABLED') });
    } finally {
      config.mcp = previous;
    }
  });

  it('returns the standard nested-tool {value} envelope for a native-scale current-screen PNG', async () => {
    const result = await registrar()({ action: 'capture_screen' });
    expect(result.structuredContent).toEqual({
      value: expect.objectContaining({
        fileRef: 'attachment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        name: 'current-screen.png',
        mimeType: 'image/png',
        width: 2400,
        height: 1350
      })
    });
    expect((result.structuredContent as any).value).not.toHaveProperty('path');
  });
});
