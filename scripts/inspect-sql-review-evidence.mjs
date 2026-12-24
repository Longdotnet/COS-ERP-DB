// CLI compatibility wrapper. The native Core owns the extraction implementation.
import { pathToFileURL } from 'node:url';
import { inspectReviewEvidence } from '../src/cos-erp-db/engineering/sql-review-evidence.mjs';
export { extractReviewEvidence, inspectReviewEvidence } from '../src/cos-erp-db/engineering/sql-review-evidence.mjs';

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length!==10)throw new Error('Usage: <raw> <script> <start-end,...> <tableIndex> <group> <variant> <baseline> <comma-separated-metrics>');
  const [,,rawPath,scriptPath,ranges,tableIndex,group,variant,baseline,metrics]=process.argv;
  if(!/^\d+$/.test(tableIndex)||!/^\d+-\d+(?:,\d+-\d+)*$/.test(ranges))throw new Error('Invalid explicit ranges or table index');
  console.log(JSON.stringify(await inspectReviewEvidence(rawPath,scriptPath,{ranges:ranges.split(',').map(r=>r.split('-').map(Number)),tableIndex:Number(tableIndex),group,variant,baseline,metrics:metrics.split(',')})));
}
