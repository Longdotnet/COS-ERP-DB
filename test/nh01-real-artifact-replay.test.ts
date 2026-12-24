import { promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { nativePathIdentity } from '../src/main/sandbox.js';
import { knowledgeSha256 } from '../src/cos-erp-db/knowledge/evidence.js';
import { engineeringLineageKey, type ResolvedEngineeringLineage } from '../src/cos-erp-db/engineering/lineage.js';
import { engineeringTaskReviewInputSchema, initEngineeringStore, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore, resetBusinessProcessStoreForTests } from '../src/cos-erp-db/knowledge/process-store.js';
import { prepareEngineeringTask } from '../src/cos-erp-db/engineering/prepare-service.js';
import { getEngineeringTasks, putEngineeringTask } from '../src/cos-erp-db/engineering/task-service.js';
import { checkImplementationContract, putImplementationContract } from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import type { EngineeringImplementationPlan } from '../src/cos-erp-db/engineering/implementation-contract.js';
import { assertReadOnlySql, type DatabaseActionInput, type DatabaseQueryOutput } from '../src/main/database/service.js';
import type { Root } from '../src/shared/types.js';

// Opt-in replay of user-authorized local artifacts. No live database, customer workspace,
// workbook review claim, model inference, or production app configuration is involved.
const replayDir = process.env.COS_NH01_REPLAY_DIR;
const files = ['BACKUP', 'NEW', 'HOAN_TAC', 'VERIFY'].map(name => 'NH_01_MRP_DanhMuc_' + name + '.sql');

it.skipIf(!replayDir)('replays actual NH_01 artifacts through the current Core contract with a captured catalog', async () => {
  const inputDir = replayDir!;
  const catalog = JSON.parse(await fs.readFile(path.join(inputDir, 'catalog.json'), 'utf8'));
  expect(catalog.database).toBe('L60NAMHUNG');
  expect(catalog.object.rows[0].ObjectType.trim()).toBe('U');
  expect(catalog.columns.rows.find((r: { name: string }) => r.name === 'Ma_May')).toMatchObject({ type_name: 'varchar', max_length: 20, is_nullable: false });
  expect(catalog.columns.rows.some((r: { name: string }) => r.name === 'Ma_Cong_Doan')).toBe(false);
  const dir = await makeTempDir('cos-nh01-replay-');
  const target = path.join(dir, 'Source-Control-Mapping', 'NamHung');
  const vp = '/project/Source-Control-Mapping/NamHung';
  const roots: Root[] = [{ name: 'project', path: dir }];
  const calls: { action: string; elapsedMs: number }[] = [];
  const checks: { arm: string; elapsedMs: number; status: string; blockers: string[]; catalogReads: number }[] = [];
  let catalogReads = 0;
  async function query(input: DatabaseActionInput): Promise<DatabaseQueryOutput> {
    if (input.action !== 'query' || input.connection !== 'frozen-nh01') throw new Error('Replay accepts only the frozen catalog connection.');
    assertReadOnlySql(input.sql);
    catalogReads++;
    let rows;
    if (input.sql.includes('SERVERPROPERTY')) rows = [{ DatabaseName: catalog.database, ServerName: 'REPLAY-FROZEN-IDENTITY' }];
    else if (input.sql.includes('sys.sql_modules') && input.sql.includes("N'L81DMMAY'")) rows = catalog.object.rows;
    else if (input.sql.includes('cc.definition') && input.sql.includes("N'L81DMMAY'")) rows = catalog.columns.rows;
    else if (input.sql.includes('AS ConstraintName') && input.sql.includes("N'L81DMMAY'")) {
      rows = catalog.constraints.rows.filter((r: { ConstraintName: string }) => input.sql.includes("N'" + r.ConstraintName.replaceAll("'", "''") + "'"));
    } else throw new Error('Unexpected replay catalog query: ' + input.sql);
    return { action: 'query', connection: 'frozen-nh01', database: catalog.database, columns: [], rows, rowCount: rows.length, elapsedMs: 0, truncated: false };
  }
  async function timed<T>(action: string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try { return await fn(); } finally { calls.push({ action, elapsedMs: Math.round((performance.now() - start) * 100) / 100 }); }
  }
  try {
    await fs.mkdir(target, { recursive: true });
    // This file is the exact read-only query captured for the existing table,
    // deliberately excluded from implementation analogue discovery.
    await fs.writeFile(path.join(target, 'catalog.sql'), catalog.columns.sql);
    // A synthetic LinkQ project marker establishes the mapped-project fixture;
    // it is not customer source and is not used as implementation evidence.
    await fs.writeFile(path.join(target, 'LinkQ.Modules.Replay.csproj'), '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>');
    initEngineeringStore(path.join(dir, 'data'));
    initKnowledgeStore(path.join(dir, 'data'));
    initBusinessProcessStore(path.join(dir, 'data'));
    const rootIdentity = knowledgeSha256(nativePathIdentity(target));
    const resolved: ResolvedEngineeringLineage = { workspace: { virtual: vp, real: target }, lineage: {
      key: engineeringLineageKey(rootIdentity, 'linkq', 'net48'), rootIdentity, projectId: null,
      profile: 'linkq', runtimeFamily: 'net48', sourceRevision: null
    } };
    const taskKey = 'nh01-artifact-replay';
    const prepared = await timed('prepare', () => prepareEngineeringTask(resolved, {
      taskKey, goal: 'Replay the historical NH_01 SQL delivery; do not certify customer behavior.',
      analogueQuery: 'L81DMMAY', analogueTargetPaths: [vp + '/catalog.sql'], analogueKind: 'sql'
    }, roots));
    expect(prepared.implementationContractPolicy.required).toBe(true);
    expect(prepared.analogues.candidates).toHaveLength(0);
    expect(prepared.solutionReviewPolicy.requestSchema).toBeDefined();
    // This is a test of the pre-code transport and SQL gate, not a TLGP semantic review.
    const review = engineeringTaskReviewInputSchema.parse({
      key: taskKey, expectedRevision: prepared.task.revision, openQuestions: [],
      deliberationStatus: 'not_required', deliberationSummary: 'Replay only; inspect the same frozen SQL delivery and catalog.',
      deliberationQuestion: '', deliberationTriggers: [], solutionOptions: [], selectedOptionKey: null
    });
    const reviewed = await timed('task_put(review)', () => putEngineeringTask(resolved.lineage, review));
    const note = 'Offline replay of actual artifacts and captured metadata; no customer source or database changes.';
    const na = { disposition: 'not_applicable' as const, detail: note };
    const plan: EngineeringImplementationPlan = {
      mode: 'sql_only', owningProject: null, runtime: 'net48 historical project; no C# in slice', tfvc: 'Isolated replay only, no TFVC check-in.',
      sourceEvidence: [{ path: vp + '/catalog.sql', role: 'target', note }, { path: vp + '/catalog.sql', role: 'tfvc', note }],
      analogueException: 'Frozen live catalog evidence; no independent SQL implementation sources in this test workspace.',
      database: { status: 'required', connections: [{ connection: 'frozen-nh01', expectedDatabase: catalog.database, role: 'target', reason: note }],
        objects: [{ connection: 'frozen-nh01', schema: 'dbo', name: 'L81DMMAY', reason: note }], contract: note },
      businessFlow: note, preservedBehavior: note, layerDecisions: { metadata: na, sql: { disposition: 'apply', detail: note }, csharp: na, sharedFramework: na },
      form: { kind: 'none', reason: note }, style: { naming: note, comments: note, sql: note, reuse: note },
      additions: [], sqlDelivery: { kind: 'scripts', backup: vp + '/' + files[0], newScript: vp + '/' + files[1], rollback: files[2]!, verification: files[3]! },
      files: files.map(file => ({ path: vp + '/' + file, action: 'create', layer: 'sql', reason: note })),
      validation: ['Check actual historical artifacts and independent static verification.'], workbookReview: []
    };
    const admitted = await timed('contract_put', () => putImplementationContract(resolved, { taskKey, expectedRevision: reviewed.revision, plan }, roots, query));
    const checkBefore = await timed('contract_check(before)', () => checkImplementationContract(resolved, admitted.task, roots, 'before', query));
    expect(checkBefore).toMatchObject({ status: 'ready_for_implementation', blockers: [] });
    for (const file of files) await fs.copyFile(path.join(inputDir, 'before', file), path.join(target, file));
    await timed('task_put(changedFiles)', () => putEngineeringTask(resolved.lineage, { key: taskKey, changedFiles: files }));
    const task = (await getEngineeringTasks(resolved.lineage, [taskKey]))[0]!;
    // Alternate arms across three pairs; compare the same four artifacts in one captured contract.
    for (const arm of ['before', 'after', 'after', 'before', 'before', 'after']) {
      for (const file of files) await fs.copyFile(path.join(inputDir, arm, file), path.join(target, file));
      const start = performance.now();
      const oldReads = catalogReads;
      const result = await checkImplementationContract(resolved, task, roots, 'after', query);
      checks.push({ arm, elapsedMs: Math.round((performance.now() - start) * 100) / 100, ...result, catalogReads: catalogReads - oldReads });
      if (arm === 'before') {
        expect(result.status).toBe('blocked');
        const style = result.blockers.filter(b => b.includes('LINKQ_SQL_NATIVE_STYLE'));
        expect(style).toHaveLength(3);
        for (const name of ['PK_L14DMCONGDOAN', 'PK_L14DMTYLEMA', 'DF_L81DMMAY_Ma_Cong_Doan']) expect(style.join(' ')).toContain(name);
        expect(result.blockers).toHaveLength(3);
      } else expect(result).toMatchObject({ status: 'review_ready', blockers: [] });
    }
    const metrics = { kind: 'offline-current-core-contract-replay', liveDatabase: false, semanticReview: false, modelInvocations: 0, calls, checks };
    await fs.writeFile(path.join(inputDir, 'core-replay-metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
    console.log(JSON.stringify(metrics));
  } finally {
    resetEngineeringStoreForTests();
    resetKnowledgeStoreForTests();
    resetBusinessProcessStoreForTests();
    await removeTempDir(dir);
  }
}, 120_000);
