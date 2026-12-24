import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { indexKnowledge, resetKnowledgeSearchCacheForTests } from '../src/cos-erp-db/knowledge/service.js';
import { initKnowledgeStore, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

// Opt-in reproducible microbenchmark; no production files, DB or quality gates are changed.
it.skipIf(process.env.COS_INDEX_BENCHMARK !== '1')('measures strict reindex on unchanged and edited source', async () => {
  const directory = await makeTempDir('cos-index-benchmark-');
  const workspace = path.join(directory, 'workspace');
  try {
    await fs.mkdir(workspace);
    const count = 1200;
    for (let offset = 0; offset < count; offset += 40) {
      await Promise.all(Array.from({ length: Math.min(40, count - offset) }, (_, i) => {
        const number = offset + i;
        const content = Array.from({ length: 240 }, (_, line) =>
          `// Implementation ${number} rule ${line}: validate the existing document contract and preserve results.`).join('\n');
        return fs.writeFile(path.join(workspace, `Form${number}.cs`), content, 'utf8');
      }));
    }
    initKnowledgeStore(path.join(directory, 'user-data'));
    const roots = [{ name: 'workspace', path: workspace }];
    const request = { scope: 'strict-benchmark', sources: [{ kind: 'source' as const, path: '/workspace' }], mode: 'incremental' as const };
    const first = await indexKnowledge(request, roots);
    const timings: number[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await indexKnowledge(request, roots);
      expect(result.generation).toBe(first.generation);
      expect(result.counts).toMatchObject({ added: 0, updated: 0, removed: 0 });
      expect(result.telemetry?.sourceHashesComputed).toBe(count);
      timings.push(result.elapsedMs);
    }
    await fs.appendFile(path.join(workspace, 'Form0.cs'), '\n// Changed implementation rule.', 'utf8');
    const changed = await indexKnowledge(request, roots);
    expect(changed.generation).not.toBe(first.generation);
    expect(changed.counts.updated + changed.counts.added).toBeGreaterThan(0);
    expect(changed.telemetry?.sourceHashesComputed).toBe(count);
    console.log(JSON.stringify({ count, evidence: first.counts.evidence, coldMs: first.elapsedMs,
      strictUnchangedMs: timings, medianMs: [...timings].sort((a, b) => a - b)[1], changedMs: changed.elapsedMs }));
  } finally {
    resetKnowledgeSearchCacheForTests();
    resetKnowledgeStoreForTests();
    await removeTempDir(directory);
  }
}, 120_000);
