// Generic grouped numeric comparison of an observed SSMS table.
// No workload, expected answer or business verdict is embedded.
// Preserve original decimal strings and calculate percentage changes exactly
// with integer arithmetic (round half away from zero to two decimals).
const decimal = value => {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value) || value.length > 100)
    throw new Error('Non-decimal or oversized metric: ' + String(value).slice(0, 100));
  const [integer, fraction = ''] = value.split('.');
  return { n: BigInt(integer + fraction), scale: fraction.length };
};

function deltaPercent(base, candidate, precision) {
  const a = decimal(base), b = decimal(candidate);
  const scale = Math.max(a.scale, b.scale);
  const x = a.n * 10n ** BigInt(scale - a.scale);
  const y = b.n * 10n ** BigInt(scale - b.scale);
  if (x === 0n) return null;
  const unit = 10n ** BigInt(precision);
  const numerator = (y - x) * 100n * unit;
  const negative = (numerator < 0n) !== (x < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = x < 0n ? -x : x;
  const rounded = (n * 2n + d) / (2n * d);
  const sign = negative && rounded !== 0n ? '-' : '';
  return sign + (rounded / unit).toString() + (precision ? '.' + (rounded % unit).toString().padStart(precision, '0') : '');
}

export function compareSsmsTable(table, { group, variant, baseline, metrics, precision = 2 }) {
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) throw new Error('Invalid percentage precision');
  if (!table || !Array.isArray(table.columns) || !Array.isArray(table.rows)) throw new Error('Unknown result table');
  if (!Array.isArray(metrics) || !metrics.length || metrics.length > 16 ||
      new Set([group, variant, ...metrics]).size !== metrics.length + 2) throw new Error('Supply distinct group/variant/metric columns');
  const index = name => {
    const i = table.columns.indexOf(name);
    if (i < 0 || table.columns.lastIndexOf(name) !== i) throw new Error('Missing or ambiguous column: ' + name);
    return i;
  };
  const gi = index(group), vi = index(variant), mi = metrics.map(index);
  const groups = new Map();
  for (const row of table.rows) {
    const key = row.cells[gi], value = row.cells[vi];
    if (!key || !value) throw new Error('Missing grouping value at line ' + row.line);
    if (!groups.has(key)) groups.set(key, new Map());
    const variants = groups.get(key);
    if (variants.has(value)) throw new Error('Duplicate variant in group: ' + key + '/' + value);
    for (const i of mi) decimal(row.cells[i]);
    variants.set(value, row);
  }
  const comparisons = [];
  for (const [key, variants] of groups) {
    const base = variants.get(baseline);
    if (!base) throw new Error('Missing baseline for group: ' + key);
    for (const [name, row] of variants) {
      if (name === baseline) continue;
      comparisons.push({ group: key, variant: name, baselineLine: base.line, candidateLine: row.line,
        percentChange: Object.fromEntries(metrics.map((m, i) => [m, deltaPercent(base.cells[mi[i]], row.cells[mi[i]], precision)])) });
    }
  }
  return { group, variant, baseline, metrics, precision, comparisons,
    interpretation: 'Signed percent change = (candidate-baseline)/baseline*100; null for zero baseline. No statistical or business conclusion is inferred.' };
}
