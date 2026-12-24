// Measure explicitly selected COS benchmark sessions. Outputs aggregate tool
// telemetry only, not chat text, arguments, results, or reasoning.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const validTime = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const action = call => {
  if (!call.args?.text || call.args.truncated) return null;
  try { return JSON.parse(call.args.text)?.action ?? null; } catch { return null; }
};
const countChars = n => validTime(n) ? n : 0;
function unionDuration(intervals) {
  let sum = 0, from = 0, to = 0;
  for (const [a,b] of intervals.sort((x,y) => x[0]-y[0])) {
    if (a > to) { sum += to-from; from=a; to=b; }
    else to = Math.max(to,b);
  }
  return sum + to-from;
}

export function measureAgentRun(meta, events) {
  if (!validTime(meta.startedAt)) throw new Error('Missing session start time');
  const calls = events.filter(e => e.kind === 'tool_call' && e.call && validTime(e.time))
    .sort((a,b)=>a.time-b.time);
  const firstFinish = calls.find(e => e.call.tool === 'agents' && e.call.outcome === 'ok' && action(e.call)==='finish');
  const finish = firstFinish?.time ?? null;
  if (finish === null) return {id:meta.id, status:'no-observed-finish', recordedCalls:calls.length,
    metadataFinishAt:meta.lastFinishReportAt??null};
  const scoped = calls.filter(e=>e.time<=finish);
  const first = scoped[0].time;
  if (finish < meta.startedAt) throw new Error('Finish precedes session start');
  const start = Math.min(first,meta.startedAt);
  const intervals = scoped.filter(e=>validTime(e.call.durationMs)).map(e=>[e.time, Math.min(finish,e.time+e.call.durationMs)]);
  const covered = unionDuration(intervals);
  const inSession = unionDuration(intervals.map(([a,b])=>[Math.max(a,meta.startedAt),b]).filter(([a,b])=>b>=a));
  const seen = new Map();
  const byTool = Object.create(null);
  let duplicates = 0, repeatedResultChars = 0, rejected = 0, argsChars = 0, resultChars = 0, missingDuration = 0;
  for (const {call} of scoped) {
    const name = String(call.tool || 'unknown');
    const bucket = byTool[name] ??= {calls:0, resultChars:0, summedMs:0, repeatedAfterSuccess:0};
    bucket.calls++;
    bucket.resultChars += countChars(call.result?.chars);
    bucket.summedMs += countChars(call.durationMs);
    argsChars += countChars(call.args?.chars);
    resultChars += countChars(call.result?.chars);
    if (!validTime(call.durationMs)) missingDuration++;
    if (call.outcome !== 'ok') rejected++;
    if (typeof call.args?.text==='string' && !call.args.truncated) {
      const key = createHash('sha256').update(name).update('\0').update(call.args.text).digest('hex');
      if (seen.get(key) === true) {
        duplicates++; bucket.repeatedAfterSuccess++; repeatedResultChars+=countChars(call.result?.chars);
      }
      if (call.outcome==='ok') seen.set(key,true);
    }
  }
  return {
    id:meta.id, status:'finish-observed', model:meta.selectedModel?.model??null, effort:meta.selectedModel?.reasoningEffort??null,
    sessionStartAt:meta.startedAt, firstToolAt:first, firstFinishAt:finish, metadataFinishAt:meta.lastFinishReportAt??null,
    sessionToFinishMs:finish-meta.startedAt, firstToolToFinishMs:finish-first,
    calls:scoped.length, outerCalls:scoped.filter(e=>!e.call.nested).length, rejected, argsChars,resultChars,
    summedToolMs:scoped.reduce((n,e)=>n+countChars(e.call.durationMs),0),
    coveredToolMs:covered, inSessionToolMs:inSession,
    outsideRecordedToolIntervalsMs:finish-start-covered,
    inSessionOutsideRecordedToolIntervalsMs:finish-meta.startedAt-inSession,
    repeatedAfterSuccess:duplicates, repeatedResultChars, missingDuration, byTool,
    limitations:['Finish is the first successful agents finish call start, not dispatch or terminal final.',
      'Tool interval coverage is a union, not summed overlapping durations. Outside tool intervals includes reasoning, drafting, transport and unrecorded work; not a reasoning measurement.',
      'Identical calls after a success are potential redundant work, not automatically unnecessary.',
      'Recorded result chars can count nested/duplicate or unconsumed payloads; not model input tokens.',
      'No output-quality, matched-scope or causal speedup claim is inferred.']
  };
}

export function readAgentRun(folder) {
  const metaPath=join(folder,'meta.json'), eventsPath=join(folder,'events.jsonl');
  if (statSync(metaPath).size>2*1024*1024 || statSync(eventsPath).size>64*1024*1024) throw new Error('Selected log exceeds bounded input');
  const meta=JSON.parse(readFileSync(metaPath,'utf8').replace(/^\uFEFF/,''));
  const lines=readFileSync(eventsPath,'utf8').replace(/^\uFEFF/,'').split(/\r?\n/).filter(Boolean);
  let malformed=0;
  const events=lines.flatMap(line=>{try{return [JSON.parse(line)];}catch{malformed++;return [];}});
  return {...measureAgentRun(meta,events), malformedRecords:malformed};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length<3 || process.argv.length>14) throw new Error('Supply 1–12 explicit benchmark session directories');
  console.log(JSON.stringify(process.argv.slice(2).map(readAgentRun)));
}
