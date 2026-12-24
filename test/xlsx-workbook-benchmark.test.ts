import { expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { extractVisibleWorkbook, inspectVisibleWorkbookCached, readWorkbookFile, summarizeVisibleWorkbook, workbookInventory } from '../src/cos-erp-db/knowledge/xlsx-workbook.js';

// Explicitly supplied local workbook; no customer data or sheet names in benchmark output.
const workbookPath = process.env.COS_WORKBOOK_BENCHMARK_PATH;
it.skipIf(!workbookPath)('measures repeated full visible workbook extraction', async () => {
  const bytes = await readWorkbookFile(workbookPath!);
  const samples: number[] = [];
  let baseline = '';
  let count = 0;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const result = extractVisibleWorkbook(bytes);
    samples.push(performance.now() - start);
    const summary = JSON.stringify({
      inventory: result.inventory,
      sheets: result.sheets.map(s => ({ name: s.name, meaningfulCells: s.meaningfulCells, visualCount: s.visuals.length, limitations: s.limitations.slice(0, 5) }))
    });
    if (i === 0) baseline = summary;
    else expect(summary).toBe(baseline);
    count = result.sheets.length;
  }
  const summarySamples: number[] = [];
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    const result = summarizeVisibleWorkbook(bytes);
    summarySamples.push(performance.now() - start);
    expect(JSON.stringify(result)).toBe(baseline);
  }
  console.log(JSON.stringify({
    bytes: bytes.length, visibleSheets: count, fullExtractionMs: samples.map(Math.round),
    coldSummaryMs: Math.round(summarySamples[0]!), warmSummaryMs: summarySamples.slice(1).map(Math.round),
    outputIdentical: true
  }));
}, 180_000);

it.skipIf(!workbookPath)('compares all visible sheet batches after prepare against uncached inspection', async () => {
  const initial = await readWorkbookFile(workbookPath!);
  const inventory = workbookInventory(initial);
  const batches: string[][] = [];
  for (let i = 0; i < inventory.visible.length; i += 6) {
    batches.push(inventory.visible.slice(i, i + 6).map(s => s.name));
  }
  const expected: string[] = [];
  const oldMs: number[] = [], newMs: number[] = [];
  for (const batch of batches) {
    const start = performance.now();
    const bytes = await readWorkbookFile(workbookPath!);
    expect(workbookInventory(bytes)).toEqual(inventory);
    const result = extractVisibleWorkbook(bytes, batch);
    oldMs.push(performance.now() - start);
    expected.push(JSON.stringify(result));
  }
  const start = performance.now();
  const prepared = inspectVisibleWorkbookCached(await readWorkbookFile(workbookPath!));
  const prepareMs = performance.now() - start;
  expect(prepared.inventory).toEqual(inventory);
  for (const [i, batch] of batches.entries()) {
    const start = performance.now();
    const bytes = await readWorkbookFile(workbookPath!);
    expect(workbookInventory(bytes)).toEqual(inventory);
    const result = inspectVisibleWorkbookCached(bytes, batch);
    newMs.push(performance.now() - start);
    expect(JSON.stringify(result)).toBe(expected[i]);
  }
  const total = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0));
  console.log(JSON.stringify({ visibleSheets: inventory.visible.length, batches: batches.length,
    oldBatchMs: oldMs.map(Math.round), newBatchMs: newMs.map(Math.round),
    oldTotalMs: total(oldMs), newTotalMs: total(newMs), prepareOrReuseMs: Math.round(prepareMs),
    extractionJsonBytes: Buffer.byteLength(JSON.stringify(prepared)), outputIdentical: true,
    scope: 'component only; includes disk read and inventory per batch, excludes MCP, semantic/visual review and model' }));
}, 180_000);
