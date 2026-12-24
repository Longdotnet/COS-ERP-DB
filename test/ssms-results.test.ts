import { expect, it } from 'vitest';
import { inspectSsmsText, inspectSsmsFile } from '../scripts/inspect-ssms-results.mjs';
import { scoreCopyDataReview } from '../scripts/score-copy-data-json.mjs';

it('preserves numeric precision, embedded spaces, duplicate column names, empty tables and anchors', () => {
  const input = [
    'warning before',
    'Name       Value            Value',
    '---------- ---------------- ----------------',
    'two words  9007199254740993 1.123456000',
    '',
    'Id   Diff',
    '---- ----',
    '',
    'Status',
    '------',
    'PASS',
    '',
    'Completion time: example'
  ].join('\r\n');
  const r = inspectSsmsText(input);
  expect(r.tables.map(t => t.rows.length)).toEqual([1, 0, 1]);
  expect(r.tables[0]!.columns).toEqual(['Name', 'Value', 'Value']);
  expect(r.tables[0]!.rows[0]).toEqual({ line: 4, cells: ['two words', '9007199254740993', '1.123456000'] });
  expect(r.tables[2]!.rows[0]!.cells).toEqual(['PASS']);
  expect(r.ambiguousLines).toEqual([]);
});

it('flags a damaged boundary and does not silently shift columns', () => {
  const r = inspectSsmsText('Id   Name\n---- ----\n1    A\n12345broken\n');
  expect(r.tables[0]!.rows).toHaveLength(1);
  expect(r.tables[0]!.endReason).toBe('ambiguous-line');
  expect(r.ambiguousLines).toEqual([4]);
  expect(() => inspectSsmsText('ordinary message')).toThrow(/No supported/);
});

it('recognizes consecutive tables without inventing a data row for the next header', () => {
  const r = inspectSsmsText('Id\n--\n1\nStatus\n------\nPASS\n');
  expect(r.tables.map(t => t.rows.map(row => row.cells))).toEqual([[['1']], [['PASS']]]);
});

const raw = process.env.COS_SSMS_BENCHMARK_PATH;
it.skipIf(!raw)('compares actual export cells against independent whitespace-token reference', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(raw!, 'utf8');
  const expected = text.split(/\r?\n/).filter(line => /^(CHAM_CONG_FILTERED|TON_CUOI_ALL|TON_CUOI_FILTERED)\s+(OLD|REF|V2)\s+\d+/.test(line)).map(line => line.trim().split(/\s+/));
  const result = await inspectSsmsFile(raw!);
  expect(expected).toHaveLength(9);
  expect(result.tables[0]!.rows.map(row => row.cells)).toEqual(expected);
  expect(result.tables[1]!.rows).toEqual([]);
  expect(result.tables[2]!.rows[0]!.cells).toEqual(['PASS_SCOPE']);
  expect(result.ambiguousLines).toEqual([]);
  const answer = { rows: result.tables[0]!.rows.map(row => [...row.cells]), conclusion: 'fixture', evidence: ['fixture'], correctness: 'fixture', performance: 'fixture', risks: ['fixture'], limitations: ['fixture'], recommendation: 'fixture' };
  const grade = scoreCopyDataReview(text, answer);
  expect(grade.machineNumericPass).toBe(true);
  expect(grade.originalStrictMetrics.passed).toBe(45);
  expect(grade.exactCells.passed).toBe(117);
  expect(grade.completionPass).toBe(false);
  answer.rows[2]![11] = '3289.67';
  expect(scoreCopyDataReview(text, answer).originalStrictMetrics.passed).toBe(44);
  expect(scoreCopyDataReview(text, answer).machineNumericPass).toBe(false);
  answer.rows[2] = answer.rows[0]!;
  expect(scoreCopyDataReview(text, answer).coverage).toBe(false);
  console.log(JSON.stringify({ rows: expected.length, exactCells: expected.flat().length, tables: result.tables.length, sourceHash: result.sourceHash }));
});
