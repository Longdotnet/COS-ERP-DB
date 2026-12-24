import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { scanSourceTraceRoot } from '../src/cos-erp-db/investigation/source-trace.js';

const root = process.env.COS_SOURCE_TRACE_BENCHMARK_ROOT;
it.skipIf(!root)('compares serial and bounded concurrent source scan of the same real project', async () => {
  const terms = { field: '__cos_incident_unmatched_field__', table: '', consumers: ['sp_Copy_Data'] };
  const results: Array<{ batchSize: number; elapsedMs: number; fingerprint: string; searchedFiles: number; skippedFiles: number; matches: number; truncated: boolean }> = [];
  for (const batchSize of [1, 8, 8, 1]) {
    const start = performance.now();
    const result = await scanSourceTraceRoot(root!, '/benchmark', terms, { batchSize });
    results.push({ batchSize, elapsedMs: Math.round(performance.now() - start), fingerprint: createHash('sha256').update(JSON.stringify(result)).digest('hex'), searchedFiles: result.searchedFiles, skippedFiles: result.skippedFiles, matches: result.matches.length, truncated: result.truncated });
  }
  console.log(JSON.stringify({ benchmark: 'source-trace-component', results }));
  expect(new Set(results.map(result => result.fingerprint)).size).toBe(1);
}, 300_000);
