import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { startMcpServer } from '../src/main/mcp/server.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { initSessionStore, createSession } from '../src/main/session/store.js';
import { observeRequestCorrelation } from '../src/main/session/correlation.js';
import { setWorkspaceFor, resetWorkspaces } from '../src/main/workspace.js';
import { initEngineeringStore } from '../src/cos-erp-db/engineering/store.js';
import { initEngineeringPerformance } from '../src/cos-erp-db/engineering/performance.js';
import { initKnowledgeStore } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore } from '../src/cos-erp-db/knowledge/process-store.js';
import { initIncidentOutcomeStore } from '../src/cos-erp-db/knowledge/outcome-store.js';
import { initIncidentPatternStore } from '../src/cos-erp-db/knowledge/pattern-store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

it('serves LinkQ task preparation and fail-closed contract checks through the real loopback MCP endpoint', async () => {
  const base = await makeTempDir('cos-linkq-http-');
  const root = path.join(base, 'Source-Control-Mapping', 'Customer');
  const state = path.join(base, 'state');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'LinkQ.Modules.Test.csproj'), '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>');
  await fs.writeFile(path.join(root, 'Target.cs'), 'class Target { }');
  const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const rels = (body: string) => strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + body + '</Relationships>');
  await fs.writeFile(path.join(root, 'task.xlsx'), zipSync({
    '_rels/.rels': rels('<Relationship Id="root" Type="' + r + '/officeDocument" Target="xl/workbook.xml"/>'),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + s + '" xmlns:r="' + r + '"><sheets><sheet name="Visible" sheetId="1" r:id="one"/><sheet name="Hidden" state="hidden" sheetId="2" r:id="two"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': rels('<Relationship Id="one" Type="' + r + '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="two" Type="' + r + '/worksheet" Target="worksheets/sheet2.xml"/>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="' + s + '"><sheetData><row><c r="A1" t="inlineStr"><is><t>Review this requirement</t></is></c></row></sheetData></worksheet>'),
    'xl/worksheets/sheet2.xml': strToU8('DO_NOT_READ_HIDDEN')
  }));
  initSessionStore(state);
  initEngineeringStore(state);
  initEngineeringPerformance(state);
  initKnowledgeStore(state);
  initBusinessProcessStore(state);
  initIncidentOutcomeStore(state);
  initIncidentPatternStore(state);
  const session = await createSession({ conversationId: 'linkq-http-fixture' });
  setWorkspaceFor('chat:linkq-http-fixture', { virtual: '/workspace', real: root });
  const endpoint = await startMcpServer(() => ({
    roots: [{ name: 'workspace', path: root }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: false },
    readOnly: false, sessionTools: false, agentTools: false
  }));
  let id = 0;
  try {
    const rpc = async (method: string, params: unknown = {}) => {
      const requestId = 'linkq-http-' + ++id;
      observeRequestCorrelation({ requestId, conversationId: 'linkq-http-fixture', sessionId: session.id,
        messageId: 'linkq-http-message', tool: '', observedAt: Date.now() });
      const response = await fetch(endpoint.urls.core, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': requestId },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      const raw = text.trim().startsWith('{') ? text : [...text.matchAll(/^data:\s*(.*)$/gm)].at(-1)?.[1];
      return JSON.parse(raw!);
    };
    const listing = await rpc('tools/list');
    const engineering = listing.result.tools.find((tool: { name: string }) => tool.name === 'engineering');
    expect(engineering).toBeDefined();
    for (const action of ['workbook_inspect', 'contract_put', 'contract_check', 'checklist_put']) {
      expect(JSON.stringify(engineering.inputSchema)).toContain(action);
    }
    const invoke = async (action: string, item?: unknown, extra: Record<string, unknown> = {}) =>
      rpc('tools/call', { name: 'engineering', arguments: { action, ...(item === undefined ? {} : { item: JSON.stringify(item) }), ...extra } });
    const ok = async (action: string, item?: unknown, extra?: Record<string, unknown>) => {
      const response = await invoke(action, item, extra);
      expect(response.error, JSON.stringify(response)).toBeUndefined();
      expect(response.result.isError, JSON.stringify(response)).not.toBe(true);
      return response.result.structuredContent;
    };
    const taskKey = 'linkq-http-task';
    const workbookPath = '/workspace/task.xlsx';
    const prepared = await ok('prepare', { taskKey, goal: 'Investigate fixture before implementation', workbookPaths: [workbookPath] }, { profile: 'generic' });
    expect(prepared.implementationContractPolicy.required).toBe(true);
    expect(prepared.qualityChecklistPolicy.criteria).toHaveLength(30);
    const inventory = await ok('workbook_inspect', { mode: 'inventory', path: workbookPath, taskKey });
    expect(inventory.visible.map((sheet: { name: string }) => sheet.name)).toEqual(['Visible']);
    expect(inventory.excludedCount).toBe(1);
    const scan = await ok('workbook_inspect', { mode: 'scan', path: workbookPath, taskKey, sourceHash: inventory.sourceHash });
    expect(JSON.stringify(scan)).toContain('Review this requirement');
    expect(JSON.stringify(scan)).not.toContain('DO_NOT_READ_HIDDEN');
    const gate = await ok('quality_gate', undefined, { items: [taskKey] });
    expect(gate.assurance.machineVerified).toBe(false);
    expect(gate.linkqChecklist.rows).toHaveLength(30);
    const before = await invoke('contract_check', { taskKey, phase: 'before' });
    expect(before.error, JSON.stringify(before)).toBeUndefined();
    expect(before.result.isError).not.toBe(true);
    expect(before.result.structuredContent.status).toBe('blocked');
    expect(before.result.structuredContent.blockers.length).toBeGreaterThan(0);
    expect(await fs.readFile(path.join(root, 'Target.cs'), 'utf8')).toBe('class Target { }');
  } finally {
    await endpoint.stop();
    resetWorkspaces();
    await removeTempDir(base);
  }
});
