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
  expect(declaration.inputSchema.safeParse({ action: 'validation_run' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'impact_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'incident_verify' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'task_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'contract_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'checklist_put' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'contract_check', item: '{"taskKey":"fixture","phase":"before"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'impact_get' }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'impact_get', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'quality_gate', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'performance_get', items: ['task-a', 'task-b'] }).success).toBe(false);
  expect(declaration.inputSchema.safeParse({ action: 'history_benchmark', item: '{"scope":"project"}' }).success).toBe(true);
  expect(declaration.inputSchema.safeParse({ action: 'history_benchmark' }).success).toBe(false);

  await server.close();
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
