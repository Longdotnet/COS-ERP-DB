import { promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { discoverNativeReuse, nativeDeclarationCandidates, privateStaticMethods, requestedNativeSymbols, undeclaredNativeHelpers } from '../src/cos-erp-db/engineering/linkq-native-reuse.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { indexKnowledge } from '../src/cos-erp-db/knowledge/service.js';
import { designerText } from '../src/cos-erp-db/engineering/linkq-form-style.js';
import { nativePathIdentity } from '../src/main/sandbox.js';
import { knowledgeSha256 } from '../src/cos-erp-db/knowledge/evidence.js';
import { engineeringKnowledgeScope, engineeringLineageKey } from '../src/cos-erp-db/engineering/lineage.js';
import { initEngineeringStore, resetEngineeringStoreForTests } from '../src/cos-erp-db/engineering/store.js';
import { discoverRelatedTaskHistory } from '../src/cos-erp-db/engineering/review-history.js';

it('uses native search vocabulary without treating comments, calls, or strings as declarations', () => {
  expect(requestedNativeSymbols('Tra cứu, phân quyền, sao chép dữ liệu, sinh số chứng từ')).toEqual(
    expect.arrayContaining(['AutoFilter', 'CheckPermission', 'CopyDataRow', 'TinhSoCt', 'DataTool', 'SQLExec']));
  const code = [
    '/*',
    'public static void CopyDataRow() {}',
    '*/',
    'public class Common {',
    '  public static void CopyDataRow(DataRow source, ref DataRow target) {}',
    '  private static void Custom() {}',
    '  private void Save() { Common.CopyDataRow(); }',
    '}'
  ].join('\n');
  expect(nativeDeclarationCandidates(code, ['CopyDataRow'])).toEqual([
    { symbol: 'CopyDataRow', line: 5, declaration: 'public static void CopyDataRow(DataRow source, ref DataRow target) {}' }
  ]);
  expect(privateStaticMethods(code)).toEqual(['Custom']);
  expect(undeclaredNativeHelpers(['Custom'], ['Custom', 'NewHelper'], [])).toEqual(['NewHelper']);
  expect(undeclaredNativeHelpers([], ['NewHelper'], ['Common.NewHelper'])).toEqual([]);
});

it('returns exact current project declaration lines and excludes stale index evidence', async () => {
  const dir = await makeTempDir('cos-native-reuse-');
  const target = path.join(dir, 'Customer');
  const libraries = path.join(target, 'Libraries');
  const file = path.join(libraries, 'Common.cs');
  const roots = [{ name: 'project', path: dir }];
  try {
    await fs.mkdir(libraries, { recursive: true });
    await fs.writeFile(file, '\n\npublic class Common {\n public static void CopyDataRow() {}\n}');
    initKnowledgeStore(path.join(dir, 'data'));
    await indexKnowledge({ scope: 'fixture', sources: [{ kind: 'source', path: '/project/Customer' }] }, roots);
    const args = ['fixture', 'CopyDataRow', roots, { virtual: '/project/Customer', real: target }] as const;
    const result = await discoverNativeReuse(...args);
    expect(result.candidates).toEqual([expect.objectContaining({ path: '/project/Customer/Libraries/Common.cs', symbol: 'CopyDataRow', line: 4 })]);
    await fs.writeFile(file, '\npublic class Common {}');
    const stale = await discoverNativeReuse(...args);
    expect(stale.candidates).toEqual([]);
    expect(stale.unresolved).toContain('CopyDataRow');
    expect(stale.coverage.staleFiles).toBe(1);
  } finally { resetKnowledgeStoreForTests(); await removeTempDir(dir); }
});

const actualRoot = process.env.COS_NAMHUNG_NATIVE_REPLAY_ROOT;
it.skipIf(!actualRoot)('replays exact Nam Hung Core and NH06 source on an isolated read-only capture', async () => {
  const dir = await makeTempDir('cos-namhung-native-replay-');
  const target = path.join(dir, 'Customer');
  const roots = [{ name: 'project', path: dir }];
  const relativeFiles = [
    'Libraries/LinkQ.Systems.Commons/Commons/Common.cs',
    'Libraries/LinkQ.Systems.Data/DataTool.cs',
    'Libraries/LinkQ.Systems.Data/SQLExec.cs',
    'Libraries/LinkQ.Systems.Librarys/Controls/AutoFilter.cs',
    'Libraries/LinkQ.Systems.Librarys/Controls/AutoFilterForGrid.cs',
    'Libraries/LinkQ.Systems.Librarys/Controls/dgvControl.cs',
    'Modules/LinkQ.NamHung/SanXuat/frmSXTonKem_Edit.cs'
  ];
  try {
    for (const relative of relativeFiles) {
      const dest = path.join(target, relative);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(path.join(actualRoot!, relative), dest);
    }
    initKnowledgeStore(path.join(dir, 'data'));
    await indexKnowledge({ scope: 'namhung-replay', sources: [{ kind: 'source', path: '/project/Customer' }] }, roots);
    const start = performance.now();
    const result = await discoverNativeReuse('namhung-replay', 'lookup copy data grid permission DataTool SQLExec', roots, { virtual: '/project/Customer', real: target }, ['SQLExec.ExecuteReturnDt']);
    const elapsedMs = performance.now() - start;
    expect(result.candidates.map(x => x.symbol)).toEqual(expect.arrayContaining(['AutoFilter', 'AutoFilterForGrid', 'CopyDataRow', 'BuildGridView', 'CheckPermission', 'DataTool', 'SQLExec', 'ExecuteReturnDt']));
    for (const candidate of result.candidates) {
      const original = designerText(await fs.readFile(path.join(target, candidate.path.slice('/project/Customer/'.length))));
      expect(original.split(/\r?\n/)[candidate.line - 1]?.trim()).toContain(candidate.declaration);
    }
    const form = designerText(await fs.readFile(path.join(target, relativeFiles.at(-1)!)));
    const helperNames = privateStaticMethods(form);
    expect(helperNames.length).toBeGreaterThan(0);
    expect(undeclaredNativeHelpers(helperNames, [...helperNames, 'NewUnplannedHelper'], [])).toEqual(['NewUnplannedHelper']);
    console.log('NH06_NATIVE_REPLAY', JSON.stringify({ elapsedMs: Number(elapsedMs.toFixed(2)), capturedFiles: relativeFiles.length,
      candidates: result.candidates.map(c => ({ symbol: c.symbol, path: c.path, line: c.line })),
      unresolved: result.unresolved, coverage: result.coverage, existingPrivateStaticMethods: helperNames.length }));
  } finally { resetKnowledgeStoreForTests(); await removeTempDir(dir); }
});

const actualData = process.env.COS_NAMHUNG_NATIVE_REPLAY_DATA;
it.skipIf(!actualRoot || !actualData)('measures discovery and same-file review history on the actual cached Nam Hung index, without writes', async () => {
  const projectRoot = path.resolve(actualRoot!, '..', '..', '..', '..');
  const virtual = '/project/' + path.relative(projectRoot, actualRoot!).replaceAll('\\', '/');
  const roots = [{ name: 'project', path: projectRoot }];
  const rootIdentity = knowledgeSha256(nativePathIdentity(actualRoot!));
  const lineage = { rootIdentity, key: engineeringLineageKey(rootIdentity, 'linkq', 'net48'), profile: 'linkq',
    runtimeFamily: 'net48', projectId: null, sourceRevision: null };
  try {
    initKnowledgeStore(actualData!);
    initEngineeringStore(actualData!);
    const timings: number[] = [];
    let result!: Awaited<ReturnType<typeof discoverNativeReuse>>;
    for (let run = 0; run < 4; run++) {
      const start = performance.now();
      result = await discoverNativeReuse(engineeringKnowledgeScope(lineage), 'lookup copy data grid permission DataTool SQLExec',
        roots, { virtual, real: actualRoot! }, ['SQLExec.ExecuteReturnDt']);
      timings.push(Number((performance.now() - start).toFixed(2)));
    }
    const history = await discoverRelatedTaskHistory(lineage, 'native-replay-readonly', [
      virtual + '/Modules/LinkQ.NamHung/SanXuat/frmSXTonKem_Edit.cs'
    ]);
    expect(result.candidates.map(c => c.symbol)).toEqual(expect.arrayContaining(['AutoFilter', 'AutoFilterForGrid', 'CopyDataRow', 'CheckPermission']));
    expect(history.length).toBeGreaterThan(0);
    console.log('NH06_INDEX_REPLAY', JSON.stringify({ coldMs: timings[0], warmMs: timings.slice(1),
      warmMedianMs: timings.slice(1).sort((a, b) => a - b)[1], candidateCount: result.candidates.length,
      unresolved: result.unresolved, coverage: result.coverage, relatedTasks: history.map(h => h.taskKey) }));
  } finally { resetKnowledgeStoreForTests(); resetEngineeringStoreForTests(); }
});
