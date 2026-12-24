import { expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { createRegistrar, type ToolResult } from '../src/main/mcp/kernel.js';
import { registerEngineeringTool } from '../src/cos-erp-db/mcp/engineering-tool.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import sharp from 'sharp';
import { makeTempDir, removeTempDir } from './helpers.js';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { currentWorkspace, forgetMissingWorkspace, setCurrentWorkspace } from '../src/main/workspace.js';
import { initEngineeringStore, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore, resetBusinessProcessStoreForTests } from '../src/cos-erp-db/knowledge/process-store.js';
import { resetKnowledgeSearchCacheForTests } from '../src/cos-erp-db/knowledge/service.js';

it('publishes a compact project-native engineering surface and serves profiles without project state', async () => {
  const server = new McpServer({ name: 'engineering fixture', version: '1' });
  const reg = createRegistrar(server, {
    roots: [{ name: 'workspace', path: 'C:\\unused' }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, edit: true },
    exposedCaps: { ...DEFAULT_CAPABILITIES, read: true, edit: true },
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }, 'core');
  let declaration: any;
  let invoke!: (args: any) => Promise<ToolResult>;
  reg.register = ((_name: string, config: any, handler: (args: any) => Promise<ToolResult>) => {
    declaration = config;
    invoke = handler;
  }) as typeof reg.register;

  registerEngineeringTool(reg);

  const schema = JSON.stringify(declaration.inputSchema);
  expect(schema).toContain('profile_get');
  expect(schema).toContain('prepare');
  expect(schema).toContain('discover');
  expect(schema).toContain('task_put');
  expect(schema).toContain('task_next');
  expect(schema).toContain('convention_put');
  expect(schema).toContain('validation_run');
  expect(schema).toContain('validation_get');
  expect(schema).toContain('impact_get');
  expect(schema).toContain('impact_put');
  expect(schema).toContain('incident_verify');
  expect(schema).toContain('performance_get');
  expect(schema).toContain('history_benchmark');
  expect(schema).toContain('codex_history_benchmark');
  expect(schema).toContain('quality_gate');
  expect(schema).toContain('workbook_inspect');
  expect(schema).toContain('result_inspect');
  expect(schema).toContain('roslyn_query');
  expect(schema).toContain('contract_put');
  expect(schema).toContain('contract_check');
  expect(schema).toContain('checklist_put');
  expect(declaration.annotations).toMatchObject({ destructiveHint: false });

  const reply = await invoke({ action: 'profile_get', profile: 'linkq' });
  expect(reply.structuredContent).toMatchObject({
    id: 'linkq',
    title: 'LINKQ Engineering',
    analogueTarget: { min: 3, max: 7 }
  });

  const custom = await invoke({ action: 'profile_get', profile: 'thaiviet' });
  expect(custom.structuredContent).toMatchObject({
    id: 'generic',
    analogueTarget: { min: 3, max: 7 }
  });

  expect(declaration.inputSchema.safeParse({ action: 'discover', query: 'frmEdit', limit: 2 }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'prepare' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'schema_get' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'schema_get', item: '{"phase":"contract"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'result_inspect' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'roslyn_query' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'roslyn_query', item: '{"paths":["/workspace/Grid.cs"],"symbols":["Grid.UseAutoFilter"]}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'result_inspect', item: '{"mode":"all","path":"/workspace/results.txt"}' }).success).toBe(true);
  expect((await invoke({ action: 'schema_get', item: '{"phase":"contract"}' })).structuredContent).toMatchObject({ phase: 'contract', action: 'contract_put', requestSchema: { type: 'object' } });
  expect((await invoke({ action: 'schema_get', item: '{"phase":"wrong"}' })).isError).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'context', projectRoot: '/workspace/project' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'context', item: '{"projectRoot":"/workspace/project"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'context', item: '{"sourceRoot":"/workspace/project"}' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'context', projectRoot: '/workspace/project', item: '{"projectRoot":"/workspace/other"}' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'validation_run' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'impact_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'incident_verify' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'task_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'contract_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'checklist_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'contract_check', item: '{"taskKey":"fixture","phase":"before"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'impact_get' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'task_next', items: ['fixture'] }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'task_next', items: ['a','b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'task_next' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'impact_get', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'quality_gate', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'performance_get', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'history_benchmark', item: '{"scope":"project"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'history_benchmark' }).success).toBe(false);

  await server.close();
});

it('selects an approved project per external Engineering call without borrowing a previous project', async () => {
  const folder = await makeTempDir('cos-engineering-external-');
  const server = new McpServer({ name: 'engineering external fixture', version: '1' });
  try {
    const reg = createRegistrar(server, {
      roots: [{ name: 'workspace', path: folder }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, edit: true },
      exposedCaps: { ...DEFAULT_CAPABILITIES, read: true, edit: true },
      readOnly: false, sessionTools: false, agentTools: false
    }, 'core');
    let invoke!: (args: any) => Promise<ToolResult>;
    reg.register = ((_name: string, _config: any, handler: (args: any) => Promise<ToolResult>) => { invoke = handler; }) as typeof reg.register;
    registerEngineeringTool(reg);
    for (const name of ['thai-viet', 'crm']) await fs.mkdir(path.join(folder, name));
    await fs.writeFile(path.join(folder, 'thai-viet', 'machine.csproj'), '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>');
    await fs.writeFile(path.join(folder, 'crm', 'crm.csproj'), '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
    // Reproduce the transport-only caller observed in Codex logs, including a
    // legacy shared unattributed workspace left by a different file operation.
    const external = (fn: () => Promise<ToolResult>) => runInCallContext({
      startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: true,
      caller: { transportKey: null, requestId: null, conversationId: null },
      outcome: null, evidence: emptyEvidence()
    } as CallContext, fn);
    const call = (args: any) => external(() => invoke(args));
    const shared = { real: path.join(folder, 'crm'), virtual: '/workspace/crm' };
    await external(async () => {
      expect(setCurrentWorkspace(shared)).toBe(true);
      return { content: [] };
    });
    const [thai, crm] = await Promise.all([
      call({ action: 'context', projectRoot: '/workspace/thai-viet' }),
      call({ action: 'context', projectRoot: '/workspace/crm' })
    ]);
    expect(thai.structuredContent).toMatchObject({ workspace: '/workspace/thai-viet', lineage: { runtimeFamily: 'net48', projectId: null } });
    expect(crm.structuredContent).toMatchObject({ workspace: '/workspace/crm', lineage: { runtimeFamily: 'net8', projectId: null } });
    const thaiLineage = (thai.structuredContent as any).lineage;
    const crmLineage = (crm.structuredContent as any).lineage;
    expect(thaiLineage.key).not.toEqual(crmLineage.key);
    // A provider may cache the older schema. The explicit context item is accepted,
    // but only a proven COS conversation may pin it for later calls.
    const chatCall = (args: any) => runInCallContext({
      startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: false,
      caller: { transportKey: null, requestId: null, conversationId: 'pin-fixture-' + folder },
      outcome: null, evidence: emptyEvidence()
    } as CallContext, () => invoke(args));
    const pinned = await chatCall({ action: 'context', item: JSON.stringify({ projectRoot: '/workspace/thai-viet' }) });
    expect(pinned.structuredContent).toMatchObject({ workspace: '/workspace/thai-viet', explicitTargetPinned: true });
    await runInCallContext({
      startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: false,
      caller: { transportKey: null, requestId: null, conversationId: 'pin-fixture-' + folder },
      outcome: null, evidence: emptyEvidence()
    } as CallContext, async () => {
      setCurrentWorkspace(shared);
      expect(currentWorkspace()?.real).toBe(shared.real);
    });
    expect((await chatCall({ action: 'context' })).structuredContent).toMatchObject({ workspace: '/workspace/thai-viet', lineage: { key: thaiLineage.key } });
    const cachedExternal = await call({ action: 'context', item: JSON.stringify({ projectRoot: '/workspace/crm' }) });
    expect(cachedExternal.structuredContent).toMatchObject({ workspace: '/workspace/crm', explicitTargetPinned: false });
    const again = await call({ action: 'context', projectRoot: '/workspace/thai-viet' });
    expect(again.structuredContent).toMatchObject({ lineage: { key: thaiLineage.key } });
    const unbound = await call({ action: 'context' });
    expect(unbound.isError).toBe(true);
    expect(JSON.stringify(unbound)).toContain('ENGINEERING_PROJECT_REQUIRED');
    for (const invalid of ['thai-viet', '/unknown/target', '/workspace/missing', '/workspace/thai-viet/machine.csproj']) {
      expect((await call({ action: 'context', projectRoot: invalid })).isError).toBe(true);
    }
    const store = path.join(folder, 'store');
    initEngineeringStore(store);
    initKnowledgeStore(store);
    initBusinessProcessStore(store);
    resetKnowledgeSearchCacheForTests();
    const taskKey = 'external-project-task';
    const thaiRoot = '/workspace/thai-viet';
    const crmRoot = '/workspace/crm';
    const prepared = await call({ action: 'prepare', projectRoot: thaiRoot,
      item: JSON.stringify({ taskKey, goal: 'Inspect equipment editor behavior' }) });
    expect(prepared.isError, JSON.stringify(prepared.content)).not.toBe(true);
    expect(prepared.structuredContent).toMatchObject({ lineage: { key: thaiLineage.key }, task: { key: taskKey } });
    const nav = await call({ action: 'task_next', projectRoot: thaiRoot, items: [taskKey] });
    expect(nav.isError).not.toBe(true);
    expect(nav.structuredContent).toMatchObject({ taskKey, lineageKey: thaiLineage.key, workspace: thaiRoot });
    expect((await call({ action: 'task_next', projectRoot: crmRoot, items: [taskKey] })).isError).toBe(true);
    const otherGate = await call({ action: 'quality_gate', projectRoot: crmRoot, items: [taskKey] });
    expect(otherGate.isError).toBe(true);
    expect(JSON.stringify(otherGate)).toContain('ENGINEERING_TASK_NOT_FOUND');
    const gate = await call({ action: 'quality_gate', projectRoot: thaiRoot, items: [taskKey] });
    expect(gate.isError, JSON.stringify(gate.content)).not.toBe(true);
    // A preparation alone must not pass the implementation quality gate.
    expect(gate.structuredContent).toMatchObject({ status: 'blocked', nextWork: { taskKey, next: 'resolve_exact_gate_blockers' } });
    await external(async () => {
      expect(currentWorkspace()?.real).toBe(shared.real);
      forgetMissingWorkspace(shared.real);
      return { content: [] };
    });
  } finally {
    resetEngineeringStoreForTests();
    resetKnowledgeStoreForTests();
    resetBusinessProcessStoreForTests();
    resetKnowledgeSearchCacheForTests();
    forgetMissingWorkspace(path.join(folder, 'crm'));
    await server.close();
    await removeTempDir(folder);
  }
});

it('inspects exact SSMS text results with approved read access only and rejects stale pages', async () => {
  const folder = await makeTempDir('cos-ssms-tool-');
  const server = new McpServer({ name: 'SSMS fixture', version: '1' });
  try {
    const caps = { ...DEFAULT_CAPABILITIES, read: true, command: false, edit: false };
    const reg = createRegistrar(server, {
      roots: [{ name: 'downloads', path: folder }], caps, exposedCaps: caps,
      readOnly: true, sessionTools: false, agentTools: false
    }, 'core');
    let invoke!: (args: any) => Promise<ToolResult>;
    reg.register = ((_name: string, _config: any, handler: (args: any) => Promise<ToolResult>) => { invoke = handler; }) as typeof reg.register;
    registerEngineeringTool(reg);
    const file = path.join(folder, 'results.txt');
    await fs.writeFile(file, 'Name Value       \n---- ------------\nOLD  1.2345678900\nNEW  1.1234567890\n\nStatus\n------\nPASS\n');
    const call = (item: Record<string, unknown>) => invoke({ action: 'result_inspect', item: JSON.stringify({ path: '/downloads/results.txt', ...item }) });
    const all = await call({ mode: 'all' });
    expect(all.isError).not.toBe(true);
    expect(all.structuredContent).toMatchObject({ rowsTotal: 3, tables: [{ columns: ['Name', 'Value'], rows: [{ line: 3, cells: ['OLD', '1.2345678900'] }, { line: 4, cells: ['NEW', '1.1234567890'] }] }, { columns: ['Status'], rows: [{ line: 8, cells: ['PASS'] }] }] });
    const inv = (await call({ mode: 'inventory' })).structuredContent as any;
    expect(inv.tableCount).toBe(2);
    expect(inv.tables[0]).toMatchObject({ rowCount: 2, tableIndex: 0 });
    const first = (await call({ mode: 'table', sourceHash: inv.sourceHash, tableIndex: 0, limit: 1 })).structuredContent as any;
    expect(first.nextOffset).toBe(1);
    expect(first.rows[0].cells).toEqual(['OLD', '1.2345678900']);
    const last = (await call({ mode: 'table', sourceHash: inv.sourceHash, tableIndex: 0, offset: first.nextOffset })).structuredContent as any;
    expect(last.nextOffset).toBeNull();
    expect(last.rows[0].cells).toEqual(['NEW', '1.1234567890']);
    await fs.writeFile(path.join(folder,'metrics.txt'), 'Case Version Cost\n---- ------- ------\nA    OLD     100\nA    NEW     105\n');
    const compared = await call({mode:'compare',path:'/downloads/metrics.txt',tableIndex:0,group:'Case',variant:'Version',baseline:'OLD',metrics:['Cost']});
    expect(compared.isError).not.toBe(true);
    expect(compared.structuredContent).toMatchObject({mode:'compare',comparison:{comparisons:[{group:'A',variant:'NEW',percentChange:{Cost:'5.00'}}]}});
    expect((await call({mode:'compare',path:'/downloads/metrics.txt',sourceHash:'0'.repeat(64),tableIndex:0,group:'Case',variant:'Version',baseline:'OLD',metrics:['Cost']})).isError).toBe(true);
    await fs.mkdir(path.join(folder,'review-project'));
    await fs.writeFile(path.join(folder,'review-project','Directory.Build.props'), '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
    await fs.writeFile(path.join(folder,'review.sql'), 'SELECT 1;\n-- source anchor\nSELECT 2;');
    const review = {mode:'review',projectRoot:'/downloads/review-project',path:'/downloads/metrics.txt',scriptPath:'/downloads/review.sql',ranges:[[1,2]],tableIndex:0,group:'Case',variant:'Version',baseline:'OLD',metrics:['Cost']};
    const packet = await call(review);
    expect(packet.isError,JSON.stringify(packet.content)).not.toBe(true);
    expect(packet.structuredContent).toBeUndefined();
    expect(packet.content).toHaveLength(1);
    const payload = JSON.parse((packet.content[0] as {text:string}).text);
    expect(payload).toMatchObject({mode:'review',workspace:'/downloads/review-project',lineage:{runtimeFamily:'net8'},script:{omittedRanges:[[3,3]]},comparison:{comparisons:[{percentChange:{Cost:'5.000'}}]}});
    expect(payload).not.toHaveProperty('prepareSchema');
    expect(payload).not.toHaveProperty('patchPermit');
    expect((await call({...review,scriptPath:'/unapproved/review.sql'})).isError).toBe(true);
    expect((await call({...review,sourceHash:'0'.repeat(64)})).isError).toBe(true);
    expect((await call({...review,scriptHash:'0'.repeat(64)})).isError).toBe(true);
    expect((await call({...review,projectRoot:'/downloads/review.sql'})).isError).toBe(true);
    expect((await call({ mode: 'all', path: '/unapproved/results.txt' })).isError).toBe(true);
    await fs.appendFile(file, '\nchanged');
    expect((await call({ mode: 'table', sourceHash: inv.sourceHash, tableIndex: 0 })).isError).toBe(true);
  } finally {
    await server.close();
    await removeTempDir(folder);
  }
});

it('delivers visible workbook pages and actual embedded image bytes through the registered engineering handler', async () => {
  const folder = await makeTempDir('cos-workbook-tool-');
  const server = new McpServer({ name: 'workbook fixture', version: '1' });
  try {
    const reg = createRegistrar(server, {
      roots: [{ name: 'downloads', path: folder }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, command: false },
      exposedCaps: { ...DEFAULT_CAPABILITIES, read: true, command: false },
      readOnly: false, sessionTools: false, agentTools: false
    }, 'core');
    let invoke!: (args: any) => Promise<ToolResult>;
    reg.register = ((_name: string, _config: any, handler: (args: any) => Promise<ToolResult>) => { invoke = handler; }) as typeof reg.register;
    registerEngineeringTool(reg);
    const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const d = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
    const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
    const rel = (id: string, kind: string, target: string) => `<Relationship Id="${id}" Type="${r}/${kind}" Target="${target}"/>`;
    const rels = (xml: string) => strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${xml}</Relationships>`);
    const picture = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const file = path.join(folder, 'req.xlsx');
    await fs.writeFile(file, zipSync({
      '_rels/.rels': rels(rel('root', 'officeDocument', 'xl/workbook.xml')),
      'xl/workbook.xml': strToU8(`<workbook xmlns="${s}" xmlns:r="${r}"><sheets><sheet name="Main" sheetId="1" r:id="one"/><sheet name="Hidden" state="hidden" sheetId="2" r:id="two"/><sheet name="Image" sheetId="3" r:id="three"/></sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': rels(rel('one', 'worksheet', 'worksheets/sheet1.xml') + rel('two', 'worksheet', 'worksheets/sheet2.xml') + rel('three', 'worksheet', 'worksheets/sheet3.xml')),
      'xl/worksheets/sheet1.xml': strToU8(`<worksheet xmlns="${s}"><sheetData><row><c r="A1" t="inlineStr"><is><t>${'x'.repeat(25000)}END_VISIBLE</t></is></c></row></sheetData></worksheet>`),
      'xl/worksheets/sheet2.xml': strToU8('HIDDEN_MUST_NOT_READ'),
      'xl/worksheets/sheet3.xml': strToU8(`<worksheet xmlns="${s}" xmlns:r="${r}"><sheetData/><drawing r:id="draw"/></worksheet>`),
      'xl/worksheets/_rels/sheet3.xml.rels': rels(rel('draw', 'drawing', '../drawings/drawing1.xml')),
      'xl/drawings/drawing1.xml': strToU8(`<xdr:wsDr xmlns:xdr="${d}" xmlns:a="${a}" xmlns:r="${r}"><xdr:oneCellAnchor><xdr:from><xdr:row>2</xdr:row><xdr:col>0</xdr:col></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="pic"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>`),
      'xl/drawings/_rels/drawing1.xml.rels': rels(rel('pic', 'image', '../media/image.png')),
      'xl/media/image.png': picture
    }));
    const call = (item: Record<string, unknown>) => invoke({ action: 'workbook_inspect', item: JSON.stringify({ path: '/downloads/req.xlsx', ...item }) });
    const inventory = (await call({ mode: 'inventory' })).structuredContent as { sourceHash: string; visible: Array<{ name: string }>; excludedCount: number };
    expect(inventory.visible.map(sheet => sheet.name)).toEqual(['Main', 'Image']);
    expect(inventory.excludedCount).toBe(1);
    const first = (await call({ mode: 'scan', sourceHash: inventory.sourceHash })).structuredContent as any;
    expect(first.blocks[0].complete).toBe(false);
    expect(first.next).toMatchObject({ sheetIndex: 0, offset: 24000 });
    const second = (await call({ mode: 'scan', sourceHash: inventory.sourceHash, ...first.next })).structuredContent as any;
    expect(second.blocks[0].text).toContain('END_VISIBLE');
    expect(second.blocks[1]).toMatchObject({ name: 'Image', visualCount: 1, complete: true });
    expect(second.next).toBeNull();
    expect(JSON.stringify(second)).not.toContain('HIDDEN_MUST_NOT_READ');
    const detail = (await call({ mode: 'sheet', sourceHash: inventory.sourceHash, sheet: 'Image' })).structuredContent as any;
    const visual = await call({ mode: 'picture', sourceHash: inventory.sourceHash, sheet: 'Image', visualId: detail.visuals[0].id });
    const bytes = visual.content.find(item => item.type === 'image');
    expect(bytes).toMatchObject({ type: 'image', mimeType: 'image/png', data: picture.toString('base64') });
    const hidden = await call({ mode: 'sheet', sourceHash: inventory.sourceHash, sheet: 'Hidden' });
    expect(hidden.isError).toBe(true);
    const stale = await call({ mode: 'scan', sourceHash: '0'.repeat(64) });
    expect(stale.isError).toBe(true);
    const denied = await call({ mode: 'render', sourceHash: inventory.sourceHash, sheet: 'Image', range: 'A1:B5' });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toMatch(/permission|disabled/i);
  } finally {
    await server.close();
    await removeTempDir(folder);
  }
});
