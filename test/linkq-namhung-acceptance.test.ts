import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { createRegistrar, type ToolResult } from '../src/main/mcp/kernel.js';
import { registerEngineeringTool } from '../src/cos-erp-db/mcp/engineering-tool.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { emptyEvidence, runInCallContext } from '../src/main/mcp/call-context.js';
import { setCurrentWorkspace } from '../src/main/workspace.js';
import { initEngineeringStore } from '../src/cos-erp-db/engineering/store.js';
import { initEngineeringPerformance } from '../src/cos-erp-db/engineering/performance.js';
import { initKnowledgeStore } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore } from '../src/cos-erp-db/knowledge/process-store.js';
import { initIncidentOutcomeStore } from '../src/cos-erp-db/knowledge/outcome-store.js';
import { initIncidentPatternStore } from '../src/cos-erp-db/knowledge/pattern-store.js';
import { searchKnowledge } from '../src/cos-erp-db/knowledge/service.js';
import { resolveEngineeringProjectIdentity } from '../src/cos-erp-db/engineering/lineage.js';

const root = process.env.COS_LINKQ_P5_ROOT;
const workbook = process.env.COS_LINKQ_P5_WORKBOOK;
const output = process.env.COS_LINKQ_P5_OUTPUT;
const hash = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

// Opt-in real input evaluation. This is a single-agent, read-only pre-code scenario,
// using the production registered handler, not the installed app or a second model.
// Only the local call attribution and isolated store are supplied by this test driver.
it.skipIf(!root || !workbook || !output)('P5 reads real Nam Hung visible workbook and source; unresolved implementation must not pass', async () => {
  const real = await fs.realpath(root!);
  const xlsx = await fs.realpath(workbook!);
  const out = path.resolve(output!);
  if (out.toLowerCase().startsWith(real.toLowerCase() + path.sep)) throw new Error('Keep acceptance artifacts outside the customer workspace.');
  await fs.mkdir(out, { recursive: true });
  const isolated = await fs.mkdtemp(path.join(out, 'store-'));
  initEngineeringStore(isolated);
  initEngineeringPerformance(isolated);
  initKnowledgeStore(isolated);
  initBusinessProcessStore(isolated);
  initIncidentOutcomeStore(isolated);
  initIncidentPatternStore(isolated);
  const server = new McpServer({ name: 'P5 Nam Hung isolated acceptance', version: '1' });
  const roots = [{ name: 'namhung', path: real }, { name: 'downloads', path: path.dirname(xlsx) }];
  const reg = createRegistrar(server, {
    roots, caps: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: false },
    exposedCaps: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: false },
    readOnly: false, sessionTools: false, agentTools: false
  }, 'core');
  let invoke!: (args: any) => Promise<ToolResult>;
  let schema: any;
  reg.register = ((_name: string, declaration: any, handler: (args: any) => Promise<ToolResult>) => {
    schema = declaration.inputSchema; invoke = handler;
  }) as typeof reg.register;
  registerEngineeringTool(reg);
  const events: Array<{ action: string; elapsedMs: number; error: boolean }> = [];
  const save = (name: string, value: unknown) => fs.writeFile(path.join(out, name), JSON.stringify(value, null, 2), 'utf8');
  const call = async (action: string, item?: unknown, extra: Record<string, unknown> = {}) => {
    const start = performance.now();
    const input = schema.parse({ action, ...(item === undefined ? {} : { item: JSON.stringify(item) }), ...extra });
    const reply = await runInCallContext({
      startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: true,
      caller: { transportKey: null, requestId: 'p5-isolated', conversationId: 'p5-isolated-namhung' },
      outcome: null, evidence: emptyEvidence()
    }, async () => {
      expect(setCurrentWorkspace({ virtual: '/namhung', real })).toBe(true);
      return invoke(input);
    });
    events.push({ action, elapsedMs: Math.round(performance.now() - start), error: Boolean(reply.isError) });
    return reply;
  };
  const ok = async (action: string, item?: unknown, extra?: Record<string, unknown>): Promise<any> => {
    const reply = await call(action, item, extra);
    if (reply.isError) throw new Error(JSON.stringify(reply.content));
    return reply.structuredContent;
  };
  const files = ['Modules/LinkQ.Lists/DmMay/frmDmMay.cs', 'Modules/LinkQ.Lists/DmMay/frmDmMay_Edit.cs',
    'Modules/LinkQ.Lists/DmMay/frmDmMay_Edit.Designer.cs', 'Modules/LinkQ.Lists/frmView.cs', 'Modules/LinkQ.Lists/LinkQ.Lists.csproj'];
  const snapshot = async () => Object.fromEntries(await Promise.all(files.map(async file => [file, await hash(path.join(real, file))])));
  const before = await snapshot();
  const workbookHash = await hash(xlsx);
  try {
    const identity = await resolveEngineeringProjectIdentity(real, { profile: 'generic' });
    expect(identity.profile).toBe('linkq');
    const taskKey = 'p5-namhung-machine';
    const workbookPath = '/downloads/' + path.basename(xlsx);
    const prepared = await ok('prepare', {
      taskKey, goal: 'TLGP Nam Hưng — Danh mục máy: bổ sung mã công đoạn phục vụ sinh mã máy; phân tích và chốt phạm vi trước sửa.',
      requirements: ['Đọc sheet Danh mục máy và các sheet liên quan; xác minh khóa công đoạn, độ dài, quy tắc sinh mã và downstream trước DDL/C#.'],
      workbookPaths: [workbookPath], analogueQuery: 'public override void Load enuEdit FormCheckValid Common.ScaterMemvar Common.GatherMemvar DataTool.SQLUpdate LoadLayout',
      analogueTargetPaths: ['/namhung/Modules/LinkQ.Lists/DmMay/frmDmMay.cs', '/namhung/Modules/LinkQ.Lists/DmMay/frmDmMay_Edit.cs'],
      analogueScope: '/namhung/Modules/LinkQ.Lists'
    }, { profile: 'generic' });
    expect(prepared.implementationContractPolicy.required).toBe(true);
    expect(prepared.qualityChecklistPolicy.criteria).toHaveLength(30);
    const analoguePaths = prepared.analogues.candidates.map((c: any) => c.locator.path as string);
    expect(analoguePaths.length).toBeGreaterThanOrEqual(3);
    expect(analoguePaths.every((p: string) => p.startsWith('/namhung/Modules/LinkQ.Lists/') && !/DmMay\/|\.Designer\.cs|\/frm(?:Edit|View)\.cs$/i.test(p))).toBe(true);
    expect(prepared.limitations.some((s: string) => s.includes('binary content skipped') || s.includes('source byte budget reached'))).toBe(false);
    await save('prepare.json', prepared);
    console.log('P5 prepare done; ' + prepared.workbookContexts[0].sheets.length + ' visible sheets');
    const inventory = await ok('workbook_inspect', { mode: 'inventory', path: workbookPath, taskKey });
    expect(inventory.sourceHash).toBe(workbookHash);
    await save('inventory.json', inventory);
    const blocks: any[] = [];
    const complete = new Map<number, string>();
    let cursor: any = { sheetIndex: 0, offset: 0 };
    let pages = 0;
    while (cursor) {
      if (++pages > 200) throw new Error('Scan cursor did not converge.');
      const page = await ok('workbook_inspect', { mode: 'scan', path: workbookPath, taskKey, sourceHash: workbookHash, ...cursor });
      for (const block of page.blocks) {
        const old = complete.get(block.sheetIndex) ?? '';
        expect(old.length).toBe(block.offset);
        complete.set(block.sheetIndex, old + block.text);
        blocks.push({ name: block.name, sheetIndex: block.sheetIndex, offset: block.offset, complete: block.complete, visualCount: block.visualCount });
      }
      cursor = page.next;
      console.log('P5 scan page ' + pages + '; next=' + JSON.stringify(cursor));
    }
    expect(complete.size).toBe(inventory.visible.length);
    for (let index = 0; index < inventory.visible.length; index++) {
      expect(blocks.filter(b => b.sheetIndex === index).at(-1)?.complete).toBe(true);
      await fs.writeFile(path.join(out, 'sheet-' + String(index + 1).padStart(2, '0') + '.txt'), complete.get(index)!, 'utf8');
    }
    await save('scan-pages.json', blocks);
    const detail = await ok('workbook_inspect', { mode: 'sheet', path: workbookPath, taskKey, sourceHash: workbookHash, sheet: 'Danh mục máy' });
    expect(detail.text).toContain('Ma_Cong_Doan: Varchar(5)');
    await save('machine-detail.json', detail);
    const pictures: any[] = [];
    // Capture every visible embedded picture, not just counts. Semantic inspection is separate.
    for (const summary of prepared.workbookContexts[0].sheets.filter((s: any) => s.visualCount > 0)) {
      let visualOffset: number | null = 0;
      while (visualOffset !== null) {
        const sheet = await ok('workbook_inspect', { mode: 'sheet', path: workbookPath, taskKey, sourceHash: workbookHash, sheet: summary.name, visualOffset });
        for (const v of sheet.visuals) {
          if (v.kind !== 'picture') { pictures.push({ sheet: summary.name, visual: v, delivered: false, reason: 'Requires semantic/native layout inspection' }); continue; }
          const reply = await call('workbook_inspect', { mode: 'picture', path: workbookPath, taskKey, sourceHash: workbookHash, sheet: summary.name, visualId: v.id });
          if (reply.isError) { pictures.push({ sheet: summary.name, visual: v, delivered: false, reason: reply.content }); continue; }
          const part = reply.content.find(c => c.type === 'image');
          if (!part || part.type !== 'image') throw new Error('Picture reply missing image bytes');
          const bytes = Buffer.from(part.data, 'base64');
          const digest = createHash('sha256').update(bytes).digest('hex');
          expect(digest).toBe(v.assetHash);
          const filename = 'picture-' + v.id + (part.mimeType === 'image/jpeg' ? '.jpg' : '.png');
          await fs.writeFile(path.join(out, filename), bytes);
          pictures.push({ sheet: summary.name, visual: v, delivered: true, filename, digest });
        }
        visualOffset = sheet.nextVisualOffset;
      }
    }
    await save('visuals.json', pictures);
    const beforeDecision = (await ok('task_get', undefined, { items: [taskKey] })).tasks[0];
    const questions = [
      'Danh mục máy S5 VARCHAR(5) không chứa được Tay_01, Can_01, MaKem_01, MaMau_01 ở Danh mục công đoạn. Chốt khóa con/cha/Ky_Hieu và độ dài thống nhất.',
      'Danh mục máy S4 chưa có công thức sinh Ma_May; NVL tôn kẽm AP9:AP12 mô tả sinh mã thành phẩm, không phải sinh mã máy.',
      'Xác nhận mapping máy hiện hữu, New/Copy, và quy tắc đổi công đoạn không làm thay đổi lịch sử chứng từ.'
    ];
    const taskBefore = await ok('task_put', { key: taskKey, expectedRevision: beforeDecision.revision,
      openQuestions: [...beforeDecision.openQuestions, ...questions] });
    // Submit a syntactically valid plan while decisions remain pending. The
    // handler must reject it before database capture or any implementation.
    const note = 'P5 negative probe only; not an approved implementation.';
    const section = { disposition: 'not_applicable', detail: note };
    const rejected = await call('contract_put', { taskKey, expectedRevision: taskBefore.revision, plan: {
      mode: 'existing_extension', owningProject: '/namhung/Modules/LinkQ.Lists/LinkQ.Lists.csproj', runtime: 'net48', tfvc: note,
      sourceEvidence: [{ path: '/namhung/Modules/LinkQ.Lists/DmMay/frmDmMay.cs', role: 'target', note }],
      database: { status: 'not_applicable', reason: note }, businessFlow: note, preservedBehavior: note,
      layerDecisions: { metadata: section, sql: section, csharp: section, sharedFramework: section },
      form: { kind: 'none', reason: note }, style: { naming: note, comments: note, sql: note, reuse: note },
      additions: [], sqlDelivery: { kind: 'none', reason: note }, files: [], validation: [note], workbookReview: []
    } });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toContain('outstanding task questions');
    await save('rejected-contract.json', { questions, reply: rejected.content });
    const noContract = await ok('contract_check', { taskKey, phase: 'before' });
    expect(noContract.status).toBe('blocked');
    const gate = await ok('quality_gate', undefined, { items: [taskKey] });
    expect(gate.status).toBe('blocked');
    expect(gate.linkqChecklist.rows).toHaveLength(30);
    expect(gate.assurance.machineVerified).toBe(false);
    expect(gate.linkqChecklist.complete).toBe(false);
    await save('preflight-gate.json', gate);
    await save('task.json', taskBefore);
    await save('run.json', { identity, real, workbookHash, pages, visible: inventory.visible.length,
      excludedCount: inventory.excludedCount, pictures: pictures.length, noContract, gate: gate.status,
      counts: gate.linkqChecklist.counts, events });

    // Positive control on the same genuine source: a narrow, read-only
    // investigation, independent of the unresolved TLGP change.
    const positiveKey = 'p5-namhung-save-investigation';
    const requirement = 'Xác định từ source hiện tại đường lưu và việc có được đổi mã máy khi Edit; không triển khai thay đổi.';
    const targetPath = '/namhung/Modules/LinkQ.Lists/DmMay/frmDmMay_Edit.cs';
    const callerPath = '/namhung/Modules/LinkQ.Lists/DmMay/frmDmMay.cs';
    const projectPath = '/namhung/Modules/LinkQ.Lists/LinkQ.Lists.csproj';
    const basePath = '/namhung/Modules/LinkQ.Lists/frmView.cs';
    const positive = await ok('prepare', { taskKey: positiveKey, goal: requirement, requirements: [requirement],
      analogueQuery: 'public override void Load enuEdit FormCheckValid Common.ScaterMemvar Common.GatherMemvar DataTool.SQLUpdate LoadLayout',
      analogueTargetPaths: [targetPath, callerPath], analogueScope: '/namhung/Modules/LinkQ.Lists' });
    const targetText = await fs.readFile(path.join(real, files[1]!), 'utf8');
    const callerText = await fs.readFile(path.join(real, files[0]!), 'utf8');
    expect(targetText).toContain('Common.GatherMemvar(this, ref drEdit)');
    expect(targetText).toContain('strMa_Old.Trim().Equals(drEdit["Ma_May"])');
    expect(targetText).toContain('DataTool.SQLUpdate(enuNew_Edit, "L81DMMAY", ref drEdit)');
    expect(callerText).toContain('GetAutoCode');
    const currentHits = await searchKnowledge({ scope: positive.knowledgeScope, query: 'strMa_Old Ma_May DataRowVersion.Original',
      kinds: ['source'], limit: 5, candidateFilter: evidence => evidence.locator.path === targetPath });
    expect(currentHits.hits.length).toBeGreaterThan(0);
    const hit = currentHits.hits[0]!;
    const sourceRef = { evidenceId: hit.evidenceId, contentHash: hit.contentHash, relation: 'supports',
      origin: 'current_project', referenceRootIdentity: null };
    const candidates = positive.analogues.candidates as Array<{ evidenceId: string; contentHash: string; locator: { path: string } }>;
    expect(candidates.length).toBeGreaterThanOrEqual(3);
    for (const candidate of candidates) {
      const source = await fs.readFile(path.join(real, candidate.locator.path.slice('/namhung/'.length)), 'utf8');
      expect(source).toContain('DataTool.SQLUpdate');
    }
    const conclusion = 'frmDmMay_Edit.Save gathers values, validates, updates L81DMMAY; Edit compares original Ma_May and refuses changing it. New/Copy generation is in frmDmMay before editor Load. Other native editors may call SQLChangeID; do not copy that business behavior to this target.';
    const reviewed = await ok('task_put', { key: positiveKey, expectedRevision: positive.task.revision,
      openQuestions: [], solutionReviewStatus: 'reviewed', solutionReviewSummary: conclusion,
      requirementComparisons: [{ requirement, status: 'existing', currentEvidence: [sourceRef], referenceEvidence: [],
        findingKeys: [], proposedDisposition: 'keep', note: conclusion }],
      analogueAssessments: candidates.map(c => ({ evidenceId: c.evidenceId, contentHash: c.contentHash,
        classification: 'convention', note: 'Native list editor lifecycle; SQLChangeID in other editors is not authority to change the machine key.' })),
      deliberationStatus: 'not_required', deliberationSummary: 'Only read the current source and report observed behavior; no customer business decision or implementation.',
      decisions: ['Investigation only. Preserve existing behavior; database runtime and changes are outside this positive control.']
    });
    const onlyRead = { disposition: 'not_applicable', detail: 'Investigation only, no file or database changes.' };
    const positivePlan = {
      mode: 'investigation', owningProject: projectPath, runtime: 'LinkQ.Lists.csproj TargetFrameworkVersion v4.8.',
      tfvc: 'Manual TFVC status of DmMay reported no pending changes; key target hashes checked before/after.',
      sourceEvidence: [
        { path: targetPath, role: 'target', note: conclusion },
        { path: targetPath, role: 'tfvc', note: 'Read-only target observed; TFVC status checked separately.' },
        { path: callerPath, role: 'caller', note: 'New/Copy GetAutoCode; Load and isAccept lifecycle.' },
        { path: basePath, role: 'caller', note: 'Native GetColumnZone/GetAutoCode helper.' },
        { path: projectPath, role: 'runtime', note: 'Owning .NET Framework 4.8 project.' },
        ...candidates.map(c => ({ path: c.locator.path, role: 'analogue', classification: 'convention',
          note: 'Read native editor save lifecycle; differing key behavior is not copied.' }))
      ],
      database: { status: 'not_applicable', reason: 'This separate test investigates source-only edit restrictions, not DB schema or runtime.' },
      businessFlow: conclusion, preservedBehavior: 'No changes.',
      layerDecisions: { metadata: onlyRead, sql: onlyRead, csharp: onlyRead, sharedFramework: onlyRead },
      form: { kind: 'none', reason: 'No form changes in source-only investigation.' },
      style: { naming: 'Existing names unchanged.', comments: 'No edits.', sql: 'No SQL execution.', reuse: 'Native Common/DataTool/frmView.' },
      additions: [], sqlDelivery: { kind: 'none', reason: 'No SQL changes.' }, files: [],
      validation: ['Inspect exact Save and caller source; no build/runtime claim.'], workbookReview: []
    };
    const positiveContract = await ok('contract_put', { taskKey: positiveKey, expectedRevision: reviewed.revision, plan: positivePlan });
    expect(positiveContract.status).toBe('ready_for_implementation');
    const positiveBefore = await ok('contract_check', { taskKey: positiveKey, phase: 'before' });
    const positiveAfter = await ok('contract_check', { taskKey: positiveKey, phase: 'after' });
    expect(positiveBefore.status).toBe('ready_for_implementation');
    expect(positiveAfter.status).toBe('review_ready');
    const src = (p: string, locator: string) => ({ kind: 'source', path: p, locator });
    const taskAnchor = (section: string, locator: string) => ({ kind: 'task', section, locator });
    const row = (id: string, note: string, evidence: unknown[]) => ({ id, status: 'reviewed', note, evidence });
    const analogueAnchors = candidates.map(c => src(c.locator.path, 'Load/Save and DataTool.SQLUpdate'));
    const assessments = [
      row('Q01', 'Exact Nam Hung owning project and DmMay source.', [src(projectPath, 'TargetFrameworkVersion and Compile items'), src(targetPath, 'frmDmMay_Edit')]),
      row('Q02', '.NET Framework 4.8, synchronous WinForms override Load/Save.', [src(projectPath, 'TargetFrameworkVersion'), src(targetPath, 'Load and Save')]),
      row('Q04', 'Same module, independent existing list editors; no foreign donor.', analogueAnchors),
      row('Q05', 'Manual TFVC status before investigation reported no pending changes; source hashes unchanged.', [src(targetPath, 'TFVC status DmMay and target hash')]),
      row('Q08', 'Source-only scope: caller creates code before opening editor, no change to downstream.', [src(callerPath, 'Edit/GetAutoCode'), src(targetPath, 'Load/Save')]),
      row('Q09', conclusion, [src(targetPath, 'Save edit original-code comparison'), src(callerPath, 'Edit/Copy/Cancel')]),
      row('Q10', 'Distinguish observed source from proposed change; no runtime guarantee.', [taskAnchor('requirements', requirement), src(targetPath, 'Save')]),
      row('Q11', conclusion, [src(callerPath, 'Edit'), src(targetPath, 'Save')]),
      row('Q12', 'Independent same-module editors classified; do not copy SQLChangeID rule to DmMay.', analogueAnchors),
      row('Q13', 'Current metadata-driven LoadLayout/GetColumnZone and DataTool persistence; no new mechanism.', [src(targetPath, 'constructor/Save'), src(basePath, 'GetColumnZone/GetAutoCode')]),
      row('Q15', 'No changed files; only inspect current caller and save lifecycle.', [taskAnchor('impact', 'No implementation delta'), src(callerPath, 'Edit')]),
      row('Q16', 'Only source inspection, no material alternative implementation.', [taskAnchor('deliberation', 'not_required rationale')]),
      row('Q17', 'No unresolved decision for this independent source-only question.', [taskAnchor('decisions', 'Investigation only')]),
      row('Q18', 'No implementation; preserve existing Common/DataTool/native form boundaries.', [src(targetPath, 'Save'), src(basePath, 'GetAutoCode')]),
      row('Q30', 'Source investigation only; no build, deployment, ERP runtime or user acceptance claimed.', [taskAnchor('delivery', 'Read-only source report')])
    ];
    await ok('checklist_put', { taskKey: positiveKey, expectedRevision: positiveContract.task.revision, assessments });
    const positiveGate = await ok('quality_gate', undefined, { items: [positiveKey] });
    await save('positive-investigation.json', { conclusion, positiveBefore, positiveAfter, gate: positiveGate });
    expect(positiveGate.status).toBe('pass');
    expect(positiveGate.linkqChecklist.delivery).toBe('investigation_reviewed');
    expect(positiveGate.assurance.machineVerified).toBe(false);
  } finally {
    const after = await snapshot();
    await save('source-integrity.json', { before, after, unchanged: JSON.stringify(before) === JSON.stringify(after),
      workbookBefore: workbookHash, workbookAfter: await hash(xlsx) });
    expect(after).toEqual(before);
    expect(await hash(xlsx)).toBe(workbookHash);
    await server.close();
  }
}, 600_000);
