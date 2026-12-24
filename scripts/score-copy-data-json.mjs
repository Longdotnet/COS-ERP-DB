// Independent fixture grader for a single-agent review of the frozen Copy_Data SSMS export.
// Not a semantic/business grade. Never substitute these checks for source/DB review.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const rowPattern = /^(CHAM_CONG_FILTERED|TON_CUOI_ALL|TON_CUOI_FILTERED)\s+(OLD|REF|V2)\s+\d+/;
const metrics = [8, 9, 10, 11, 12];
const required = ['conclusion','evidence','correctness','performance','risks','limitations','recommendation'];
const key = row => row[0] + '/' + row[1];

export function scoreCopyDataReview(raw, answer) {
  // Reference extraction is independent of the fixed-width candidate helper.
  const expected = raw.split(/\r?\n/).filter(line => rowPattern.test(line)).map(line => line.trim().split(/\s+/));
  if (expected.length !== 9 || new Set(expected.map(key)).size !== 9 || expected.some(r => r.length !== 13)) {
    throw new Error('Not the expected nine-row Copy_Data fixture; do not infer a grade');
  }
  const rows = Array.isArray(answer?.rows) ? answer.rows : [];
  const valid = rows.filter(row => Array.isArray(row) && row.length === 13 && row.every(cell => typeof cell === 'string'));
  const found = new Map();
  const duplicates = [];
  for (const row of valid) {
    if (found.has(key(row))) duplicates.push(key(row));
    else found.set(key(row), row);
  }
  const expectedKeys = new Set(expected.map(key));
  const unexpected = [...found.keys()].filter(k => !expectedKeys.has(k));
  let exact = 0, numeric = 0;
  const mismatches = [];
  for (const row of expected) {
    const actual = found.get(key(row));
    for (let i = 0; i < 13; i++) {
      if (actual?.[i] === row[i]) exact++;
      else mismatches.push({ row: key(row), columnIndex: i, expected: row[i], actual: actual?.[i] ?? null });
    }
    for (const i of metrics) {
      const value = actual?.[i];
      if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) && Math.abs(Number(value) - Number(row[i])) <= (i === 12 ? 0 : 0.00051)) numeric++;
    }
  }
  const requiredMissing = required.filter(name => {
    const v = answer?.[name];
    return v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Object.keys(v).length);
  });
  const coverage = rows.length === 9 && valid.length === 9 && found.size === 9 && !duplicates.length && !unexpected.length;
  return {
    fixture: 'copy-data-real-ssms', coverage, exactCells: { passed: exact, total: 117 },
    originalStrictMetrics: { passed: numeric, total: 45 }, duplicates, unexpected, requiredMissing, mismatches,
    machineNumericPass: coverage && numeric === 45 && exact === 117,
    semanticReview: 'not-performed', completionPass: false,
    limitations: 'This checks original numeric tolerance and exact transcription/coverage only. Required fields are presence checks, not semantic correctness. Business review, live source/DB grounding and end-to-end timing must be separately verified.'
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) throw new Error('Usage: node score-copy-data-json.mjs <raw SSMS> <answer JSON>');
  const raw = readFileSync(process.argv[2]);
  const answer = readFileSync(process.argv[3]);
  const result = scoreCopyDataReview(raw.toString('utf8'), JSON.parse(answer.toString('utf8').replace(/^\uFEFF/, '')));
  console.log(JSON.stringify({ rawSha256: createHash('sha256').update(raw).digest('hex'), answerSha256: createHash('sha256').update(answer).digest('hex'), ...result }));
  if (!result.machineNumericPass || result.requiredMissing.length) process.exitCode = 1;
}
