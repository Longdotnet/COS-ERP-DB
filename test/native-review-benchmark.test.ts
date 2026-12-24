import { expect,it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { createRegistrar,type ToolResult } from '../src/main/mcp/kernel.js';
import { registerEngineeringTool } from '../src/cos-erp-db/mcp/engineering-tool.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { scoreCopyDataReview } from '../scripts/score-copy-data-json.mjs';

const root=process.env.COS_NATIVE_REVIEW_BENCH_ROOT;
it.skipIf(!root)('measures the native read-only review action on frozen real inputs',async()=>{
  const server=new McpServer({name:'isolated-native-review-benchmark',version:'1'});
  const projectRoot='/project/Source-Control-Mapping/LinkQ/LinkQ8.0.Net/src-net8.0';
  const base='/project/LinkQ-Agent-Benchmark-20261207';
  const rawText=await fs.readFile(path.join(root!,'LinkQ-Agent-Benchmark-20261207/small-input/ssms.txt'),'utf8');
  const rawLines=rawText.replace(/^\uFEFF/,'').split(/\r?\n/);
  const request={mode:'review',projectRoot,path:base+'/small-input/ssms.txt',
    scriptPath:base+'/small-input/07_TEST_Copy_Data_DuLieuThat.sql',
    ranges:[[1,38],[130,135],[443,448],[490,918]],tableIndex:0,group:'CaseName',variant:'VariantName',
    baseline:'OLD',metrics:['AvgMs','MedianMs','AvgCpuMs','AvgLogicalReads']};
  try {
    const caps={...DEFAULT_CAPABILITIES,read:true,edit:false,command:false};
    const reg=createRegistrar(server,{roots:[{name:'project',path:root!}],caps,exposedCaps:caps,readOnly:true,sessionTools:false,agentTools:false},'core');
    let invoke!:(args:any)=>Promise<ToolResult>;
    reg.register=((_name:string,_config:any,handler:(args:any)=>Promise<ToolResult>)=>{invoke=handler;}) as typeof reg.register;
    registerEngineeringTool(reg);
    const oldTimes:number[]=[],reviewTimes:number[]=[];
    let packet:any,packetBytes=0,contextBytes=0;
    for(const mode of ['context','review','review','context']){
      const start=performance.now();
      const reply=await invoke(mode==='context'?{action:'context',item:JSON.stringify({projectRoot})}:{action:'result_inspect',item:JSON.stringify(request)});
      const elapsed=performance.now()-start;
      expect(reply.isError,JSON.stringify(reply.content)).not.toBe(true);
      if(mode==='context'){
        oldTimes.push(elapsed);
        contextBytes=Buffer.byteLength(JSON.stringify(reply),'utf8');
      }else{
        reviewTimes.push(elapsed);
        expect(reply.structuredContent).toBeUndefined();
        const body=(reply.content[0] as {text:string}).text;
        packet=JSON.parse(body); packetBytes=Buffer.byteLength(body,'utf8');
        expect(packet.lineage).toMatchObject({profile:'linkq',runtimeFamily:'net8'});
        expect(packet.raw.sourceHash).toBe('e3d7faffbc13ebf3a8490aee004186744c0a8e37251d73ea26d158d3419a7796');
        expect(packet.script.sha256).toBe('86c811269526aafa96d7223fbc3ff5dd900c6a0740ec2ecca2320329e381fec5');
        expect(packet.raw.tables[0].rows).toHaveLength(9);
        expect(packet.raw.tables[1].rows).toHaveLength(0);
        expect(packet.raw.tables[2].rows[0].cells).toEqual(['PASS_SCOPE']);
        expect(packet.comparison.comparisons).toHaveLength(6);
        const grade=scoreCopyDataReview(rawText,{rows:packet.raw.tables[0].rows.map((row:{cells:string[]})=>row.cells)});
        expect(grade.machineNumericPass).toBe(true);
        expect(grade.exactCells.passed).toBe(117);
        expect(grade.originalStrictMetrics.passed).toBe(45);
        const covered=new Set<number>();
        const cover=(line:number)=>{
          expect(covered.has(line)).toBe(false);
          covered.add(line);
        };
        for(const table of packet.raw.tables){
          cover(table.headerLine);
          cover(table.separatorLine);
          for(const row of table.rows)cover(row.line);
        }
        for(const group of packet.raw.messageGroups){
          expect(group.count).toBe(group.lines.length);
          for(const line of group.lines){
            expect(rawLines[line-1]).toBe(group.message);
            cover(line);
          }
        }
        expect([...covered].sort((a,b)=>a-b)).toEqual(rawLines.flatMap((line,i)=>line.trim()?[i+1]:[]));
      }
    }
    const rawBytes=(await fs.stat(path.join(root!,'LinkQ-Agent-Benchmark-20261207/small-input/ssms.txt'))).size;
    const scriptBytes=(await fs.stat(path.join(root!,'LinkQ-Agent-Benchmark-20261207/small-input/07_TEST_Copy_Data_DuLieuThat.sql'))).size;
    const metrics={contextMs:oldTimes,reviewMs:reviewTimes,contextResponseJsonBytes:contextBytes,rawInputBytes:rawBytes,scriptInputBytes:scriptBytes,reviewResponseTextBytes:packetBytes,rawCells:117,strictNumericChecks:45,rawNonblankLines:rawLines.filter(line=>line.trim()).length,comparisonGroups:6,componentOnly:true};
    console.log(JSON.stringify(metrics));
    const output=process.env.COS_NATIVE_REVIEW_PACKET_OUT;
    if(output)await fs.writeFile(output,JSON.stringify({metrics,packet}),{flag:'wx',encoding:'utf8'});
  }finally{await server.close();}
});
