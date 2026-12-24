import { expect,it } from 'vitest';
import { measureAgentRun } from '../scripts/measure-agent-run.mjs';
const call=(time:number,tool:string,durationMs:number,args:string,outcome='ok',nested=false)=>({time,kind:'tool_call',call:{tool,durationMs,args:{text:args,chars:args.length,truncated:false},result:{chars:10},outcome,nested}});
it('measures overlap without counting nested duration twice, flags exact repeated successful calls, and stops at first finish',()=>{
  const m={id:'fixture',startedAt:100,selectedModel:{model:'test',reasoningEffort:'high'},lastFinishReportAt:300};
  const r=measureAgentRun(m,[call(90,'exec',40,'{}'),call(100,'read',20,'{"path":"x"}','ok',true),call(140,'read',10,'{"path":"x"}'),call(170,'database',5,'{}','tool_rejected'),call(200,'agents',2,'{"action":"finish"}'),call(300,'agents',2,'{"action":"finish"}')]);
  expect(r).toMatchObject({sessionToFinishMs:100,firstToolToFinishMs:110,firstFinishAt:200,calls:5,outerCalls:4,repeatedAfterSuccess:1,repeatedResultChars:10,rejected:1,coveredToolMs:55,inSessionToolMs:45,outsideRecordedToolIntervalsMs:55});
  expect(JSON.stringify(r)).not.toContain('"path"');
});
it('does not invent a completion from session metadata',()=>{
  expect(measureAgentRun({startedAt:100,lastFinishReportAt:200},[call(110,'agents',5,'{"action":"finish"}','tool_rejected')])).toMatchObject({status:'no-observed-finish'});
});
