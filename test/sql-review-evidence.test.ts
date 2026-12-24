import {expect,it} from 'vitest';
import {extractReviewEvidence,inspectReviewEvidence} from '../scripts/inspect-sql-review-evidence.mjs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
const request={ranges:[[1,2],[4,4]],tableIndex:0,group:'Case',variant:'Version',baseline:'OLD',metrics:['Value']};
it('retains every non-table message and line position without reprinting identical lines, and declares omitted source',()=>{
  const raw={sha256:'raw',text:'warning\nwarning\nCase Version Value\n---- ------- -----\nA    OLD     100\nA    NEW     105\n\nDone'};
  const script={sha256:'sql',text:'one\ntwo\nthree\nfour'};
  const packet=extractReviewEvidence(raw,script,request);
  expect(packet.raw.messageGroups).toEqual([{message:'warning',lines:[1,2],count:2},{message:'Done',lines:[8],count:1}]);
  expect(packet.script.excerpts).toBe('1\tone\n2\ttwo\n4\tfour');
  expect(packet.script.omittedRanges).toEqual([[3,3]]);
  expect(packet.comparison.comparisons[0].percentChange.Value).toBe('5.000');
});
const rawPath=process.env.COS_SSMS_BENCHMARK_PATH;
it.skipIf(!rawPath)('preserves every raw data/message line of actual export',async()=>{
  const raw=(await readFile(rawPath!,'utf8')).replace(/^\uFEFF/,'').split(/\r?\n/);
  const packet=await inspectReviewEvidence(rawPath!,path.join(path.dirname(rawPath!),'07_TEST_Copy_Data_DuLieuThat.sql'),{ranges:[[1,38],[130,135],[443,448],[490,918]],tableIndex:0,group:'CaseName',variant:'VariantName',baseline:'OLD',metrics:['AvgMs','MedianMs','AvgCpuMs','AvgLogicalReads']});
  const covered=new Set<number>();
  for(const g of packet.raw.messageGroups)for(const line of g.lines){expect(raw[line-1]).toBe(g.message);covered.add(line);}
  for(const t of packet.raw.tables){covered.add(t.headerLine);covered.add(t.separatorLine);for(const r of t.rows)covered.add(r.line);}
  expect(raw.every((line,i)=>!line.trim()||covered.has(i+1))).toBe(true);
  expect(packet.raw.tables[0].rows).toHaveLength(9);
  console.log(JSON.stringify({rawLines:raw.length,messageGroups:packet.raw.messageGroups.length,sourceSelectedLines:packet.script.selectedLines,sourceTotalLines:packet.script.totalLines,packetBytes:Buffer.byteLength(JSON.stringify(packet))}));
});
