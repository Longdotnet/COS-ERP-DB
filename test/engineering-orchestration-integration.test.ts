import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { McpServer } from '@modelcontextprotocol/server';
import { createRegistrar, type ToolResult } from '../src/main/mcp/kernel.js';
import { registerEngineeringTool } from '../src/cos-erp-db/mcp/engineering-tool.js';
import { DEFAULT_CAPABILITIES, type Root } from '../src/shared/types.js';
import { initEngineeringOrchestration, orchestrationRequestSchema, runEngineeringOrchestration } from '../src/cos-erp-db/engineering/orchestration.js';
import type { ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import * as taskService from '../src/cos-erp-db/engineering/task-service.js';
import * as contractService from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import * as gates from '../src/cos-erp-db/engineering/quality-gate.js';
import type { EngineeringTask } from '../src/cos-erp-db/engineering/contracts.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let folder: string;
let roots: Root[];
let resolved: ResolvedEngineeringLineage;
const visible = Array.from({ length: 33 }, (_, i) => 'Sheet ' + (i + 1));
const selected = visible.slice(0, 20);
const workbookPath = '/fixture/tlgp.xlsx';
const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (xml: string) => strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + xml + '</Relationships>');
const rel = (id: string, type: string, target: string) => '<Relationship Id="' + id + '" Type="' + r + '/' + type + '" Target="' + target + '"/>';
function fixture() {
  const all = [...visible, 'Hidden', 'VeryHidden'];
  const files: Record<string, Uint8Array> = {
    '_rels/.rels': rels(rel('root', 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + s + '" xmlns:r="' + r + '"><sheets>' +
      all.map((n, i) => '<sheet name="' + n + '" sheetId="' + (i + 1) + '" r:id="r' + i + '"' +
        (i >= visible.length ? ' state="' + (i === visible.length ? 'hidden' : 'veryHidden') + '"' : '') + '/>').join('') + '</sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': rels(all.map((_, i) => rel('r' + i, 'worksheet', 'worksheets/sheet' + i + '.xml')).join(''))
  };
  all.forEach((n, i) => { files['xl/worksheets/sheet' + i + '.xml'] = strToU8('<worksheet xmlns="' + s + '"><sheetData><row><c r="A1" t="inlineStr"><is><t>' + n + '</t></is></c></row></sheetData></worksheet>'); });
  return zipSync(files);
}
beforeEach(async () => {
  folder = await makeTempDir('cos-orchestration-test-');
  roots = [{ name: 'fixture', path: folder }];
  resolved = { workspace: { real: folder, virtual: '/fixture' }, lineage: {
    key: 'a'.repeat(64), rootIdentity: 'b'.repeat(64), profile: 'linkq', runtimeFamily: 'net48', projectId: null, sourceRevision: null
  } };
  await fs.writeFile(path.join(folder, 'tlgp.xlsx'), fixture());
  initEngineeringOrchestration(path.join(folder, 'state'));
});
afterEach(async () => { vi.restoreAllMocks(); await removeTempDir(folder); });
const call = (request: unknown) => runEngineeringOrchestration(resolved, roots, orchestrationRequestSchema.parse(request)) as Promise<any>;
const create = async () => call({ op: 'create', workbookPath, selectedSheets: selected, goal: '20 of 33 assigned', workers: 5 });
const report = (name: string, dependencies: Array<{ sheet: string; reason: string }> = []) => ({
  findings: 'Reviewed ' + name, anchors: ['A1'], relatedSheets: dependencies.map(d => d.sheet), visuals: [], dependencies, blockers: []
});
async function analyzeAll(created: any) {
  const runId = created.run.id;
  const lead = created.leadAccess;
  const slots: string[] = created.workerAccess;
  const claims: string[] = [];
  for (;;) {
    const wave = await Promise.all(slots.map(access => call({ op: 'claim', runId, access })));
    if (wave.every(w => !w.assignment)) break;
    await Promise.all(wave.map(async (w, index) => {
      if (!w.assignment) return;
      const a = w.assignment;
      claims.push(a.name);
      const dependencies = a.name === visible[0] ? [{ sheet: visible[1]!, reason: 'mutual master data contract' }]
        : a.name === visible[1] ? [{ sheet: visible[0]!, reason: 'same master data contract' }]
        : a.name === visible[2] ? [{ sheet: visible[0]!, reason: 'consumes master data' }] : [];
      await call({ op: 'submit_analysis', runId, access: slots[index], lease: a.lease, report: report(a.name, dependencies) });
    }));
  }
  expect(new Set(claims).size).toBe(33);
  expect(claims.slice(0, 20).every(n => selected.includes(n))).toBe(true);
  for (let i = 0; i < claims.length; i += 20) await call({ op: 'review_analysis_batch', runId, access: lead,
    reviews: claims.slice(i, i + 20).map(sheet => ({ sheet, accepted: true, review: 'Lead inspected evidence and context' })) });
  return { runId, lead, slots };
}

it('runs a real 33-sheet, 20-selected, five-slot durable queue and proposes dependency groups', async () => {
  const created = await create();
  expect(created.run.progress).toMatchObject({ visible: 33, selected: 20, analyzed: 0 });
  expect(created.run.excludedCount).toBe(2);
  expect(created.workerBriefs).toHaveLength(5);
  for (const [index, brief] of created.workerBriefs.entries()) {
    expect(brief.task).toContain('LinkQ ERP Agent V2 worker');
    expect(brief.task).toContain('call engineering context');
    expect(brief.task).toContain('run contract_check(before) as your own caller');
    expect(brief.task).toContain(created.workerAccess[index]);
    expect(brief.task).not.toContain(created.leadAccess);
    for (const [other, token] of created.workerAccess.entries()) if (other !== index) expect(brief.task).not.toContain(token);
  }
  const { runId, lead, slots } = await analyzeAll(created);
  const status = await call({ op: 'status', runId, access: lead });
  expect(status.progress).toMatchObject({ visible: 33, selected: 20, analyzed: 33 });
  expect(status.sourceCurrent).toBe(true);
  expect(JSON.stringify(status)).not.toContain(lead);
  const suggestion = await call({ op: 'suggest_plan', runId, access: lead });
  expect(suggestion.jobs).toHaveLength(19);
  const combined = suggestion.jobs.find((j: any) => j.sheets.includes(visible[0]));
  expect(combined.sheets).toEqual(visible.slice(0, 2));
  const downstream = suggestion.jobs.find((j: any) => j.sheets.includes(visible[2]));
  expect(downstream.dependsOn).toContain(combined.taskKey);
  const badJobs = suggestion.jobs.map((j: any) => j.taskKey === downstream.taskKey ? { ...j, dependsOn: [] } : j);
  await expect(call({ op: 'plan', runId, access: lead, sharedContract: 'Review shared schema', jobs: badJobs })).rejects.toThrow('omits reviewed dependency');
  await expect(call({ op: 'plan', runId, access: slots[0], sharedContract: 'bad', jobs: suggestion.jobs })).rejects.toThrow('Lead access');
  await call({ op: 'plan', runId, access: lead, sharedContract: 'Review shared schema', jobs: suggestion.jobs });
  initEngineeringOrchestration(path.join(folder, 'state'));
  const restored = await call({ op: 'status', runId, access: lead });
  expect(restored.phase).toBe('implementation');
  expect(restored.progress.jobs).toBe(19);
  vi.spyOn(taskService, 'getEngineeringTasks').mockResolvedValue([]);
  const admission = await call({ op: 'admit', runId, access: lead });
  expect(admission.blockers.join(' ')).toContain('P3 contract');
  const wait = await call({ op: 'claim', runId, access: slots[0] });
  expect(wait.assignment).toBeNull();
  expect(wait.waiting.join(' ')).toContain('P3 contract');
  await expect(call({ op: 'finalize', runId, access: lead, integrationReview: 'not really complete' })).rejects.toThrow('all implementation jobs');
});

it('fences stale leases, rejects hidden sheets and foreign credentials, and preserves an abandoned run', async () => {
  await expect(call({ op: 'create', workbookPath, selectedSheets: ['Hidden'], goal: 'invalid', workers: 1 })).rejects.toThrow('not visible');
  const created = await create(), runId = created.run.id, lead = created.leadAccess, slots = created.workerAccess;
  await expect(call({ op: 'status', runId, access: 'f'.repeat(64) })).rejects.toThrow('invalid run access');
  const first = await call({ op: 'claim', runId, access: slots[0] });
  const again = await call({ op: 'claim', runId, access: slots[0] });
  expect(again.assignment.lease).toBe(first.assignment.lease);
  await expect(call({ op: 'submit_analysis', runId, access: slots[1], lease: first.assignment.lease, report: report(first.assignment.name) })).rejects.toThrow('another slot');
  await expect(call({ op: 'submit_analysis', runId, access: slots[0], lease: first.assignment.lease, report: { ...report(first.assignment.name), visuals: [{ id: 'imaginary', note: 'not actual' }] } })).rejects.toThrow('actual visual ID');
  await call({ op: 'recover', runId, access: lead, lease: first.assignment.lease, stoppedWorkerConfirmed: true, reason: 'worker stopped before source edits' });
  await expect(call({ op: 'submit_analysis', runId, access: slots[0], lease: first.assignment.lease, report: report(first.assignment.name) })).rejects.toThrow('stale');
  const reassigned = await call({ op: 'claim', runId, access: slots[1] });
  expect(reassigned.assignment.name).toBe(first.assignment.name);
  expect(reassigned.assignment.lease).not.toBe(first.assignment.lease);
  const rotated = await call({ op: 'replace_slot', runId, access: lead, slot: 0, stoppedWorkerConfirmed: true });
  await expect(call({ op: 'claim', runId, access: slots[0] })).rejects.toThrow('invalid run access');
  expect(rotated.workerAccess).not.toBe(slots[0]);
  await fs.appendFile(path.join(folder, 'tlgp.xlsx'), Buffer.from('changed'));
  expect((await call({ op: 'status', runId, access: lead })).sourceCurrent).toBe(false);
  await expect(call({ op: 'claim', runId, access: slots[2] })).rejects.toThrow('workbook changed');
  const abandoned = await call({ op: 'abandon', runId, access: lead, stoppedWorkersConfirmed: true, reason: 'source changed; workers stopped' });
  expect(abandoned.phase).toBe('abandoned');
  await expect(call({ op: 'claim', runId, access: rotated.workerAccess })).rejects.toThrow('terminal');
});

it('uses exact P3 contract resource reservations and P4 gate instead of trusting worker Done', async () => {
  const created = await create();
  const { runId, lead, slots } = await analyzeAll(created);
  const jobs = [
    { taskKey: 'master', sheets: selected.slice(0, 2), dependsOn: [], objective: 'master' },
    { taskKey: 'dependent', sheets: selected.slice(2, 3), dependsOn: ['master'], objective: 'dependent' },
    { taskKey: 'conflicting', sheets: selected.slice(3, 4), dependsOn: [], objective: 'conflicting' },
    { taskKey: 'disjoint', sheets: selected.slice(4), dependsOn: [], objective: 'disjoint' }
  ];
  await call({ op: 'plan', runId, access: lead, sharedContract: 'One shared contract', jobs });
  const tasks = new Map(jobs.map(j => [j.taskKey, {
    key: j.taskKey, revision: 1, implementationContractRequired: true,
    workbookBindings: [{ virtualPath: workbookPath, sourceHash: created.run.sourceHash }],
    implementationContract: { basisHash: 'c'.repeat(64), files: [{ realIdentity: j.taskKey === 'master' || j.taskKey === 'conflicting' ? 'same-file' : j.taskKey }],
      databaseObjects: [], databaseIdentities: [] }
  } as unknown as EngineeringTask]));
  vi.spyOn(taskService, 'getEngineeringTasks').mockImplementation(async (_lineage, keys) => keys.flatMap(k => tasks.has(k) ? [tasks.get(k)!] : []));
  vi.spyOn(contractService, 'checkImplementationContract').mockResolvedValue({ status: 'ready_for_implementation', blockers: [] });
  const gate = vi.spyOn(gates, 'engineeringQualityGate').mockImplementation(async (_lineage, taskKey) => ({
    status: 'blocked', task: tasks.get(taskKey)!, assurance: { machineVerified: false }
  } as unknown as Awaited<ReturnType<typeof gates.engineeringQualityGate>>));
  const collision = await call({ op: 'admit', runId, access: lead });
  expect(collision.blockers.join(' ')).toContain('overlapping contract resource');
  expect((await call({ op: 'claim', runId, access: slots[0] })).assignment).toBeNull();
  // No edits occurred. Reconcile the conflicting scope and admit the whole plan again.
  tasks.get('conflicting')!.implementationContract!.files[0]!.realIdentity = 'conflicting-own-file';
  await call({ op: 'plan', runId, access: lead, sharedContract: 'Reconciled non-overlapping contract', jobs: jobs.map(j =>
    j.taskKey === 'conflicting' ? { ...j, dependsOn: ['master'] } : j) });
  const admitted = await call({ op: 'admit', runId, access: lead });
  expect(admitted.admitted).toBe(true);
  const first = await call({ op: 'claim', runId, access: slots[0] });
  const second = await call({ op: 'claim', runId, access: slots[1] });
  expect(first.assignment.taskKey).toBe('master');
  expect(second.assignment.taskKey).toBe('disjoint');
  const wait = await call({ op: 'claim', runId, access: slots[2] });
  expect(wait.assignment).toBeNull();
  expect(wait.reason).toContain('No ready implementation');
  await call({ op: 'submit_implementation', runId, access: slots[0], lease: first.assignment.lease, summary: 'Done' });
  const refused = await call({ op: 'review_implementation', runId, access: lead, taskKey: 'master', accepted: true, review: 'Lead review' });
  expect(refused.run.jobs.find((j: any) => j.taskKey === 'master').state).toBe('blocked');
  expect(gate).toHaveBeenCalledTimes(1);
  gate.mockImplementation(async (_lineage, taskKey) => ({
    status: 'pass', task: tasks.get(taskKey)!, assurance: { machineVerified: true },
    linkqChecklist: { rows: Array.from({ length: 30 }, () => ({})), complete: true, reviewCurrent: true }
  } as unknown as Awaited<ReturnType<typeof gates.engineeringQualityGate>>));
  await call({ op: 'review_implementation', runId, access: lead, taskKey: 'master', accepted: true, review: 'Current gate passed' });
  const dependent = await call({ op: 'claim', runId, access: slots[0] });
  expect(dependent.assignment.taskKey).toBe('dependent');
  const another = await call({ op: 'claim', runId, access: slots[2] });
  expect(another.assignment.taskKey).toBe('conflicting');
});

it('publishes orchestration through the actual Engineering MCP registry', async () => {
  const server = new McpServer({ name: 'orchestration fixture', version: '1' });
  try {
    const reg = createRegistrar(server, { roots, caps: { ...DEFAULT_CAPABILITIES, read: true, edit: true },
      exposedCaps: { ...DEFAULT_CAPABILITIES, read: true, edit: true }, readOnly: false, sessionTools: false, agentTools: false }, 'core');
    let declaration: any, invoke!: (args: any) => Promise<ToolResult>;
    reg.register = ((_name: string, config: any, handler: any) => { declaration = config; invoke = handler; }) as typeof reg.register;
    registerEngineeringTool(reg);
    const input = declaration.inputSchema.parse({ action: 'orchestration', item: '{"op":"schema"}' });
    const response = await invoke(input);
    expect(response.isError).not.toBe(true);
    expect(JSON.stringify(response.structuredContent)).toContain('submit_analysis');
    expect(JSON.stringify(response.structuredContent)).toContain('suggest_plan');
  } finally { await server.close(); }
});

// The actual customer's workbook is only read, never modified. Scope selection here is
// synthetic for acceptance and is not a claim about the user's real assigned sheets.
it.skipIf(!process.env.COS_ORCHESTRATION_REAL_WORKBOOK)('creates a real Nam Hung workbook queue without touching customer source', async () => {
  const actual = await fs.realpath(process.env.COS_ORCHESTRATION_REAL_WORKBOOK!);
  const actualRoots = [...roots, { name: 'actual', path: path.dirname(actual) }];
  const { workbookInventory, readWorkbookFile } = await import('../src/cos-erp-db/knowledge/xlsx-workbook.js');
  const inventory = workbookInventory(await readWorkbookFile(actual));
  expect(inventory.visible.length).toBeGreaterThanOrEqual(20);
  const response: any = await runEngineeringOrchestration(resolved, actualRoots, orchestrationRequestSchema.parse({
    op: 'create', workbookPath: '/actual/' + path.basename(actual), selectedSheets: inventory.visible.slice(0, 20).map(s => s.name),
    goal: 'Read-only real input acceptance; test selection only', workers: 5
  }));
  expect(response.run.progress).toMatchObject({ visible: inventory.visible.length, selected: 20 });
  const wave = await Promise.all(response.workerAccess.map((access: string) => runEngineeringOrchestration(resolved, actualRoots,
    orchestrationRequestSchema.parse({ op: 'claim', runId: response.run.id, access }))));
  expect(new Set(wave.map((w: any) => w.assignment.name)).size).toBe(5);
  console.log('Real TLGP visible=' + inventory.visible.length + ', selected=20, concurrent claims=5, sourceHash=' + inventory.sourceHash.slice(0, 12));
});
