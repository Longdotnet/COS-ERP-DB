// CLI wrapper for the same parser used by COS Engineering.
import { pathToFileURL } from 'node:url';
import { inspectSsmsFile } from '../src/cos-erp-db/engineering/ssms-results.mjs';
import { compareSsmsTable } from '../src/cos-erp-db/engineering/ssms-comparison.mjs';
export { inspectSsmsText, inspectSsmsFile } from '../src/cos-erp-db/engineering/ssms-results.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 && (process.argv.length !== 9 || process.argv[3] !== '--compare')) throw new Error('Usage: <SSMS file> [--compare <table index> <group column> <variant column> <baseline value> <comma-separated metrics>]');
  const result = await inspectSsmsFile(process.argv[2]);
  if (process.argv.length === 3) console.log(JSON.stringify(result));
  else {
    const [, , , , tableIndex, group, variant, baseline, metricList] = process.argv;
    if (!/^\d+$/.test(tableIndex)) throw new Error('Invalid table index');
    const comparison = compareSsmsTable(result.tables[Number(tableIndex)], { group, variant, baseline, metrics: metricList.split(',') });
    console.log(JSON.stringify({ ...result, comparison }));
  }
}
