import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { expandImplementationGraph, resetImplementationGraphCacheForTests, searchImplementationGraph } from '../src/cos-erp-db/knowledge/graph-service.js';
import { initKnowledgeStore, readKnowledgeScope, resetKnowledgeStoreForTests } from '../src/cos-erp-db/knowledge/store.js';
import { initBusinessProcessStore, resetBusinessProcessStoreForTests } from '../src/cos-erp-db/knowledge/process-store.js';

// Explicitly opt in with a frozen, approved knowledge snapshot; never reads live DB or writes it.
const snapshot = process.env.COS_GRAPH_BENCH_SNAPSHOT;
const scope = process.env.COS_GRAPH_BENCH_SCOPE;
const report = process.env.COS_GRAPH_BENCH_REPORT;
const queries = ['sp_Copy_Data', 'sp_DefaultTable', 'frmVoucher_View', 'ViettelInvoiceFactory', 'Ma_Ct', 'Hóa đơn', 'L04CTHD', 'missing_nonexistent_symbol'];
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

it.skipIf(!snapshot || !scope || !report)('measures graph search and expansion on frozen LinkQ evidence, with exact result digests', async () => {
  initKnowledgeStore(snapshot!);
  initBusinessProcessStore(snapshot!);
  try {
    const knowledge = await readKnowledgeScope(scope!);
    expect(knowledge.evidence.length).toBeGreaterThan(0);
    const runs: { buildAndFirstSearchMs: number; warmQueriesMs: number; expansionMs: number; fingerprint: string }[] = [];
    for (let i = 0; i < 5; i++) {
      resetImplementationGraphCacheForTests();
      let started = performance.now();
      const first = await searchImplementationGraph(scope!, queries[0]!, 25);
      const buildAndFirstSearchMs = performance.now() - started;
      started = performance.now();
      const searches = await Promise.all(queries.slice(1).map(query => searchImplementationGraph(scope!, query, 25)));
      const warmQueriesMs = performance.now() - started;
      started = performance.now();
      const ids = [...new Set([first, ...searches].flatMap(result => result.hits.slice(0, 4).map(hit => hit.node.id)))];
      const expansions = await Promise.all(ids.map(id => expandImplementationGraph(scope!, id)));
      const expansionMs = performance.now() - started;
      runs.push({ buildAndFirstSearchMs, warmQueriesMs, expansionMs, fingerprint: digest({ first, searches, expansions }) });
    }
    expect(new Set(runs.map(run => run.fingerprint)).size).toBe(1);
    const output = { scope, generation: knowledge.generation, evidence: knowledge.evidence.length,
      databaseEvidence: knowledge.evidence.filter(item => item.kind === 'database').length,
      queries, runs, medianBuildAndFirstSearchMs: median(runs.map(run => run.buildAndFirstSearchMs)),
      medianWarmQueriesMs: median(runs.map(run => run.warmQueriesMs)), medianExpansionMs: median(runs.map(run => run.expansionMs)) };
    await fs.writeFile(report!, JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output));
  } finally {
    resetImplementationGraphCacheForTests();
    resetKnowledgeStoreForTests();
    resetBusinessProcessStoreForTests();
  }
}, 120_000);
