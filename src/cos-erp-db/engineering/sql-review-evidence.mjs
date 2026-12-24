// Bounded, lossless evidence extraction for a supplied historical SQL result.
// The caller chooses source line ranges; omitted ranges remain explicit. No
// inferred status, business conclusion, expected hash, or grading data.
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { inspectSsmsText } from './ssms-results.mjs';
import { compareSsmsTable } from './ssms-comparison.mjs';

const MAX_BYTES=4*1024*1024;
async function snapshot(file) {
  const handle=await open(file,'r');
  try {
    const before=await handle.stat();
    if(!before.isFile()||before.size>MAX_BYTES)throw new Error('Expected bounded text input');
    const buffer=Buffer.alloc(before.size);
    for(let offset=0;offset<buffer.length;){
      const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);
      if(!bytesRead)throw new Error('Input changed during read');
      offset+=bytesRead;
    }
    const after=await handle.stat();
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw new Error('Input changed during read');
    const encoding=buffer[0]===255&&buffer[1]===254?'utf-16le':buffer[0]===254&&buffer[1]===255?'utf-16be':'utf-8';
    return {text:new TextDecoder(encoding,{fatal:true}).decode(buffer),sha256:createHash('sha256').update(buffer).digest('hex')};
  }finally{await handle.close();}
}
export function extractReviewEvidence(raw,script,request) {
  const inspection=inspectSsmsText(raw.text);
  if(inspection.ambiguousLines.length)throw new Error('Ambiguous raw table boundaries; inspect original');
  const rawLines=raw.text.replace(/^\uFEFF/,'').split(/\r?\n/);
  const tableLines=new Set();
  for(const table of inspection.tables){
    tableLines.add(table.headerLine);tableLines.add(table.separatorLine);
    for(const row of table.rows)tableLines.add(row.line);
  }
  const messages=new Map();
  let blankLines=0;
  for(const [index,line] of rawLines.entries()){
    if(tableLines.has(index+1))continue;
    if(!line.trim()){blankLines++;continue;}
    if(!messages.has(line))messages.set(line,[]);
    messages.get(line).push(index+1);
  }
  const scriptLines=script.text.replace(/^\uFEFF/,'').split(/\r?\n/);
  const selected=new Set();
  if(!Array.isArray(request.ranges)||!request.ranges.length||request.ranges.length>32)throw new Error('Supply 1–32 explicit source ranges');
  for(const range of request.ranges){
    if(!Array.isArray(range)||range.length!==2||!range.every(Number.isInteger)||range[0]<1||range[1]<range[0]||range[1]>scriptLines.length)throw new Error('Invalid source range');
    for(let i=range[0];i<=range[1];i++)selected.add(i);
  }
  const omitted=[];
  for(let i=1;i<=scriptLines.length;i++){
    if(selected.has(i))continue;
    const last=omitted.at(-1);
    if(last&&last[1]===i-1)last[1]=i;else omitted.push([i,i]);
  }
  const table=inspection.tables[request.tableIndex];
  if(!table)throw new Error('Unknown comparison table');
  const result={
    raw:{sourceHash:raw.sha256,totalLines:inspection.totalLines,tables:inspection.tables,
      messageGroups:[...messages].map(([message,lines])=>({message,lines,count:lines.length})),blankLines,
      limitations:inspection.limitations},
    script:{sha256:script.sha256,totalLines:scriptLines.length,selectedLines:selected.size,omittedRanges:omitted,
      excerpts:[...selected].sort((a,b)=>a-b).map(i=>i+'\t'+scriptLines[i-1]).join('\n')},
    comparison:compareSsmsTable(table,{...request,precision:3}),
    limitations:['Only the explicit script ranges are included; inspect omitted sections if relevant. Message groups retain each exact nonblank non-table line and all original positions, not inferred warning meanings. This packet is evidence, not a correctness verdict.']
  };
  const size=Buffer.byteLength(JSON.stringify(result),'utf8');
  if(size>38_000)throw new Error('Evidence packet '+size+' bytes exceeds 38KB; split explicit source ranges or use direct reads; no silent truncation');
  return result;
}
export async function inspectReviewEvidence(rawPath,scriptPath,request){
  const [raw,script]=await Promise.all([snapshot(rawPath),snapshot(scriptPath)]);
  return extractReviewEvidence(raw,script,request);
}
