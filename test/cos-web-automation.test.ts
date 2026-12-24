import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SurfaceRegistrar, ToolResult } from '../src/main/mcp/kernel.js';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import type { Capabilities } from '../src/shared/types.js';
import { capabilityTools } from '../src/shared/types.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests } from '../src/main/durable.js';
import { desktopToolNames } from '../src/main/mcp/surfaces.js';
import { getConfig } from '../src/main/config.js';
import { registerWebAutomationTool } from '../src/cos-erp-db/mcp/web-automation-tool.js';
import {
  cancelWebAutomation,
  completeWebAutomation,
  continueWebAutomation,
  diagnoseWebAutomation,
  findWebAutomation,
  getWebAutomation,
  queueWebAutomation,
  resetWebAutomationForTests,
  resumeWebAutomation,
  startWebAutomation,
  takeOverWebAutomation,
  waitWebAutomation,
  watchWebAutomation
} from '../src/cos-erp-db/web-automation/runtime.js';

const TAB = '11111111-1111-4111-8111-111111111111:12';
const PAGE = '22222222-2222-4222-8222-222222222222';
const TAB2 = '11111111-1111-4111-8111-111111111111:13';
const PAGE2 = '44444444-4444-4444-8444-444444444444';
const BROWSER = '11111111-1111-4111-8111-111111111111';
const OTHER_BROWSER = '55555555-5555-4555-8555-555555555555';

function ok(value: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { value } };
}

function failed(message: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function caps(over: Partial<Capabilities> = {}): Capabilities {
  return {
    browse: false, search: false, read: false, metadata: false, create: false, edit: false, move: false,
    deleteFile: false, command: false, screen: false, control: false, clipboardRead: false, clipboardWrite: false,
    ...over
  };
}

function browserFixture(options: { existing?: boolean } = {}) {
  let page = 'form';
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'browser_tabs') {
      if (args.action === 'release') return ok({ tabId: TAB, released: true });
      if (args.action === 'watch') return ok({ tabId: TAB, watching: true, windowId: 7 });
      if (args.action === 'list') return ok({
        browserId: '33333333-3333-4333-8333-333333333333',
        tabs: options.existing ? [{
          tabId: TAB, title: 'Login', url: 'https://example.test/login', active: true,
          access: { snapshot: 'inspect', input: 'attach-required' }
        }] : []
      });
      return ok({ tabId: TAB, pageId: PAGE, attached: true });
    }
    if (name === 'browser_snapshot') {
      const formText = [
        '[' + PAGE + ':0:e1] textbox "Email"',
        '[' + PAGE + ':0:e2] button "Submit"'
      ].join('\n');
      return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete',
        url: page === 'dashboard' ? 'https://example.test/dashboard' : 'https://example.test/login',
        title: page === 'dashboard' ? 'Dashboard' : 'Login',
        text: page === 'dashboard' ? 'Dashboard ready' : formText,
        truncated: false
      });
    }
    if (name === 'list_windows') return ok({
      windows: []
    });
    if (name === 'browser_action') {
      if (args.action === 'click' && String(args.ref).endsWith(':e2')) page = 'dashboard';
      return ok({ tabId: TAB, pageId: PAGE, accepted: true });
    }
    if (name === 'browser_navigate') return ok({ tabId: TAB, accepted: true });
    throw new Error('unexpected nested tool: ' + name);
  });
  return { invoke, calls };
}

beforeEach(() => {
  resetDurableForTests();
  resetWebAutomationForTests();
});

describe('COS local web automation runtime', () => {
  it('accepts a goal first, captures the live page and waits for ChatGPT to plan the next micro-steps', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Log in and open the dashboard',
      url: 'https://example.test/login'
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.stepCount).toBe(0);
    expect(run.observation).toMatchObject({ title: 'Login', url: 'https://example.test/login' });
    expect(run.obstacle).toContain('Initial live page captured');
    expect(run.events.map(item => item.type)).toEqual(expect.arrayContaining(['started', 'opened', 'observed', 'obstacle']));
    expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);
  });

  it('waits for a newly opened loading tab and attaches that exact tab instead of returning to the model', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'new') return ok({
          tabId: TAB,
          attached: false,
          attachmentError: 'BROWSER_CREATED_TAB_LOADING: attach this tab after it loads.'
        });
        if (args.action === 'wait') return ok({ tabId: TAB, pageId: PAGE, settled: true });
        if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB,
        pageId: PAGE,
        readyState: 'complete',
        url: 'https://example.test/login',
        title: 'Login',
        text: '[' + PAGE + ':0:e1] textbox "Email"',
        truncated: false
      });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Open the site without returning a transient loading attach failure',
      url: 'https://example.test/login'
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('Initial live page captured');
    expect(browser.calls.filter(call => call.name === 'browser_tabs' && call.args.action === 'new')).toHaveLength(1);
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'wait', tabId: TAB }) }),
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'attach', tabId: TAB }) })
    ]));
    expect(run.events.map(item => item.type)).toEqual(expect.arrayContaining(['opened', 'observed']));
  });

  it('reuses a matching local authenticated tab instead of opening another one', async () => {
    const browser = browserFixture({ existing: true });
    const run = await startWebAutomation('session-a', {
      goal: 'Use the existing signed-in session',
      url: 'https://example.test/login'
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(browser.calls.some(call => call.name === 'browser_tabs' && call.args.action === 'new')).toBe(false);
    expect(browser.calls.some(call => call.name === 'browser_tabs' && call.args.action === 'attach' && call.args.tabId === TAB)).toBe(true);
    expect(run.events.map(item => item.type)).toContain('reused');
  });

  it('uses a targeted DOM observation for a known semantic target instead of dumping the whole page first', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Fill the known field quickly',
      tabId: TAB,
      steps: [{ action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'person@example.test' } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    const snapshots = browser.calls.filter(call => call.name === 'browser_snapshot');
    expect(snapshots[0]?.args).toMatchObject({ tabId: TAB, filter: 'Email', format: 'text' });
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ action: 'fill', text: 'person@example.test' }) })
    ]));
  });

  it('falls back to scoped browser_find when the targeted snapshot misses a live control', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/form', title: 'Form',
        text: args.filter ? '' : '[' + PAGE + ':0:e2] button "Done"', truncated: false
      });
      if (name === 'browser_find') return ok({
        tabId: TAB, pageId: PAGE, found: true, timedOut: false,
        matches: [{ ref: PAGE + ':0:e7', role: 'textbox', name: 'Email', context: ['section Profile editor'] }]
      });
      if (name === 'browser_action') return ok({ tabId: TAB, pageId: PAGE, accepted: true, evidence: { pageChanged: false, url: 'https://example.test/form', title: 'Form' } });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Fill the live field even if the small snapshot misses it',
      tabId: TAB,
      steps: [{ action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'person@example.test' } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(browser.calls.filter(call => call.name === 'browser_find')).toHaveLength(1);
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ ref: PAGE + ':0:e7', action: 'fill' }) })
    ]));
  });

  it('batches multiple known form fields into one deterministic browser_fill_form dispatch', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/profile', title: 'Profile',
        text: [
          '[' + PAGE + ':0:e1] textbox "Email"',
          '[' + PAGE + ':0:e2] combobox "Plan"',
          '  option "Team" value="team"'
        ].join('\n'),
        truncated: false
      });
      if (name === 'browser_fill_form') return ok({
        tabId: TAB, pageId: PAGE, accepted: true, completedCount: 2,
        completed: [{ index: 0, action: 'fill' }, { index: 1, action: 'select' }],
        evidence: { pageChanged: false, url: 'https://example.test/profile', title: 'Profile' }
      });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Update a profile form in one deterministic batch',
      tabId: TAB,
      steps: [{ action: { type: 'fill_form', fields: [
        { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'person@example.test' },
        { type: 'select', target: { role: 'combobox', name: 'Plan' }, values: ['team'] }
      ] } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.metrics.actions).toBe(1);
    expect(browser.calls.filter(call => call.name === 'browser_fill_form')).toHaveLength(1);
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(0);
    expect(browser.calls.find(call => call.name === 'browser_fill_form')?.args).toMatchObject({
      fields: [
        { action: 'fill', ref: PAGE + ':0:e1', text: 'person@example.test' },
        { action: 'select', ref: PAGE + ':0:e2', values: ['team'] }
      ]
    });
  });

  it('uses upload action evidence to satisfy a filename postcondition without polling page text', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-upload-evidence-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      const fileRef = 'attachment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/upload', title: 'Upload',
          text: '[' + PAGE + ':0:e9] file "Filedata" (hidden)', truncated: false
        });
        if (name === 'browser_files') return ok({ fileRef, name: 'current-screen.png', size: 420000, mimeType: 'image/png' });
        if (name === 'browser_action') return ok({
          tabId: TAB, pageId: PAGE, accepted: true,
          evidence: {
            pageChanged: false, url: 'https://example.test/upload', title: 'Upload',
            upload: { browserAccepted: true, fileNames: ['current-screen.png'] }
          }
        });
        throw new Error('unexpected nested tool: ' + name);
      });
      const run = await startWebAutomation('session-a', {
        goal: 'Upload current screen',
        tabId: TAB,
        steps: [{ action: { type: 'upload', source: 'current_screen' }, after: { textIncludes: ['current-screen.png'] } }]
      }, browser.invoke);
      expect(run.state).toBe('NEEDS_USER');
      const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
      expect(resumed.state).toBe('COMPLETED');
      expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('captures current_screen locally and uploads its short-lived fileRef through the unique hidden file input', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-upload-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      const fileRef = 'attachment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
          throw new Error('unexpected browser_tabs action: ' + String(args.action));
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/upload', title: 'Upload',
          text: args.includeFileInputs ? '[' + PAGE + ':0:e9] file "Filedata" (hidden)' : 'Upload page', truncated: false
        });
        if (name === 'browser_files' && args.action === 'capture_screen') return ok({ fileRef, name: 'current-screen.png', size: 1234, mimeType: 'image/png' });
        if (name === 'browser_action') return ok({ tabId: TAB, pageId: PAGE, accepted: true });
        throw new Error('unexpected nested tool: ' + name);
      });
      const step = { action: { type: 'upload' as const, source: 'current_screen' as const } };
      const run = await startWebAutomation('session-a', { goal: 'Upload the current screen', tabId: TAB, steps: [step] }, browser.invoke);

      expect(run.state).toBe('NEEDS_USER');
      expect(run.riskPending?.risk).toBe('upload');
      expect(browser.calls.some(call => call.name === 'browser_files')).toBe(false);
      expect(browser.calls.find(call => call.name === 'browser_snapshot')?.args).toMatchObject({ includeFileInputs: true, format: 'text' });

      const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
      expect(resumed.state).toBe('COMPLETED');
      expect(browser.calls.filter(call => call.name === 'browser_files')).toHaveLength(1);
      expect(browser.calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ action: 'upload', fileRefs: [fileRef] }) })
      ]));
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('fails closed with browser choices when more than one local browser is connected', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs' && args.action === 'list') return ok({
        browsers: [
          { id: BROWSER, name: 'Chrome / Chromium', enabled: true },
          { id: OTHER_BROWSER, name: 'Edge', enabled: true }
        ],
        tabs: [],
        message: 'Choose browserId to list its tabs.'
      });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Use the correct signed-in browser',
      url: 'https://example.test/login'
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('WEB_AUTOMATION_BROWSER_REQUIRED');
    expect(run.obstacle).toContain('Chrome / Chromium');
    expect(run.obstacle).toContain('Edge');
    expect(browser.calls.some(call => call.name === 'browser_tabs' && call.args.action === 'new')).toBe(false);
  });

  it('pins URL reuse/opening to the selected browserId and projects it from the active tab', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'new') return ok({ tabId: TAB, pageId: PAGE, attached: true });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login', text: 'Login', truncated: false
      });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Open in selected Chrome incarnation',
      url: 'https://example.test/login',
      browserId: BROWSER
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.browserId).toBe(BROWSER);
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'list', browserId: BROWSER }) }),
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'new', browserId: BROWSER }) })
    ]));
  });

  it('rejects an explicit browserId that disagrees with the selected tab handle', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Never cross browser incarnations',
      tabId: TAB,
      browserId: OTHER_BROWSER
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('WEB_AUTOMATION_BROWSER_MISMATCH');
    expect(browser.calls.some(call => call.name === 'browser_tabs' && call.args.action === 'attach')).toBe(false);
  });

  it('remembers only hostname to browserId locally when explicitly requested and reuses it after restart', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-browser-pref-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
          if (args.action === 'new') return ok({ tabId: TAB, pageId: PAGE, attached: true });
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/private/path?q=secret', title: 'Private', text: 'Sensitive page text', truncated: false
        });
        throw new Error('unexpected nested tool: ' + name);
      });

      const first = await startWebAutomation('session-a', {
        goal: 'Use and remember this browser for the site',
        url: 'https://example.test/private/path?q=secret',
        browserId: BROWSER,
        rememberBrowser: true
      }, browser.invoke);
      expect(first.browserId).toBe(BROWSER);

      const preference = JSON.stringify(await readDurable<unknown>('cos-web-browser-preferences'));
      expect(preference).toContain('example.test');
      expect(preference).toContain(BROWSER);
      expect(preference).not.toContain('/private/path');
      expect(preference).not.toContain('Sensitive page text');
      expect(preference).not.toContain('secret');

      resetWebAutomationForTests(false);
      browser.calls.length = 0;
      const second = await startWebAutomation('session-a', {
        goal: 'Reuse remembered browser selection',
        url: 'https://example.test/another'
      }, browser.invoke);
      expect(second.browserId).toBe(BROWSER);
      expect(browser.calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'list', browserId: BROWSER }) }),
        expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'new', browserId: BROWSER }) })
      ]));
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('can bring the exact run tab to the foreground without changing the run state', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'watch') return ok({ tabId: TAB, watching: true, windowId: 7 });
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete',
        url: 'https://example.test/login', title: 'Login',
        text: '[' + PAGE + ':0:e1] textbox "Email"', truncated: false
      });
      if (name === 'list_windows') {
        return {
          content: [{ type: 'text', text: 'windows' }],
          structuredContent: { value: [{ app: 'Chrome.UserData.Profile2', id: 42, title: 'Login - Google Chrome', state: 'open' }] }
        };
      }
      if (name === 'activate_window') return ok({ accepted: true });
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', {
      goal: 'Let the user watch',
      url: 'https://example.test/login'
    }, browser.invoke);

    const watched = await watchWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(watched.state).toBe('NEEDS_MODEL');
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'watch', tabId: TAB }) }),
      expect.objectContaining({ name: 'list_windows' }),
      expect.objectContaining({
        name: 'activate_window',
        args: { window: { app: 'Chrome.UserData.Profile2', id: 42, title: 'Login - Google Chrome' } }
      })
    ]));
    expect(watched.events.map(item => item.type)).toContain('watch');
    expect(watched.events.at(-1)?.message).toContain('native browser window brought to foreground');
  });

  it('runs a guarded local batch, resolves fresh refs by role/name and releases the browser lease', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Submit the login form',
      url: 'https://example.test/login',
      steps: [
        {
          id: 'fill-email',
          before: { titleContains: 'Login' },
          action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'a@example.test' },
          after: { textIncludes: ['Submit'] }
        },
        {
          id: 'submit',
          action: { type: 'click', target: { role: 'button', name: 'Submit' } },
          after: { urlContains: '/dashboard', textIncludes: ['Dashboard'] }
        }
      ]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.stepIndex).toBe(2);
    expect(run.metrics.actions).toBe(2);
    expect(run.metrics.observations).toBe(3);
    expect(run.metrics.nestedCalls).toBe(8);
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(2);
    expect(browser.calls.filter(call => call.name === 'browser_snapshot')).toHaveLength(3);
    expect(browser.calls.at(-1)).toMatchObject({ name: 'browser_tabs', args: { action: 'release', tabId: TAB } });
  });

  it('reacquires once when page staleness is proven before dispatch and never creates an unknown-outcome fence', async () => {
    const browser = browserFixture();
    let pageId = PAGE;
    let actionAttempts = 0;
    let submitted = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        return ok({ tabId: TAB, pageId, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB,
        pageId,
        readyState: 'complete',
        url: submitted ? 'https://example.test/dashboard' : 'https://example.test/login',
        title: submitted ? 'Dashboard' : 'Login',
        text: submitted ? 'Dashboard ready' : '[' + pageId + ':0:e2] button "Continue"',
        truncated: false
      });
      if (name === 'browser_action') {
        actionAttempts += 1;
        if (actionAttempts === 1) {
          pageId = PAGE2;
          return failed('BROWSER_PAGE_STALE: navigation invalidated the observation. Snapshot again.');
        }
        submitted = true;
        return ok({ tabId: TAB, pageId, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Continue after a harmless page refresh',
      url: 'https://example.test/login',
      steps: [{
        id: 'continue',
        action: { type: 'click', target: { role: 'button', name: 'Continue' } },
        after: { urlContains: '/dashboard' }
      }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.metrics.actions).toBe(1);
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(2);
    expect(run.events.map(item => item.type)).toContain('recovered');
    expect(run.events.map(item => item.type)).not.toContain('outcome_unknown');
    expect(run.outcomeFence).toBeNull();
  });

  it('self-heals a replaced DOM ref from semantic identity before dispatch', async () => {
    const browser = browserFixture();
    let refVersion = 1;
    let attempts = 0;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/app', title: 'App',
        text: '[' + PAGE + ':0:e' + refVersion + '] button "Refresh data"', truncated: false
      });
      if (name === 'browser_action') {
        attempts += 1;
        if (attempts === 1) {
          refVersion = 2;
          return failed('BROWSER_REF_STALE: snapshot again; the element is gone or hidden.');
        }
        expect(args.ref).toBe(PAGE + ':0:e2');
        return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Refresh dynamic data',
      url: 'https://example.test/app',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Refresh data' } } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.metrics.actions).toBe(1);
    expect(attempts).toBe(2);
    expect(run.events.map(item => item.type)).toContain('recovered');
    expect(run.events.map(item => item.type)).not.toContain('outcome_unknown');
  });

  it('uses semantic ancestor context to disambiguate repeated controls without a second target snapshot', async () => {
    const browser = browserFixture();
    let clickedRef = '';
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/plans', title: 'Plans',
        text: [
          '[' + PAGE + ':0:e1] heading "Free plan"',
          '  [' + PAGE + ':0:e2] button "Continue"',
          '[' + PAGE + ':0:e3] heading "Pro plan"',
          '  [' + PAGE + ':0:e4] button "Continue"'
        ].join('\n'), truncated: false
      });
      if (name === 'browser_action') {
        clickedRef = String(args.ref ?? '');
        return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Choose the Pro plan',
      url: 'https://example.test/plans',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue', context: ['Pro plan'] } } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(clickedRef).toBe(PAGE + ':0:e4');
    expect(browser.calls.filter(call => call.name === 'browser_snapshot')).toHaveLength(2);
  });

  it('stops on semantic ambiguity with candidate evidence instead of taking another snapshot or guessing', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/plans', title: 'Plans',
        text: [
          '[' + PAGE + ':0:e1] heading "Free plan"',
          '  [' + PAGE + ':0:e2] button "Continue"',
          '[' + PAGE + ':0:e3] heading "Pro plan"',
          '  [' + PAGE + ':0:e4] button "Continue"'
        ].join('\n'), truncated: false
      });
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Do not guess which plan',
      url: 'https://example.test/plans',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue' } } }]
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('WEB_AUTOMATION_TARGET_AMBIGUOUS');
    expect(run.obstacle).toContain('Free plan');
    expect(run.obstacle).toContain('Pro plan');
    expect(browser.calls.filter(call => call.name === 'browser_snapshot')).toHaveLength(1);
    expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);
  });

  it('persists only hashed semantic resolution memory and reuses it after runtime restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cos-web-skill-'));
    try {
      initDurableStore(dir);
      resetWebAutomationForTests();
      const clicked: string[] = [];
      const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === 'browser_tabs') {
          if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
          return ok({ tabId: TAB, pageId: PAGE, attached: true });
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/plans', title: 'Plans',
          text: [
            '[' + PAGE + ':0:e1] heading "Free plan"',
            '  [' + PAGE + ':0:e2] button "Continue"',
            '[' + PAGE + ':0:e3] heading "Pro plan"',
            '  [' + PAGE + ':0:e4] button "Continue"'
          ].join('\n'), truncated: false
        });
        if (name === 'browser_action') {
          clicked.push(String(args.ref ?? ''));
          return ok({ tabId: TAB, pageId: PAGE, accepted: true });
        }
        throw new Error('unexpected nested tool: ' + name);
      });

      const learned = await startWebAutomation('session-a', {
        goal: 'Choose the Pro plan',
        url: 'https://example.test/plans',
        steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue', context: ['Pro plan'] } } }]
      }, invoke);
      expect(learned.state).toBe('COMPLETED');
      expect(learned.events.map(item => item.type)).toContain('skill_learned');
      expect(clicked).toEqual([PAGE + ':0:e4']);
      await flushDurable();

      const persisted = await readFile(path.join(dir, 'state', 'cos-web-semantic-skills.json'), 'utf8');
      expect(persisted).not.toContain('Pro plan');
      expect(persisted).not.toContain('Continue');
      expect(persisted).not.toContain('Free plan');

      resetWebAutomationForTests();
      const replayed = await startWebAutomation('session-b', {
        goal: 'Choose the same previously verified option',
        url: 'https://example.test/plans',
        steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue' } } }]
      }, invoke);

      expect(replayed.state).toBe('COMPLETED');
      expect(clicked).toEqual([PAGE + ':0:e4', PAGE + ':0:e4']);
      expect(replayed.events.map(item => item.type)).toContain('skill_replay');
      await flushDurable();
    } finally {
      resetWebAutomationForTests();
      resetDurableForTests();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not auto-disambiguate from one weak unique-target success', async () => {
    let mode: 'single' | 'double' = 'single';
    let actions = 0;
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'new') return ok({ tabId: TAB, pageId: PAGE, attached: true, created: true });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/plans', title: 'Plans',
        text: mode === 'single'
          ? ['[' + PAGE + ':0:e1] heading "Pro plan"', '  [' + PAGE + ':0:e2] button "Continue"'].join('\n')
          : [
              '[' + PAGE + ':0:e1] heading "Free plan"',
              '  [' + PAGE + ':0:e2] button "Continue"',
              '[' + PAGE + ':0:e3] heading "Pro plan"',
              '  [' + PAGE + ':0:e4] button "Continue"'
            ].join('\n'),
        truncated: false
      });
      if (name === 'browser_action') {
        actions += 1;
        return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const first = await startWebAutomation('session-a', {
      goal: 'Continue when there is only one option', url: 'https://example.test/plans',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue' } } }]
    }, invoke);
    expect(first.state).toBe('COMPLETED');
    expect(actions).toBe(1);

    mode = 'double';
    const second = await startWebAutomation('session-b', {
      goal: 'Do not guess after the page gains another option', url: 'https://example.test/plans',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Continue' } } }]
    }, invoke);

    expect(second.state).toBe('NEEDS_MODEL');
    expect(second.obstacle).toContain('WEB_AUTOMATION_TARGET_AMBIGUOUS');
    expect(actions).toBe(1);
  });

  it('keeps a local action burst moving across navigation without returning to the model', async () => {
    const browser = browserFixture();
    let phase: 'form' | 'navigating' | 'confirm' | 'done' = 'form';
    let waited = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: BROWSER, tabs: [] });
        if (args.action === 'wait') {
          waited = true;
          if (phase === 'navigating') phase = 'confirm';
          return ok({ tabId: TAB, pageId: PAGE2, settled: true });
        }
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: phase === 'form' ? PAGE : PAGE2, attached: true });
      }
      if (name === 'browser_snapshot') {
        if (phase === 'navigating') return failed('BROWSER_NAVIGATING: wait for the destination and snapshot again.');
        return phase === 'form'
          ? ok({ tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/start', title: 'Start', text: '[' + PAGE + ':0:e1] button "Continue"', truncated: false })
          : ok({ tabId: TAB, pageId: PAGE2, readyState: 'complete', url: phase === 'done' ? 'https://example.test/done' : 'https://example.test/confirm', title: phase === 'done' ? 'Done' : 'Confirm', text: phase === 'done' ? 'Done' : '[' + PAGE2 + ':0:e1] button "Finish"', truncated: false });
      }
      if (name === 'browser_action') {
        if (String(args.ref).endsWith(':e1') && phase === 'form') phase = 'navigating';
        else if (String(args.ref).endsWith(':e1') && phase === 'confirm') phase = 'done';
        return ok({ tabId: TAB, pageId: phase === 'navigating' ? PAGE : PAGE2, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Continue through a two-page flow',
      url: 'https://example.test/start',
      steps: [
        { action: { type: 'click', target: { role: 'button', name: 'Continue' } } },
        { action: { type: 'click', target: { role: 'button', name: 'Finish' } }, after: { urlContains: '/done' } }
      ]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.metrics.actions).toBe(2);
    expect(waited).toBe(true);
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'wait', tabId: TAB }) })
    ]));
  });

  it('stops before input when a precondition does not match', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Do not guess',
      url: 'https://example.test/login',
      steps: [{
        before: { textIncludes: ['Definitely absent'] },
        action: { type: 'click', target: { role: 'button', name: 'Submit' } }
      }]
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('precondition failed');
    expect(run.metrics.actions).toBe(0);
    expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);
  });

  it('does not replay a dispatched action when its result is lost and the postcondition proves success', async () => {
    const browser = browserFixture();
    let first = true;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete',
        url: first ? 'https://example.test/login' : 'https://example.test/dashboard',
        title: first ? 'Login' : 'Dashboard',
        text: first ? '[' + PAGE + ':0:e2] button "Submit"' : 'Dashboard ready', truncated: false
      });
      if (name === 'browser_action') {
        first = false;
        return failed('BROWSER_RESULT_UNCONFIRMED: the operation was dispatched but its result was not received. Inspect the tab before repeating any action.');
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Submit once', url: 'https://example.test/login',
      steps: [{ id: 'submit', action: { type: 'click', target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.metrics.actions).toBe(1);
    expect(run.outcomeFence).toBeNull();
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
    expect(run.events.map(item => item.type)).toEqual(expect.arrayContaining(['outcome_unknown', 'outcome_verified']));
  });

  it('keeps an observe-only fence after unknown dispatch and ignores continuation actions until proof exists', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
        text: '[' + PAGE + ':0:e2] button "Submit"', truncated: false
      });
      if (name === 'browser_action') return failed('BROWSER_RESULT_UNCONFIRMED: bridge stopped after dispatch. Inspect before repeating the operation.');
      throw new Error('unexpected nested tool: ' + name);
    });
    const step = { id: 'submit', action: { type: 'click' as const, target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } };
    const run = await startWebAutomation('session-a', { goal: 'Submit once', url: 'https://example.test/login', steps: [step] }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.outcomeFence).toMatchObject({ stepId: 'submit', action: 'click' });
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);

    const continued = await continueWebAutomation(run.runId, 'session-a', [step], browser.invoke);
    expect(continued.state).toBe('NEEDS_MODEL');
    expect(continued.obstacle).toContain('Submitted continuation steps were not executed');
    expect(continued.outcomeFence).toMatchObject({ stepId: 'submit', action: 'click' });
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
  });

  it('does not create an outcome fence when the broker proves the action was not dispatched', async () => {
    const browser = browserFixture();
    let attempts = 0;
    let submitted = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete',
        url: submitted ? 'https://example.test/dashboard' : 'https://example.test/login',
        title: submitted ? 'Dashboard' : 'Login',
        text: submitted ? 'Dashboard ready' : '[' + PAGE + ':0:e2] button "Submit"', truncated: false
      });
      if (name === 'browser_action') {
        attempts += 1;
        if (attempts === 1) return failed('BROWSER_NOT_DISPATCHED: the extension did not claim this request before its deadline.');
        submitted = true;
        return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });
    const step = { action: { type: 'click' as const, target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } };
    const run = await startWebAutomation('session-a', { goal: 'Retry only when safe', url: 'https://example.test/login', steps: [step] }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.outcomeFence).toBeNull();
    expect(run.metrics.actions).toBe(0);

    const retried = await continueWebAutomation(run.runId, 'session-a', [step], browser.invoke);
    expect(retried.state).toBe('COMPLETED');
    expect(retried.metrics.actions).toBe(1);
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(2);
  });

  it('uses the browser tab event wait when verification crosses a navigation', async () => {
    const browser = browserFixture();
    let submitted = false;
    let waited = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        if (args.action === 'wait') { waited = true; return ok({ tabId: TAB, pageId: PAGE, settled: true }); }
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') {
        if (submitted && !waited) return failed('BROWSER_NAVIGATING: wait for the destination and snapshot again.');
        return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete',
          url: submitted ? 'https://example.test/dashboard' : 'https://example.test/login',
          title: submitted ? 'Dashboard' : 'Login',
          text: submitted ? 'Dashboard ready' : '[' + PAGE + ':0:e2] button "Submit"', truncated: false
        });
      }
      if (name === 'browser_action') { submitted = true; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Submit and wait for navigation', url: 'https://example.test/login',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } }]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: expect.objectContaining({ action: 'wait', tabId: TAB }) })
    ]));
  });

  it('routes rich hover, drag, dialog and history actions through existing browser primitives', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Exercise supported rich browser primitives',
      url: 'https://example.test/login',
      steps: [
        { action: { type: 'hover', target: { role: 'textbox', name: 'Email' } } },
        { action: { type: 'drag', target: { role: 'textbox', name: 'Email' }, toTarget: { role: 'button', name: 'Submit' } } },
        { action: { type: 'dialog', accept: false } },
        { action: { type: 'back' } },
        { action: { type: 'forward' } },
        { action: { type: 'reload' } }
      ]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ action: 'hover', ref: PAGE + ':0:e1' }) }),
      expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ action: 'drag', ref: PAGE + ':0:e1', toRef: PAGE + ':0:e2' }) }),
      expect.objectContaining({ name: 'browser_action', args: expect.objectContaining({ action: 'dialog', accept: false }) }),
      expect.objectContaining({ name: 'browser_navigate', args: expect.objectContaining({ action: 'back' }) }),
      expect.objectContaining({ name: 'browser_navigate', args: expect.objectContaining({ action: 'forward' }) }),
      expect.objectContaining({ name: 'browser_navigate', args: expect.objectContaining({ action: 'reload' }) })
    ]));
  });

  it('adopts, switches and closes a popup tab with one authoritative alias registry', async () => {
    const browser = browserFixture();
    let popupOpen = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') {
          if (args.tabId === TAB2) return ok({ tabId: TAB2, pageId: PAGE2, attached: true, url: 'https://accounts.example.test/oauth', title: 'Sign in' });
          return ok({ tabId: TAB, pageId: PAGE, attached: true, url: 'https://example.test/login', title: 'Login' });
        }
        if (args.action === 'list') return ok({
          browserId: '33333333-3333-4333-8333-333333333333',
          tabs: [
            { tabId: TAB, title: 'Login', url: 'https://example.test/login', access: { input: 'available' } },
            ...(popupOpen ? [{ tabId: TAB2, title: 'Sign in', url: 'https://accounts.example.test/oauth', access: { input: 'attach-required' } }] : [])
          ]
        });
        if (args.action === 'close' && args.tabId === TAB2) { popupOpen = false; return ok({ tabId: TAB2, closed: true }); }
        if (args.action === 'release') return ok({ tabId: args.tabId as string, released: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') {
        if (args.tabId === TAB2) return ok({
          tabId: TAB2, pageId: PAGE2, readyState: 'complete', url: 'https://accounts.example.test/oauth', title: 'Sign in',
          text: '[' + PAGE2 + ':0:e1] button "Continue"', truncated: false
        });
        return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
          text: '[' + PAGE + ':0:e1] button "Open auth"', truncated: false
        });
      }
      if (name === 'browser_action') {
        if (args.action === 'click' && args.tabId === TAB) popupOpen = true;
        return ok({ tabId: args.tabId as string, pageId: args.pageId as string, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Authenticate in a popup and return to the main page',
      tabId: TAB,
      steps: [
        { action: { type: 'click', target: { role: 'button', name: 'Open auth' } } },
        { action: { type: 'adopt_tab', alias: 'auth', urlContains: 'accounts.example.test' }, after: { titleContains: 'Sign in' } },
        { action: { type: 'switch_tab', alias: 'main' }, after: { titleContains: 'Login' } },
        { action: { type: 'switch_tab', alias: 'auth' }, after: { titleContains: 'Sign in' } },
        { action: { type: 'close_tab', alias: 'auth' }, after: { titleContains: 'Login' } }
      ]
    }, browser.invoke);

    expect(run.state).toBe('COMPLETED');
    expect(run.activeTabAlias).toBe('main');
    expect(run.tabs).toEqual([expect.objectContaining({ alias: 'main', tabId: TAB, active: true })]);
    expect(run.events.map(item => item.type)).toEqual(expect.arrayContaining(['tab_adopted', 'tab_switched', 'tab_closed']));
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: { action: 'attach', tabId: TAB2 } }),
      expect.objectContaining({ name: 'browser_tabs', args: { action: 'close', tabId: TAB2 } })
    ]));
  });

  it('detects an unexpected new-tab interruption once per burst and adopts that exact tab deliberately', async () => {
    const browser = browserFixture();
    let mainCreated = false;
    let popupOpen = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'new') {
          mainCreated = true;
          return ok({ tabId: TAB, pageId: PAGE, attached: true, created: true });
        }
        if (args.action === 'list') return ok({
          browserId: BROWSER,
          tabs: [
            ...(mainCreated ? [{ tabId: TAB, title: 'Start', url: 'https://example.test/start', access: { input: 'available' } }] : []),
            ...(popupOpen ? [{ tabId: TAB2, title: 'OAuth', url: 'https://accounts.example.test/oauth', access: { input: 'attach-required' } }] : [])
          ]
        });
        if (args.action === 'attach') {
          if (args.tabId === TAB2) return ok({ tabId: TAB2, pageId: PAGE2, attached: true });
          return ok({ tabId: TAB, pageId: PAGE, attached: true });
        }
        if (args.action === 'release') return ok({ tabId: args.tabId as string, released: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') {
        if (args.tabId === TAB2) return ok({
          tabId: TAB2, pageId: PAGE2, readyState: 'complete', url: 'https://accounts.example.test/oauth', title: 'OAuth',
          text: '[' + PAGE2 + ':0:e1] heading "OAuth ready"', truncated: false
        });
        return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/start', title: 'Start',
          text: '[' + PAGE + ':0:e1] button "Connect provider"', truncated: false
        });
      }
      if (name === 'browser_action') {
        popupOpen = true;
        return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      }
      throw new Error('unexpected nested tool: ' + name);
    });

    const interrupted = await startWebAutomation('session-a', {
      goal: 'Connect an external provider',
      url: 'https://example.test/start',
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Connect provider' } } }]
    }, browser.invoke);

    expect(interrupted.state).toBe('NEEDS_MODEL');
    expect(interrupted.interruption).toMatchObject({ type: 'new_tab', tabId: TAB2, title: 'OAuth' });
    expect(interrupted.events.map(item => item.type)).toContain('interruption');
    expect(interrupted.metrics.actions).toBe(1);

    const adopted = await continueWebAutomation(interrupted.runId, 'session-a', [
      { action: { type: 'adopt_tab', alias: 'oauth', titleContains: 'OAuth' }, after: { titleContains: 'OAuth' } }
    ], browser.invoke);

    expect(adopted.state).toBe('COMPLETED');
    expect(adopted.interruption).toBeNull();
    expect(adopted.events.map(item => item.type)).toContain('tab_adopted');
    expect(browser.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'browser_tabs', args: { action: 'attach', tabId: TAB2 } })
    ]));
  });

  it('refuses to guess when more than one unmanaged popup matches an adoption step', async () => {
    const browser = browserFixture();
    const tab3 = '11111111-1111-4111-8111-111111111111:14';
    let popupsOpen = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return ok({ tabId: args.tabId as string, pageId: args.tabId === TAB ? PAGE : PAGE2, attached: true });
        if (args.action === 'list') return ok({
          tabs: [
            { tabId: TAB, title: 'Main', url: 'https://example.test', access: { input: 'available' } },
            ...(popupsOpen ? [
              { tabId: TAB2, title: 'OAuth A', url: 'https://accounts.example.test/a', access: { input: 'attach-required' } },
              { tabId: tab3, title: 'OAuth B', url: 'https://accounts.example.test/b', access: { input: 'attach-required' } }
            ] : [])
          ]
        });
        return ok({ tabId: args.tabId as string, released: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test', title: 'Main',
        text: '[' + PAGE + ':0:e1] button "Open auth"', truncated: false
      });
      if (name === 'browser_action') { popupsOpen = true; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
      throw new Error('unexpected nested tool: ' + name);
    });

    const run = await startWebAutomation('session-a', {
      goal: 'Do not guess which auth popup to use', tabId: TAB,
      steps: [
        { action: { type: 'click', target: { role: 'button', name: 'Open auth' } } },
        { action: { type: 'adopt_tab', alias: 'auth', urlContains: 'accounts.example.test' } }
      ]
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.obstacle).toContain('WEB_AUTOMATION_TAB_AMBIGUOUS');
    expect(run.tabs).toHaveLength(1);
    expect(browser.calls.filter(call => call.name === 'browser_tabs' && call.args.action === 'attach')).toHaveLength(1);
  });

  it('requires typed structured output and returns fresh page evidence before completion', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Submit and report the final account state',
      url: 'https://example.test/login',
      outputSpec: { fields: [
        { key: 'account', type: 'string', required: true },
        { key: 'signedIn', type: 'boolean', required: true },
        { key: 'roles', type: 'string[]' }
      ] },
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } }]
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_MODEL');
    expect(run.result).toBeNull();
    expect(run.obstacle).toContain('action=complete');
    await expect(completeWebAutomation(run.runId, 'session-a', { account: 42, signedIn: true }, browser.invoke))
      .rejects.toThrow('WEB_AUTOMATION_OUTPUT_INVALID');

    const completed = await completeWebAutomation(run.runId, 'session-a', {
      account: 'demo@example.test', signedIn: true, roles: ['admin']
    }, browser.invoke);
    expect(completed.state).toBe('COMPLETED');
    expect(completed.result).toMatchObject({
      data: { account: 'demo@example.test', signedIn: true, roles: ['admin'] },
      evidence: { finalUrl: 'https://example.test/dashboard', title: 'Dashboard', tabId: TAB, pageId: PAGE }
    });
    expect(browser.calls.at(-1)).toMatchObject({ name: 'browser_tabs', args: { action: 'release', tabId: TAB } });
  });

  it('summarizes console and network diagnostics without exposing headers or response bodies', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/app', title: 'App', text: 'App', truncated: false
      });
      if (name === 'browser_console') return ok({
        entries: [
          { seq: 1, level: 'error', message: 'Unhandled failure', url: 'https://example.test/app' },
          { seq: 2, level: 'warning', message: 'Deprecated API' },
          { seq: 3, level: 'info', message: 'ready' }
        ], dropped: 2, truncated: false
      });
      if (name === 'browser_network') return ok({
        entries: [
          { seq: 4, url: 'https://api.example.test/orders', method: 'POST', status: 500, durationMs: 900, type: 'Fetch', requestHeaders: { Authorization: 'Bearer secret-token' }, postData: 'secret-post' },
          { seq: 5, url: 'https://api.example.test/profile', method: 'GET', status: 200, durationMs: 1200, type: 'Fetch', body: { text: 'private-body' } },
          { seq: 6, url: 'https://api.example.test/socket', method: 'GET', failed: 'net::ERR_FAILED', durationMs: 50, type: 'WebSocket' }
        ], dropped: 1, truncated: true
      });
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', { goal: 'Diagnose this page', tabId: TAB }, browser.invoke);
    const diagnostics = await diagnoseWebAutomation(run.runId, 'session-a', { consoleLimit: 10, networkLimit: 20 }, browser.invoke);

    expect(diagnostics).toMatchObject({
      tabAlias: 'main', tabId: TAB,
      console: { total: 3, levels: { error: 1, warning: 1, info: 1, debug: 0, other: 0 }, dropped: 2 },
      network: { total: 3, failedCount: 2, dropped: 1, truncated: true }
    });
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).toContain('Unhandled failure');
    expect(serialized).toContain('/orders');
    expect(serialized).toContain('/profile');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('secret-post');
    expect(serialized).not.toContain('private-body');
    expect(serialized).not.toContain('requestHeaders');
    expect(serialized).not.toContain('body');
  });

  it('searches bounded read-only context across managed tabs without changing the active alias', async () => {
    const browser = browserFixture();
    let popupOpen = false;
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return args.tabId === TAB2
          ? ok({ tabId: TAB2, pageId: PAGE2, attached: true })
          : ok({ tabId: TAB, pageId: PAGE, attached: true });
        if (args.action === 'list') return ok({ tabs: [
          { tabId: TAB, title: 'Orders', url: 'https://example.test/orders', access: { input: 'available' } },
          ...(popupOpen ? [{ tabId: TAB2, title: 'Order detail', url: 'https://example.test/order/123', access: { input: 'attach-required' } }] : [])
        ] });
        if (args.action === 'release') return ok({ tabId: args.tabId as string, released: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') {
        if (args.mode === 'inspect') return args.tabId === TAB2
          ? ok({ tabId: TAB2, documentId: 'doc-detail', text: 'Order 123 total 99', truncated: false })
          : ok({ tabId: TAB, documentId: 'doc-main', text: 'Orders list contains Order 123', truncated: false });
        if (args.tabId === TAB2) return ok({
          tabId: TAB2, pageId: PAGE2, readyState: 'complete', url: 'https://example.test/order/123', title: 'Order detail', text: 'Order 123', truncated: false
        });
        return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/orders', title: 'Orders',
          text: '[' + PAGE + ':0:e1] button "Open detail"', truncated: false
        });
      }
      if (name === 'browser_action') { popupOpen = true; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', {
      goal: 'Search context across main and detail tabs', tabId: TAB,
      steps: [
        { action: { type: 'click', target: { role: 'button', name: 'Open detail' } } },
        { action: { type: 'adopt_tab', alias: 'detail', urlContains: '/order/123' } },
        { action: { type: 'checkpoint', reason: 'Keep both tabs open for inspection.' } }
      ]
    }, browser.invoke);
    expect(run.activeTabAlias).toBe('detail');

    const found = await findWebAutomation(run.runId, 'session-a', { query: 'Order 123', scope: 'all', maxChars: 4000 }, browser.invoke);
    expect(found).toMatchObject({ query: 'Order 123', scope: 'all' });
    expect(found.matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ tabAlias: 'main', tabId: TAB, text: expect.stringContaining('Order 123') }),
      expect.objectContaining({ tabAlias: 'detail', tabId: TAB2, text: expect.stringContaining('Order 123') })
    ]));
    expect((await getWebAutomation(run.runId, 'session-a')).activeTabAlias).toBe('detail');
    const inspectCalls = browser.calls.filter(call => call.name === 'browser_snapshot' && call.args.mode === 'inspect');
    expect(inspectCalls).toHaveLength(2);
    expect(inspectCalls.every(call => call.args.filter === 'Order 123' && call.args.maxChars === 2000)).toBe(true);
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
  });

  it('runs a guarded continuation in the background and exposes progress through wait/status', async () => {
    const browser = browserFixture();
    let releaseAction!: () => void;
    const actionGate = new Promise<void>(resolve => { releaseAction = resolve; });
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
        text: '[' + PAGE + ':0:e1] textbox "Email"', truncated: false
      });
      if (name === 'browser_action') { await actionGate; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', { goal: 'Fill in background', url: 'https://example.test/login' }, browser.invoke);
    const queued = await queueWebAutomation(run.runId, 'session-a', [{
      action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'demo@example.test' }
    }], browser.invoke);
    expect(queued.state).toBe('RUNNING');

    await new Promise(resolve => setTimeout(resolve, 0));
    expect((await getWebAutomation(run.runId, 'session-a')).state).toBe('RUNNING');
    releaseAction();
    let settled = await waitWebAutomation(run.runId, 'session-a', 2000);
    if (settled.state === 'RUNNING') settled = await waitWebAutomation(run.runId, 'session-a', 2000);
    expect(settled.state).toBe('COMPLETED');
    expect(settled.metrics.actions).toBe(1);
  });

  it('cancels background work only after the current browser operation settles', async () => {
    const browser = browserFixture();
    let releaseAction!: () => void;
    const actionGate = new Promise<void>(resolve => { releaseAction = resolve; });
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        return ok({ tabId: TAB, pageId: PAGE, attached: true });
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
        text: '[' + PAGE + ':0:e1] textbox "Email"', truncated: false
      });
      if (name === 'browser_action') { await actionGate; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', { goal: 'Cancelable background fill', url: 'https://example.test/login' }, browser.invoke);
    await queueWebAutomation(run.runId, 'session-a', [{
      action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: 'demo@example.test' }
    }], browser.invoke);
    await new Promise(resolve => setTimeout(resolve, 0));
    const requested = await cancelWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(requested.state).toBe('PAUSED');
    expect(requested.events.map(item => item.type)).toContain('cancel_requested');
    releaseAction();
    let settled = await waitWebAutomation(run.runId, 'session-a', 2000);
    if (settled.state !== 'CANCELLED') settled = await waitWebAutomation(run.runId, 'session-a', 2000);
    expect(settled.state).toBe('CANCELLED');
    expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
  });

  it('stops at an explicit human checkpoint and resumes from a fresh observation', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Supervised submit',
      url: 'https://example.test/login',
      steps: [
        { action: { type: 'checkpoint', reason: 'Confirm before submitting.' } },
        {
          action: { type: 'click', target: { role: 'button', name: 'Submit' } },
          after: { urlContains: '/dashboard' }
        }
      ]
    }, browser.invoke);

    expect(run.state).toBe('NEEDS_USER');
    expect(run.stepIndex).toBe(1);
    expect(run.obstacle).toBe('Confirm before submitting.');

    const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(resumed.state).toBe('COMPLETED');
    expect(resumed.stepIndex).toBe(2);
    expect(resumed.metrics.actions).toBe(1);
  });

  it('releases browser custody for takeover and reattaches before resume', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Pause for user review',
      url: 'https://example.test/login',
      steps: [{ action: { type: 'checkpoint', reason: 'Review this page.' } }]
    }, browser.invoke);

    const takeover = await takeOverWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(takeover.state).toBe('TAKEOVER');
    expect(browser.calls.at(-1)).toMatchObject({ name: 'browser_tabs', args: { action: 'release', tabId: TAB } });

    const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(resumed.state).toBe('NEEDS_MODEL');
    const attachIndex = browser.calls.findLastIndex(call => call.name === 'browser_tabs' && call.args.action === 'attach');
    const snapshotIndex = browser.calls.findLastIndex(call => call.name === 'browser_snapshot');
    expect(attachIndex).toBeGreaterThanOrEqual(0);
    expect(snapshotIndex).toBeGreaterThan(attachIndex);
    expect(resumed.events.map(item => item.type)).toEqual(expect.arrayContaining(['takeover', 'resumed']));
  });

  it('keeps a resumable run owned by its exact local session', async () => {
    const browser = browserFixture();
    const run = await startWebAutomation('session-a', {
      goal: 'Pause',
      url: 'https://example.test/login',
      steps: [{ action: { type: 'checkpoint', reason: 'Review' } }]
    }, browser.invoke);

    await expect(getWebAutomation(run.runId, 'session-b')).rejects.toThrow('WEB_AUTOMATION_RUN_OWNER_MISMATCH');
    expect((await getWebAutomation(run.runId, 'session-a')).state).toBe('NEEDS_USER');
  });

  it('persists only minimal run metadata and requires a fresh resume after restart', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-automation-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      const secret = 'never-persist-this-password';
      const run = await startWebAutomation('session-a', {
        goal: 'Resume this supervised login after restart',
        url: 'https://example.test/login',
        steps: [
          { action: { type: 'checkpoint', reason: 'Review before entering credentials.' } },
          { action: { type: 'fill', target: { role: 'textbox', name: 'Password' }, text: secret } }
        ]
      }, browser.invoke);
      expect(run.state).toBe('NEEDS_USER');
      await flushDurable();

      const disk = await readDurable<unknown>('cos-web-automation');
      const serialized = JSON.stringify(disk);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('Email');
      expect(serialized).not.toContain('Review before entering credentials');
      expect(serialized).toContain(run.runId);
      expect(serialized).toContain(TAB);

      resetWebAutomationForTests(false);
      const recovered = await getWebAutomation(run.runId, 'session-a');
      expect(recovered.state).toBe('NEEDS_USER');
      expect(recovered.observation).toBeNull();
      expect(recovered.events.map(item => item.type)).toContain('recovered');

      const before = browser.calls.filter(call => call.name === 'browser_action').length;
      const refused = await continueWebAutomation(run.runId, 'session-a', [{
        action: { type: 'click', target: { role: 'button', name: 'Submit' } }
      }], browser.invoke);
      expect(refused.state).toBe('NEEDS_MODEL');
      expect(refused.obstacle).toContain('requires action=resume');
      expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(before);

      const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
      expect(resumed.state).toBe('NEEDS_MODEL');
      expect(resumed.observation).toMatchObject({ title: 'Login' });
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('persists multi-tab aliases and reattaches every managed tab before recovery resumes', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-multitab-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      let popupOpen = false;
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'attach') return args.tabId === TAB2
            ? ok({ tabId: TAB2, pageId: PAGE2, attached: true })
            : ok({ tabId: TAB, pageId: PAGE, attached: true });
          if (args.action === 'list') return ok({ tabs: [
            { tabId: TAB, title: 'Main', url: 'https://example.test', access: { input: 'available' } },
            ...(popupOpen ? [{ tabId: TAB2, title: 'Sign in', url: 'https://accounts.example.test/oauth', access: { input: 'attach-required' } }] : [])
          ] });
          if (args.action === 'release') return ok({ tabId: args.tabId as string, released: true });
          throw new Error('unexpected browser_tabs action: ' + String(args.action));
        }
        if (name === 'browser_snapshot') return args.tabId === TAB2
          ? ok({ tabId: TAB2, pageId: PAGE2, readyState: 'complete', url: 'https://accounts.example.test/oauth', title: 'Sign in', text: 'OAuth', truncated: false })
          : ok({ tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test', title: 'Main', text: '[' + PAGE + ':0:e1] button "Open auth"', truncated: false });
        if (name === 'browser_action') { popupOpen = true; return ok({ tabId: TAB, pageId: PAGE, accepted: true }); }
        throw new Error('unexpected nested tool: ' + name);
      });

      const run = await startWebAutomation('session-a', {
        goal: 'Recover a supervised two-tab OAuth flow', tabId: TAB,
        steps: [
          { action: { type: 'click', target: { role: 'button', name: 'Open auth' } } },
          { action: { type: 'adopt_tab', alias: 'auth', urlContains: 'accounts.example.test' } },
          { action: { type: 'checkpoint', reason: 'User reviews OAuth page.' } }
        ]
      }, browser.invoke);
      expect(run.state).toBe('NEEDS_USER');
      expect(run.activeTabAlias).toBe('auth');
      expect(run.tabs).toHaveLength(2);
      await flushDurable();

      const disk = JSON.stringify(await readDurable<unknown>('cos-web-automation'));
      expect(disk).toContain('"alias":"main"');
      expect(disk).toContain('"alias":"auth"');
      expect(disk).toContain(TAB);
      expect(disk).toContain(TAB2);
      expect(disk).not.toContain('accounts.example.test');
      expect(disk).not.toContain('Sign in');

      resetWebAutomationForTests(false);
      const recovered = await getWebAutomation(run.runId, 'session-a');
      expect(recovered.activeTabAlias).toBe('auth');
      expect(recovered.tabs).toEqual(expect.arrayContaining([
        expect.objectContaining({ alias: 'main', tabId: TAB, needsAttach: true }),
        expect.objectContaining({ alias: 'auth', tabId: TAB2, needsAttach: true, active: true })
      ]));

      const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
      expect(resumed.state).toBe('NEEDS_MODEL');
      expect(resumed.observation).toMatchObject({ tabAlias: 'auth', tabId: TAB2, title: 'Sign in' });
      const reattachCalls = browser.calls.filter(call => call.name === 'browser_tabs' && call.args.action === 'attach');
      expect(reattachCalls.some(call => call.args.tabId === TAB)).toBe(true);
      expect(reattachCalls.some(call => call.args.tabId === TAB2)).toBe(true);
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('auto-checkpoints credential input and atomically converts approval into the no-replay fence', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-risk-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      const secret = 'super-secret-password';
      let armedAtDispatch: unknown = null;
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
          throw new Error('unexpected browser_tabs action: ' + String(args.action));
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
          text: '[' + PAGE + ':0:e1] textbox "Password"', truncated: false
        });
        if (name === 'browser_action') {
          armedAtDispatch = await readDurable<unknown>('cos-web-automation');
          return ok({ tabId: TAB, pageId: PAGE, accepted: true });
        }
        throw new Error('unexpected nested tool: ' + name);
      });
      const step = { action: { type: 'fill' as const, target: { role: 'textbox', name: 'Password' }, text: secret } };
      const run = await startWebAutomation('session-a', { goal: 'Enter a protected credential', tabId: TAB, steps: [step] }, browser.invoke);

      expect(run.state).toBe('NEEDS_USER');
      expect(run.riskPending).toMatchObject({ stepIndex: 0, tabAlias: 'main', risk: 'credential' });
      expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);

      const bypassAttempt = await continueWebAutomation(run.runId, 'session-a', [step], browser.invoke);
      expect(bypassAttempt.state).toBe('NEEDS_USER');
      expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);

      const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
      expect(resumed.state).toBe('COMPLETED');
      expect(resumed.riskPending).toBeNull();
      expect(browser.calls.filter(call => call.name === 'browser_action')).toHaveLength(1);
      expect(resumed.events.map(item => item.type)).toEqual(expect.arrayContaining(['risk_checkpoint', 'risk_approved']));

      const durableAtDispatch = JSON.stringify(armedAtDispatch);
      expect(durableAtDispatch).toContain('"phase":"armed"');
      expect(durableAtDispatch).toContain('"action":"fill"');
      expect(durableAtDispatch).toContain('"riskPending":null');
      expect(durableAtDispatch).not.toContain(secret);
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });

  it('takeover from an automatic risk checkpoint never becomes an implicit approval on resume', async () => {
    const browser = browserFixture();
    browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      browser.calls.push({ name, args });
      if (name === 'browser_tabs') {
        if (args.action === 'attach') return ok({ tabId: TAB, pageId: PAGE, attached: true });
        if (args.action === 'release') return ok({ tabId: TAB, released: true });
        throw new Error('unexpected browser_tabs action: ' + String(args.action));
      }
      if (name === 'browser_snapshot') return ok({
        tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/settings', title: 'Settings',
        text: '[' + PAGE + ':0:e1] button "Delete account"', truncated: false
      });
      if (name === 'browser_action') return ok({ tabId: TAB, pageId: PAGE, accepted: true });
      throw new Error('unexpected nested tool: ' + name);
    });
    const run = await startWebAutomation('session-a', {
      goal: 'Delete only after explicit user control', tabId: TAB,
      steps: [{ action: { type: 'click', target: { role: 'button', name: 'Delete account' } } }]
    }, browser.invoke);
    expect(run.state).toBe('NEEDS_USER');
    expect(run.riskPending?.risk).toBe('delete');

    const takeover = await takeOverWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(takeover.state).toBe('TAKEOVER');
    expect(takeover.riskPending).toBeNull();

    const resumed = await resumeWebAutomation(run.runId, 'session-a', browser.invoke);
    expect(resumed.state).toBe('NEEDS_MODEL');
    expect(resumed.stepCount).toBe(0);
    expect(browser.calls.some(call => call.name === 'browser_action')).toBe(false);
  });

  it('durably arms a privacy-safe fence before dispatching browser input', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'cos-web-fence-'));
    try {
      initDurableStore(userData);
      const browser = browserFixture();
      const secret = 'typed-secret-value';
      let armed: unknown = null;
      browser.invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
        browser.calls.push({ name, args });
        if (name === 'browser_tabs') {
          if (args.action === 'release') return ok({ tabId: TAB, released: true });
          if (args.action === 'list') return ok({ browserId: '33333333-3333-4333-8333-333333333333', tabs: [] });
          return ok({ tabId: TAB, pageId: PAGE, attached: true });
        }
        if (name === 'browser_snapshot') return ok({
          tabId: TAB, pageId: PAGE, readyState: 'complete', url: 'https://example.test/login', title: 'Login',
          text: '[' + PAGE + ':0:e1] textbox "Email"', truncated: false
        });
        if (name === 'browser_action') {
          armed = await readDurable<unknown>('cos-web-automation');
          return ok({ tabId: TAB, pageId: PAGE, accepted: true });
        }
        throw new Error('unexpected nested tool: ' + name);
      });

      await startWebAutomation('session-a', {
        goal: 'Fill once', url: 'https://example.test/login',
        steps: [{ action: { type: 'fill', target: { role: 'textbox', name: 'Email' }, text: secret } }]
      }, browser.invoke);

      const serialized = JSON.stringify(armed);
      expect(serialized).toContain('"phase":"armed"');
      expect(serialized).toContain('"action":"fill"');
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('Email');
    } finally {
      resetDurableForTests();
      await rm(userData, { recursive: true, force: true });
    }
  });
});

describe('COS Desktop exposure', () => {
  it('hides both fork browser aliases and refuses cached handlers when browser tools are disabled', async () => {
    const config = getConfig();
    const previous = config.mcp;
    const handlers = new Map<string, (input: any) => Promise<ToolResult>>();
    const invokeNested = vi.fn();
    const register = vi.fn((name: string, _declaration: unknown, handler: (input: any) => Promise<ToolResult>) => {
      handlers.set(name, handler);
    });
    const reg = { exposedCaps: caps({ screen: true, control: true }), register, invokeNested } as unknown as SurfaceRegistrar;
    try {
      config.mcp = { ...previous, browserToolsEnabled: true };
      registerWebAutomationTool(reg);
      expect(handlers.has('browser_operator')).toBe(true);
      expect(handlers.has('web_automation')).toBe(true);
      register.mockClear();
      config.mcp = { ...previous, browserToolsEnabled: false };
      registerWebAutomationTool(reg);
      expect(register).not.toHaveBeenCalled();
      expect(desktopToolNames(caps({ screen: true, control: true }), 'linux')).not.toContain('browser_operator');
      expect(desktopToolNames(caps({ screen: true, control: true }), 'linux')).not.toContain('web_automation');
      for (const handler of handlers.values()) {
        const response = await handler({ action: 'run', item: '{}' });
        expect(response.isError).toBe(true);
        expect(response.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('TOOL_DISABLED') });
      }
      expect(invokeNested).not.toHaveBeenCalled();
    } finally {
      config.mcp = previous;
    }
  });

  it('routes the model-facing tool through nested Desktop browser owners with the same session proof', async () => {
    const browser = browserFixture();
    const registrations = new Map<string, { config: any; handler: (input: any) => Promise<ToolResult> }>();
    registerWebAutomationTool({
      exposedCaps: caps({ screen: true, control: true }),
      register: (name: string, declaration: any, run: (input: any) => Promise<ToolResult>) => {
        registrations.set(name, { config: declaration, handler: run });
      },
      invokeNested: (name: string, args: unknown) => browser.invoke(name, args as Record<string, unknown>)
    } as unknown as SurfaceRegistrar);
    const operator = registrations.get('browser_operator')!;
    const context: CallContext = {
      startedAt: Date.now(),
      transportKey: 'transport-a',
      agent: null,
      caller: {
        transportKey: 'transport-a',
        requestId: 'request-a',
        conversationId: 'conversation-a',
        sessionId: 'session-a'
      },
      outcome: null,
      evidence: emptyEvidence()
    };
    const input = operator.config.inputSchema.parse({
      action: 'run',
      item: JSON.stringify({
        goal: 'Submit',
        url: 'https://example.test/login',
        steps: [{ action: { type: 'click', target: { role: 'button', name: 'Submit' } }, after: { urlContains: '/dashboard' } }]
      })
    });

    const response = await runInCallContext(context, () => operator.handler(input));
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ state: 'COMPLETED', metrics: { actions: 1 } });
    expect(browser.calls.map(call => call.name)).toContain('browser_action');
  });

  it('registers browser_operator and its compatibility alias only when browser observation and control are exposed', () => {
    const names = (over: Partial<Capabilities>) => {
      const registered: string[] = [];
      const live = caps(over);
      registerWebAutomationTool({
        exposedCaps: live,
        register: (name: string) => { registered.push(name); }
      } as unknown as SurfaceRegistrar);
      return registered;
    };
    expect(names({ screen: true })).toEqual(expect.not.arrayContaining(['browser_operator', 'web_automation']));
    expect(names({ control: true })).toEqual(expect.not.arrayContaining(['browser_operator', 'web_automation']));
    expect(names({ screen: true, control: true })).toEqual(expect.arrayContaining(['browser_operator', 'web_automation']));
  });

  it('keeps setup and Settings projections aligned with the Desktop surface', () => {
    expect(desktopToolNames(caps({ screen: true, control: true }), 'linux')).toContain('browser_operator');
    expect(desktopToolNames(caps({ screen: true, control: true }), 'linux')).toContain('web_automation');
    expect(desktopToolNames(caps({ screen: true }), 'linux')).not.toContain('browser_operator');
    expect(desktopToolNames(caps({ screen: true }), 'linux')).not.toContain('web_automation');
    expect(capabilityTools('screen', 'linux')).toContain('browser_operator');
    expect(capabilityTools('screen', 'linux')).toContain('web_automation');
  });
});
