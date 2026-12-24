// Assemble a source-grounded review package without asking the model to copy
// measurement rows or calculate percentages. The reviewer supplies ALL semantic
// findings and evidence. This does not infer correctness or grant a quality pass.
import { readFileSync } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { inspectSsmsFile } from '../src/cos-erp-db/engineering/ssms-results.mjs';
import { compareSsmsTable } from '../src/cos-erp-db/engineering/ssms-comparison.mjs';

const fields=['conclusion','evidence','correctness','performance','risks','limitations','recommendation'];
const nonempty=v=>typeof v==='string' ? !!v.trim() : Array.isArray(v) ? !!v.length : v!==null && typeof v==='object' && !!Object.keys(v).length;
export function assembleSsmsReview(inspection, review, request) {
  if (!review || typeof review!=='object' || Array.isArray(review) || Object.keys(review).some(k=>!fields.includes(k)) || fields.some(k=>!nonempty(review[k]))) throw new Error('Supply exactly the seven nonempty semantic review fields; rows and comparisons are generated.');
  if (!review.evidence || typeof review.evidence!=='object' || Array.isArray(review.evidence)) throw new Error('Evidence must be a structured object.');
  if (Object.hasOwn(review.evidence,'machineExport')) throw new Error('machineExport is reserved for actual source evidence.');
  if (inspection.sourceHash!==request.sourceHash || !/^[a-f0-9]{64}$/.test(request.sourceHash)) throw new Error('Source hash mismatch; re-inspect and review current input.');
  if (inspection.ambiguousLines.length) throw new Error('Ambiguous export; cannot assemble a complete review.');
  if (!Number.isInteger(request.tableIndex) || request.tableIndex<0) throw new Error('Invalid table index');
  const table=inspection.tables[request.tableIndex];
  if (!table || !table.rows.length) throw new Error('Missing measurement table');
  const comparison=compareSsmsTable(table,{...request,precision:3});
  if (!comparison.comparisons.length) throw new Error('No candidate comparisons');
  const {performance,evidence,...semantic}=review;
  return {rows:table.rows.map(row=>row.cells),...semantic,
    evidence:{...evidence,machineExport:{sourceHash:inspection.sourceHash,columns:table.columns,rowLines:table.rows.map(row=>row.line),tableIndex:request.tableIndex,allTableAnchors:inspection.tables.map(t=>({headerLine:t.headerLine,separatorLine:t.separatorLine,rowCount:t.rows.length})),limitations:inspection.limitations}},
    performance:{analysis:performance,comparison},};
}
export async function saveSsmsReview(rawPath, outputPath, review, request) {
  const result=assembleSsmsReview(await inspectSsmsFile(rawPath),review,request);
  const body=JSON.stringify(result,null,2)+'\n';
  if (Buffer.byteLength(body)>512*1024) throw new Error('Review exceeds artifact budget');
  await writeFile(outputPath,body,{encoding:'utf8',flag:'wx'});
  const actual=await readFile(outputPath);
  if (!actual.equals(Buffer.from(body,'utf8'))) throw new Error('Saved artifact verification failed');
  return {path:outputPath,sha256:createHash('sha256').update(actual).digest('hex'),bytes:actual.length,rows:result.rows.length,columns:result.evidence.machineExport.columns.length,comparisons:result.performance.comparison.comparisons.length,readBackVerified:true,semanticReview:'agent-authored; not independently graded by assembler'};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==10) throw new Error('Usage: <raw> <new-output.json> <sourceHash> <tableIndex> <group> <variant> <baseline> <comma-separated-metrics>; seven-field semantic JSON on UTF-8 stdin');
  const [, ,rawPath,outputPath,sourceHash,tableIndex,group,variant,baseline,metricList]=process.argv;
  if (!/^\d+$/.test(tableIndex) || !outputPath.toLowerCase().endsWith('.json')) throw new Error('Expected table index and new JSON output path');
  const input=readFileSync(0);
  if(input.length>128*1024) throw new Error('Semantic input exceeds budget');
  console.log(JSON.stringify(await saveSsmsReview(rawPath,outputPath,JSON.parse(input.toString('utf8').replace(/^\uFEFF/,'')),{sourceHash,tableIndex:Number(tableIndex),group,variant,baseline,metrics:metricList.split(',')})));
}
